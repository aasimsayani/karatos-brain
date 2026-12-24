-- Money list results: every opportunity the money list showed, as it was first
-- shown, and what came of it. Once a person marks it done, KaratOS looks for the
-- outcome its source stands for (a sale, a deposit, a paid invoice, an accepted
-- quote, a booking, a listing) within MONEY_RESULT_DAYS of the mark and records
-- it here; opportunities never marked done are followed from when they were
-- first shown, as the baseline. One row per opportunity (mop_ and 16 hex
-- characters). The customer is the keyed reference the list already uses:
-- never a name, an email address or a phone number.
create table if not exists money_list_results (
  organization_id  text not null references organizations(id),
  opportunity_id   text not null check (opportunity_id ~ '^mop_[0-9a-f]{16}$'),
  item_id          text not null check (item_id ~ '^ml_[0-9a-f]{16}$'),
  source           text not null check (source ~ '^[a-z][a-z_]{1,40}$'),
  record_kind      text not null check (length(record_kind) between 1 and 40),
  record_id        text not null check (length(record_id) between 1 and 300),
  record_system    text check (record_system is null or length(record_system) between 1 and 60),
  customer_ref     text check (customer_ref is null or length(customer_ref) between 1 and 300),
  base_cents       bigint not null check (base_cents >= 0),
  value_cents      bigint not null check (value_cents >= 0),
  first_shown_at   timestamptz not null,
  last_shown_at    timestamptz not null,
  done_at          timestamptz,
  status           text not null check (status in ('open', 'converted', 'no_outcome')),
  outcome_kind     text check (outcome_kind is null or length(outcome_kind) between 1 and 40),
  outcome_ref      text check (outcome_ref is null or length(outcome_ref) between 1 and 400),
  outcome_at       timestamptz,
  outcome_cents    bigint check (outcome_cents is null or outcome_cents >= 0),
  outcome_money    text check (outcome_money is null or outcome_money in ('collected', 'booked', 'none')),
  settled_at       timestamptz,
  primary key (organization_id, opportunity_id),
  check ((status = 'converted') = (outcome_kind is not null)),
  check ((outcome_kind is null) = (outcome_ref is null) and (outcome_kind is null) = (outcome_at is null) and (outcome_kind is null) = (outcome_cents is null) and (outcome_kind is null) = (outcome_money is null)),
  check ((status = 'open') = (settled_at is null))
);

create index if not exists money_list_results_by_shown on money_list_results (organization_id, first_shown_at);
create index if not exists money_list_results_by_done on money_list_results (organization_id, done_at) where done_at is not null;
create index if not exists money_list_results_open on money_list_results (organization_id) where status = 'open';

alter table money_list_results enable row level security;
drop policy if exists tenant_isolation on money_list_results;
create policy tenant_isolation on money_list_results
  using (organization_id = current_organization_id())
  with check (organization_id = current_organization_id());
