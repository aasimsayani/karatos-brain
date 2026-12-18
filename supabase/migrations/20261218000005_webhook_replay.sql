-- Webhook replay guards that last across a restart. Some vendors sign no
-- timestamp, or retry for days, so a captured delivery that is correctly
-- signed can be sent again. The webhook route takes each delivery id (or
-- nonce) once while the vendor could still send it; this table keeps what it
-- took, so a restarted instance answers a replay the way it did before.
--
-- Kept: a keyed digest of the id (HMAC-SHA256, lowercase hex) per
-- integration, and when it may be forgotten, which is the vendor's own
-- window. Never a body, a header, a signature, a secret or the id itself.
-- The instance drops expired rows, and past 10,000 per integration the ones
-- soonest to expire, as it writes.
create table if not exists webhook_replays (
  organization_id  text not null references organizations(id),
  integration      text not null check (integration ~ '^[a-z0-9_]{1,40}$'),
  digest           text not null check (digest ~ '^[0-9a-f]{64}$'),
  expires_at       timestamptz not null,
  primary key (organization_id, integration, digest)
);

create index if not exists webhook_replays_expiry on webhook_replays (organization_id, integration, expires_at);

alter table webhook_replays enable row level security;
drop policy if exists tenant_isolation on webhook_replays;
create policy tenant_isolation on webhook_replays
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());

-- Delivery health counts replays: verified deliveries a replay guard had
-- already taken, also counted as accepted.
alter table webhook_health_hours add column if not exists replays integer not null default 0 check (replays >= 0);
