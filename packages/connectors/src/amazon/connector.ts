import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import {
  AMAZON_REPORT_DAYS,
  AMAZON_SETTLE_MS,
  AMAZON_SETTLEMENT_REPORT,
  AMAZON_TRANSACTION_RANGE_DAYS,
  AmazonApiError,
  AmazonConfigError,
  AmazonDocumentTooLargeError,
  amazonClient,
  amazonTimeMs,
  type AmazonClient,
  type AmazonClientOptions,
} from "./client.js";
import {
  AmazonShapeError,
  amazonListingEvents,
  amazonListingUpdated,
  amazonListingsPage,
  amazonOrderEvents,
  amazonPage,
  amazonReportText,
  amazonReportsPage,
  amazonReturnEvent,
  amazonSettlementEvents,
  amazonStockEvent,
  amazonTransactionEvent,
  amazonUnreadableSettlement,
  type AmazonBrainEvent,
  type AmazonContext,
} from "./normalize.js";

/**
 * Reads, in turn, the orders Amazon last updated in a range of time, the
 * transactions it posted in the same range (in steps of up to 179 days,
 * since Amazon answers nothing for a wider one), and the marketplace's
 * stock in Amazon's warehouses as it stands now. The range is the last two
 * years on the historical import, and on each incremental pass the time
 * since the last pass ended, less AMAZON_OVERLAP_DAYS, since Amazon can
 * post a transaction up to two days late. Unchanged records are duplicates.
 *
 * Then, in every pass, two more streams, each skipped on its own with a
 * notice when the app can't read it, so orders, transactions and stock
 * always sync:
 *
 * - listings: every listing the seller has in the marketplace, 20 a page,
 *   oldest update first. Amazon pages through at most 1,000 listings of
 *   one search, so past that a new search starts from the last update time
 *   read (a second early; listings read twice are duplicates). Read only
 *   when AMAZON_SP_SELLER_ID is set and the app has a role that reaches
 *   the Listings Items API.
 * - settlements: the settlement reports Amazon finished in the pass's range
 *   (no older than the 89 days Amazon keeps them), a page of up to ten a
 *   batch, each read in turn: its document's address, then the file,
 *   unzipped if it is gzip, read as tab-separated rows. Amazon makes these on its own schedule; nothing
 *   is ever asked to be made.
 *
 * Customer returns come from the refund transactions read above, so no
 * report is requested (createReport is a POST, and isn't used).
 */

/** Declared so they can be gated and audited; none runs while writes are off, and the client sends only GETs. */
export const AMAZON_WRITES: WriteAction[] = [
  { integration: "amazon", name: "update_listing_quantity", description: "Change how many units a merchant-fulfilled listing offers", kind: "update", approval: "each", dailyCap: 20 },
  { integration: "amazon", name: "update_listing_price", description: "Change a listing's price", kind: "update", approval: "each", dailyCap: 10 },
];

/** The historical import reads this many days. */
export const AMAZON_HISTORY_DAYS = 731;
/** An incremental pass with no earlier pass to follow reads this many days. */
export const AMAZON_FIRST_PASS_DAYS = 7;
/** Each incremental pass starts this many days before the last pass ended. */
export const AMAZON_OVERLAP_DAYS = 2;

export const AMAZON_STEPS = ["orders", "transactions", "inventory", "listings", "settlements", "done"] as const;
type Step = (typeof AMAZON_STEPS)[number];
/** The streams a pass can skip when the app can't read them. */
export const AMAZON_OPTIONAL_STREAMS = ["listings", "settlements"] as const;
export type AmazonOptionalStream = (typeof AMAZON_OPTIONAL_STREAMS)[number];

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface AmazonCursor {
  pass: "historical" | "incremental";
  step: Step;
  /** The list's token for the next page, or null for the first. */
  token: string | null;
  /** The pass's range, ISO times in UTC, fixed when the pass starts. */
  after: string;
  before: string;
  /** Where the transactions step's current range of up to 179 days starts. */
  window: string;
  /** While reading listings past Amazon's 1,000-listing limit: the update time the current search starts from. */
  since?: string;
  /** The streams this pass skipped, because the app can't read them. */
  skipped?: AmazonOptionalStream[];
}

export interface AmazonConnectorOptions extends AmazonClientOptions {
  /** Injected client, for tests; built from the other options otherwise. */
  client?: AmazonClient;
  /** The most listings Amazon pages through for one search; AMAZON_LISTING_LIMIT unless a test sets it lower. */
  listingLimit?: number;
  /** Told when a pass skips listings or settlements, with why and what to do. Must not throw. */
  notice?: (message: string) => void;
}

/** What the notice says when a stream is skipped. */
export const AMAZON_SKIPPED = {
  noSeller: "Amazon listings skipped: AMAZON_SP_SELLER_ID isn't set. Set it to the seller's merchant token (Seller Central, Settings, Account Info, Merchant Token) to read listings",
  listings:
    "Amazon listings skipped: the SP-API app has no role that reads listings, so only orders, transactions, stock and settlements were read. Add the Product Listing role (or Inventory and Order Tracking) to the app and authorize it again to read listings",
  settlements: "Amazon settlement reports skipped: the SP-API app can't read reports. Give it the Finance and Accounting role and authorize it again to read settlements",
} as const;

/** Amazon turning a read down for want of a role: a 403 the client didn't fix by renewing the token. */
const missingRole = (error: unknown) => error instanceof AmazonApiError && error.status === 403;

const DAY_MS = 86_400_000;
/** The most listings Amazon pages through for one search. */
export const AMAZON_LISTING_LIMIT = 1000;
const iso = (ms: number) => new Date(ms).toISOString();

export function parseAmazonCursor(raw: string | null): AmazonCursor | null {
  if (raw === null) return null;
  const c = JSON.parse(raw) as AmazonCursor;
  const after = amazonTimeMs(c?.after);
  const before = amazonTimeMs(c?.before);
  const window = amazonTimeMs(c?.window);
  if (
    !c ||
    (c.pass !== "historical" && c.pass !== "incremental") ||
    !AMAZON_STEPS.includes(c.step) ||
    (c.token !== null && typeof c.token !== "string") ||
    (c.token !== null && c.step === "done") ||
    (c.since !== undefined && (c.step !== "listings" || Number.isNaN(amazonTimeMs(c.since)))) ||
    (c.skipped !== undefined && (!Array.isArray(c.skipped) || c.skipped.some((x) => !AMAZON_OPTIONAL_STREAMS.includes(x)))) ||
    // A time that can't be read fails every comparison: NaN < x is false.
    !(after < before) ||
    Number.isNaN(window) ||
    window < after ||
    window >= before
  ) {
    throw new Error("Amazon checkpoint is not in the expected shape");
  }
  return c;
}

export function amazonConnector(options: AmazonConnectorOptions): Connector {
  const client = options.client ?? amazonClient(options);
  const now = options.now ?? Date.now;
  const notice = options.notice ?? (() => {});
  const listingLimit = options.listingLimit ?? AMAZON_LISTING_LIMIT;

  async function* pages(mode: "historical" | "incremental", context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseAmazonCursor(context.cursor);
    const at = now();
    const before = at - AMAZON_SETTLE_MS;
    const earliest = at - AMAZON_HISTORY_DAYS * DAY_MS;
    let cursor: AmazonCursor;
    if (mode === "historical") {
      // A finished import stays finished; an interrupted one resumes.
      cursor = saved?.pass === "historical" ? saved : { pass: "historical", step: "orders", token: null, after: iso(earliest), before: iso(before), window: iso(earliest) };
    } else if (saved && saved.step !== "done" && saved.pass === "incremental") {
      cursor = saved;
    } else {
      // Follow on from the last finished pass, whichever kind it was.
      const follow = saved?.step === "done" ? amazonTimeMs(saved.before) - AMAZON_OVERLAP_DAYS * DAY_MS : at - AMAZON_FIRST_PASS_DAYS * DAY_MS;
      const after = Math.max(Math.min(follow, before - 60_000), earliest);
      cursor = { pass: "incremental", step: "orders", token: null, after: iso(after), before: iso(before), window: iso(after) };
    }
    // A stock page token lasts 30 seconds, so a resumed stock step starts over; its counts are duplicates.
    if (cursor.step === "inventory") cursor = { ...cursor, token: null };

    while (cursor.step !== "done") {
      const ctx: AmazonContext = { receivedAt: new Date(now()).toISOString() };
      let events: AmazonBrainEvent[];
      let next: AmazonCursor;
      if (cursor.step === "orders") {
        const page = amazonPage(await client.orders({ after: cursor.after, before: cursor.before }, cursor.token), "orders");
        events = page.items.flatMap((o) => amazonOrderEvents(o, ctx));
        next = page.next ? { ...cursor, token: page.next } : { ...cursor, step: "transactions", token: null, window: cursor.after };
      } else if (cursor.step === "transactions") {
        const end = Math.min(amazonTimeMs(cursor.window) + AMAZON_TRANSACTION_RANGE_DAYS * DAY_MS, amazonTimeMs(cursor.before));
        const page = amazonPage(await client.transactions({ after: cursor.window, before: iso(end) }, cursor.token), "transactions");
        events = page.items.flatMap((t) => [amazonTransactionEvent(t, ctx), amazonReturnEvent(t, ctx)].filter((e): e is AmazonBrainEvent => e !== null));
        if (page.next) next = { ...cursor, token: page.next };
        else if (end < amazonTimeMs(cursor.before)) next = { ...cursor, token: null, window: iso(end) };
        else next = { ...cursor, step: "inventory", token: null, window: cursor.after };
      } else if (cursor.step === "inventory") {
        const page = amazonPage(await client.inventory(cursor.token), "inventory");
        events = page.items.flatMap((s) => amazonStockEvent(s, ctx) ?? []);
        next = page.next ? { ...cursor, token: page.next } : { ...cursor, step: "listings", token: null, window: cursor.after };
      } else if (cursor.step === "listings") {
        ({ events, next } = await listingsPage(cursor, ctx));
      } else {
        ({ events, next } = await settlementsBatch(cursor, ctx, at));
      }
      cursor = next;
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  /** The pass moves on from a stream, noting it as skipped when it was. */
  function moveOn(cursor: AmazonCursor, step: Step, skipped?: AmazonOptionalStream): AmazonCursor {
    const { since: _since, ...rest } = cursor;
    const list = skipped ? [...(cursor.skipped ?? []).filter((x) => x !== skipped), skipped] : cursor.skipped;
    return { ...rest, step, token: null, ...(list ? { skipped: list } : {}) };
  }

  /** One page of listings, and where the pass goes next. An app that can't read them moves on to settlements without them. */
  async function listingsPage(cursor: AmazonCursor, ctx: AmazonContext): Promise<{ events: AmazonBrainEvent[]; next: AmazonCursor }> {
    if (!client.canReadListings) {
      notice(AMAZON_SKIPPED.noSeller);
      return { events: [], next: moveOn(cursor, "settlements", "listings") };
    }
    let page;
    try {
      page = amazonListingsPage(await client.listings({ token: cursor.token, since: cursor.since }));
    } catch (error) {
      if (!missingRole(error)) throw error;
      notice(AMAZON_SKIPPED.listings);
      return { events: [], next: moveOn(cursor, "settlements", "listings") };
    }
    const events = page.items.flatMap((item) => amazonListingEvents(item, client.marketplaceId, ctx));
    if (page.next) return { events, next: { ...cursor, token: page.next } };
    // Past Amazon's 1,000-listing limit, search again from the last update read, a second early in case others share it.
    const last = page.items.map((item) => amazonListingUpdated(item, client.marketplaceId)).filter((t): t is string => t !== undefined).at(-1);
    const from = last ? new Date(Date.parse(last) - 1000).toISOString() : undefined;
    const progressed = from !== undefined && (cursor.since === undefined || from > cursor.since);
    if (page.total !== undefined && page.total > listingLimit && progressed) return { events, next: { ...cursor, token: null, since: from } };
    return { events, next: moveOn(cursor, "settlements") };
  }

  /**
   * One page of settlement reports as a batch, each report's file read in
   * turn, and where the pass goes next. A page holds at most
   * AMAZON_REPORT_PAGE_SIZE reports, so a pass cut off mid-page reads only
   * those again (duplicates). An app that can't read reports finishes the
   * pass without them.
   */
  async function settlementsBatch(cursor: AmazonCursor, ctx: AmazonContext, at: number): Promise<{ events: AmazonBrainEvent[]; next: AmazonCursor }> {
    const earliest = Math.max(amazonTimeMs(cursor.after), at - AMAZON_REPORT_DAYS * DAY_MS);
    // A pass's range always starts at least a minute before it ends, and Amazon's 89 days reach further back than that.
    const range = { after: iso(earliest), before: cursor.before };
    let page;
    try {
      page = amazonReportsPage(await client.reports(cursor.token ? { token: cursor.token } : { range }));
    } catch (error) {
      if (missingRole(error)) {
        notice(AMAZON_SKIPPED.settlements);
        return { events: [], next: moveOn(cursor, "done", "settlements") };
      }
      // Amazon's next page token may not outlast a sync cut off part way, so a turned-down one starts the reports again; those read are duplicates.
      if (cursor.token && error instanceof AmazonApiError && error.status === 400) return { events: [], next: moveOn(cursor, "settlements") };
      throw error;
    }
    const reports = page.items.filter(
      (r) => r.reportType === AMAZON_SETTLEMENT_REPORT && r.processingStatus === "DONE" && typeof r.reportDocumentId === "string" && (!Array.isArray(r.marketplaceIds) || r.marketplaceIds.includes(client.marketplaceId)),
    );
    const events: AmazonBrainEvent[] = [];
    for (const report of reports) events.push(...(await settlementEvents(report, ctx)));
    return { events, next: page.next ? { ...cursor, token: page.next } : moveOn(cursor, "done") };
  }

  /** A settlement report's events; one that can't be read is one dead-lettered event, and the pass carries on. */
  async function settlementEvents(report: Record<string, unknown>, ctx: AmazonContext): Promise<AmazonBrainEvent[]> {
    const reportId = typeof report.reportId === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(report.reportId) ? report.reportId : "unknown";
    const sctx = { ...ctx, reportId };
    try {
      const document = await client.reportDocument(report.reportDocumentId as string);
      const file = await client.download(document.url as string);
      return amazonSettlementEvents(amazonReportText(file.bytes, document.compressionAlgorithm, file.charset), sctx);
    } catch (error) {
      if (error instanceof AmazonDocumentTooLargeError || error instanceof AmazonShapeError || error instanceof AmazonConfigError) return [amazonUnreadableSettlement(error.message, sctx)];
      throw error;
    }
  }

  return {
    source: "amazon",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    writes: AMAZON_WRITES,
  };
}
