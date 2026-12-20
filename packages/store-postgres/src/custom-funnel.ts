import type { CustomDeal, CustomDealFilter, CustomDealStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

/** Deals written in one statement, at most. */
const BATCH = 200;

/**
 * The custom deal funnel's deals in the custom_deals table: each deal whole as JSON, with its stage and when it came
 * in beside it for listing. Keyed customer references, ids, amounts, times and event ids only; never a name, an
 * address, a number or message text.
 */
export class PostgresCustomDealStore implements CustomDealStore {
  constructor(private readonly db: SqlClient) {}

  async saveDeals(organizationId: string, deals: readonly CustomDeal[]): Promise<void> {
    if (deals.some((d) => d.organizationId !== organizationId)) throw new Error("a deal must belong to the organization it is saved for");
    for (let i = 0; i < deals.length; i += BATCH) {
      await this.db.query(
        `insert into custom_deals (organization_id, id, stage, inquiry_at, deal, updated_at)
           select $1, x->>'id', x->>'stage', (x->>'inquiryAt')::timestamptz, x, (x->>'updatedAt')::timestamptz
             from jsonb_array_elements($2::jsonb) x
         on conflict (organization_id, id) do update set
           stage = excluded.stage,
           inquiry_at = excluded.inquiry_at,
           deal = excluded.deal,
           updated_at = excluded.updated_at`,
        [organizationId, JSON.stringify(deals.slice(i, i + BATCH))],
      );
    }
  }

  async listDeals(organizationId: string, filter: CustomDealFilter, limit: number): Promise<CustomDeal[]> {
    const { rows } = await this.db.query<{ deal: CustomDeal | string }>(
      `select deal from custom_deals
        where organization_id = $1
          and ($2::timestamptz is null or inquiry_at >= $2::timestamptz)
        order by inquiry_at desc, id collate "C" asc
        limit $3`,
      [organizationId, filter.since ?? null, Math.max(0, Math.floor(limit))],
    );
    return rows.map((r) => parse(r.deal));
  }

  async getDeal(organizationId: string, id: string): Promise<CustomDeal | null> {
    const { rows } = await this.db.query<{ deal: CustomDeal | string }>("select deal from custom_deals where organization_id = $1 and id = $2", [organizationId, id]);
    return rows[0] ? parse(rows[0].deal) : null;
  }
}

/** pg and PGlite hand jsonb back parsed; a driver that hands back text is read too. */
const parse = (deal: CustomDeal | string): CustomDeal => (typeof deal === "string" ? (JSON.parse(deal) as CustomDeal) : deal);
