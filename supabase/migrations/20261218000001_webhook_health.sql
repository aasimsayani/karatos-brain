-- Webhook delivery health: one row per integration whose deliveries the
-- webhook route takes, saying when the route started taking them, when a
-- delivery was last accepted, when one was last turned away and the category
-- why (unauthorized, too_large, rate_limited or processing_failed), with
-- counts by the hour in webhook_health_hours. The readiness report and
-- support status read it, so a store and support can see whether a vendor's
-- deliveries are arriving. Times, counts and categories only: never a body,
-- a header, a signature, a secret or a delivery id.
--
-- The same row keeps the route's per-minute rate window and the start times
-- of recent early syncs that pings asked for, so the rate limit and the
-- hourly early-sync cap last across a restart.
create table if not exists webhook_health (
  organization_id       text not null references organizations(id),
  integration           text not null check (integration ~ '^[a-z0-9_]{1,40}$'),
  receiving_since       timestamptz,
  last_accepted_at      timestamptz,
  last_rejected_at      timestamptz,
  last_rejected_reason  text check (last_rejected_reason in ('unauthorized', 'too_large', 'rate_limited', 'processing_failed')),
  rate_window_start     timestamptz,
  rate_count            integer not null default 0 check (rate_count >= 0),
  early_syncs           timestamptz[] not null default '{}',
  updated_at            timestamptz not null default now(),
  primary key (organization_id, integration)
);

-- Counts by the hour (its start, UTC). The instance drops hours older than two days as it writes.
create table if not exists webhook_health_hours (
  organization_id  text not null,
  integration      text not null,
  hour             timestamptz not null,
  accepted         integer not null default 0 check (accepted >= 0),
  rejected         integer not null default 0 check (rejected >= 0),
  pings            integer not null default 0 check (pings >= 0),
  early_syncs      integer not null default 0 check (early_syncs >= 0),
  primary key (organization_id, integration, hour),
  foreign key (organization_id, integration) references webhook_health (organization_id, integration) on delete cascade
);

alter table webhook_health enable row level security;
drop policy if exists tenant_isolation on webhook_health;
create policy tenant_isolation on webhook_health
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

alter table webhook_health_hours enable row level security;
drop policy if exists tenant_isolation on webhook_health_hours;
create policy tenant_isolation on webhook_health_hours
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
