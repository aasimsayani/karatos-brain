-- Saved dashboards: a named list of views, each a declarative view spec
-- (measures from a fixed catalog, a dimension, filters, a period, a grain and
-- a chart), with the last results worked out for them. Results are refreshed
-- after each sync round that brings new events. The specs are data, never SQL
-- or code, and working one out only reads events. See docs/dashboards.md.
create table if not exists dashboards (
  organization_id    text not null references organizations(id),
  id                 text not null,
  name               text not null check (length(name) between 1 and 120),
  views              jsonb not null check (jsonb_typeof(views) = 'array' and jsonb_array_length(views) between 1 and 12),
  created_at         timestamptz not null,
  updated_at         timestamptz not null,
  version            integer not null check (version >= 1),
  refreshed_at       timestamptz,
  refreshed_version  integer,
  results            jsonb not null default '[]' check (jsonb_typeof(results) = 'array'),
  primary key (organization_id, id),
  check ((refreshed_at is null) = (refreshed_version is null)),
  check (refreshed_version is null or refreshed_version <= version)
);
create index if not exists dashboards_recent_idx on dashboards (organization_id, updated_at desc);

alter table dashboards enable row level security;
drop policy if exists tenant_isolation on dashboards;
create policy tenant_isolation on dashboards
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
