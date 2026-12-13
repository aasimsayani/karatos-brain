-- Approval requests: a named person's go-ahead for one consequential action,
-- bound to the version of the data it was based on, with an expiry. Each
-- belongs to a reasoning session, so its request and decision are kept in
-- that session's append-only work_audit trail. A decided approval never
-- changes again: only a pending one may be decided, once.
create table if not exists approval_requests (
  organization_id  text not null references organizations(id),
  id               text not null,
  session_id       text not null,
  scope            text not null check (scope ~ '^[a-z][a-z0-9_]{0,63}:[a-z][a-z0-9_]{0,63}$'),
  summary          text not null check (length(summary) between 1 and 500),
  reason           text not null check (length(reason) between 1 and 1000),
  conditions       text check (conditions is null or length(conditions) between 1 and 1000),
  gate             text not null check (gate in ('soft', 'hard')),
  data_version     text not null check (length(data_version) between 1 and 200),
  requested_by     text not null,
  requested_at     timestamptz not null,
  expires_at       timestamptz not null,
  status           text not null check (status in ('pending', 'approved', 'denied', 'expired')),
  decided_by       text,
  decided_at       timestamptz,
  decision_note    text check (decision_note is null or length(decision_note) <= 1000),
  primary key (organization_id, id),
  foreign key (organization_id, session_id) references reasoning_sessions (organization_id, id),
  check (expires_at > requested_at),
  check ((status = 'pending') = (decided_at is null)),
  check ((status = 'pending') = (decided_by is null)),
  -- Nobody approves their own request.
  check (status <> 'approved' or decided_by <> requested_by)
);
create index if not exists approval_requests_recent_idx on approval_requests (organization_id, requested_at desc);
create index if not exists approval_requests_session_idx on approval_requests (organization_id, session_id);

-- A decided approval is final: it can't be changed back, edited or deleted.
create or replace function guard_approval_decision() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'approval_requests is append-only';
  end if;
  if old.status <> 'pending' then
    raise exception 'approval % is already %', old.id, old.status;
  end if;
  if (new.organization_id, new.id, new.session_id, new.scope, new.summary, new.reason, new.conditions, new.gate, new.data_version, new.requested_by, new.requested_at, new.expires_at)
     is distinct from
     (old.organization_id, old.id, old.session_id, old.scope, old.summary, old.reason, old.conditions, old.gate, old.data_version, old.requested_by, old.requested_at, old.expires_at) then
    raise exception 'only the decision of approval % may change', old.id;
  end if;
  return new;
end
$$;

drop trigger if exists approval_requests_guard on approval_requests;
create trigger approval_requests_guard
  before update or delete on approval_requests
  for each row execute function guard_approval_decision();

alter table approval_requests enable row level security;
drop policy if exists tenant_isolation on approval_requests;
create policy tenant_isolation on approval_requests
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
