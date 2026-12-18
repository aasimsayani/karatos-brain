import { createHmac } from "node:crypto";
import { WEBHOOK_REPLAY_MAX_PER_INTEGRATION, type ReplayGuard, type WebhookReplayStore } from "@karatos/core";

/**
 * Webhook replay guards that last across a restart (see docs/webhooks.md#replays). Each guard is checked on the
 * request, in memory, so the route never waits on the database to answer a delivery. What a guard takes is written
 * after the answer, one write at a time per integration, and read back once, before the first delivery after a
 * restart is checked, so a replay is answered the way it would have been before the restart.
 *
 * Only a keyed digest of each id is kept, never the id: HMAC-SHA256 under a key derived from the instance's own key,
 * over the integration and the id. A read or write that fails is logged by its error class and the guard goes on
 * in memory: a fresh delivery is answered exactly as it would be without the store.
 */

export interface WebhookReplayOptions {
  store: WebhookReplayStore;
  organizationId: string;
  /** The secret the digest key is derived from: the instance's own key. Changing it forgets what was kept. */
  secret: string;
  now?: () => Date;
  /** Receives each log line's fields: an integration, an outcome and an error class. Defaults to console.log as JSON. */
  log?: (fields: Record<string, unknown>) => void;
  /** Digests kept per integration, in memory and in the store. Default WEBHOOK_REPLAY_MAX_PER_INTEGRATION. */
  maxPerIntegration?: number;
  /** After a failed read, how long before the next delivery tries again. Default a minute. */
  retryReadMs?: number;
}

/** What makes guards for the webhook route's integrations. */
export interface WebhookReplayGuards {
  /** A guard for one integration that remembers each id for `windowMs` from when it was first taken. */
  guard(integration: string, windowMs: number): ReplayGuard;
}

const DIGEST_LABEL = "karatos webhook replay guard v1";
const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

export function createWebhookReplay(options: WebhookReplayOptions) {
  if (!options.secret) throw new Error("a webhook replay guard needs the instance's key");
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((fields) => console.log(JSON.stringify({ msg: "webhook_replay", ...fields })));
  const max = options.maxPerIntegration ?? WEBHOOK_REPLAY_MAX_PER_INTEGRATION;
  const retryReadMs = options.retryReadMs ?? 60_000;
  const key = createHmac("sha256", options.secret).update(DIGEST_LABEL).digest();
  /** By integration: digest to expiry, in milliseconds. */
  const memory = new Map<string, Map<string, number>>();
  /** By integration: digests taken and not yet written. */
  const pending = new Map<string, Map<string, number>>();
  const writing = new Map<string, Promise<void>>();
  let loaded = false;
  let loading: Promise<void> | null = null;
  let failedAt: number | null = null;

  const digestOf = (integration: string, id: string) => createHmac("sha256", key).update(integration).update("\n").update(id).digest("hex");

  function kept(integration: string): Map<string, number> {
    let m = memory.get(integration);
    if (!m) {
      m = new Map();
      memory.set(integration, m);
    }
    return m;
  }

  /** Keeps a digest in memory, dropping expired ones first and then, when full, the oldest taken. */
  function remember(integration: string, digest: string, expires: number, at: number): void {
    const m = kept(integration);
    for (const [d, e] of m) if (e <= at) m.delete(d);
    for (const oldest of m.keys()) {
      if (m.size < max || m.has(digest)) break;
      m.delete(oldest);
    }
    m.set(digest, Math.max(m.get(digest) ?? -Infinity, expires));
  }

  /** Writes what is gathered for `integration` once the caller has finished, one write at a time. */
  function flush(integration: string): void {
    if (writing.has(integration)) return;
    const run = (async () => {
      await Promise.resolve();
      for (let p = pending.get(integration); p; p = pending.get(integration)) {
        pending.delete(integration);
        try {
          const digests = [...p].map(([digest, expires]) => ({ digest, expiresAt: new Date(expires).toISOString() }));
          await options.store.saveWebhookReplays(options.organizationId, integration, digests, now().toISOString(), max);
        } catch (error) {
          log({ integration, outcome: "replay_write_failed", error: errorName(error) });
        }
      }
      writing.delete(integration);
    })();
    writing.set(integration, run);
  }

  return {
    guard(integration: string, windowMs: number): ReplayGuard {
      return {
        firstDelivery(id: string, at: number): boolean {
          const digest = digestOf(integration, id);
          const expires = kept(integration).get(digest);
          if (expires !== undefined && expires > at) return false;
          remember(integration, digest, at + windowMs, at);
          const p = pending.get(integration) ?? new Map<string, number>();
          p.set(digest, at + windowMs);
          pending.set(integration, p);
          flush(integration);
          return true;
        },
      };
    },
    /**
     * Reads back what the guards kept before a restart, once; until it has been read, each call tries again, no more
     * often than once every retryReadMs. Never rejects: a failed read is logged and the guards go on in memory.
     */
    ready(): Promise<void> {
      if (loaded) return Promise.resolve();
      if (loading) return loading;
      const at = now();
      if (failedAt !== null && at.getTime() - failedAt < retryReadMs) return Promise.resolve();
      loading = options.store
        .readWebhookReplays(options.organizationId, at)
        .then((entries) => {
          for (const e of entries) remember(e.integration, e.digest, Date.parse(e.expiresAt), at.getTime());
          loaded = true;
        })
        .catch((error: unknown) => {
          failedAt = at.getTime();
          log({ outcome: "replay_read_failed", error: errorName(error) });
        })
        .finally(() => {
          loading = null;
        });
      return loading;
    },
    /** Resolves once every gathered write has been made (or has failed). */
    async settled(): Promise<void> {
      while (writing.size) await Promise.all(writing.values());
    },
  };
}

export type WebhookReplay = ReturnType<typeof createWebhookReplay>;
