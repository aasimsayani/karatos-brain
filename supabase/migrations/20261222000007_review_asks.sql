-- The review desk: who a person asked for a review, so that customer drops off
-- the ask list. The desk itself is worked out from what the instance already
-- keeps each time it is read; only these marks are saved, so they last across
-- restarts. One row per ask (rask_ and 16 hex characters), with the customer's
-- keyed references as they stood when it was marked (such as
-- shopify:customer:1001: never a name, an email address or a phone number),
-- who marked it, an optional note and when. KaratOS sends no ask itself.
create table if not exists review_asks (
  organization_id  text not null references organizations(id),
  ask_id           text not null check (ask_id ~ '^rask_[0-9a-f]{16}$'),
  customer_refs    jsonb not null check (jsonb_typeof(customer_refs) = 'array' and jsonb_array_length(customer_refs) between 1 and 20),
  actor            text not null check (length(actor) between 1 and 100),
  note             text check (note is null or length(note) <= 500),
  asked_at         timestamptz not null,
  primary key (organization_id, ask_id)
);

create index if not exists review_asks_by_asked on review_asks (organization_id, asked_at desc);

alter table review_asks enable row level security;
drop policy if exists tenant_isolation on review_asks;
create policy tenant_isolation on review_asks
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
