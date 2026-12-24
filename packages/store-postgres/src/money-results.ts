import { byFirstShown, type MoneyResultRecord, type MoneyResultShown, type MoneyResultStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

/** Records written in one statement, at most. */
const BATCH = 200;

interface Row {
  organization_id: string;
  opportunity_id: string;
  item_id: string;
  source: string;
  record_kind: string;
  record_id: string;
  record_system: string | null;
  customer_ref: string | null;
  base_cents: string | number;
  value_cents: string | number;
  first_shown_at: string | Date;
  last_shown_at: string | Date;
  done_at: string | Date | null;
  status: MoneyResultRecord["status"];
  outcome_kind: string | null;
  outcome_ref: string | null;
  outcome_at: string | Date | null;
  outcome_cents: string | number | null;
  outcome_money: NonNullable<MoneyResultRecord["outcome"]>["money"] | null;
  settled_at: string | Date | null;
}

const iso = (v: string | Date): string => new Date(v).toISOString();
const isoOrNull = (v: string | Date | null): string | null => (v === null ? null : iso(v));

function fromRow(r: Row): MoneyResultRecord {
  return {
    organizationId: r.organization_id,
    opportunityId: r.opportunity_id,
    itemId: r.item_id,
    source: r.source,
    recordKind: r.record_kind,
    recordId: r.record_id,
    recordSystem: r.record_system,
    customerRef: r.customer_ref,
    baseCents: Number(r.base_cents),
    valueCents: Number(r.value_cents),
    firstShownAt: iso(r.first_shown_at),
    lastShownAt: iso(r.last_shown_at),
    doneAt: isoOrNull(r.done_at),
    status: r.status,
    outcome:
      r.outcome_kind === null || r.outcome_ref === null || r.outcome_at === null || r.outcome_cents === null || r.outcome_money === null
        ? null
        : { kind: r.outcome_kind, ref: r.outcome_ref, at: iso(r.outcome_at), cents: Number(r.outcome_cents), money: r.outcome_money },
    settledAt: isoOrNull(r.settled_at),
  };
}

const COLUMNS = `organization_id, opportunity_id, item_id, source, record_kind, record_id, record_system, customer_ref, base_cents, value_cents,
  first_shown_at, last_shown_at, done_at, status, outcome_kind, outcome_ref, outcome_at, outcome_cents, outcome_money, settled_at`;

/** Each record as one JSON row the insert reads. */
const values = `select $1, x->>'opportunityId', x->>'itemId', x->>'source', x->>'recordKind', x->>'recordId', x->>'recordSystem', x->>'customerRef',
    (x->>'baseCents')::bigint, (x->>'valueCents')::bigint, (x->>'firstShownAt')::timestamptz, (x->>'lastShownAt')::timestamptz,
    (x->>'doneAt')::timestamptz, coalesce(x->>'status', 'open'), x->'outcome'->>'kind', x->'outcome'->>'ref', (x->'outcome'->>'at')::timestamptz,
    (x->'outcome'->>'cents')::bigint, x->'outcome'->>'money', (x->>'settledAt')::timestamptz
  from jsonb_array_elements($2::jsonb) x`;

/**
 * Money list results in the money_list_results table: one row per opportunity the list showed, what it was worth when
 * first shown, when it was marked done and the outcome credited to it. Keyed references and ids only; never a
 * customer's name, address or number.
 */
export class PostgresMoneyResultStore implements MoneyResultStore {
  constructor(private readonly db: SqlClient) {}

  private check(organizationId: string, records: readonly { organizationId: string }[]) {
    if (records.some((r) => r.organizationId !== organizationId)) throw new Error("a money list result must belong to the organization it is saved for");
  }

  async recordShown(organizationId: string, shown: readonly MoneyResultShown[]): Promise<void> {
    this.check(organizationId, shown);
    for (let i = 0; i < shown.length; i += BATCH) {
      await this.db.query(
        `insert into money_list_results (${COLUMNS}) ${values}
         on conflict (organization_id, opportunity_id) do update set
           item_id = excluded.item_id,
           last_shown_at = greatest(money_list_results.last_shown_at, excluded.last_shown_at),
           base_cents = case when money_list_results.status = 'open' and money_list_results.done_at is null then excluded.base_cents else money_list_results.base_cents end,
           value_cents = case when money_list_results.status = 'open' and money_list_results.done_at is null then excluded.value_cents else money_list_results.value_cents end`,
        [organizationId, JSON.stringify(shown.slice(i, i + BATCH))],
      );
    }
  }

  async saveResults(organizationId: string, records: readonly MoneyResultRecord[]): Promise<void> {
    this.check(organizationId, records);
    for (let i = 0; i < records.length; i += BATCH) {
      await this.db.query(
        `insert into money_list_results (${COLUMNS}) ${values}
         on conflict (organization_id, opportunity_id) do update set
           item_id = excluded.item_id, source = excluded.source, record_kind = excluded.record_kind, record_id = excluded.record_id,
           record_system = excluded.record_system, customer_ref = excluded.customer_ref, base_cents = excluded.base_cents,
           value_cents = excluded.value_cents, first_shown_at = excluded.first_shown_at, last_shown_at = excluded.last_shown_at,
           done_at = excluded.done_at, status = excluded.status, outcome_kind = excluded.outcome_kind, outcome_ref = excluded.outcome_ref,
           outcome_at = excluded.outcome_at, outcome_cents = excluded.outcome_cents, outcome_money = excluded.outcome_money,
           settled_at = excluded.settled_at`,
        [organizationId, JSON.stringify(records.slice(i, i + BATCH))],
      );
    }
  }

  async listResults(organizationId: string, since: string): Promise<MoneyResultRecord[]> {
    const { rows } = await this.db.query<Row>(
      `select ${COLUMNS} from money_list_results
        where organization_id = $1 and (status = 'open' or first_shown_at >= $2::timestamptz or done_at >= $2::timestamptz)
        order by first_shown_at asc, opportunity_id collate "C" asc`,
      [organizationId, since],
    );
    return rows.map(fromRow).sort(byFirstShown);
  }
}
