import { byRecordedAt, type MoneyListAction, type MoneyListStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

/** Actions written in one statement, at most. */
const BATCH = 200;

interface Row {
  organization_id: string;
  opportunity_id: string;
  item_id: string;
  state: MoneyListAction["state"];
  until: string | Date | null;
  actor: string;
  note: string | null;
  recorded_at: string | Date;
}

const iso = (v: string | Date): string => new Date(v).toISOString();

/**
 * What people did with the money list, in the money_list_actions table: one row per opportunity, done or snoozed
 * until a time, with who marked it. Opportunity and entry ids only; never a customer's name, address or number.
 */
export class PostgresMoneyListStore implements MoneyListStore {
  constructor(private readonly db: SqlClient) {}

  async saveActions(organizationId: string, actions: readonly MoneyListAction[]): Promise<void> {
    if (actions.some((a) => a.organizationId !== organizationId)) throw new Error("a money list action must belong to the organization it is saved for");
    for (let i = 0; i < actions.length; i += BATCH) {
      await this.db.query(
        `insert into money_list_actions (organization_id, opportunity_id, item_id, state, until, actor, note, recorded_at)
           select $1, x->>'opportunityId', x->>'itemId', x->>'state', (x->>'until')::timestamptz, x->>'actor', x->>'note', (x->>'recordedAt')::timestamptz
             from jsonb_array_elements($2::jsonb) x
         on conflict (organization_id, opportunity_id) do update set
           item_id = excluded.item_id,
           state = excluded.state,
           until = excluded.until,
           actor = excluded.actor,
           note = excluded.note,
           recorded_at = excluded.recorded_at`,
        [organizationId, JSON.stringify(actions.slice(i, i + BATCH))],
      );
    }
  }

  async listActions(organizationId: string): Promise<MoneyListAction[]> {
    const { rows } = await this.db.query<Row>(
      `select organization_id, opportunity_id, item_id, state, until, actor, note, recorded_at
         from money_list_actions where organization_id = $1
        order by recorded_at desc, opportunity_id collate "C" asc`,
      [organizationId],
    );
    return rows
      .map((r) => ({
        organizationId: r.organization_id,
        opportunityId: r.opportunity_id,
        itemId: r.item_id,
        state: r.state,
        until: r.until === null ? null : iso(r.until),
        actor: r.actor,
        note: r.note,
        recordedAt: iso(r.recorded_at),
      }))
      .sort(byRecordedAt);
  }
}
