import { byAskedAt, type ReviewAskMark, type ReviewAskStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

/** Marks written in one statement, at most. */
const BATCH = 200;

interface Row {
  organization_id: string;
  ask_id: string;
  customer_refs: string[] | string;
  actor: string;
  note: string | null;
  asked_at: string | Date;
}

const iso = (v: string | Date): string => new Date(v).toISOString();

/**
 * Who people asked for a review, in the review_asks table: one row per ask, with the customer's keyed references as
 * they stood when it was marked, who marked it and when. Keyed references and ids only; never a customer's name,
 * address or number.
 */
export class PostgresReviewAskStore implements ReviewAskStore {
  constructor(private readonly db: SqlClient) {}

  async saveAsks(organizationId: string, marks: readonly ReviewAskMark[]): Promise<void> {
    if (marks.some((m) => m.organizationId !== organizationId)) throw new Error("a review ask must belong to the organization it is saved for");
    for (let i = 0; i < marks.length; i += BATCH) {
      await this.db.query(
        `insert into review_asks (organization_id, ask_id, customer_refs, actor, note, asked_at)
           select $1, x->>'askId', x->'customerRefs', x->>'actor', x->>'note', (x->>'askedAt')::timestamptz
             from jsonb_array_elements($2::jsonb) x
         on conflict (organization_id, ask_id) do update set
           customer_refs = excluded.customer_refs,
           actor = excluded.actor,
           note = excluded.note,
           asked_at = excluded.asked_at`,
        [organizationId, JSON.stringify(marks.slice(i, i + BATCH))],
      );
    }
  }

  async listAsks(organizationId: string): Promise<ReviewAskMark[]> {
    const { rows } = await this.db.query<Row>(
      `select organization_id, ask_id, customer_refs, actor, note, asked_at
         from review_asks where organization_id = $1
        order by asked_at desc, ask_id collate "C" asc`,
      [organizationId],
    );
    return rows
      .map((r) => ({
        organizationId: r.organization_id,
        askId: r.ask_id,
        customerRefs: (typeof r.customer_refs === "string" ? (JSON.parse(r.customer_refs) as string[]) : r.customer_refs).map(String),
        actor: r.actor,
        note: r.note,
        askedAt: iso(r.asked_at),
      }))
      .sort(byAskedAt);
  }
}
