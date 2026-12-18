import type { WebhookHealthCounts, WebhookHealthRecord, WebhookHealthStore, WebhookRateWindow, WebhookRejectReason } from "@karatos/core";
import { webhookHealthHour, WEBHOOK_HEALTH_MAX_EARLY_SYNCS } from "@karatos/core";

/**
 * Webhook delivery health, as the route and the ping scheduler record it: for each integration, when a delivery was
 * last accepted, when one was last turned away and the category why, counts by the hour, the route's rate window and
 * recent early-sync start times. See docs/webhooks.md#delivery-health.
 *
 * Recording never waits and never throws: what each call adds is gathered in memory and written after the answer
 * is sent, one write at a time per integration, so a burst of deliveries becomes a few writes. A write that fails is
 * logged by its error class and dropped; the HTTP answer never depends on it. Times, counts and categories only: never
 * a body, a header, a signature, a secret or a delivery id.
 */

/**
 * How the route answered one delivery, as delivery health counts it. A ping is a verified delivery, so it is accepted
 * too; so is a replay (a verified delivery a replay guard had already taken), which is also counted as a replay.
 */
export type WebhookHealthOutcome = "accepted" | "ping" | "replay" | "ping_replay" | WebhookRejectReason;

export interface WebhookHealthOptions {
  store: WebhookHealthStore;
  organizationId: string;
  now?: () => Date;
  /** Receives each log line's fields: the integration, an outcome and an error class. Defaults to console.log as JSON. */
  log?: (fields: Record<string, unknown>) => void;
}

interface Pending {
  at: number;
  hours: Map<string, WebhookHealthCounts>;
  lastAcceptedAt?: number;
  lastRejected?: { at: number; reason: WebhookRejectReason };
  rateWindow?: WebhookRateWindow;
  earlySyncs?: string[];
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

export function createWebhookHealth(options: WebhookHealthOptions) {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((fields) => console.log(JSON.stringify({ msg: "webhook_health", ...fields })));
  const pending = new Map<string, Pending>();
  const writing = new Map<string, Promise<void>>();
  let loaded: Promise<WebhookHealthRecord[]> | null = null;

  function entry(id: string, at: number): Pending {
    let p = pending.get(id);
    if (!p) {
      p = { at, hours: new Map() };
      pending.set(id, p);
    }
    p.at = Math.max(p.at, at);
    return p;
  }

  function count(p: Pending, at: number, key: keyof WebhookHealthCounts): void {
    const hour = webhookHealthHour(new Date(at));
    const c = p.hours.get(hour) ?? { accepted: 0, rejected: 0, pings: 0, earlySyncs: 0, replays: 0 };
    c[key]++;
    p.hours.set(hour, c);
  }

  /** Writes what is gathered for `id` once the caller has finished, then whatever gathers meanwhile, one write at a time. */
  function flush(id: string): void {
    if (writing.has(id)) return;
    const run = (async () => {
      await Promise.resolve();
      for (let p = pending.get(id); p; p = pending.get(id)) {
        pending.delete(id);
        try {
          await options.store.saveWebhookHealth({
            organizationId: options.organizationId,
            integration: id,
            at: new Date(p.at).toISOString(),
            hours: [...p.hours].map(([hour, c]) => ({ hour, ...c })),
            ...(p.lastAcceptedAt !== undefined ? { lastAcceptedAt: new Date(p.lastAcceptedAt).toISOString() } : {}),
            ...(p.lastRejected !== undefined ? { lastRejected: { at: new Date(p.lastRejected.at).toISOString(), reason: p.lastRejected.reason } } : {}),
            ...(p.rateWindow !== undefined ? { rateWindow: p.rateWindow } : {}),
            ...(p.earlySyncs !== undefined ? { earlySyncs: p.earlySyncs } : {}),
          });
        } catch (error) {
          log({ integration: id, outcome: "health_write_failed", error: errorName(error) });
        }
      }
      writing.delete(id);
    })();
    writing.set(id, run);
  }

  return {
    /** Counts one delivery the route answered. */
    record(id: string, outcome: WebhookHealthOutcome, at: Date = now()): void {
      const t = at.getTime();
      const p = entry(id, t);
      if (outcome === "accepted" || outcome === "ping" || outcome === "replay" || outcome === "ping_replay") {
        count(p, t, "accepted");
        if (outcome === "ping" || outcome === "ping_replay") count(p, t, "pings");
        if (outcome === "replay" || outcome === "ping_replay") count(p, t, "replays");
        p.lastAcceptedAt = Math.max(p.lastAcceptedAt ?? t, t);
      } else {
        count(p, t, "rejected");
        if (p.lastRejected === undefined || t >= p.lastRejected.at) p.lastRejected = { at: t, reason: outcome };
      }
      flush(id);
    },
    /** Keeps the route's rate window for `id`, so the limit lasts across a restart. */
    rate(id: string, window: { start: number; count: number }, at: Date = now()): void {
      entry(id, at.getTime()).rateWindow = { start: new Date(window.start).toISOString(), count: window.count };
      flush(id);
    },
    /** Counts an early sync a ping started, and keeps the start times the hourly cap reads, so the cap lasts across a restart. */
    earlySyncStarted(id: string, startTimes: readonly number[], at: Date = now()): void {
      const t = at.getTime();
      const p = entry(id, t);
      count(p, t, "earlySyncs");
      p.earlySyncs = startTimes.slice(-WEBHOOK_HEALTH_MAX_EARLY_SYNCS).map((s) => new Date(s).toISOString());
      flush(id);
    },
    /** Notes when the route started taking these integrations' deliveries, keeping an earlier time already recorded. Never rejects. */
    async receiving(ids: readonly string[], at: Date = now()): Promise<void> {
      try {
        await options.store.markWebhooksReceiving(options.organizationId, ids, at.toISOString());
      } catch (error) {
        log({ outcome: "health_write_failed", error: errorName(error) });
      }
    },
    /** Every integration's record as it was when first read, to restore the rate windows and early-sync caps. Read once; never rejects. */
    load(): Promise<WebhookHealthRecord[]> {
      loaded ??= options.store.readWebhookHealth(options.organizationId, now()).catch((error: unknown) => {
        log({ outcome: "health_read_failed", error: errorName(error) });
        return [];
      });
      return loaded;
    },
    /** Resolves once every gathered write has been made (or has failed). */
    async settled(): Promise<void> {
      while (writing.size) await Promise.all(writing.values());
    },
  };
}

export type WebhookHealth = ReturnType<typeof createWebhookHealth>;
