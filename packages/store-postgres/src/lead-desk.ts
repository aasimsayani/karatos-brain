import type { Lead, LeadFilter, LeadStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

/** Leads written in one statement, at most. */
const BATCH = 200;

/**
 * The lead desk's leads in the leads table: each lead whole as JSON, with its status, kind, customer reference
 * and first-seen time beside it for filtering. Keyed customer references and event ids only; never a name, an
 * address, a number or message text.
 */
export class PostgresLeadStore implements LeadStore {
  constructor(private readonly db: SqlClient) {}

  async saveLeads(organizationId: string, leads: readonly Lead[]): Promise<void> {
    if (leads.some((l) => l.organizationId !== organizationId)) throw new Error("a lead must belong to the organization it is saved for");
    for (let i = 0; i < leads.length; i += BATCH) {
      await this.db.query(
        `insert into leads (organization_id, id, status, kind, customer_ref, first_seen_at, lead, updated_at)
           select $1, x->>'id', x->>'status', x->>'kind', x->>'customerRef', (x->>'firstSeenAt')::timestamptz, x, (x->>'updatedAt')::timestamptz
             from jsonb_array_elements($2::jsonb) x
         on conflict (organization_id, id) do update set
           status = excluded.status,
           kind = excluded.kind,
           customer_ref = excluded.customer_ref,
           first_seen_at = excluded.first_seen_at,
           lead = excluded.lead,
           updated_at = excluded.updated_at`,
        [organizationId, JSON.stringify(leads.slice(i, i + BATCH))],
      );
    }
  }

  async listLeads(organizationId: string, filter: LeadFilter, limit: number): Promise<Lead[]> {
    const { rows } = await this.db.query<{ lead: Lead | string }>(
      `select lead from leads
        where organization_id = $1
          and ($2::jsonb is null or status in (select jsonb_array_elements_text($2::jsonb)))
          and ($3::timestamptz is null or first_seen_at >= $3::timestamptz)
        order by first_seen_at desc, id collate "C" asc
        limit $4`,
      [organizationId, filter.status ? JSON.stringify(filter.status) : null, filter.since ?? null, Math.max(0, Math.floor(limit))],
    );
    return rows.map((r) => parse(r.lead));
  }

  async getLead(organizationId: string, id: string): Promise<Lead | null> {
    const { rows } = await this.db.query<{ lead: Lead | string }>("select lead from leads where organization_id = $1 and id = $2", [organizationId, id]);
    return rows[0] ? parse(rows[0].lead) : null;
  }
}

/** pg and PGlite hand jsonb back parsed; a driver that hands back text is read too. */
const parse = (lead: Lead | string): Lead => (typeof lead === "string" ? (JSON.parse(lead) as Lead) : lead);
