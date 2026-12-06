-- Finished database backups, as the operator's backup job records them
-- (scripts/install.sh backup, or npm run backup:record): when each finished,
-- its size and SHA-256, the kind of place it was kept and whether it was read
-- back before it was recorded. The go-live readiness report reads the latest.
-- Never the dump itself, its path or where it was copied to: a path or URL can
-- carry credentials.
create table if not exists backup_runs (
  id               bigint generated always as identity primary key,
  organization_id  text not null references organizations(id),
  completed_at     timestamptz not null,
  size_bytes       bigint not null check (size_bytes > 0),
  sha256           text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  location         text not null check (location in ('same_machine', 'off_machine')),
  verified         boolean not null,
  recorded_at      timestamptz not null default now()
);

create index if not exists backup_runs_latest on backup_runs (organization_id, completed_at desc, id desc);

alter table backup_runs enable row level security;
drop policy if exists tenant_isolation on backup_runs;
create policy tenant_isolation on backup_runs
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
