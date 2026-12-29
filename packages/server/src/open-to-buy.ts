import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksOpenToBuy,
  briefOpenToBuy,
  buildOpenToBuy,
  localDay,
  notConnectedText,
  OTB_CATALOG_TYPES,
  OTB_MAX_EVENTS,
  OTB_MONTHS_RANGE,
  OTB_ORDER_TYPES,
  OTB_SALE_TYPES,
  OTB_SUPPLIER_TYPES,
  otbForMoneyList,
  otbMonthOf,
  otbSettings,
  otbSummary,
  otbWindows,
  purchaseOrderLeadDays,
  stockToSalesRatios,
  type BriefOpenToBuy,
  type FeedCoverage,
  type InstanceCoverage,
  type OpenToBuy,
  type OtbForMoneyList,
  type OtbSettings,
  type PaceRead,
  type PartnerOut,
  type ProductCallout,
  type SeasonEvent,
  type SeasonPlan,
  type StoreHours,
} from "@karatos/retail";
import { HttpError } from "./http.js";

/**
 * Open to buy on a running instance: reading what the plan needs (460 days of completed sales, the catalog and stock
 * with on-order counts, supplier invoices and purchase orders), building it each time it is read, with product
 * performance's restock callouts, the season plan's short top movers and pairings' partners out of stock for its
 * reorders; the brief's monthly section and overbought alert, the money list's entries and the context Slack agents get.
 * Read-only: nothing is ordered, priced or sent, a purchase order write stays behind the write gate, and no vendor is
 * asked for a write scope. See docs/open-to-buy.md.
 */

const DAY_MS = 86_400_000;

export interface OpenToBuySources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** OTB_MONTHS and OTB_STOCK_TO_SALES. Absent: 3 and 3.0. */
  settings?: Partial<OtbSettings>;
  /** The season plan's calendar (SEASON_EVENTS, read), so its peaks are moved to this year's dates. Absent: the built-in one. */
  calendar?: readonly SeasonEvent[];
  /** STORE_HOURS and STORE_CLOSED_DATES, for the brief's first open day of the month. */
  storeHours?: StoreHours;
  /** Product performance's restock callouts. Absent or failing: none read. */
  restock?: () => Promise<readonly ProductCallout[] | null>;
  /** The season plan for the next peak. Absent or failing: none read. */
  season?: () => Promise<SeasonPlan | null>;
  /** Pairings' partners out of stock. Absent or failing: none read. */
  partnersOut?: () => Promise<readonly PartnerOut[] | null>;
  /** The instance's coverage, so a connected and synced Cin7 Core or NetSuite with nothing on order is a real $0. */
  coverage?: () => Promise<InstanceCoverage>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], w: { from: string; to: string }): Promise<PaceRead> {
  const part = await memory.eventsBetween(organizationId, types, w.from, w.to, OTB_MAX_EVENTS + 1);
  const events = (part.slice(0, OTB_MAX_EVENTS) as StoredEvent[]).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  return { events, truncated: part.length > OTB_MAX_EVENTS };
}

const quiet = async <T>(work: (() => Promise<T>) | undefined): Promise<T | null> => (work ? await work().catch(() => null) : null);

/** Whether a stock system that reads purchase orders is connected and has synced: on order then stands, $0 included. */
export function onOrderSynced(coverage: InstanceCoverage | null | undefined): boolean {
  const feed = coverage?.feeds.on_order;
  return feed !== undefined && feed.shown && feed.state === "synced";
}

/** Reads what the plan needs and builds it as of `at` (now unless given), reaching `throughMonth` when asked. */
export async function readOpenToBuy(sources: OpenToBuySources, options: { throughMonth?: string; at?: Date; suggestions?: boolean } = {}): Promise<OpenToBuy> {
  const { memory, organizationId: org, timeZone } = sources;
  const now = options.at ?? (sources.now ?? (() => new Date()))();
  const w = otbWindows(now);
  const suggestions = options.suggestions !== false;
  const [sales, first, catalog, suppliers, orders, restock, season, pairs, coverage] = await Promise.all([
    read(memory, org, OTB_SALE_TYPES, w.sales),
    memory.eventsBetween(org, OTB_SALE_TYPES, new Date(0).toISOString(), w.sales.to, 1),
    read(memory, org, OTB_CATALOG_TYPES, w.catalog),
    read(memory, org, OTB_SUPPLIER_TYPES, w.catalog),
    read(memory, org, OTB_ORDER_TYPES, w.orders),
    suggestions ? quiet(sources.restock) : null,
    suggestions ? quiet(sources.season) : null,
    suggestions ? quiet(sources.partnersOut) : null,
    quiet(sources.coverage),
  ]);
  return buildOpenToBuy({
    organizationId: org,
    timeZone,
    now: now.toISOString(),
    sales,
    firstSale: (first[0] as StoredEvent | undefined) ?? null,
    catalog,
    suppliers,
    orders,
    ...(sources.calendar ? { calendar: sources.calendar } : {}),
    ...(sources.settings ? { settings: sources.settings } : {}),
    restock,
    season,
    partnersOut: pairs,
    onOrderSynced: onOrderSynced(coverage),
    ...(options.throughMonth ? { throughMonth: options.throughMonth } : {}),
  });
}

export function createOpenToBuy(options: OpenToBuySources) {
  const settings = otbSettings(options.settings ?? {});
  const sources: OpenToBuySources = { ...options, settings };
  const clock = options.now ?? (() => new Date());
  return {
    settings,
    /**
     * The plan, for OTB_MONTHS months from this one, or reaching the month asked about (YYYY-MM, this month to
     * OTB_MONTHS_RANGE.max months ahead). Anything else is a 400.
     */
    async report(month?: string | null): Promise<OpenToBuy> {
      if (month === undefined || month === null || month === "") return readOpenToBuy(sources);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, "month must be a month written YYYY-MM, such as 2027-02");
      const today = localDay(clock().getTime(), options.timeZone);
      const ahead = (Number(month.slice(0, 4)) - Number(today.slice(0, 4))) * 12 + Number(month.slice(5, 7)) - Number(today.slice(5, 7));
      if (ahead < 0 || ahead >= OTB_MONTHS_RANGE.max) throw new HttpError(400, `month must be from ${today.slice(0, 7)} to ${OTB_MONTHS_RANGE.max - 1} months after it`);
      return readOpenToBuy(sources, { throughMonth: month });
    },
    /** The plan reaching the month a question names ("how much should we buy for February?"), or the default months. */
    async forQuestion(question: string): Promise<OpenToBuy> {
      const today = localDay(clock().getTime(), options.timeZone);
      const month = otbMonthOf(question, today);
      const ahead = month === null ? -1 : (Number(month.slice(0, 4)) - Number(today.slice(0, 4))) * 12 + Number(month.slice(5, 7)) - Number(today.slice(5, 7));
      return readOpenToBuy(sources, month !== null && ahead >= 0 && ahead < OTB_MONTHS_RANGE.max ? { throughMonth: month } : {});
    },
    /**
     * The brief's section for the morning `readOn`: the month's plan on its first open day, else an alert when a
     * category went overbought this month since the day before. Null otherwise.
     */
    async brief(readOn: string): Promise<BriefOpenToBuy | null> {
      const now = await readOpenToBuy(sources);
      const before = await readOpenToBuy(sources, { at: new Date(clock().getTime() - DAY_MS), suggestions: false });
      return briefOpenToBuy(now, before, readOn, options.storeHours);
    },
    /** The reorders inside the budget and the largest aged category, for the money list. */
    async forMoneyList(): Promise<OtbForMoneyList | null> {
      return otbForMoneyList(await readOpenToBuy(sources));
    },
    /** For OTB_STOCK_TO_SALES's calibration: the stock-to-sales the store ran at in its best months of [from, to]. */
    async stockToSales(fromDay: string, toDay: string, from: string, to: string): Promise<number[]> {
      const [sales, catalog] = await Promise.all([read(options.memory, options.organizationId, OTB_SALE_TYPES, { from, to }), read(options.memory, options.organizationId, OTB_CATALOG_TYPES, { from: new Date(Date.parse(from) - 400 * DAY_MS).toISOString(), to })]);
      return stockToSalesRatios({ sales: sales.events, catalog: catalog.events, timeZone: options.timeZone, fromDay, toDay });
    },
    /** For OTB_MONTHS's calibration: days from each purchase order created in [from, to) to its receipt. */
    async leadDays(from: string, to: string): Promise<number[]> {
      const orders = await read(options.memory, options.organizationId, OTB_ORDER_TYPES, { from, to: new Date(Date.parse(to) + 365 * DAY_MS).toISOString() });
      return purchaseOrderLeadDays(orders.events, from, to);
    },
  };
}

export type OpenToBuyService = ReturnType<typeof createOpenToBuy>;

/** The plan as served: its stock and on-order figures say "not connected" when nothing that feeds them is. */
export type ServedOpenToBuy = OpenToBuy & { stockCoverage?: string; onOrderCoverage?: string };

/**
 * The plan with the coverage of what it reads beyond sales (which coverReport withholds as a whole): with no stock
 * system or website store connected, beginning inventory, weeks of supply, sell-through and aged stock are null and say
 * "not connected"; with no stock system that reads purchase orders connected (and none sent in), on order says it isn't
 * read and what would read it, never $0.
 */
export function coverOpenToBuy(report: OpenToBuy, stock: FeedCoverage | undefined, onOrder: FeedCoverage | undefined): ServedOpenToBuy {
  let out: ServedOpenToBuy = report;
  if (stock && stock.state === "not_connected" && !report.stockKnown) {
    const words = `Stock on hand: ${notConnectedText(stock.notConnected)}. Beginning inventory, weeks of supply, sell-through and aged stock are not known, not 0.`;
    out = { ...out, stockCoverage: words, missing: [...out.missing, words], text: `${out.text}\n${words}` };
  }
  if (onOrder && onOrder.state === "not_connected" && !report.onOrderRead) {
    const words = `On order: ${notConnectedText(onOrder.notConnected)}. On order is not read, not $0.00.`;
    out = { ...out, onOrderCoverage: words, missing: [...out.missing, words], text: `${out.text}\n${words}` };
  }
  return out;
}

/**
 * Context for the agent runtime: when a request asks how much to buy or whether the store is overstocked, the plan's
 * text: categories, months, formulas and pieces, never a customer.
 */
export function openToBuyContext(service: Pick<OpenToBuyService, "forQuestion">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksOpenToBuy(request)) return null;
    const plan = await service.forQuestion(request);
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    return otbSummary(coverOpenToBuy(plan, feeds?.stock, feeds?.on_order));
  };
}
