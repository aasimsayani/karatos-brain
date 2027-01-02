import type { MemoryStore, WebhookHealthStore } from "@karatos/core";
import { COVERAGE_LOOKBACK_DAYS, FEED_IDS, FEEDS, instanceCoverage, MONEY_SOURCE_GROUPS, MONEY_SOURCE_NEEDS_EVERY, SOURCE_GROUPS, withheldStatus, withhold, type CoverageFacts, type FeedCoverage, type FeedId, type InstanceCoverage, type Withheld } from "@karatos/retail";
import { HISTORICAL_COMPLETE, type SkippedIntegration, type SyncStatus } from "./sync.js";

/**
 * Coverage on a running instance: gathers which systems are connected and how their syncs stand, from what the
 * instance already keeps (its settings, the sync runner's last runs, the historical-import checkpoints, the webhook
 * route and its delivery health, and every system that has sent the events each report reads), so every report can tell "not connected"
 * from "connected and nothing happened". Read-only: no vendor is called. See docs/coverage.md.
 */

export interface CoverageReaderOptions {
  memory: Pick<MemoryStore, "getCheckpoint" | "eventSources">;
  organizationId: string;
  /** ENABLED_INTEGRATIONS. */
  enabled: readonly string[];
  /** The connectors the sync runner schedules. */
  scheduled: readonly string[];
  /** Turned on but not syncing, with why. */
  skipped?: readonly SkippedIntegration[];
  /** Integrations whose webhooks the route takes. */
  webhooks?: readonly string[];
  /** The sync runner's last finished run of each connector. */
  syncStatus?: () => readonly SyncStatus[];
  /** Webhook delivery health, for webhook-only sources such as custom forms. */
  webhookHealth?: Pick<WebhookHealthStore, "readWebhookHealth">;
  syncIntervalMinutes?: number;
  /** COVERAGE_LOOKBACK_DAYS: a system whose newest record of a feed's kinds is older counts as not connected for it. */
  lookbackDays?: number;
  now?: () => Date;
}

/**
 * At most this many systems by event type are read: far more than any store has (a few systems send each kind), so
 * a flood of made-up sources can't make coverage slow.
 */
export const COVERAGE_MAX_SOURCES = 2000;

/** Every event type a feed reads, once each. */
const FEED_TYPES = [...new Set(FEED_IDS.flatMap((f) => FEEDS[f].eventTypes))].sort();

/** Reads every feed's coverage now. One that can't be read throws, and the caller shows its report as before. */
export function createCoverageReader(options: CoverageReaderOptions): () => Promise<InstanceCoverage> {
  const { memory, organizationId } = options;
  const now = options.now ?? (() => new Date());
  return async () => {
    const at = now();
    // Anything dated up to the end of the day under way counts as having come in.
    const end = new Date(at.getTime() + 86_400_000).toISOString();
    const scheduled = [...new Set(options.scheduled)];
    const [imports, health, sources] = await Promise.all([
      Promise.all(scheduled.map(async (id) => [id, await memory.getCheckpoint(organizationId, id, HISTORICAL_COMPLETE)] as const)),
      options.webhookHealth ? options.webhookHealth.readWebhookHealth(organizationId, at).catch(() => null) : Promise.resolve(undefined),
      // Every system that has sent each kind, with its newest one's time: one read for every feed. Only names and times,
      // which retention never clears.
      memory.eventSources(organizationId, FEED_TYPES, end, COVERAGE_MAX_SOURCES),
    ]);
    // Each feed's systems, with the newest of their records of its kinds. A feed read only by its connector (no event
    // type) isn't fed by records sent another way.
    const seen = Object.fromEntries(
      FEED_IDS.map((feed) => {
        const types = new Set(FEEDS[feed].eventTypes);
        const newest = new Map<string, string>();
        for (const s of sources) {
          if (!types.has(s.type)) continue;
          const was = newest.get(s.source);
          if (was === undefined || Date.parse(s.lastAt) > Date.parse(was)) newest.set(s.source, s.lastAt);
        }
        return [feed, [...newest].map(([source, lastAt]) => ({ source, lastAt }))] as const;
      }),
    ) as NonNullable<CoverageFacts["seen"]>;
    const facts: CoverageFacts = {
      now: at.toISOString(),
      enabled: [...new Set(options.enabled)],
      scheduled,
      skipped: options.skipped ?? [],
      webhooks: options.webhooks ?? [],
      runs: (options.syncStatus?.() ?? []).map((s) => ({ id: s.id, outcome: s.outcome, finishedAt: s.finishedAt, ...(s.error !== undefined ? { error: s.error } : {}) })),
      imported: Object.fromEntries(imports),
      ...(health === undefined ? {} : { webhookHealth: health === null ? null : health.map((h) => ({ integration: h.integration, lastAcceptedAt: h.lastAcceptedAt })) }),
      ...(options.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: options.syncIntervalMinutes } : {}),
      seen,
      lookbackDays: options.lookbackDays ?? COVERAGE_LOOKBACK_DAYS,
    };
    return instanceCoverage(facts);
  };
}

type Context = (request: string) => Promise<string | null>;

/**
 * Context for the agent runtime: the coverage snapshot, put in front of every request, so an agent knows which
 * figures can be counted at all before it reads any of them. Nothing when coverage can't be read.
 */
export function coverageContext(read: () => Promise<InstanceCoverage>): Context {
  return async () => (await read().catch(() => null))?.text ?? null;
}

/**
 * One report's context with its coverage: when nothing that feeds it is connected (or nothing connected has synced),
 * the agent gets the coverage line in place of the report, so a 0 it could misread never reaches it; when a source is
 * failed or stale, the line follows the report.
 */
export function coveredContext(feed: FeedId, read: () => Promise<InstanceCoverage>, inner: Context): Context {
  return async (request) => {
    const text = await inner(request);
    if (text === null) return null;
    const coverage = (await read().catch(() => null))?.feeds[feed];
    if (!coverage) return text;
    if (!coverage.shown) return coverage.text;
    return coverage.state === "synced" && !coverage.connected.some((s) => s.state !== "synced") ? text : `${text}\n${coverage.text}`;
  };
}

/** A report with its figures withheld or its `missing` list extended, by its coverage. */
export type Covered<T> = T | Withheld<T>;

/**
 * A report as a route serves it, with its coverage: when nothing that feeds it is connected or synced, every figure
 * is null (settings stay), its status says not_connected or not_synced and its text is the coverage line, so no 0 is
 * shown for what nothing could count. Otherwise the report stands, and a `missing` list it has gets the coverage's
 * sentences first, the same pattern marketing return and product performance use. Without coverage, as it was.
 */
export function coverReport<T extends { text: string }>(report: T, coverage: FeedCoverage | undefined, zero?: string): Covered<T> {
  if (!coverage) return report;
  const has = (key: string) => Object.hasOwn(report, key);
  if (!coverage.shown) {
    return { ...withhold(report), ...(has("status") ? { status: withheldStatus(coverage) } : {}), ...(has("missing") ? { missing: coverage.missing } : {}), text: coverage.text } as Withheld<T>;
  }
  const missing = (report as { missing?: unknown }).missing;
  const out = Array.isArray(missing) && coverage.missing.length ? { ...report, missing: [...coverage.missing, ...(missing as string[])] } : report;
  // Connected and synced with nothing in it is a real 0: say so, in place of "nothing has synced, connect …".
  if (zero !== undefined && (report as { status?: unknown }).status === "no_data") return { ...out, text: `${zero}\n${coverage.text}` };
  return out;
}

/** What each report says when it is connected and synced and has nothing in it: a real 0. */
export const COVERAGE_ZERO_TEXT = {
  pace: "Sales pace: 0 sales so far, so there is no normal day to compare with yet.",
  moneyList: "Money list: 0 actions, nothing to chase right now.",
  marketing: "Marketing return: 0 ad spend, 0 traced online orders and 0 email campaigns in the last 56 days.",
  customFunnel: "Custom deal funnel: 0 custom inquiries, quotes or custom orders in the last 90 days.",
  reviews: "Review desk: 0 reviews in the last year.",
  products: "Product performance: 0 product views and 0 online sales in the last 28 days.",
  returns: "Returns desk: 0 returns and 0 units sold in the last 90 days.",
  giftCards: "Gift card desk: 0 gift cards sold or spent in the last three years.",
  catalog: "Catalog gaps: 0 pieces to compare: neither the website nor the store's stock system has sent a piece yet.",
  appointments: "Appointment desk: 0 bookings in the last 90 days and 0 appointments in the next 7.",
  audiences: "Audiences: 0 customers to group: no sales, repairs or checkouts with a customer have come in.",
  pairings: "Pairings: 0 completed sales in the window, so nothing sells together yet.",
  siteFunnel: "Website funnel: 0 sessions, checkouts and online orders in the last 180 days.",
  prices: "Price check: 0 pieces for sale with a price, so nothing to check yet.",
  openToBuy: "Open to buy: 0 sales have come in, so there is no last year to plan from: no open to buy, not a $0 one.",
  customerValue: "Customer value: 0 sales with a customer have come in, so no customer can be followed over time yet.",
  repairs: "Repair desk: 0 repair tickets have come in, so there are no jobs to follow yet.",
  memo: "Memo desk: 0 pieces have come in on memo, so there is nothing to buy or send back.",
  goldBuying: "Gold buying desk: 0 gold purchases and 0 refiner settlements have come in, so there is no buy margin or metal on hand yet.",

  vendors: "Vendor desk: 0 purchase orders and 0 supplier invoice lines have come in, so there is no vendor to judge yet.",

} as const;

/**
 * The money list with each source's figures null when none of the systems that feed it is connected
 * (MONEY_SOURCE_GROUPS), so "0 abandoned checkouts" is never shown for a store with no storefront.
 */
export function coverMoneySources<T extends { sources: readonly { source: string; opportunities: number | null; valueCents: number | null }[] }>(list: T, coverage: FeedCoverage | undefined): T {
  if (!coverage?.shown) return list;
  const missing = new Set(coverage.notConnected.map((n) => n.group));
  const sources = list.sources.map((s) => {
    const groups = MONEY_SOURCE_GROUPS[s.source];
    const lacking = MONEY_SOURCE_NEEDS_EVERY.has(s.source) ? groups?.some((g) => missing.has(g)) : groups?.every((g) => missing.has(g));
    if (!groups?.length || !lacking || (s.opportunities ?? 0) > 0) return s;
    return { ...s, opportunities: null, valueCents: null, notConnected: groups.map((g) => SOURCE_GROUPS[g].label) };
  });
  return { ...list, sources };
}

/** One feed's coverage, or undefined when there is no reader or it can't be read (the report is then served as before). */
export async function feedOf(read: (() => Promise<InstanceCoverage>) | undefined, feed: FeedId): Promise<FeedCoverage | undefined> {
  if (!read) return undefined;
  return (await read().catch(() => null))?.feeds[feed];
}

/**
 * Money list results with the sources none of whose systems is connected named under `notConnected` (by
 * MONEY_SOURCE_GROUPS), when nothing of them was marked done or shown in the 90 days: their results are unknown, not
 * 0 converted. A source with anything to measure stands as worked out.
 */
export function coverMoneyResultSources<T extends { last90: { current: { bySource: readonly { source: string }[] } } }>(results: T, coverage: FeedCoverage | undefined): T & { notConnected?: { source: string; systems: string[] }[] } {
  if (!coverage?.shown) return results;
  const missing = new Set(coverage.notConnected.map((n) => n.group));
  const active = new Set(results.last90.current.bySource.map((s) => s.source));
  const notConnected = Object.entries(MONEY_SOURCE_GROUPS).flatMap(([source, groups]) => {
    if (active.has(source) || !groups.length) return [];
    const lacking = MONEY_SOURCE_NEEDS_EVERY.has(source) ? groups.some((g) => missing.has(g)) : groups.every((g) => missing.has(g));
    return lacking ? [{ source, systems: groups.map((g) => SOURCE_GROUPS[g].label) }] : [];
  });
  return notConnected.length ? { ...results, notConnected } : results;
}
