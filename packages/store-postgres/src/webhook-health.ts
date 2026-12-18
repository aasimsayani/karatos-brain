import { WEBHOOK_HEALTH_KEEP_HOURS, WEBHOOK_HEALTH_MAX_EARLY_SYNCS, webhookHealthHour, type WebhookHealthRecord, type WebhookHealthStore, type WebhookHealthUpdate, type WebhookRejectReason } from "@karatos/core";
import type { SqlClient } from "./client.js";

type Time = Date | string;

interface HealthRow {
  integration: string;
  receiving_since: Time | null;
  last_accepted_at: Time | null;
  last_rejected_at: Time | null;
  last_rejected_reason: WebhookRejectReason | null;
  rate_window_start: Time | null;
  rate_count: number;
  early_syncs: string | string[];
  accepted: string | number;
  rejected: string | number;
  pings: string | number;
  synced: string | number;
  replays: string | number;
}

const HOUR_MS = 3_600_000;
const iso = (value: Time) => new Date(value).toISOString();
const isoOrNull = (value: Time | null) => (value === null ? null : iso(value));
/** A list as a JSON parameter, which pg and PGlite both pass the same way. */
const json = (value: unknown) => JSON.stringify(value);

/**
 * Webhook delivery health in the webhook_health and webhook_health_hours tables: times, counts, a reason category,
 * the rate window and early-sync start times. Never anything a delivery carried.
 */
export class PostgresWebhookHealthStore implements WebhookHealthStore {
  constructor(private readonly db: SqlClient) {}

  async markWebhooksReceiving(organizationId: string, integrations: readonly string[], at: string): Promise<void> {
    if (!integrations.length) return;
    await this.db.query(
      `insert into webhook_health (organization_id, integration, receiving_since)
         select $1, x, $3::timestamptz from jsonb_array_elements_text($2::jsonb) x
       on conflict (organization_id, integration) do update
         set receiving_since = least(webhook_health.receiving_since, excluded.receiving_since)`,
      [organizationId, json([...new Set(integrations)]), at],
    );
  }

  async saveWebhookHealth(u: WebhookHealthUpdate): Promise<void> {
    const early = u.earlySyncs === undefined ? null : json(u.earlySyncs.slice(-WEBHOOK_HEALTH_MAX_EARLY_SYNCS).map(iso));
    await this.db.query(
      `insert into webhook_health (organization_id, integration, last_accepted_at, last_rejected_at, last_rejected_reason, rate_window_start, rate_count, early_syncs, updated_at)
         values ($1, $2, $3::timestamptz, $4::timestamptz, $5, $6::timestamptz, coalesce($7::integer, 0),
                 coalesce((select array_agg(t::timestamptz) from jsonb_array_elements_text($8::jsonb) t), '{}'), $9::timestamptz)
       on conflict (organization_id, integration) do update set
         last_accepted_at = greatest(webhook_health.last_accepted_at, excluded.last_accepted_at),
         last_rejected_reason = case when excluded.last_rejected_at is not null and (webhook_health.last_rejected_at is null or excluded.last_rejected_at >= webhook_health.last_rejected_at)
                                     then excluded.last_rejected_reason else webhook_health.last_rejected_reason end,
         last_rejected_at = greatest(webhook_health.last_rejected_at, excluded.last_rejected_at),
         rate_window_start = case when $6::timestamptz is null then webhook_health.rate_window_start else excluded.rate_window_start end,
         rate_count = case when $6::timestamptz is null then webhook_health.rate_count else excluded.rate_count end,
         early_syncs = case when $8::jsonb is null then webhook_health.early_syncs else excluded.early_syncs end,
         updated_at = excluded.updated_at`,
      [
        u.organizationId,
        u.integration,
        u.lastAcceptedAt ?? null,
        u.lastRejected?.at ?? null,
        u.lastRejected?.reason ?? null,
        u.rateWindow?.start ?? null,
        u.rateWindow?.count ?? null,
        early,
        u.at,
      ],
    );
    // One entry per hour, so no row is updated twice by one statement.
    const hours = new Map<string, { accepted: number; rejected: number; pings: number; earlySyncs: number; replays: number }>();
    for (const h of u.hours ?? []) {
      const hour = webhookHealthHour(h.hour);
      const c = hours.get(hour) ?? { accepted: 0, rejected: 0, pings: 0, earlySyncs: 0, replays: 0 };
      hours.set(hour, { accepted: c.accepted + h.accepted, rejected: c.rejected + h.rejected, pings: c.pings + h.pings, earlySyncs: c.earlySyncs + h.earlySyncs, replays: c.replays + h.replays });
    }
    if (hours.size) {
      await this.db.query(
        `insert into webhook_health_hours (organization_id, integration, hour, accepted, rejected, pings, early_syncs, replays)
           select $1, $2, (h->>'hour')::timestamptz, (h->>'accepted')::integer, (h->>'rejected')::integer, (h->>'pings')::integer, (h->>'earlySyncs')::integer, (h->>'replays')::integer
             from jsonb_array_elements($3::jsonb) h
         on conflict (organization_id, integration, hour) do update set
           accepted = webhook_health_hours.accepted + excluded.accepted,
           rejected = webhook_health_hours.rejected + excluded.rejected,
           pings = webhook_health_hours.pings + excluded.pings,
           early_syncs = webhook_health_hours.early_syncs + excluded.early_syncs,
           replays = webhook_health_hours.replays + excluded.replays`,
        [u.organizationId, u.integration, json([...hours].map(([hour, c]) => ({ hour, ...c })))],
      );
    }
    await this.db.query(`delete from webhook_health_hours where organization_id = $1 and integration = $2 and hour < $3::timestamptz`, [
      u.organizationId,
      u.integration,
      new Date(Date.parse(u.at) - WEBHOOK_HEALTH_KEEP_HOURS * HOUR_MS).toISOString(),
    ]);
  }

  async readWebhookHealth(organizationId: string, now: Date): Promise<WebhookHealthRecord[]> {
    const from = new Date(Date.parse(webhookHealthHour(now)) - 23 * HOUR_MS).toISOString();
    const { rows } = await this.db.query<HealthRow>(
      `select w.integration, w.receiving_since, w.last_accepted_at, w.last_rejected_at, w.last_rejected_reason, w.rate_window_start, w.rate_count,
              array_to_json(w.early_syncs)::text as early_syncs,
              coalesce(sum(h.accepted), 0) as accepted, coalesce(sum(h.rejected), 0) as rejected,
              coalesce(sum(h.pings), 0) as pings, coalesce(sum(h.early_syncs), 0) as synced, coalesce(sum(h.replays), 0) as replays
         from webhook_health w
         left join webhook_health_hours h
           on h.organization_id = w.organization_id and h.integration = w.integration and h.hour >= $2::timestamptz and h.hour <= $3::timestamptz
        where w.organization_id = $1
        group by w.organization_id, w.integration
        order by w.integration`,
      [organizationId, from, now.toISOString()],
    );
    return rows.map((r) => {
      const early = (typeof r.early_syncs === "string" ? JSON.parse(r.early_syncs) : r.early_syncs) as string[];
      return {
        integration: r.integration,
        receivingSince: isoOrNull(r.receiving_since),
        lastAcceptedAt: isoOrNull(r.last_accepted_at),
        lastRejectedAt: isoOrNull(r.last_rejected_at),
        lastRejectedReason: r.last_rejected_reason,
        last24h: { accepted: Number(r.accepted), rejected: Number(r.rejected), pings: Number(r.pings), earlySyncs: Number(r.synced), replays: Number(r.replays) },
        rateWindow: r.rate_window_start === null ? null : { start: iso(r.rate_window_start), count: Number(r.rate_count) },
        earlySyncs: early.map(iso).sort(),
      };
    });
  }
}
