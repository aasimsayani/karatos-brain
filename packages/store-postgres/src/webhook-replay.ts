import { isWebhookReplayDigest, WEBHOOK_REPLAY_MAX_PER_INTEGRATION, type WebhookReplayDigest, type WebhookReplayEntry, type WebhookReplayStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

interface ReplayRow {
  integration: string;
  digest: string;
  expires_at: Date | string;
}

/**
 * Webhook replay guards in the webhook_replays table: a keyed digest of each delivery id an integration's guard took,
 * and when it may be forgotten. Never a body, a header, a signature or the id itself.
 */
export class PostgresWebhookReplayStore implements WebhookReplayStore {
  constructor(private readonly db: SqlClient) {}

  async saveWebhookReplays(organizationId: string, integration: string, digests: readonly WebhookReplayDigest[], now: string, max = WEBHOOK_REPLAY_MAX_PER_INTEGRATION): Promise<void> {
    // One entry per digest, so no row is updated twice by one statement; the later expiry wins.
    const latest = new Map<string, number>();
    for (const d of digests) {
      const expires = Date.parse(d.expiresAt);
      if (!isWebhookReplayDigest(d.digest) || Number.isNaN(expires)) throw new RangeError("not a replay digest");
      latest.set(d.digest, Math.max(latest.get(d.digest) ?? -Infinity, expires));
    }
    if (latest.size) {
      await this.db.query(
        `insert into webhook_replays (organization_id, integration, digest, expires_at)
           select $1, $2, d->>'digest', (d->>'expiresAt')::timestamptz from jsonb_array_elements($3::jsonb) d
         on conflict (organization_id, integration, digest) do update
           set expires_at = greatest(webhook_replays.expires_at, excluded.expires_at)`,
        [organizationId, integration, JSON.stringify([...latest].map(([digest, at]) => ({ digest, expiresAt: new Date(at).toISOString() })))],
      );
    }
    await this.db.query(`delete from webhook_replays where organization_id = $1 and integration = $2 and expires_at <= $3::timestamptz`, [organizationId, integration, now]);
    // Past `max`, everything ranked below the last one kept goes: the soonest to expire, then the lower digest.
    await this.db.query(
      `delete from webhook_replays
        where organization_id = $1 and integration = $2
          and (expires_at, digest) < (select expires_at, digest from webhook_replays where organization_id = $1 and integration = $2
                                       order by expires_at desc, digest desc offset $3::integer - 1 limit 1)`,
      [organizationId, integration, max],
    );
  }

  async readWebhookReplays(organizationId: string, now: Date): Promise<WebhookReplayEntry[]> {
    const { rows } = await this.db.query<ReplayRow>(
      `select integration, digest, expires_at from webhook_replays
        where organization_id = $1 and expires_at > $2::timestamptz
        order by expires_at, integration, digest`,
      [organizationId, now.toISOString()],
    );
    return rows.map((r) => ({ integration: r.integration, digest: r.digest, expiresAt: new Date(r.expires_at).toISOString() }));
  }
}
