-- The lead desk: one row per lead, a conversation a customer started through a
-- website form, a message (Messenger, Instagram, WhatsApp, email, text), a
-- missed call or a booking. Leads are worked out from signals the instance
-- already keeps and saved here, so a lead a person closed stays closed and the
-- first time a lead went past due is signalled once. The lead itself is kept
-- whole as JSON: keyed customer references, systems, kinds, times, counts and
-- event ids. Never a name, an email address, a phone number or message text.
create table if not exists leads (
  organization_id  text not null references organizations(id),
  id               text not null check (id ~ '^lead_[0-9a-f]{16}$'),
  status           text not null check (status in ('waiting', 'replied', 'gone_quiet', 'won', 'closed')),
  kind             text not null check (kind in ('custom_design', 'repair', 'appraisal', 'purchase_question', 'other')),
  customer_ref     text not null,
  first_seen_at    timestamptz not null,
  lead             jsonb not null,
  updated_at       timestamptz not null default now(),
  primary key (organization_id, id)
);

create index if not exists leads_by_first_seen on leads (organization_id, first_seen_at desc, id);
create index if not exists leads_by_status on leads (organization_id, status, first_seen_at desc);

alter table leads enable row level security;
drop policy if exists tenant_isolation on leads;
create policy tenant_isolation on leads
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
