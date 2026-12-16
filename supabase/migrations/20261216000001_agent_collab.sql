-- Agent collaboration: a Slack @mention becomes a conversation with a lead step,
-- specialist handoffs to other agents, and a synthesis back to the lead. Kept here
-- so a restart loses no task, handoff or pending approval. See docs/agent-runtime.md.

create table if not exists agent_conversations (
  organization_id     text not null references organizations(id),
  id                  text not null,
  channel             text not null check (channel ~ '^[CGD][A-Z0-9]{2,30}$'),
  thread_ts           text not null check (thread_ts ~ '^[0-9]{1,12}\.[0-9]{1,8}$'),
  lead_agent          text not null check (lead_agent ~ '^[a-z][a-z0-9_]{0,31}$'),
  root_task_id        text not null,
  request             text not null check (length(request) <= 40000),
  requested_by        text not null check (requested_by ~ '^[UW][A-Z0-9]{2,30}$'),
  is_founder_request  boolean not null,
  status              text not null check (status in ('working', 'waiting', 'completed', 'blocked')),
  created_at          timestamptz not null,
  updated_at          timestamptz not null,
  completed_at        timestamptz,
  primary key (organization_id, id),
  -- One conversation per Slack agent task.
  unique (organization_id, root_task_id),
  check ((status in ('completed', 'blocked')) = (completed_at is not null))
);
create index if not exists agent_conversations_open_idx on agent_conversations (organization_id, status, created_at);

create table if not exists agent_steps (
  organization_id   text not null references organizations(id),
  id                text not null,
  conversation_id   text not null,
  agent             text not null check (agent ~ '^[a-z][a-z0-9_]{0,31}$'),
  kind              text not null check (kind in ('lead', 'specialist', 'synthesis')),
  parent_step_id    text,
  requested_by      text not null check (length(requested_by) <= 64),
  request           text not null check (length(request) <= 40000),
  status            text not null check (status in ('pending', 'claimed', 'completed', 'blocked')),
  created_at        timestamptz not null,
  claimed_at        timestamptz,
  lease_id          text,
  lease_expires_at  timestamptz,
  attempts          integer not null default 0 check (attempts >= 0),
  output            jsonb,
  approval_id       text,
  reply_ts          text check (reply_ts is null or reply_ts ~ '^[0-9]{1,12}\.[0-9]{1,8}$'),
  completed_at      timestamptz,
  blocked_reason    text check (blocked_reason is null or length(blocked_reason) <= 300),
  primary key (organization_id, id),
  foreign key (organization_id, conversation_id) references agent_conversations (organization_id, id),
  check ((lease_id is null) = (lease_expires_at is null)),
  check ((status in ('completed', 'blocked')) = (completed_at is not null)),
  check ((status = 'blocked') = (blocked_reason is not null))
);
create index if not exists agent_steps_queue_idx on agent_steps (organization_id, status, created_at);
create index if not exists agent_steps_conversation_idx on agent_steps (organization_id, conversation_id, created_at);

-- A finished step is final, and what was asked, of whom and by whom never changes.
create or replace function guard_agent_step() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'agent_steps rows are kept';
  end if;
  if old.status in ('completed', 'blocked') then
    raise exception 'agent step % is already %', old.id, old.status;
  end if;
  if (new.organization_id, new.id, new.conversation_id, new.agent, new.kind, new.parent_step_id, new.requested_by, new.request, new.created_at)
     is distinct from
     (old.organization_id, old.id, old.conversation_id, old.agent, old.kind, old.parent_step_id, old.requested_by, old.request, old.created_at) then
    raise exception 'only the progress of agent step % may change', old.id;
  end if;
  -- Once kept, the model's output, the approval request and the Slack reply stay, so a retry never asks or posts twice.
  if (old.output is not null and new.output is distinct from old.output)
     or (old.approval_id is not null and new.approval_id is distinct from old.approval_id)
     or (old.reply_ts is not null and new.reply_ts is distinct from old.reply_ts) then
    raise exception 'agent step % already has its output, approval or reply', old.id;
  end if;
  return new;
end
$$;

drop trigger if exists agent_steps_guard on agent_steps;
create trigger agent_steps_guard
  before update or delete on agent_steps
  for each row execute function guard_agent_step();

create table if not exists agent_collab_audit (
  id               bigint generated always as identity primary key,
  organization_id  text not null references organizations(id),
  at               timestamptz not null,
  action           text not null check (action in ('started', 'claimed', 'answered', 'posted', 'handed_off', 'approval_requested', 'completed', 'blocked', 'finished')),
  conversation_id  text not null,
  step_id          text,
  agent            text check (agent is null or agent ~ '^[a-z][a-z0-9_]{0,31}$'),
  reason           text check (reason is null or length(reason) <= 300)
);
create index if not exists agent_collab_audit_conversation_idx on agent_collab_audit (organization_id, conversation_id, at);

drop trigger if exists agent_collab_audit_append_only on agent_collab_audit;
create trigger agent_collab_audit_append_only
  before update or delete on agent_collab_audit
  for each row execute function reject_event_mutation();

do $$
declare
  t text;
begin
  foreach t in array array['agent_conversations', 'agent_steps', 'agent_collab_audit']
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
