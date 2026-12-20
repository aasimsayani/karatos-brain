-- The custom deal funnel: one row per custom jewelry deal (an engagement ring,
-- a bespoke piece), followed from the inquiry through the quote, the signed
-- order and its first deposit to delivery. Deals are worked out from signals
-- the instance already keeps (leads, quotes, custom orders, their stages and
-- payments) and saved here, so the first time a quote went cold is signalled
-- once and a deal outlasts the signals one refresh reads. The deal itself is
-- kept whole as JSON: keyed customer references, ids, amounts, times and event
-- ids. Never a name, an email address, a phone number or message text.
create table if not exists custom_deals (
  organization_id  text not null references organizations(id),
  id               text not null check (id ~ '^deal_[0-9a-f]{16}$'),
  stage            text not null check (stage in ('inquiry', 'quoted', 'accepted', 'deposited', 'delivered', 'declined', 'expired', 'cancelled')),
  inquiry_at       timestamptz not null,
  deal             jsonb not null,
  updated_at       timestamptz not null default now(),
  primary key (organization_id, id)
);

create index if not exists custom_deals_by_inquiry on custom_deals (organization_id, inquiry_at desc, id);

alter table custom_deals enable row level security;
drop policy if exists tenant_isolation on custom_deals;
create policy tenant_isolation on custom_deals
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
