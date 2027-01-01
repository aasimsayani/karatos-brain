import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksMemo,
  briefMemoDesk,
  buildMemoDesk,
  memoForMoneyList,
  memoSettings,
  memoTermDays,
  memoWindows,
  MEMO_APPOINTMENT_TYPES,
  MEMO_MAX_EVENTS,
  MEMO_QUOTE_SIGNAL_KINDS,
  MEMO_SALE_TYPES,
  MEMO_STOCK_TYPES,
  MEMO_TYPES,
  notConnectedText,
  type BriefMemoDesk,
  type FeedCoverage,
  type InstanceCoverage,
  type MemoDesk,
  type MemoForMoneyList,
  type MemoSettings,
  type OpenToBuy,
  type PaceRead,
  type ProductPerformance,
} from "@karatos/retail";

/**
 * The memo desk on a running instance: reading two years of memo stock (receipts marked on memo, memo lines and
 * settlements, returns to vendors) and sales, 400 days of bookings and the quotes sent, with product performance's views
 * and pace and open to buy's plan, and building the desk each time it is read; the brief's section, the money list's
 * memo_action entries and the context Slack agents get. Read-only: nothing is bought, returned or sent, a memo return or
 * conversion stays behind the write gate (none is declared), and no vendor is asked for a write scope.
 * See docs/memo-desk.md.
 */

const QUOTE_SIGNAL_LIMIT = 5_000;

export interface MemoDeskSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** MEMO_TERM_DAYS. Absent: 60. */
  settings?: Partial<MemoSettings>;
  /** Product performance, every piece: views and the 28-day pace. Absent or failing: the store's own sales give the pace. */
  products?: () => Promise<ProductPerformance | null>;
  /** Open to buy's plan, for each category's room this month. Absent or failing: no budget is read. */
  openToBuy?: () => Promise<OpenToBuy | null>;
  /** The instance's coverage, so bookings and quotes not connected aren't read as no interest. */
  coverage?: () => Promise<InstanceCoverage>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], w: { from: string; to: string }): Promise<PaceRead> {
  const part = await memory.eventsBetween(organizationId, types, w.from, w.to, MEMO_MAX_EVENTS + 1);
  const events = (part.slice(0, MEMO_MAX_EVENTS) as StoredEvent[]).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  return { events, truncated: part.length > MEMO_MAX_EVENTS };
}

const quiet = async <T>(work: (() => Promise<T>) | undefined): Promise<T | null> => (work ? await work().catch(() => null) : null);

/** Whether a feed is read: connected (or sent another way) and shown. Unknown without coverage. */
const readsFeed = (feed: FeedCoverage | undefined): boolean | undefined => (feed ? feed.state !== "not_connected" : undefined);

/** Reads what the desk needs and builds it as of now. */
export async function readMemoDesk(sources: MemoDeskSources): Promise<MemoDesk> {
  const { memory, organizationId: org, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const w = memoWindows(now);
  const [stock, memos, sales, first, appointments, quotes, products, openToBuy, coverage] = await Promise.all([
    read(memory, org, MEMO_STOCK_TYPES, w.history),
    read(memory, org, MEMO_TYPES, w.history),
    read(memory, org, MEMO_SALE_TYPES, w.history),
    memory.eventsBetween(org, MEMO_SALE_TYPES, new Date(0).toISOString(), w.history.to, 1),
    read(memory, org, MEMO_APPOINTMENT_TYPES, w.appointments),
    memory.recentSignals(org, QUOTE_SIGNAL_LIMIT, MEMO_QUOTE_SIGNAL_KINDS),
    quiet(sources.products),
    quiet(sources.openToBuy),
    quiet(sources.coverage),
  ]);
  const appointmentsRead = readsFeed(coverage?.feeds.appointments);
  const quotesRead = readsFeed(coverage?.feeds.custom_deals);
  return buildMemoDesk({
    organizationId: org,
    timeZone,
    now: now.toISOString(),
    stock,
    memos,
    sales,
    firstSale: (first[0] as StoredEvent | undefined) ?? null,
    appointments,
    quotes,
    products,
    openToBuy,
    ...(appointmentsRead !== undefined || quotesRead !== undefined
      ? { known: { ...(appointmentsRead !== undefined ? { appointments: appointmentsRead } : {}), ...(quotesRead !== undefined ? { quotes: quotesRead } : {}) } }
      : {}),
    ...(sources.settings ? { settings: sources.settings } : {}),
  });
}

export function createMemoDesk(options: MemoDeskSources) {
  const settings = memoSettings(options.settings ?? {});
  const sources: MemoDeskSources = { ...options, settings };
  return {
    settings,
    /** The desk as of now. */
    async report(): Promise<MemoDesk> {
      return readMemoDesk(sources);
    },
    /** The brief's section: pieces due back within MEMO_BRIEF_DAYS or overdue. Null with none. */
    async brief(): Promise<BriefMemoDesk | null> {
      return briefMemoDesk(await readMemoDesk(sources));
    },
    /** Overdue returns and the top conversions inside the budget, for the money list. Null without memo stock. */
    async forMoneyList(): Promise<MemoForMoneyList | null> {
      const desk = await readMemoDesk(sources);
      return desk.status === "no_data" ? null : memoForMoneyList(desk);
    },
    /** For MEMO_TERM_DAYS's calibration: the days from memo date to due-back day of each memo in [from, to) whose system gives its own. */
    async termDays(from: string, to: string): Promise<number[]> {
      const [stock, memos] = await Promise.all([read(options.memory, options.organizationId, MEMO_STOCK_TYPES, { from, to }), read(options.memory, options.organizationId, MEMO_TYPES, { from, to })]);
      return memoTermDays({ stock, memos, timeZone: options.timeZone }, Date.parse(to));
    },
  };
}

export type MemoDeskService = ReturnType<typeof createMemoDesk>;

/** The desk as served: its views say "not connected" when nothing that reads them is. */
export type ServedMemoDesk = MemoDesk & { viewsCoverage?: string };

/**
 * The desk with the coverage of what it reads beyond memo stock (which coverReport withholds as a whole): with Google
 * Analytics not connected, a piece's views are not known, never 0.
 */
export function coverMemoDesk(report: MemoDesk, products: FeedCoverage | undefined): ServedMemoDesk {
  const analytics = products?.notConnected.filter((n) => n.group === "analytics") ?? [];
  if (report.known.views || !analytics.length) return report;
  const words = `Product views: ${notConnectedText(analytics)}. A memo piece's views are not known, not 0.`;
  return { ...report, viewsCoverage: words, missing: [...report.missing, words], text: `${report.text}\n${words}` };
}

/**
 * Context for the agent runtime: when a request asks about memo stock, the desk's summary and the pieces due: SKUs,
 * vendors, days and dollars, never a customer.
 */
export function memoDeskContext(service: Pick<MemoDeskService, "report">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksMemo(request)) return null;
    const [desk, feeds] = await Promise.all([service.report(), coverage ? coverage().then((c) => c.feeds).catch(() => undefined) : undefined]);
    const served = coverMemoDesk(desk, feeds?.products);
    return served.text;
  };
}
