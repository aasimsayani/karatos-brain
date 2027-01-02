import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksVendors,
  briefVendorDesk,
  buildVendorDesk,
  vendorLatenessSample,
  vendorSettings,
  vendorsForMoneyList,
  vendorWindows,
  VENDOR_HISTORY_DAYS,
  VENDOR_INVOICE_TYPES,
  VENDOR_MAX_EVENTS,
  VENDOR_ORDER_TYPES,
  VENDOR_SALE_TYPES,
  VENDOR_STOCK_TYPES,
  type BriefVendorDesk,
  type InstanceCoverage,
  type MemoDesk,
  type OpenToBuy,
  type PaceRead,
  type ProductPerformance,
  type VendorDesk,
  type VendorSettings,
  type VendorsForMoneyList,
} from "@karatos/retail";

/**
 * The vendor desk on a running instance: reading two years of purchase orders (the buying department's and Cin7 Core's
 * and NetSuite's own records), supplier invoice and memo lines and receipts, and a year of sales, with product
 * performance's stock on hand, the memo desk's memo sell-through and open to buy's reorders, and building the desk each
 * time it is read; the brief's section, the money list's vendor_action entries and the context Slack agents get.
 * Read-only: nothing is ordered, disputed or sent, no vendor is contacted, and no write is declared. See
 * docs/vendor-desk.md.
 */

const DAY_MS = 86_400_000;

export interface VendorDeskSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** PO_LATE_GRACE_DAYS and the compliance check's WARRANTY_REVIEW_DAYS. Absent: 3 and 90. */
  settings?: Partial<VendorSettings>;
  /** Product performance, every piece: categories and stock on hand. Absent or failing: stock on hand isn't known. */
  products?: () => Promise<ProductPerformance | null>;
  /** The memo desk, for memo vendors' memo sell-through. Absent or failing: none read. */
  memo?: () => Promise<MemoDesk | null>;
  /** Open to buy, for the categories it says to reorder. Absent or failing: none read. */
  openToBuy?: () => Promise<OpenToBuy | null>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], w: { from: string; to: string }): Promise<PaceRead> {
  const part = await memory.eventsBetween(organizationId, types, w.from, w.to, VENDOR_MAX_EVENTS + 1);
  const events = (part.slice(0, VENDOR_MAX_EVENTS) as StoredEvent[]).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  return { events, truncated: part.length > VENDOR_MAX_EVENTS };
}

const quiet = async <T>(work: (() => Promise<T>) | undefined): Promise<T | null> => (work ? await work().catch(() => null) : null);

/** Reads what the desk needs and builds it as of now. */
export async function readVendorDesk(sources: VendorDeskSources): Promise<VendorDesk> {
  const { memory, organizationId: org, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const w = vendorWindows(now);
  const [orders, invoices, stock, sales, first, products, memo, openToBuy] = await Promise.all([
    read(memory, org, VENDOR_ORDER_TYPES, w.history),
    read(memory, org, VENDOR_INVOICE_TYPES, w.history),
    read(memory, org, VENDOR_STOCK_TYPES, w.history),
    read(memory, org, VENDOR_SALE_TYPES, w.sales),
    memory.eventsBetween(org, VENDOR_SALE_TYPES, new Date(0).toISOString(), w.sales.to, 1),
    quiet(sources.products),
    quiet(sources.memo),
    quiet(sources.openToBuy),
  ]);
  return buildVendorDesk({
    organizationId: org,
    timeZone,
    now: now.toISOString(),
    orders,
    invoices,
    stock,
    sales,
    firstSale: (first[0] as StoredEvent | undefined) ?? null,
    products,
    memo,
    openToBuy,
    ...(sources.settings ? { settings: sources.settings } : {}),
  });
}

export function createVendorDesk(options: VendorDeskSources) {
  const settings = vendorSettings(options.settings ?? {});
  const sources: VendorDeskSources = { ...options, settings };
  return {
    settings,
    /** The desk as of now. */
    async report(): Promise<VendorDesk> {
      return readVendorDesk(sources);
    },
    /** The brief's section: late orders, over-billed lines and warranty gaps. Null with none. */
    async brief(): Promise<BriefVendorDesk | null> {
      return briefVendorDesk(await readVendorDesk(sources));
    },
    /** Late orders to chase and over-billed lines to dispute, for the money list. Null without purchase orders or supplier lines. */
    async forMoneyList(): Promise<VendorsForMoneyList | null> {
      return vendorsForMoneyList(await readVendorDesk(sources));
    },
    /** For PO_LATE_GRACE_DAYS's calibration: days past its expected date each order received late in [from, to) came in. */
    async lateness(from: string, to: string): Promise<number[]> {
      const orders = await read(options.memory, options.organizationId, VENDOR_ORDER_TYPES, { from: new Date(Date.parse(from) - VENDOR_HISTORY_DAYS * DAY_MS).toISOString(), to });
      return vendorLatenessSample(orders.events, options.timeZone, from, to);
    },
  };
}

export type VendorDeskService = ReturnType<typeof createVendorDesk>;

/**
 * Context for the agent runtime: when a request asks about vendors or purchase orders, the desk's summary: vendors
 * (businesses), orders, days and dollars, never a person or contact detail.
 */
export function vendorDeskContext(service: Pick<VendorDeskService, "report">, _coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksVendors(request)) return null;
    return (await service.report()).text;
  };
}
