-- The money list: what a person did with each opportunity on it, marked done
-- or snoozed until a time. The list itself is worked out from what the
-- instance already keeps each time it is read; only these marks are saved, so
-- they last across restarts. One row per opportunity (mop_ and 16 hex
-- characters), with the list entry it was marked through, who marked it and an
-- optional note. Never a name, an email address, a phone number or an amount.
create table if not exists money_list_actions (
  organization_id  text not null references organizations(id),
  opportunity_id   text not null check (opportunity_id ~ '^mop_[0-9a-f]{16}$'),
  item_id          text not null check (item_id ~ '^ml_[0-9a-f]{16}$'),
  state            text not null check (state in ('done', 'snoozed')),
  until            timestamptz,
  actor            text not null check (length(actor) between 1 and 100),
  note             text check (note is null or length(note) <= 500),
  recorded_at      timestamptz not null,
  primary key (organization_id, opportunity_id),
  check ((state = 'snoozed') = (until is not null))
);

create index if not exists money_list_actions_by_recorded on money_list_actions (organization_id, recorded_at desc);

alter table money_list_actions enable row level security;
drop policy if exists tenant_isolation on money_list_actions;
create policy tenant_isolation on money_list_actions
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
