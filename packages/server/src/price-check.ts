import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksPriceCheck,
  briefPriceCheck,
  buildPriceCheck,
  notConnectedText,
  priceCheckDayBefore,
  priceCheckForMoneyList,
  priceCheckSettings,
  priceCheckSummary,
  priceCheckWindows,
  PRICE_CATALOG_TYPES,
  PRICE_MAX_EVENTS,
  PRICE_METAL_TYPES,
  PRICE_SALE_TYPES,
  PRICE_SUPPLIER_TYPES,
  type BriefPriceCheck,
  type FeedCoverage,
  type InstanceCoverage,
  type PaceRead,
  type PriceCheck,
  type PriceCheckForMoneyList,
  type PriceCheckSettings,
} from "@karatos/retail";

/**
 * The price check on a running instance: reading what it needs (the catalog and stock, supplier invoice lines, a year of
 * completed sales and metal prices), building the report each time it is read, the brief's section (a metal move or a
 * piece newly flagged since the day before), the money list's price_fix entries and the context Slack agents get.
 * Read-only: no price is changed (every price write stays behind the write gate, turned down), nothing is sent, and no
 * vendor is asked for a write scope. See docs/price-check.md.
 */

export interface PriceCheckSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** PRICE_TARGET_MARGIN_PERCENT. Absent: 50. */
  settings?: Partial<PriceCheckSettings>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: string, to: string): Promise<PaceRead> {
  const events = (await memory.eventsBetween(organizationId, types, from, to, PRICE_MAX_EVENTS + 1)) as StoredEvent[];
  return { events: events.filter((e) => e.organizationId === organizationId).slice(0, PRICE_MAX_EVENTS), truncated: events.length > PRICE_MAX_EVENTS };
}

/** Reads what the price check needs as of `at` and builds it. */
export async function readPriceCheck(sources: PriceCheckSources, at?: Date): Promise<PriceCheck> {
  const { memory, organizationId: org } = sources;
  const now = at ?? (sources.now ?? (() => new Date()))();
  const w = priceCheckWindows(now);
  const [catalog, suppliers, sales, metals] = await Promise.all([
    read(memory, org, PRICE_CATALOG_TYPES, w.catalog.from, w.catalog.to),
    read(memory, org, PRICE_SUPPLIER_TYPES, w.catalog.from, w.catalog.to),
    read(memory, org, PRICE_SALE_TYPES, w.sales.from, w.sales.to),
    read(memory, org, PRICE_METAL_TYPES, w.metals.from, w.metals.to),
  ]);
  return buildPriceCheck({ organizationId: org, timeZone: sources.timeZone, now: now.toISOString(), catalog, suppliers, sales, metals, settings: priceCheckSettings(sources.settings ?? {}) });
}

export function createPriceCheck(options: PriceCheckSources) {
  const settings = priceCheckSettings(options.settings ?? {});
  const sources: PriceCheckSources = { ...options, settings };
  const now = () => (options.now ?? (() => new Date()))();
  return {
    settings,
    /** Every piece for sale against its metal value, cost and target margin, with the flags, the value and the two other lists. */
    async report(): Promise<PriceCheck> {
      return readPriceCheck(sources);
    },
    /** The brief's section: a metal move in the day, or a piece flagged now that wasn't a day earlier. Null otherwise. */
    async brief(): Promise<BriefPriceCheck | null> {
      const at = now();
      const [today, before] = await Promise.all([readPriceCheck(sources, at), readPriceCheck(sources, priceCheckDayBefore(at))]);
      return briefPriceCheck(today, before);
    },
    /** The flagged pieces worth the most, for the money list. */
    async forMoneyList(): Promise<PriceCheckForMoneyList | null> {
      return priceCheckForMoneyList(await readPriceCheck(sources));
    },
  };
}

export type PriceCheckService = ReturnType<typeof createPriceCheck>;

/** The report as served: with no metal price feed connected, its metal values say "not connected", never a guess. */
export type ServedPriceCheck = PriceCheck & { metalCoverage?: string; detailsCoverage?: string };

/**
 * The report with the coverage of its metal prices (coverReport withholds the whole report when no product data is
 * connected): with no metal price feed connected, every metal value is null and the report says so, never 0.
 */
export function coverPriceCheck(report: PriceCheck, metals: FeedCoverage | undefined, details?: FeedCoverage): ServedPriceCheck {
  const out = coverDetails(report, details);
  if (!metals || metals.shown || out.metalsKnown) return out;
  const words = `Metal values: ${metals.notConnected.length ? notConnectedText(metals.notConnected) : metals.text}. No metal value is shown, not $0, so no piece is checked against its metal.`;
  return { ...out, metalCoverage: words, missing: [...out.missing, words], text: `${out.text}\n${words}` };
}

/**
 * With no Shopify store connected and synced, the pieces its details made known are null, not 0: nothing reads them.
 * The receipts' metal, karat and weight stand as before.
 */
function coverDetails(report: PriceCheck, details: FeedCoverage | undefined): ServedPriceCheck {
  if (!details || details.shown) return report;
  const words = `Website product details: ${details.notConnected.length ? notConnectedText(details.notConnected) : details.text}. Metal, karat and weight come from the point of sale's receipts only, and how many pieces the website's details made known is unknown, not 0.`;
  return { ...report, counts: { ...report.counts, madeKnown: null, details: null }, detailsCoverage: words, missing: [...report.missing, words], text: `${report.text}\n${words}` };
}

/**
 * Context for the agent runtime: when a request asks whether pieces are priced right, the report's text: the flagged
 * pieces with their corrected prices and value, those that sell well with room and those to review. Pieces only, never a customer.
 */
export function priceCheckContext(service: Pick<PriceCheckService, "report">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksPriceCheck(request)) return null;
    const report = await service.report();
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    return priceCheckSummary(coverPriceCheck(report, feeds?.metal_prices, feeds?.product_details));
  };
}
