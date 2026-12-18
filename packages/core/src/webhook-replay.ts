/**
 * Webhook replay guards that last across a restart. A vendor that signs no timestamp (or a long retry window) lets a
 * captured, correctly signed delivery be sent again; each such integration's guard takes a delivery's id (or nonce)
 * once while the vendor could still send it. The guard is checked on the request, in memory, and what it takes is
 * kept here so a restarted instance answers a replay the way it would have before the restart.
 *
 * Kept: a keyed digest of the id per integration and when it may be forgotten. Never a body, a header, a signature,
 * a secret or the id itself.
 */

/** A replay guard: true the first time `key` is seen while it is remembered, remembering it; false for a replay. */
export interface ReplayGuard {
  /** `at` is the delivery's time, in milliseconds since the epoch. Synchronous; never throws. */
  firstDelivery(key: string, at: number): boolean;
}

/** One remembered delivery: its keyed digest (64 lowercase hex characters) and when it may be forgotten. */
export interface WebhookReplayDigest {
  digest: string;
  expiresAt: string;
}

/** A remembered delivery as read back, with the integration it was taken for. */
export interface WebhookReplayEntry extends WebhookReplayDigest {
  integration: string;
}

/** At most this many digests are kept per integration; past it, the ones soonest to expire are dropped first. */
export const WEBHOOK_REPLAY_MAX_PER_INTEGRATION = 10_000;

/** A digest as kept: SHA-256 output in lowercase hex. Checked char by char. */
export function isWebhookReplayDigest(value: string): boolean {
  if (value.length !== 64) return false;
  for (const ch of value) if (!((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f"))) return false;
  return true;
}

/** Where replay guards are kept. */
export interface WebhookReplayStore {
  /**
   * Remembers digests for one integration, keeping the later expiry of one already kept. Drops the integration's
   * digests that expired by `now`, then, past `max` (default WEBHOOK_REPLAY_MAX_PER_INTEGRATION), the soonest to expire.
   */
  saveWebhookReplays(organizationId: string, integration: string, digests: readonly WebhookReplayDigest[], now: string, max?: number): Promise<void>;
  /** Every integration's digests not yet expired at `now`, the soonest to expire first. */
  readWebhookReplays(organizationId: string, now: Date): Promise<WebhookReplayEntry[]>;
}

/** Replay guards in memory, for tests and local runs. */
export class InMemoryWebhookReplayStore implements WebhookReplayStore {
  /** By organization and integration: digest to expiry, in milliseconds. */
  private readonly kept = new Map<string, Map<string, number>>();

  async saveWebhookReplays(organizationId: string, integration: string, digests: readonly WebhookReplayDigest[], now: string, max = WEBHOOK_REPLAY_MAX_PER_INTEGRATION): Promise<void> {
    for (const d of digests) if (!isWebhookReplayDigest(d.digest) || Number.isNaN(Date.parse(d.expiresAt))) throw new RangeError("not a replay digest");
    const key = JSON.stringify([organizationId, integration]);
    const m = this.kept.get(key) ?? new Map<string, number>();
    this.kept.set(key, m);
    for (const d of digests) m.set(d.digest, Math.max(m.get(d.digest) ?? -Infinity, Date.parse(d.expiresAt)));
    const at = Date.parse(now);
    for (const [digest, expires] of m) if (expires <= at) m.delete(digest);
    if (m.size > max) {
      const soonest = [...m].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).slice(0, m.size - max);
      for (const [digest] of soonest) m.delete(digest);
    }
  }

  async readWebhookReplays(organizationId: string, now: Date): Promise<WebhookReplayEntry[]> {
    const out: WebhookReplayEntry[] = [];
    for (const [key, m] of this.kept) {
      const [org, integration] = JSON.parse(key) as [string, string];
      if (org !== organizationId) continue;
      for (const [digest, expires] of m) if (expires > now.getTime()) out.push({ integration, digest, expiresAt: new Date(expires).toISOString() });
    }
    return out.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt) || a.integration.localeCompare(b.integration) || a.digest.localeCompare(b.digest));
  }
}
