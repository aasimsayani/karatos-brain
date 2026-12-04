-- Sync verification outcomes: when each verification ran, the store days it
-- covered and how each system came out (match, mismatch or unavailable). The
-- go-live readiness report reads the latest one, so it never has to run a
-- verification itself. No record id, amount or metric is kept.
create table if not exists verify_runs (
  id               bigint generated always as identity primary key,
  organization_id  text not null references organizations(id),
  generated_at     timestamptz not null,
  start_day        date not null,
  end_day          date not null,
  time_zone        text not null,
  matched          integer not null check (matched >= 0),
  mismatched       integer not null check (mismatched >= 0),
  unavailable      integer not null check (unavailable >= 0),
  -- [{ "system": "shopify", "status": "match" }, ...]
  systems          jsonb not null
);

create index if not exists verify_runs_latest on verify_runs (organization_id, generated_at desc, id desc);

alter table verify_runs enable row level security;
drop policy if exists tenant_isolation on verify_runs;
create policy tenant_isolation on verify_runs
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
