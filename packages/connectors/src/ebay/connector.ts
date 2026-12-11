import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import {
  EBAY_HISTORY_YEARS,
  EBAY_INVENTORY_PAGE_SIZE,
  EBAY_INVENTORY_READ_SCOPE,
  EBAY_MAX_PAGE,
  EBAY_MAX_RANGE_DAYS,
  EBAY_OFFER_PAGE_SIZE,
  EbayApiError,
  ebayClient,
  ebaySku,
  ebayTimeMs,
  type EbayClient,
  type EbayClientOptions,
  type EbayOrderField,
} from "./client.js";
import { ebayInventoryPage, ebayListingEvents, ebayOffersPage, ebayPage, ebayPageEvents, type EbayBrainEvent, type EbayContext, type EbayRecord } from "./normalize.js";

/**
 * Reads one seller's eBay orders, a month-long window at a time, then the
 * seller's listings. The historical import reads every order created in the
 * two years getOrders reaches; incremental syncs read the orders changed
 * since the previous pass ended, less EBAY_OVERLAP_MS so nothing saved
 * mid-pass is missed.
 *
 * getOrders pages by offset. An order changed while a window is read can
 * leave it and shift the rest back, so each next page starts
 * EBAY_OFFSET_OVERLAP orders early; orders read twice are duplicates.
 *
 * Listings come after the orders in every pass, as Etsy's and Amazon's
 * stock does: each inventory item, a page at a time, with the offers of
 * each of its SKUs. eBay gives no time an item changed, so every pass reads
 * them all, and an unchanged one is a duplicate. A refresh token the seller
 * didn't agree to sell.inventory.readonly with can't read them: the pass
 * skips them, says so through `notice`, and its orders are kept.
 */

/**
 * Declared so they can be gated and audited; none runs while writes are off,
 * and the access token only holds the read scope. Each changes what buyers
 * see or are told, so each needs a named person's approval.
 */
export const EBAY_WRITES: WriteAction[] = [
  { integration: "ebay", name: "set_listing_quantity", description: "Set how many of a piece an eBay listing offers, so a piece sold in the store can't sell again online", kind: "update", approval: "each", dailyCap: 20 },
  { integration: "ebay", name: "set_listing_price", description: "Change the price of an eBay listing", kind: "update", approval: "each", dailyCap: 10 },
  { integration: "ebay", name: "add_tracking", description: "Add a shipment's tracking number to an eBay order", kind: "append", approval: "each", dailyCap: 20 },
];

/** Each incremental pass starts this long before the previous one ended. */
export const EBAY_OVERLAP_MS = 15 * 60_000;
/** Orders each next page re-reads, in case changed orders shifted the rest back. */
export const EBAY_OFFSET_OVERLAP = 20;
/** How far back an incremental sync with no checkpoint looks. */
export const EBAY_INCREMENTAL_LOOKBACK_DAYS = 7;

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface EbayCursor {
  pass: "historical" | "incremental";
  done: boolean;
  /** The time the pass filters on: creation for the import, last change for incremental syncs. */
  field: EbayOrderField;
  /** The start of the pass, an ISO time. */
  from: string;
  /** The end of the pass. */
  until: string;
  /** The start of the window being read. */
  windowStart: string;
  /** Orders already read in the window. */
  offset: number;
  /** What the pass is reading: its orders (the default, so a checkpoint from before listings reads them), then its listings. */
  step?: "orders" | "listings";
  /** The page of inventory items to read next, while reading listings. */
  page?: number;
  /** Set once a pass skipped its listings because the token can't read them. */
  listingsSkipped?: true;
}

export interface EbayConnectorOptions extends EbayClientOptions {
  historyYears?: number;
  now?: () => Date;
  /** Injected client, for tests; built from the other options otherwise. */
  client?: EbayClient;
  /** Told when a pass skips the listings, with why and what to do. Must not throw. */
  notice?: (message: string) => void;
}

/** What the notice says when a token can't read listings. */
export const EBAY_LISTINGS_SKIPPED = `eBay listings skipped: the eBay account didn't agree to ${EBAY_INVENTORY_READ_SCOPE}, so only orders were read. Connect the eBay account again, agreeing to it as well, to read listings`;

/** A token that can't read listings: eBay turned down the scope at the refresh, or the read itself. */
const cannotReadListings = (error: unknown) => error instanceof EbayApiError && (error.code === "invalid_scope" || error.status === 403);

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

export function parseEbayCursor(raw: string | null): EbayCursor | null {
  if (raw === null) return null;
  const c = JSON.parse(raw) as EbayCursor;
  if (
    !c ||
    (c.pass !== "historical" && c.pass !== "incremental") ||
    typeof c.done !== "boolean" ||
    (c.field !== "creationdate" && c.field !== "lastmodifieddate") ||
    ![c.from, c.until, c.windowStart].every((t) => !Number.isNaN(ebayTimeMs(t))) ||
    // The window's start lies within the pass, which also means the pass doesn't end before it starts.
    ebayTimeMs(c.windowStart) < ebayTimeMs(c.from) ||
    ebayTimeMs(c.windowStart) > ebayTimeMs(c.until) ||
    !Number.isSafeInteger(c.offset) ||
    c.offset < 0 ||
    (c.step !== undefined && c.step !== "orders" && c.step !== "listings") ||
    (c.page !== undefined && (!Number.isSafeInteger(c.page) || c.page < 0 || c.page > EBAY_MAX_PAGE)) ||
    (c.listingsSkipped !== undefined && c.listingsSkipped !== true)
  ) {
    throw new Error("eBay checkpoint is not in the expected shape");
  }
  return c;
}

export function ebayConnector(options: EbayConnectorOptions): Connector {
  const client = options.client ?? ebayClient(options);
  const now = options.now ?? (() => new Date());
  const notice = options.notice ?? (() => {});
  // getOrders reaches back two years at most, so a longer history can't be read.
  const historyYears = Math.min(options.historyYears ?? EBAY_HISTORY_YEARS, EBAY_HISTORY_YEARS);
  /** The oldest time getOrders takes, with a day to spare. */
  const oldest = () => {
    const first = now();
    first.setUTCFullYear(first.getUTCFullYear() - historyYears);
    return first.getTime() + DAY_MS;
  };

  function start(pass: EbayCursor["pass"], field: EbayOrderField, fromMs: number): EbayCursor {
    const until = now().getTime();
    const from = iso(Math.min(Math.max(fromMs, oldest()), until - 1));
    return { pass, done: false, field, from, until: iso(until), windowStart: from, offset: 0 };
  }

  function startIncremental(previous: EbayCursor | null): EbayCursor {
    const from = previous ? ebayTimeMs(previous.until) - EBAY_OVERLAP_MS : now().getTime() - EBAY_INCREMENTAL_LOOKBACK_DAYS * DAY_MS;
    return start("incremental", "lastmodifieddate", from);
  }

  async function* pages(mode: "historical" | "incremental", context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseEbayCursor(context.cursor);
    let cursor: EbayCursor;
    if (mode === "historical") {
      // A finished import stays finished; an interrupted one resumes.
      cursor = saved?.pass === "historical" ? saved : start("historical", "creationdate", oldest());
    } else {
      cursor = saved?.pass === "incremental" && !saved.done ? saved : startIncremental(saved);
    }

    while (!cursor.done) {
      if (cursor.step === "listings") {
        const { events, next } = await listingsPage(cursor);
        cursor = next;
        yield { events, cursor: JSON.stringify(cursor) };
        continue;
      }
      const windowEnd = iso(Math.min(ebayTimeMs(cursor.windowStart) + EBAY_MAX_RANGE_DAYS * DAY_MS, ebayTimeMs(cursor.until)));
      const page = ebayPage(await client.orders({ field: cursor.field, from: cursor.windowStart, until: windowEnd, offset: cursor.offset }));
      const ctx: EbayContext = { receivedAt: now().toISOString() };
      const events = ebayPageEvents(page, ctx);
      const read = cursor.offset + page.orders.length;
      if (page.orders.length && read < page.total) {
        // Never back to where this page started, so paging always moves on.
        cursor = { ...cursor, offset: Math.max(read - EBAY_OFFSET_OVERLAP, cursor.offset + 1) };
      } else if (windowEnd < cursor.until) {
        cursor = { ...cursor, windowStart: windowEnd, offset: 0 };
      } else {
        // The orders are read; the listings come next.
        cursor = { ...cursor, windowStart: cursor.from, offset: 0, step: "listings", page: 0 };
      }
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  /** Every offer of a SKU, page by page. */
  async function offersOf(sku: string): Promise<EbayRecord[]> {
    const offers: EbayRecord[] = [];
    for (let page = 0; page <= EBAY_MAX_PAGE; page++) {
      const read = ebayOffersPage(await client.offers(sku, page));
      offers.push(...read.records);
      if (!read.records.length || (page + 1) * EBAY_OFFER_PAGE_SIZE >= read.total) break;
    }
    return offers;
  }

  /** One page of inventory items with their offers, and where the pass goes next. A token that can't read them ends the pass without them. */
  async function listingsPage(cursor: EbayCursor): Promise<{ events: EbayBrainEvent[]; next: EbayCursor }> {
    const page = cursor.page ?? 0;
    const finished = (skipped: boolean): EbayCursor => {
      const { step: _step, page: _page, listingsSkipped: _skipped, ...rest } = cursor;
      return { ...rest, done: true, ...(skipped ? { listingsSkipped: true as const } : {}) };
    };
    try {
      const read = ebayInventoryPage(await client.inventoryItems(page));
      const ctx: EbayContext = { receivedAt: now().toISOString() };
      const events: EbayBrainEvent[] = [];
      for (const item of read.records) {
        const sku = ebaySku(item.sku);
        // An item with no SKU eBay would take can't be asked about, and gives nothing.
        if (sku) events.push(...ebayListingEvents(item, await offersOf(sku), ctx));
      }
      const more = read.records.length > 0 && (page + 1) * EBAY_INVENTORY_PAGE_SIZE < read.total && page < EBAY_MAX_PAGE;
      return { events, next: more ? { ...cursor, page: page + 1 } : finished(false) };
    } catch (error) {
      if (!cannotReadListings(error)) throw error;
      notice(EBAY_LISTINGS_SKIPPED);
      return { events: [], next: finished(true) };
    }
  }

  return {
    source: "ebay",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    writes: EBAY_WRITES,
  };
}
