/**
 * Webhook delivery health: a small record, per integration, of whether a vendor's deliveries are arriving at the
 * instance's webhook route and how they were answered. Times, counts and a reason category only: never a body, a
 * header, a signature, a secret, a delivery id or anything a delivery carried.
 *
 * The same record keeps the route's per-minute rate window and the recent early-sync start times of pings, so both
 * last across a restart.
 */

/** Why the route turned a delivery away, or couldn't use it, as a category only. */
export type WebhookRejectReason = "unauthorized" | "too_large" | "rate_limited" | "processing_failed";
export const WEBHOOK_REJECT_REASONS: readonly WebhookRejectReason[] = ["unauthorized", "too_large", "rate_limited", "processing_failed"];

/** Counts over a stretch of time. A ping is a verified delivery, so it counts as accepted too. */
export interface WebhookHealthCounts {
  /** Verified deliveries: data, pings, replays and signed handshakes. */
  accepted: number;
  /** Deliveries turned away or that couldn't be used, whatever the category. */
  rejected: number;
  /** Verified pings, also counted in accepted. */
  pings: number;
  /** Early syncs pings started. */
  earlySyncs: number;
  /** Verified deliveries (and pings) a replay guard had already taken, also counted in accepted. */
  replays: number;
}

/** One hour's counts, the hour named by its start (UTC, on the hour). */
export interface WebhookHealthHour extends WebhookHealthCounts {
  hour: string;
}

/** The route's per-minute rate window for one integration: when it opened and how many deliveries it has counted. */
export interface WebhookRateWindow {
  start: string;
  count: number;
}

/** What one write adds to an integration's record. Absent fields are left as they are. */
export interface WebhookHealthUpdate {
  organizationId: string;
  integration: string;
  /** When the update is written: hours more than WEBHOOK_HEALTH_KEEP_HOURS before it are dropped. */
  at: string;
  /** Counts to add, by hour. */
  hours?: WebhookHealthHour[];
  /** Kept only when later than the one recorded. */
  lastAcceptedAt?: string;
  /** Kept unless the one recorded is later. */
  lastRejected?: { at: string; reason: WebhookRejectReason };
  /** Replaces the rate window recorded. */
  rateWindow?: WebhookRateWindow;
  /** Replaces the early-sync start times recorded. */
  earlySyncs?: string[];
}

/** One integration's record, as read at a given time. */
export interface WebhookHealthRecord {
  integration: string;
  /** When the route first took this integration's deliveries; null when it never has. */
  receivingSince: string | null;
  lastAcceptedAt: string | null;
  lastRejectedAt: string | null;
  lastRejectedReason: WebhookRejectReason | null;
  /** The 24 hours up to the time read, by the hour: this hour and the 23 before it. */
  last24h: WebhookHealthCounts;
  rateWindow: WebhookRateWindow | null;
  /** Start times of recent early syncs, oldest first. */
  earlySyncs: string[];
}

/** Hours of counts kept; older ones are dropped when the record is next written. */
export const WEBHOOK_HEALTH_KEEP_HOURS = 48;
/** At most this many early-sync start times are kept. */
export const WEBHOOK_HEALTH_MAX_EARLY_SYNCS = 64;
const HOUR_MS = 3_600_000;

/** The start of the hour `at` falls in, UTC. */
export const webhookHealthHour = (at: Date | string): string => {
  const ms = typeof at === "string" ? Date.parse(at) : at.getTime();
  return new Date(ms - (((ms % HOUR_MS) + HOUR_MS) % HOUR_MS)).toISOString();
};

/** Where delivery health is kept. */
export interface WebhookHealthStore {
  /** Notes that the route takes these integrations' deliveries from `at`, keeping an earlier time already recorded. */
  markWebhooksReceiving(organizationId: string, integrations: readonly string[], at: string): Promise<void>;
  saveWebhookHealth(update: WebhookHealthUpdate): Promise<void>;
  /** Every integration's record, with its counts over the 24 hours up to `now`. */
  readWebhookHealth(organizationId: string, now: Date): Promise<WebhookHealthRecord[]>;
}

const zero = (): WebhookHealthCounts => ({ accepted: 0, rejected: 0, pings: 0, earlySyncs: 0, replays: 0 });
const later = (a: string | null, b: string) => (a === null || Date.parse(b) > Date.parse(a) ? new Date(b).toISOString() : a);

interface Kept {
  receivingSince: string | null;
  lastAcceptedAt: string | null;
  lastRejectedAt: string | null;
  lastRejectedReason: WebhookRejectReason | null;
  rateWindow: WebhookRateWindow | null;
  earlySyncs: string[];
  hours: Map<string, WebhookHealthCounts>;
}

/** Delivery health in memory, for tests and local runs. */
export class InMemoryWebhookHealthStore implements WebhookHealthStore {
  private readonly records = new Map<string, Kept>();

  private kept(organizationId: string, integration: string): Kept {
    const key = JSON.stringify([organizationId, integration]);
    let r = this.records.get(key);
    if (!r) {
      r = { receivingSince: null, lastAcceptedAt: null, lastRejectedAt: null, lastRejectedReason: null, rateWindow: null, earlySyncs: [], hours: new Map() };
      this.records.set(key, r);
    }
    return r;
  }

  async markWebhooksReceiving(organizationId: string, integrations: readonly string[], at: string): Promise<void> {
    for (const id of new Set(integrations)) {
      const r = this.kept(organizationId, id);
      if (r.receivingSince === null || Date.parse(at) < Date.parse(r.receivingSince)) r.receivingSince = new Date(at).toISOString();
    }
  }

  async saveWebhookHealth(u: WebhookHealthUpdate): Promise<void> {
    const r = this.kept(u.organizationId, u.integration);
    for (const h of u.hours ?? []) {
      const hour = webhookHealthHour(h.hour);
      const c = r.hours.get(hour) ?? zero();
      r.hours.set(hour, { accepted: c.accepted + h.accepted, rejected: c.rejected + h.rejected, pings: c.pings + h.pings, earlySyncs: c.earlySyncs + h.earlySyncs, replays: c.replays + h.replays });
    }
    const cutoff = Date.parse(u.at) - WEBHOOK_HEALTH_KEEP_HOURS * HOUR_MS;
    for (const hour of [...r.hours.keys()]) if (Date.parse(hour) < cutoff) r.hours.delete(hour);
    if (u.lastAcceptedAt !== undefined) r.lastAcceptedAt = later(r.lastAcceptedAt, u.lastAcceptedAt);
    // Of two at the same moment, the one written last is kept.
    if (u.lastRejected !== undefined && (r.lastRejectedAt === null || Date.parse(u.lastRejected.at) >= Date.parse(r.lastRejectedAt))) {
      r.lastRejectedAt = new Date(u.lastRejected.at).toISOString();
      r.lastRejectedReason = u.lastRejected.reason;
    }
    if (u.rateWindow !== undefined) r.rateWindow = { start: new Date(u.rateWindow.start).toISOString(), count: u.rateWindow.count };
    if (u.earlySyncs !== undefined) r.earlySyncs = u.earlySyncs.slice(-WEBHOOK_HEALTH_MAX_EARLY_SYNCS).map((t) => new Date(t).toISOString());
  }

  async readWebhookHealth(organizationId: string, now: Date): Promise<WebhookHealthRecord[]> {
    const from = Date.parse(webhookHealthHour(now)) - 23 * HOUR_MS;
    const out: WebhookHealthRecord[] = [];
    for (const [key, r] of this.records) {
      const [org, integration] = JSON.parse(key) as [string, string];
      if (org !== organizationId) continue;
      const last24h = zero();
      for (const [hour, c] of r.hours) {
        const t = Date.parse(hour);
        if (t < from || t > now.getTime()) continue;
        last24h.accepted += c.accepted;
        last24h.rejected += c.rejected;
        last24h.pings += c.pings;
        last24h.earlySyncs += c.earlySyncs;
        last24h.replays += c.replays;
      }
      out.push({
        integration,
        receivingSince: r.receivingSince,
        lastAcceptedAt: r.lastAcceptedAt,
        lastRejectedAt: r.lastRejectedAt,
        lastRejectedReason: r.lastRejectedReason,
        last24h,
        rateWindow: r.rateWindow ? { ...r.rateWindow } : null,
        earlySyncs: [...r.earlySyncs],
      });
    }
    return out.sort((a, b) => a.integration.localeCompare(b.integration));
  }
}
