import type { MemoryStore } from "@karatos/core";
import {
  asksSiteFunnel,
  briefSiteFunnel,
  buildSiteFunnel,
  funnelData,
  funnelMeasurer,
  funnelWeeklyDrops,
  notConnectedText,
  siteFunnelForMoneyList,
  siteFunnelSettings,
  siteFunnelSummary,
  siteFunnelWindow,
  CATALOG_DAYS,
  FUNNEL_ANALYTICS_TYPES,
  FUNNEL_CATALOG_TYPES,
  FUNNEL_CHECKOUT_TYPES,
  FUNNEL_MAX_EVENTS,
  FUNNEL_PRODUCT_TYPES,
  FUNNEL_SALE_TYPES,
  type BriefSiteFunnel,
  type FeedCoverage,
  type FunnelMeasurer,
  type InstanceCoverage,
  type PaceRead,
  type SiteFunnel,
  type SiteFunnelForMoneyList,
  type SiteFunnelSettings,
} from "@karatos/retail";

/**
 * The website funnel on a running instance: reading what it needs (182 days of GA4 funnel and item rows, the website
 * store's abandoned checkouts and online orders, and a year of the catalog for listing flags), building it each time it
 * is read, the brief's section (weekly on Mondays, daily while a step is down past FUNNEL_DROP_ALERT_PERCENT), the money
 * list's funnel_fix entries, the step conversions money list results follow them by, the alert's calibration, and the
 * context Slack agents get. Read-only: nothing is changed on the website, in Google Analytics or anywhere else, and no
 * vendor is asked for a new scope. See docs/website-funnel.md.
 */

export interface SiteFunnelSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** FUNNEL_DROP_ALERT_PERCENT. Absent: 25. */
  settings?: Partial<SiteFunnelSettings>;
}

const DAY_MS = 86_400_000;

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: string, to: string): Promise<PaceRead> {
  const events = (await memory.eventsBetween(organizationId, types, from, to, FUNNEL_MAX_EVENTS + 1)).filter((e) => e.organizationId === organizationId);
  return { events: events.slice(0, FUNNEL_MAX_EVENTS), truncated: events.length > FUNNEL_MAX_EVENTS };
}

/** Everything the funnel reads, from `from` to `to`; the catalog from a year before `to`. */
async function readAll(sources: SiteFunnelSources, from: string, to: string) {
  const { memory, organizationId: org } = sources;
  const [funnel, products, checkouts, sales, catalog] = await Promise.all([
    // GA4 rows are dated at midnight UTC of their property's day: a day either side is read.
    read(memory, org, FUNNEL_ANALYTICS_TYPES, new Date(Date.parse(from) - DAY_MS).toISOString(), new Date(Date.parse(to) + DAY_MS).toISOString()),
    read(memory, org, FUNNEL_PRODUCT_TYPES, new Date(Date.parse(from) - DAY_MS).toISOString(), new Date(Date.parse(to) + DAY_MS).toISOString()),
    read(memory, org, FUNNEL_CHECKOUT_TYPES, from, to),
    read(memory, org, FUNNEL_SALE_TYPES, from, to),
    read(memory, org, FUNNEL_CATALOG_TYPES, new Date(Date.parse(to) - CATALOG_DAYS * DAY_MS).toISOString(), to),
  ]);
  return { funnel, products, checkouts, sales, catalog };
}

export async function readSiteFunnel(sources: SiteFunnelSources): Promise<SiteFunnel> {
  const now = (sources.now ?? (() => new Date()))();
  const w = siteFunnelWindow(now, sources.timeZone);
  const r = await readAll(sources, w.from, w.to);
  return buildSiteFunnel({ organizationId: sources.organizationId, now: now.toISOString(), timeZone: sources.timeZone, settings: siteFunnelSettings(sources.settings ?? {}), ...r });
}

export function createSiteFunnel(options: SiteFunnelSources) {
  const settings = siteFunnelSettings(options.settings ?? {});
  const sources: SiteFunnelSources = { ...options, settings };
  const now = options.now ?? (() => new Date());
  return {
    settings,
    /** Every step over 7, 28 and 90 days against the period before, the splits, the rules and the fixes with their values. */
    report: (): Promise<SiteFunnel> => readSiteFunnel(sources),
    /** The brief's section for the morning `readOn`: weekly on Mondays, daily while a step is down past the alert; else null. */
    async brief(readOn: string): Promise<BriefSiteFunnel | null> {
      return briefSiteFunnel(await readSiteFunnel(sources), readOn);
    },
    /** The fixes with a dollar value, for the money list. */
    async forMoneyList(): Promise<SiteFunnelForMoneyList | null> {
      return siteFunnelForMoneyList(await readSiteFunnel(sources));
    },
    /** Step conversions for each segment from `from` to now, for money list results to follow funnel_fix entries by. */
    async measurer(from: string): Promise<FunnelMeasurer> {
      const r = await readAll(sources, from, new Date(now().getTime() + 1).toISOString());
      return funnelMeasurer(funnelData({ ...r, timeZone: options.timeZone }));
    },
    /** Each step's week-over-week drop in percent over [fromDay, toDay], for FUNNEL_DROP_ALERT_PERCENT's calibration. */
    async weeklyDrops(fromDay: string, toDay: string, from: string, to: string): Promise<number[]> {
      const r = await readAll(sources, new Date(Date.parse(from) - 7 * DAY_MS).toISOString(), to);
      return funnelWeeklyDrops(funnelData({ ...r, timeZone: options.timeZone }), fromDay, toDay);
    },
  };
}

export type SiteFunnelService = ReturnType<typeof createSiteFunnel>;

/** The funnel as served: every number may be null where what feeds it isn't connected. */
export type ServedSiteFunnel = Omit<SiteFunnel, "periods" | "splits"> & {
  periods: (Omit<SiteFunnel["periods"][number], "steps" | "conversion" | "previousConversion"> & {
    steps: (Omit<SiteFunnel["periods"][number]["steps"][number], "count" | "previousCount" | "rate" | "previousRate" | "change"> & { count: number | null; previousCount: number | null; rate: number | null; previousRate: number | null; change: number | null })[];
    conversion: number | null;
    previousConversion: number | null;
  })[];
  splits: SiteFunnel["splits"];
  splitsCoverage?: string;
};

const GA4_STEPS: ReadonlySet<string> = new Set(["sessions", "product_view", "add_to_cart"]);

/**
 * The funnel with what isn't connected said per step, never a 0: with Google Analytics not connected (or connected and
 * never synced), sessions, product views and adds to cart are null with the coverage words, so are the rates that need
 * them and the splits; checkouts and purchases stand from the website store. With no website store, checkouts and
 * purchases are GA4's, and the report says so. The whole report is withheld (coverReport) only when neither is.
 */
export function coverSiteFunnel(report: SiteFunnel, coverage: FeedCoverage | undefined): ServedSiteFunnel {
  if (!coverage) return report;
  const analytics = coverage.notConnected.find((n) => n.group === "analytics");
  const ga4 = coverage.connected.find((s) => s.id === "google_analytics");
  const ga4Words = analytics ? `Google Analytics: ${notConnectedText([analytics])}` : ga4 && !ga4.everSynced ? `Google Analytics: ${ga4.detail}` : null;
  const store = coverage.notConnected.find((n) => n.group === "website");
  const before: string[] = [];
  const after: string[] = [];
  let out: ServedSiteFunnel = report;
  if (ga4Words) {
    const words = `${ga4Words}. Sessions, product views and adds to cart (and the device, channel, landing page and product splits) come only from it, so they are unknown, not 0.`;
    out = {
      ...out,
      periods: report.periods.map((p) => ({
        ...p,
        conversion: null,
        previousConversion: null,
        steps: p.steps.map((s) => {
          const needsGa4 = GA4_STEPS.has(s.step) || s.step === "checkout" || (s.step === "purchase" && s.source !== "website_store");
          if (!needsGa4) return s;
          const own = GA4_STEPS.has(s.step) || s.source !== "website_store";
          return { ...s, ...(own ? { count: null, previousCount: null, missing: ga4Words } : {}), rate: null, previousRate: null, change: null, judged: false };
        }),
      })),
      splits: null,
      splitsCoverage: words,
    };
    before.push(words);
  }
  if (store) after.push(`Website store: ${notConnectedText([store])}. Checkouts started and purchases are Google Analytics' begin_checkout and purchase sessions until it is.`);
  if (!before.length && !after.length) return out;
  return { ...out, missing: [...before, ...report.missing, ...after], text: `${report.text}\n${[...before, ...after].join("\n")}` };
}

/**
 * Context for the agent runtime: when a request asks where website shoppers drop off or why visitors don't buy, the
 * funnel's text: steps, rates and fixes. Aggregates only, never a shopper.
 */
export function siteFunnelContext(service: Pick<SiteFunnelService, "report">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksSiteFunnel(request)) return null;
    const report = await service.report();
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    return siteFunnelSummary(coverSiteFunnel(report, feeds?.funnel));
  };
}
