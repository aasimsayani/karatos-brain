-- Slack agent tasks: an @mention of one of the business's agent bots becomes a
-- task in that agent's queue, which the agent claims under a lease, answers in
-- the same thread with its own bot token, and completes. See docs/slack-agents.md.

-- Each Slack event id once per app, so a retry or replay is dropped.
create table if not exists slack_event_receipts (
  organization_id  text not null references organizations(id),
  app_id           text not null check (app_id ~ '^A[A-Z0-9]{2,30}$'),
  event_id         text not null check (event_id ~ '^Ev[A-Za-z0-9]{2,60}$'),
  received_at      timestamptz not null,
  primary key (organization_id, app_id, event_id)
);
create index if not exists slack_event_receipts_received_idx on slack_event_receipts (organization_id, received_at);

create table if not exists slack_agent_tasks (
  organization_id     text not null references organizations(id),
  id                  text not null,
  agent               text not null check (agent ~ '^[a-z][a-z0-9_]{0,31}$'),
  app_id              text not null check (app_id ~ '^A[A-Z0-9]{2,30}$'),
  event_id            text not null check (event_id ~ '^Ev[A-Za-z0-9]{2,60}$'),
  event_type          text not null check (event_type in ('app_mention', 'message')),
  channel             text not null check (channel ~ '^[CGD][A-Z0-9]{2,30}$'),
  thread_ts           text not null check (thread_ts ~ '^[0-9]{1,12}\.[0-9]{1,8}$'),
  message_ts          text not null check (message_ts ~ '^[0-9]{1,12}\.[0-9]{1,8}$'),
  text                text not null check (length(text) <= 40000),
  author              text not null check (author ~ '^[UW][A-Z0-9]{2,30}$'),
  is_founder_approval boolean not null,
  status              text not null check (status in ('pending', 'claimed', 'completed')),
  created_at          timestamptz not null,
  claimed_at          timestamptz,
  lease_id            text,
  lease_expires_at    timestamptz,
  attempts            integer not null default 0 check (attempts >= 0),
  completed_at        timestamptz,
  reply_ts            text check (reply_ts is null or reply_ts ~ '^[0-9]{1,12}\.[0-9]{1,8}$'),
  primary key (organization_id, id),
  -- One task per agent per Slack message, however many events it arrives as.
  unique (organization_id, agent, channel, message_ts),
  check ((status = 'pending') = (lease_id is null)),
  check ((lease_id is null) = (lease_expires_at is null)),
  check ((lease_id is null) = (claimed_at is null)),
  check ((status = 'completed') = (completed_at is not null))
);
create index if not exists slack_agent_tasks_queue_idx on slack_agent_tasks (organization_id, agent, status, created_at);

-- What a message said, who wrote it and whether it counts as a founder's approval never change once queued.
-- A completed task is final.
create or replace function guard_slack_agent_task() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'slack_agent_tasks rows are kept';
  end if;
  if old.status = 'completed' then
    raise exception 'slack agent task % is already completed', old.id;
  end if;
  if (new.organization_id, new.id, new.agent, new.app_id, new.event_id, new.event_type, new.channel, new.thread_ts, new.message_ts, new.text, new.author, new.is_founder_approval, new.created_at)
     is distinct from
     (old.organization_id, old.id, old.agent, old.app_id, old.event_id, old.event_type, old.channel, old.thread_ts, old.message_ts, old.text, old.author, old.is_founder_approval, old.created_at) then
    raise exception 'only the claim and completion of slack agent task % may change', old.id;
  end if;
  return new;
end
$$;

drop trigger if exists slack_agent_tasks_guard on slack_agent_tasks;
create trigger slack_agent_tasks_guard
  before update or delete on slack_agent_tasks
  for each row execute function guard_slack_agent_task();

-- Every received, ignored, queued, claimed, completed and posted event: ids and reasons, never message text or secrets.
create table if not exists slack_listener_audit (
  id               bigint generated always as identity primary key,
  organization_id  text not null references organizations(id),
  at               timestamptz not null,
  action           text not null check (action in ('received', 'ignored', 'queued', 'claimed', 'completed', 'posted')),
  agent            text check (agent is null or agent ~ '^[a-z][a-z0-9_]{0,31}$'),
  event_id         text,
  task_id          text,
  reason           text check (reason is null or length(reason) <= 200)
);
create index if not exists slack_listener_audit_recent_idx on slack_listener_audit (organization_id, at desc);

drop trigger if exists slack_listener_audit_append_only on slack_listener_audit;
create trigger slack_listener_audit_append_only
  before update or delete on slack_listener_audit
  for each row execute function reject_event_mutation();

do $$
declare
  t text;
begin
  foreach t in array array['slack_event_receipts', 'slack_agent_tasks', 'slack_listener_audit']
  loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format(
      'create policy tenant_isolation on %I using (organization_id = current_organization_id()) with check (organization_id = current_organization_id())',
      t
    );
  end loop;
end
$$;
