import type { StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { warrantyGaps, WARRANTY_REVIEW_DAYS, type WarrantyLine } from "./departments/compliance.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { OTB_ORDER_TYPES, purchaseOrderLeadDays, type OpenToBuy } from "./open-to-buy.js";
import { medianOf, p90Of } from "./repair-desk.js";
import type { MemoDesk, MemoWindows } from "./memo-desk.js";
import type { PaceRead } from "./sales-pace.js";
import type { ProductPerformance } from "./product-performance.js";

/**
 * The vendor desk: how each vendor (a business the store buys from) is doing, from what the buying department already
 * brings in: purchase orders (`purchase_order.created` and `.received`, and Cin7 Core's and NetSuite's own records),
 * supplier invoice lines (`supplier_invoice.line_imported`, with the compliance department's warranty statement check),
 * owned receipts naming a vendor, and sales. Per vendor: open purchase orders and their value at cost; the late ones
 * (past their expected date, or past the vendor's median lead time when there is none, by more than PO_LATE_GRACE_DAYS);
 * lead time (median and 90th percentile, order to receipt, over 365 days, open to buy's own measure); fill rate (units
 * received against ordered, and orders closed short); invoice accuracy (each invoice line's unit cost against its
 * purchase order's, with the money over-billed); warranty statement gaps; sell-through of its pieces over 90 and 365
 * days (product performance's stock on hand, the store's own sales), and, for a memo vendor, the memo desk's memo
 * sell-through; spend over 90 and 365 days; and a reliability ranking with its formula. Actions, each with a named rule
 * and its evidence: chase a late order, dispute an over-billed line, reorder from the more reliable vendor where open to
 * buy says to reorder, ask for the warranty statement. Anything not on record is "not known", never 0.
 *
 * Read-only: KaratOS orders, disputes and sends nothing, and contacts no vendor. See docs/vendor-desk.md.
 */

const DAY_MS = 86_400_000;
const CITED = 20;

// ---------------------------------------------------------------------------
// Settings

/** PO_LATE_GRACE_DAYS: days past its expected date (or the vendor's usual lead time) an open order may run before it is late. */
export const PO_LATE_GRACE_DAYS = 3;
export const PO_LATE_GRACE_DAYS_RANGE = { min: 0, max: 30 } as const;
/** Days of purchase orders, invoice lines, receipts and sales read. */
export const VENDOR_HISTORY_DAYS = 730;
/** Days lead time, on-time rate, fill rate and invoice accuracy are measured over. */
export const VENDOR_MEASURE_DAYS = 365;
/** Sell-through and spend windows, in days. */
export const VENDOR_WINDOWS = [90, 365] as const;
/** How the reliability score weighs each part it has. */
export const VENDOR_WEIGHTS = { onTime: 0.4, fill: 0.3, accuracy: 0.3 } as const;
/** The most events of each kind read. */
export const VENDOR_MAX_EVENTS = 50_000;
/** What the money list takes. */
export const VENDOR_MONEY_CHASES = 10;
export const VENDOR_MONEY_DISPUTES = 10;

export const VENDOR_RULES = {
  chase: "vendor.chase_late_po",
  dispute: "vendor.dispute_overbilled",
  reorder: "vendor.reorder_from_best",
  warranty: "vendor.ask_warranty_statement",
} as const;
export type VendorActionKind = keyof typeof VENDOR_RULES;

/** What the desk reads. */
export const VENDOR_ORDER_TYPES = OTB_ORDER_TYPES;
export const VENDOR_INVOICE_TYPES = ["supplier_invoice.line_imported"] as const;
export const VENDOR_STOCK_TYPES = ["inventory.received"] as const;
export const VENDOR_SALE_TYPES = ["sale.completed"] as const;

/** Cin7 Core's and NetSuite's purchase order states, as their connectors write them, by what they mean here. */
const BOOKS_RECEIVED: ReadonlySet<string> = new Set(["received", "completed", "complete", "closed", "closed_short", "fully_billed", "billed", "invoiced", "pending_billing", "pending_bill"]);
const BOOKS_NOT_ORDERED: ReadonlySet<string> = new Set(["draft", "voided", "void", "cancelled", "canceled", "deleted", "rejected"]);

export interface VendorSettings {
  /** PO_LATE_GRACE_DAYS. */
  lateGraceDays: number;
  /** WARRANTY_REVIEW_DAYS, the compliance check's own window. */
  warrantyReviewDays: number;
}

/** Settings checked: whole days, the grace within PO_LATE_GRACE_DAYS_RANGE. */
export function vendorSettings(settings: Partial<VendorSettings> = {}): VendorSettings {
  const lateGraceDays = settings.lateGraceDays ?? PO_LATE_GRACE_DAYS;
  const warrantyReviewDays = settings.warrantyReviewDays ?? WARRANTY_REVIEW_DAYS;
  if (!Number.isInteger(lateGraceDays) || lateGraceDays < PO_LATE_GRACE_DAYS_RANGE.min || lateGraceDays > PO_LATE_GRACE_DAYS_RANGE.max) {
    throw new RangeError(`lateGraceDays must be a whole number of days from ${PO_LATE_GRACE_DAYS_RANGE.min} to ${PO_LATE_GRACE_DAYS_RANGE.max}`);
  }
  if (!Number.isInteger(warrantyReviewDays) || warrantyReviewDays < 1) throw new RangeError("warrantyReviewDays must be a whole number of days, 1 or more");
  return { lateGraceDays, warrantyReviewDays };
}

// ---------------------------------------------------------------------------
// Input and output

export interface VendorDeskInput {
  organizationId: string;
  timeZone: string;
  /** When the desk is worked out, ISO 8601. */
  now: string;
  /** VENDOR_ORDER_TYPES over VENDOR_HISTORY_DAYS. */
  orders: PaceRead;
  /** Supplier invoice and memo lines over VENDOR_HISTORY_DAYS. */
  invoices: PaceRead;
  /** Receipts (inventory.received) over VENDOR_HISTORY_DAYS, for the vendor that supplied each piece. */
  stock: PaceRead;
  /** Completed sales over VENDOR_WINDOWS' longest window. */
  sales: PaceRead;
  /** The earliest sale the instance has, so a window before it is "not known", not "nothing sold". */
  firstSale: StoredEvent | null;
  /** Product performance, every piece: its category and stock on hand. Absent or null: stock on hand isn't known. */
  products?: ProductPerformance | null;
  /** The memo desk, for a memo vendor's memo sell-through. Absent or null: none read. */
  memo?: MemoDesk | null;
  /** Open to buy, for the categories it says to reorder. Absent or null: none read. */
  openToBuy?: OpenToBuy | null;
  settings?: Partial<VendorSettings>;
}

export interface VendorSellThroughWindow {
  /** Units of the vendor's pieces sold in the window; null when the sales history doesn't reach it. */
  sold: number | null;
  /** Units of them on hand now, by product performance; null when not known. */
  onHand: number | null;
  /** sold ÷ (sold + on hand), to three places; null when either isn't known or both are 0. */
  rate: number | null;
}

export interface VendorSpendWindow {
  /** What was spent with the vendor in the window; null when nothing of it is on record. */
  cents: number | null;
  /** invoices: its invoice lines (credits taken off); purchase_orders: its orders received, where it has no invoice line on record. */
  from: "invoices" | "purchase_orders" | null;
  formula: string;
}

export interface VendorOpenOrder {
  id: string;
  system: string;
  vendor: string;
  orderedDay: string;
  /** The order's own expected date; null when it gives none. */
  expectedBy: string | null;
  /** When it is due: its expected date, else the order day + the vendor's median lead time (rounded up); null when neither is known. */
  dueDay: string | null;
  dueFrom: "expected" | "lead_time" | null;
  daysOpen: number;
  /** Days past the due day (negative before it); null when no due day is known. */
  daysLate: number | null;
  /** Past the due day by more than PO_LATE_GRACE_DAYS; null when no due day is known. */
  late: boolean | null;
  /** Value at cost: the order's total; null when the order gives none. */
  valueCents: number | null;
  formula: string;
  eventIds: string[];
}

export interface VendorInvoiceCheck {
  lineId: string;
  vendor: string;
  documentNumber: string;
  documentDate: string;
  sku: string;
  quantity: number;
  invoiceUnitCents: number;
  poUnitCents: number;
  poId: string;
  /** Invoice unit cost − purchase order unit cost, per unit. */
  differenceCents: number;
  /** quantity × the difference, when it is over; 0 otherwise. */
  overBilledCents: number;
  formula: string;
  eventIds: string[];
}

export interface VendorWarrantyGap {
  vendor: string;
  documentType: "invoice" | "memo";
  documentNumber: string;
  documentDate: string;
  /** Natural diamond lines on it. */
  lines: number;
  rule: string;
  eventIds: string[];
}

export interface VendorReliability {
  /** Share of orders received on time, fill rate and invoice accuracy, each 0 to 1 or null when not known. */
  parts: { onTime: number | null; fill: number | null; accuracy: number | null };
  /** The weighted mean of the parts it has, × 100, to one place; null with none. */
  score: number | null;
  /** 1 is the most reliable; null when not ranked. */
  rank: number | null;
  formula: string;
}

export interface VendorRow {
  key: string;
  vendor: string;
  systems: string[];
  orders: {
    open: number;
    /** Open orders at their known value at cost. */
    openValueCents: number;
    /** Open orders with no value on record, not in openValueCents. */
    openValueUnknown: number;
    late: number;
    lateValueCents: number;
    /** Open orders whose lateness isn't known: no expected date and no lead time on record. */
    lateUnknown: number;
  };
  leadTime: { received: number; medianDays: number | null; p90Days: number | null };
  onTime: { judged: number; onTime: number; rate: number | null };
  fill: { judged: number; orderedUnits: number; receivedUnits: number; rate: number | null; received: number; closedShort: number };
  invoices: { lines: number; matched: number; atCost: number; over: number; under: number; unmatched: number; accuracy: number | null; overBilledCents: number };
  warrantyGaps: number;
  sellThrough: { d90: VendorSellThroughWindow; d365: VendorSellThroughWindow };
  /** The memo desk's memo sell-through for a memo vendor; null otherwise. */
  memoSellThrough: MemoWindows | null;
  spend: { d90: VendorSpendWindow; d365: VendorSpendWindow };
  reliability: VendorReliability;
  /** Categories of its pieces. */
  categories: string[];
}

export interface VendorAction {
  /** `vda_` and a digest of the kind and the record: the same while the record stands. */
  id: string;
  kind: VendorActionKind;
  rule: string;
  vendor: string;
  vendorKey: string;
  /** The money list's record: an order, an invoice line, a category or a document. */
  recordKind: "purchase_order" | "supplier_invoice_line" | "reorder_category" | "supplier_document";
  recordId: string;
  evidence: string[];
  /** chase: the order at cost; dispute: the money over-billed; reorder: open to buy's reorder at cost; warranty: null. */
  valueCents: number | null;
  formula: string | null;
  nextStep: string;
  dueDay: string | null;
  eventIds: string[];
}

export interface VendorDesk {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  today: string;
  /** no_data: no purchase order or supplier line has ever come in; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  settings: VendorSettings & { measureDays: number; windows: readonly number[]; weights: typeof VENDOR_WEIGHTS };
  totals: {
    vendors: number;
    openOrders: number;
    openValueCents: number;
    openValueUnknown: number;
    lateOrders: number;
    lateValueCents: number;
    overBilledLines: number;
    overBilledCents: number;
    warrantyGaps: number;
    /** Spend over 365 days with every vendor whose spend is known; null when none is. */
    spend365Cents: number | null;
  };
  vendors: VendorRow[];
  /** Vendors with a score, most reliable first. */
  ranking: { rank: number; vendor: string; score: number; formula: string }[];
  openOrders: VendorOpenOrder[];
  invoiceChecks: VendorInvoiceCheck[];
  warrantyGaps: VendorWarrantyGap[];
  actions: VendorAction[];
  known: { stock: boolean; memo: boolean; openToBuy: boolean; invoices: boolean; orderLines: boolean };
  citation: Citation;
  missing: string[];
  notes: string[];
  text: string;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const isDayText = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(Date.parse(`${v}T00:00:00Z`)).toISOString().slice(0, 10) === v;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const words = (category: string) => category.split("_").join(" ");
const rateOrUnknown = (r: number | null) => (r === null ? "not known" : pctText(r));

/** A vendor's name as a key: lowercased, each run of anything but letters and digits one underscore. A scan, never a pattern. */
export function vendorKeyOf(name: string): string {
  let out = "";
  let gap = false;
  for (const ch of name.toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      if (gap && out) out += "_";
      out += ch;
      gap = false;
    } else gap = true;
  }
  return out;
}

/**
 * The vendor a stock receipt names. The point of sale's export writes its Vendor column as a reference,
 * `pos:<profile>:vendor:<name>`, so the name is what follows `:vendor:`; anything else is read as it is.
 */
export function stockVendorName(vendorId: string): string {
  const mark = ":vendor:";
  const at = vendorId.indexOf(mark);
  const name = at < 0 ? vendorId : vendorId.slice(at + mark.length);
  return name.trim() || vendorId;
}

/** The money list's record id: its parts, each written so none can be mistaken for another. */
export const vendorRecordId = (...parts: readonly string[]) => parts.map((p) => encodeURIComponent(p)).join("|");

/** A vendor record id's parts, or null when it isn't one of `count` parts. */
export function vendorRecordSides(id: string, count: number): string[] | null {
  const parts = id.split("|");
  if (parts.length !== count) return null;
  try {
    const out = parts.map((p) => decodeURIComponent(p));
    return out.every((p) => p.length > 0) ? out : null;
  } catch {
    return null;
  }
}

interface PoLine {
  key: string;
  sku: string;
  quantity: number;
  unitCostCents: number | null;
  category: string | null;
}

interface Po {
  key: string;
  id: string;
  system: string;
  vendorKey: string;
  vendor: string;
  from: "buying" | "books";
  orderedAt: number;
  orderedDay: string;
  /** False for a books record with no order date: its order day is when it was first read, so its lead time isn't known. */
  orderDayKnown: boolean;
  expectedBy: string | null;
  valueCents: number | null;
  lines: PoLine[] | null;
  receivedAt: number | null;
  receivedDay: string | null;
  /** Units received by SKU key, across its receipts; null when no receipt names its lines. */
  receivedUnits: Map<string, number> | null;
  closedShort: boolean;
  /** A draft, or voided, cancelled, deleted or rejected: not on order. */
  notOrdered: boolean;
  eventIds: string[];
}

function cite(list: string[], id: string): void {
  if (!list.includes(id)) list.push(id);
}

/** Every purchase order read, by its system and id. */
function readOrders(events: readonly StoredEvent[], now: number, timeZone: string): { orders: Map<string, Po>; unnamed: number } {
  const orders = new Map<string, Po>();
  const unnamedIds = new Set<string>();
  const sorted = events
    .map((event) => durableEvent(event))
    .filter((e) => !payloadGone(e) && !Number.isNaN(Date.parse(e.occurredAt)) && Date.parse(e.occurredAt) <= now)
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.type === b.type ? 0 : a.type === "purchase_order.created" ? -1 : 1) || (a.id < b.id ? -1 : 1));
  for (const e of sorted) {
    const at = Date.parse(e.occurredAt);
    const p = e.payload;
    if (e.type === "purchase_order.created") {
      const id = str(p.poId);
      const name = str(p.vendorName) ?? str(p.vendorId);
      if (!id) continue;
      if (!name || !vendorKeyOf(name)) {
        unnamedIds.add(`${e.source}\u0000${id}`);
        continue;
      }
      const key = `${e.source}\u0000${id}`;
      const lines: PoLine[] = [];
      for (const raw of Array.isArray(p.lines) ? (p.lines as unknown[]) : []) {
        if (!isObject(raw)) continue;
        const sku = str(raw.sku);
        const q = posInt(raw.quantity);
        if (!sku || !q || !stockSkuKey(sku)) continue;
        lines.push({ key: stockSkuKey(sku), sku, quantity: q, unitCostCents: nonNegInt(raw.unitCostCents), category: str(raw.category) });
      }
      const was = orders.get(key);
      const po: Po = was ?? {
        key,
        id,
        system: e.source,
        vendorKey: vendorKeyOf(name),
        vendor: name,
        from: "buying",
        orderedAt: at,
        orderedDay: localDay(at, timeZone),
        orderDayKnown: true,
        expectedBy: null,
        valueCents: null,
        lines: null,
        receivedAt: null,
        receivedDay: null,
        receivedUnits: null,
        closedShort: false,
        notOrdered: false,
        eventIds: [],
      };
      po.expectedBy = isDayText(p.expectedBy) ? p.expectedBy : po.expectedBy;
      po.valueCents = nonNegInt(p.totalCents) ?? po.valueCents;
      if (lines.length) po.lines = lines;
      cite(po.eventIds, e.id);
      orders.set(key, po);
    } else if (e.type === "purchase_order.received") {
      const id = str(p.poId);
      const po = id ? orders.get(`${e.source}\u0000${id}`) : undefined;
      if (!po) continue;
      if (po.receivedAt === null) {
        po.receivedAt = at;
        po.receivedDay = localDay(at, timeZone);
      }
      if (Array.isArray(p.lines)) {
        const units = po.receivedUnits ?? new Map<string, number>();
        for (const raw of p.lines as unknown[]) {
          if (!isObject(raw)) continue;
          const sku = str(raw.sku);
          const q = nonNegInt(raw.quantity);
          if (!sku || q === null || !stockSkuKey(sku)) continue;
          units.set(stockSkuKey(sku), (units.get(stockSkuKey(sku)) ?? 0) + q);
        }
        po.receivedUnits = units;
      }
      if (p.closedShort === true) po.closedShort = true;
      cite(po.eventIds, e.id);
    } else if (e.type === "accounting.purchase_order_updated") {
      const id = str(p.purchaseOrderId);
      if (!id) continue;
      const key = `${e.source}\u0000${id}`;
      const name = str(p.vendorName) ?? str(p.vendorId);
      const was = orders.get(key);
      if (!was && (!name || !vendorKeyOf(name))) {
        unnamedIds.add(key);
        continue;
      }
      const orderedDay = isDayText(p.orderDate) ? p.orderDate : (was?.orderedDay ?? localDay(at, timeZone));
      const po: Po = was ?? {
        key,
        id,
        system: e.source,
        vendorKey: vendorKeyOf(name!),
        vendor: name!,
        from: "books",
        orderedAt: Date.parse(`${orderedDay}T12:00:00Z`),
        orderedDay,
        orderDayKnown: isDayText(p.orderDate),
        expectedBy: null,
        valueCents: null,
        lines: null,
        receivedAt: null,
        receivedDay: null,
        receivedUnits: null,
        closedShort: false,
        notOrdered: false,
        eventIds: [],
      };
      unnamedIds.delete(key);
      if (isDayText(p.orderDate) && !po.orderDayKnown) {
        po.orderDayKnown = true;
        po.orderedDay = p.orderDate;
        po.orderedAt = Date.parse(`${p.orderDate}T12:00:00Z`);
      }
      po.expectedBy = isDayText(p.requiredBy) ? p.requiredBy : po.expectedBy;
      po.valueCents = nonNegInt(p.totalCents) ?? po.valueCents;
      const status = str(p.status)?.toLowerCase() ?? null;
      po.notOrdered = status !== null && BOOKS_NOT_ORDERED.has(status);
      if (status !== null && BOOKS_RECEIVED.has(status) && po.receivedAt === null) {
        po.receivedAt = at;
        po.receivedDay = localDay(at, timeZone);
      }
      if (status === "closed_short") po.closedShort = true;
      cite(po.eventIds, e.id);
      orders.set(key, po);
    }
  }
  return { orders, unnamed: unnamedIds.size };
}

interface SupplierRow extends WarrantyLine {
  lineId: string;
  vendorKey: string;
  sku: string | null;
  quantity: number | null;
  unitCostCents: number | null;
  amountCents: number;
  poId: string | null;
  at: number;
  eventId: string;
  system: string;
}

/** The latest version of each supplier invoice and memo line. */
function readSupplierLines(events: readonly StoredEvent[], now: number): SupplierRow[] {
  const latest = new Map<string, SupplierRow>();
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now || e.type !== "supplier_invoice.line_imported") continue;
    const p = e.payload;
    const lineId = str(p.lineId);
    const supplier = str(p.supplier);
    const documentType = p.documentType === "invoice" || p.documentType === "memo" ? p.documentType : null;
    const documentNumber = str(p.documentNumber);
    const documentDate = isDayText(p.documentDate) ? p.documentDate : null;
    const amountCents = int(p.amountCents);
    if (!lineId || !supplier || !vendorKeyOf(supplier) || !documentType || !documentNumber || !documentDate || amountCents === null) continue;
    const seen = latest.get(lineId);
    if (seen && (seen.at > at || (seen.at === at && seen.eventId > e.id))) continue;
    const quantity = posInt(p.quantity);
    const given = nonNegInt(p.unitCostCents);
    const unitCostCents = given ?? (quantity && amountCents >= 0 && amountCents % quantity === 0 ? amountCents / quantity : null);
    const diamond = p.diamond === "natural" || p.diamond === "lab_grown" ? p.diamond : "none";
    const warrantyStatement = p.warrantyStatement === "current" || p.warrantyStatement === "earlier" ? p.warrantyStatement : "none";
    latest.set(lineId, {
      lineId,
      supplier,
      vendorKey: vendorKeyOf(supplier),
      documentType,
      documentNumber,
      documentDate,
      diamond,
      warrantyStatement,
      sku: str(p.sku),
      quantity,
      unitCostCents,
      amountCents,
      poId: str(p.poId),
      at,
      eventId: e.id,
      system: e.source,
    });
  }
  return [...latest.values()].sort((a, b) => a.documentDate.localeCompare(b.documentDate) || (a.lineId < b.lineId ? -1 : 1));
}

/** sold ÷ (sold + on hand) over the window; each part null when not known. */
function sellThroughOf(sold: number | null, onHand: number | null): VendorSellThroughWindow {
  return { sold, onHand, rate: sold !== null && onHand !== null && sold + onHand > 0 ? round3(sold / (sold + onHand)) : null };
}

/** The days the server reads, each to now. */
export function vendorWindows(now: Date): { history: { from: string; to: string }; sales: { from: string; to: string } } {
  const to = new Date(now.getTime() + 1).toISOString();
  return {
    history: { from: new Date(now.getTime() - VENDOR_HISTORY_DAYS * DAY_MS).toISOString(), to },
    sales: { from: new Date(now.getTime() - VENDOR_WINDOWS[1] * DAY_MS).toISOString(), to },
  };
}

// ---------------------------------------------------------------------------
// Building

/** Works out the vendor desk. */
export function buildVendorDesk(input: VendorDeskInput): VendorDesk {
  const settings = vendorSettings(input.settings);
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) throw new RangeError("now must be a time");
  const today = localDay(now, input.timeZone);
  const grace = settings.lateGraceDays;
  const measureFrom = now - VENDOR_MEASURE_DAYS * DAY_MS;
  const measureFromDay = addDays(today, -VENDOR_MEASURE_DAYS);

  const { orders, unnamed } = readOrders(input.orders.events, now, input.timeZone);
  const supplierLines = readSupplierLines(input.invoices.events, now);
  const invoiceLines = supplierLines.filter((l) => l.documentType === "invoice");
  const names = new Map<string, string>();
  const systems = new Map<string, Set<string>>();
  const see = (key: string, name: string, system: string | null) => {
    if (!names.has(key)) names.set(key, name);
    if (system) systems.set(key, (systems.get(key) ?? new Set()).add(system));
  };
  const allOrders = [...orders.values()].filter((po) => !po.notOrdered);
  for (const po of allOrders) see(po.vendorKey, po.vendor, po.system);
  for (const l of supplierLines) see(l.vendorKey, l.supplier, l.system);

  // Which vendor supplied each piece last, and each piece's category.
  const products = input.products ?? null;
  const pieceOf = new Map<string, { category: string; onHand: number | null; id: string }>();
  for (const piece of products?.pieces ?? []) for (const sku of piece.skus) pieceOf.set(stockSkuKey(sku), { category: piece.category, onHand: piece.onHand, id: piece.id });
  const supplier = new Map<string, { vendorKey: string; at: number }>();
  const categoryOf = new Map<string, string>();
  const supplied = (skuKey: string, vendorKey: string, at: number) => {
    const was = supplier.get(skuKey);
    if (!was || was.at <= at) supplier.set(skuKey, { vendorKey, at });
  };
  for (const po of allOrders) for (const l of po.lines ?? []) {
    supplied(l.key, po.vendorKey, po.orderedAt);
    if (l.category) categoryOf.set(l.key, l.category);
  }
  for (const l of invoiceLines) if (l.sku && stockSkuKey(l.sku)) supplied(stockSkuKey(l.sku), l.vendorKey, Date.parse(`${l.documentDate}T12:00:00Z`));
  for (const event of input.stock.events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now || e.type !== "inventory.received" || e.payload.onMemo === true) continue;
    const sku = str(e.payload.sku);
    const vendorId = str(e.payload.vendorId);
    const name = vendorId ? stockVendorName(vendorId) : null;
    if (!sku || !stockSkuKey(sku)) continue;
    const category = str(e.payload.category);
    if (category && !categoryOf.has(stockSkuKey(sku))) categoryOf.set(stockSkuKey(sku), category);
    if (!name || !vendorKeyOf(name)) continue;
    see(vendorKeyOf(name), name, null);
    supplied(stockSkuKey(sku), vendorKeyOf(name), at);
  }
  const category = (skuKey: string) => categoryOf.get(skuKey) ?? pieceOf.get(skuKey)?.category ?? "other";

  // The memo desk's vendors.
  const memo = input.memo && input.memo.status !== "no_data" ? input.memo : null;
  const memoRows = new Map<string, MemoWindows>();
  for (const v of memo?.vendors ?? []) {
    const key = vendorKeyOf(v.vendor);
    if (!key) continue;
    memoRows.set(key, v.sellThrough);
    see(key, v.vendor, null);
  }

  // Sales of each vendor's pieces, by window.
  const firstSaleAt = input.firstSale ? Date.parse(input.firstSale.occurredAt) : Number.NaN;
  const soldBy = new Map<string, number[]>();
  const seenSales = new Set<string>();
  for (const event of input.sales.events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now || e.type !== "sale.completed") continue;
    const saleKey = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (seenSales.has(saleKey)) continue;
    seenSales.add(saleKey);
    for (const raw of Array.isArray(e.payload.lines) ? (e.payload.lines as unknown[]) : []) {
      if (!isObject(raw)) continue;
      const sku = str(raw.sku);
      const q = posInt(raw.quantity);
      const owner = sku ? supplier.get(stockSkuKey(sku)) : undefined;
      if (!owner || !q) continue;
      const row = soldBy.get(owner.vendorKey) ?? [0, 0];
      if (at >= now - VENDOR_WINDOWS[0] * DAY_MS) row[0]! += q;
      if (at >= now - VENDOR_WINDOWS[1] * DAY_MS) row[1]! += q;
      soldBy.set(owner.vendorKey, row);
    }
  }

  // Lead times: open to buy's own measure over the buying department's orders, and the books' orders' days.
  const leadOf = (vendorKey: string): number[] => {
    const keys = new Set(allOrders.filter((po) => po.vendorKey === vendorKey && po.from === "buying").map((po) => po.key));
    const events = input.orders.events.filter((e) => (e.type === "purchase_order.created" || e.type === "purchase_order.received") && keys.has(`${e.source}\u0000${str(durableEvent(e).payload.poId) ?? ""}`));
    const buying = purchaseOrderLeadDays(events, new Date(measureFrom).toISOString(), new Date(now + 1).toISOString());
    const books = allOrders.filter((po) => po.vendorKey === vendorKey && po.from === "books" && po.orderDayKnown && po.receivedDay !== null && po.orderedDay >= measureFromDay).map((po) => Math.max(0, daysBetween(po.orderedDay, po.receivedDay!)));
    return [...buying, ...books].sort((a, b) => a - b);
  };

  // Open orders and whether each is late.
  const leadTimes = new Map<string, number[]>();
  for (const key of names.keys()) leadTimes.set(key, leadOf(key));
  const openOrders: VendorOpenOrder[] = allOrders
    .filter((po) => po.receivedAt === null)
    .map((po) => {
      const median = medianOf(leadTimes.get(po.vendorKey) ?? []);
      const dueDay = po.expectedBy ?? (median !== null ? addDays(po.orderedDay, Math.ceil(median)) : null);
      const dueFrom = po.expectedBy ? ("expected" as const) : median !== null ? ("lead_time" as const) : null;
      const daysLate = dueDay ? daysBetween(dueDay, today) : null;
      return {
        id: po.id,
        system: po.system,
        vendor: po.vendor,
        orderedDay: po.orderedDay,
        expectedBy: po.expectedBy,
        dueDay,
        dueFrom,
        daysOpen: Math.max(0, daysBetween(po.orderedDay, today)),
        daysLate,
        late: daysLate === null ? null : daysLate > grace,
        valueCents: po.valueCents,
        formula: po.valueCents === null ? "value not known: the order gives no total" : `order ${po.id}'s total at cost = ${dollars(po.valueCents)}`,
        eventIds: po.eventIds.slice(-CITED),
        vendorKey: po.vendorKey,
      };
    })
    .sort((a, b) => (b.daysLate ?? -Infinity) - (a.daysLate ?? -Infinity) || (a.id < b.id ? -1 : 1))
    .map(({ vendorKey: _k, ...o }) => o);
  const openKeyOf = new Map(allOrders.map((po) => [`${po.system}\u0000${po.id}`, po.vendorKey]));

  // Invoice lines against their purchase orders' cost.
  const costedOrders = allOrders.filter((po) => po.lines?.some((l) => l.unitCostCents !== null));
  const checks: (VendorInvoiceCheck & { vendorKey: string })[] = [];
  const unmatched = new Map<string, number>();
  const judgedLines = new Map<string, number>();
  for (const l of invoiceLines) {
    if (l.documentDate < measureFromDay || l.amountCents < 0 || !l.sku || !stockSkuKey(l.sku) || l.quantity === null || l.unitCostCents === null) continue;
    judgedLines.set(l.vendorKey, (judgedLines.get(l.vendorKey) ?? 0) + 1);
    const skuKey = stockSkuKey(l.sku);
    const lineOf = (po: Po) => po.lines?.find((x) => x.key === skuKey && x.unitCostCents !== null);
    const candidates = costedOrders.filter((po) => po.vendorKey === l.vendorKey && lineOf(po) && (l.poId ? po.id === l.poId : po.orderedDay <= l.documentDate && daysBetween(po.orderedDay, l.documentDate) <= VENDOR_MEASURE_DAYS));
    const po = candidates.sort((a, b) => b.orderedAt - a.orderedAt || (a.id < b.id ? -1 : 1))[0];
    if (!po) {
      unmatched.set(l.vendorKey, (unmatched.get(l.vendorKey) ?? 0) + 1);
      continue;
    }
    const poUnit = lineOf(po)!.unitCostCents!;
    const difference = l.unitCostCents - poUnit;
    const over = difference > 0 ? difference * l.quantity : 0;
    checks.push({
      lineId: l.lineId,
      vendor: l.supplier,
      vendorKey: l.vendorKey,
      documentNumber: l.documentNumber,
      documentDate: l.documentDate,
      sku: l.sku,
      quantity: l.quantity,
      invoiceUnitCents: l.unitCostCents,
      poUnitCents: poUnit,
      poId: po.id,
      differenceCents: difference,
      overBilledCents: over,
      formula: `${l.quantity} × (${dollars(l.unitCostCents)} invoiced − ${dollars(poUnit)} on order ${po.id}) = ${difference > 0 ? dollars(over) : `${dollars(difference * l.quantity)}, not over-billed`}`,
      eventIds: [l.eventId, ...po.eventIds.slice(0, 1)],
    });
  }

  // Warranty statement gaps: the compliance check's own documents.
  const gaps: VendorWarrantyGap[] = warrantyGaps(supplierLines, settings.warrantyReviewDays, input.now).map((doc) => ({
    vendor: doc[0]!.supplier,
    documentType: doc[0]!.documentType,
    documentNumber: doc[0]!.documentNumber,
    documentDate: doc[0]!.documentDate,
    lines: doc.length,
    rule: "compliance.diamond-warranty",
    eventIds: doc.map((l) => l.eventId),
  }));

  const spendOf = (vendorKey: string, days: number): VendorSpendWindow => {
    const fromDay = addDays(today, -days);
    const mine = invoiceLines.filter((l) => l.vendorKey === vendorKey);
    if (mine.length) {
      const rows = mine.filter((l) => l.documentDate > fromDay && l.documentDate <= today);
      const cents = rows.reduce((n, l) => n + l.amountCents, 0);
      return { cents, from: "invoices", formula: `${plural(rows.length, "invoice line")} dated after ${fromDay}, credits taken off = ${dollars(cents)}` };
    }
    const received = allOrders.filter((po) => po.vendorKey === vendorKey && po.receivedDay !== null && po.receivedDay > fromDay && po.receivedDay <= today);
    const everReceived = allOrders.some((po) => po.vendorKey === vendorKey && po.receivedDay !== null);
    if (!everReceived || received.some((po) => po.valueCents === null)) return { cents: null, from: null, formula: "not known: no invoice line or received order with a total is on record" };
    const cents = received.reduce((n, po) => n + po.valueCents!, 0);
    return { cents, from: "purchase_orders", formula: `${plural(received.length, "order")} received after ${fromDay}, at their totals (no invoice line on record) = ${dollars(cents)}` };
  };

  const rows: VendorRow[] = [...names.keys()].sort().map((key) => {
    const vendor = names.get(key)!;
    const mine = allOrders.filter((po) => po.vendorKey === key);
    const open = openOrders.filter((o) => openKeyOf.get(`${o.system}\u0000${o.id}`) === key);
    const lead = leadTimes.get(key) ?? [];
    const measured = mine.filter((po) => po.receivedDay !== null && po.orderedDay >= measureFromDay);
    const judged = measured.filter((po) => po.expectedBy !== null);
    const onTimeCount = judged.filter((po) => po.receivedDay! <= addDays(po.expectedBy!, grace)).length;
    let orderedUnits = 0;
    let receivedUnits = 0;
    let fillJudged = 0;
    let closedShort = 0;
    for (const po of measured) {
      let short = po.closedShort;
      if (po.lines && po.receivedUnits) {
        fillJudged += 1;
        const want = new Map<string, number>();
        for (const l of po.lines) want.set(l.key, (want.get(l.key) ?? 0) + l.quantity);
        for (const [k, q] of want) {
          const got = Math.min(q, po.receivedUnits.get(k) ?? 0);
          orderedUnits += q;
          receivedUnits += got;
          if (got < q) short = true;
        }
      }
      if (short) closedShort += 1;
    }
    const mineChecks = checks.filter((c) => c.vendorKey === key);
    const atCost = mineChecks.filter((c) => c.differenceCents === 0).length;
    const onTimeRate = judged.length ? round3(onTimeCount / judged.length) : null;
    const fillRate = orderedUnits ? round3(receivedUnits / orderedUnits) : null;
    const accuracy = mineChecks.length ? round3(atCost / mineChecks.length) : null;
    const skus = [...supplier.entries()].filter(([, s]) => s.vendorKey === key).map(([k]) => k);
    const reaches = (days: number) => !Number.isNaN(firstSaleAt) && firstSaleAt <= now - days * DAY_MS;
    const onHandRows = skus.map((k) => pieceOf.get(k)).filter((p): p is { category: string; onHand: number | null; id: string } => p !== undefined && p.onHand !== null);
    const uniquePieces = new Map(onHandRows.map((p) => [p.id, p.onHand!]));
    const onHand = products && uniquePieces.size ? [...uniquePieces.values()].reduce((n, q) => n + q, 0) : null;
    const sold = soldBy.get(key) ?? [0, 0];
    return {
      key,
      vendor,
      systems: [...(systems.get(key) ?? [])].sort(),
      orders: {
        open: open.length,
        openValueCents: open.reduce((n, o) => n + (o.valueCents ?? 0), 0),
        openValueUnknown: open.filter((o) => o.valueCents === null).length,
        late: open.filter((o) => o.late === true).length,
        lateValueCents: open.reduce((n, o) => (o.late === true ? n + (o.valueCents ?? 0) : n), 0),
        lateUnknown: open.filter((o) => o.late === null).length,
      },
      leadTime: { received: lead.length, medianDays: medianOf(lead), p90Days: p90Of(lead) },
      onTime: { judged: judged.length, onTime: onTimeCount, rate: onTimeRate },
      fill: { judged: fillJudged, orderedUnits, receivedUnits, rate: fillRate, received: measured.length, closedShort },
      invoices: {
        lines: judgedLines.get(key) ?? 0,
        matched: mineChecks.length,
        atCost,
        over: mineChecks.filter((c) => c.differenceCents > 0).length,
        under: mineChecks.filter((c) => c.differenceCents < 0).length,
        unmatched: unmatched.get(key) ?? 0,
        accuracy,
        overBilledCents: mineChecks.reduce((n, c) => n + c.overBilledCents, 0),
      },
      warrantyGaps: gaps.filter((g) => vendorKeyOf(g.vendor) === key).length,
      sellThrough: {
        d90: sellThroughOf(reaches(VENDOR_WINDOWS[0]) ? sold[0]! : null, onHand),
        d365: sellThroughOf(reaches(VENDOR_WINDOWS[1]) ? sold[1]! : null, onHand),
      },
      memoSellThrough: memoRows.get(key) ?? null,
      spend: { d90: spendOf(key, VENDOR_WINDOWS[0]), d365: spendOf(key, VENDOR_WINDOWS[1]) },
      reliability: reliabilityOf({ onTime: onTimeRate, fill: fillRate, accuracy }),
      categories: [...new Set(skus.map(category))].sort(),
    };
  });

  // The ranking: the scores, highest first, then the shorter median lead time, then the name.
  const ranked = rows
    .filter((r) => r.reliability.score !== null)
    .sort((a, b) => b.reliability.score! - a.reliability.score! || (a.leadTime.medianDays ?? Infinity) - (b.leadTime.medianDays ?? Infinity) || (a.vendor < b.vendor ? -1 : 1));
  ranked.forEach((r, i) => (r.reliability.rank = i + 1));
  const rowOf = new Map(rows.map((r) => [r.key, r]));

  // Actions.
  const actions: VendorAction[] = [];
  const action = (a: Omit<VendorAction, "id">) => actions.push({ id: `vda_${stableDigest(`${a.kind}\u0000${a.recordId}`)}`, ...a });
  for (const o of openOrders) {
    if (o.late !== true) continue;
    const key = openKeyOf.get(`${o.system}\u0000${o.id}`)!;
    const due = o.dueFrom === "expected" ? `expected ${o.dueDay}` : `due ${o.dueDay} (estimated: ordered ${o.orderedDay} + ${o.vendor}'s median lead time of ${rowOf.get(key)!.leadTime.medianDays} days, rounded up)`;
    action({
      kind: "chase",
      rule: VENDOR_RULES.chase,
      vendor: o.vendor,
      vendorKey: key,
      recordKind: "purchase_order",
      recordId: vendorRecordId(key, o.id),
      evidence: [`Order ${o.id} from ${o.vendor}, ordered ${o.orderedDay}, ${due}`, `${plural(o.daysLate!, "day")} past it, over the ${plural(grace, "day")} of PO_LATE_GRACE_DAYS`, "not received"],
      valueCents: o.valueCents,
      formula: o.valueCents === null ? null : o.formula,
      nextStep: `Ask ${o.vendor} when order ${o.id} will arrive.`,
      dueDay: o.dueDay,
      eventIds: o.eventIds,
    });
  }
  for (const c of checks) {
    if (c.overBilledCents <= 0) continue;
    action({
      kind: "dispute",
      rule: VENDOR_RULES.dispute,
      vendor: c.vendor,
      vendorKey: c.vendorKey,
      recordKind: "supplier_invoice_line",
      recordId: vendorRecordId(c.vendorKey, c.sku, c.lineId),
      evidence: [`Invoice ${c.documentNumber} (${c.documentDate}) bills ${c.sku} at ${dollars(c.invoiceUnitCents)} a unit`, `order ${c.poId} has it at ${dollars(c.poUnitCents)}`],
      valueCents: c.overBilledCents,
      formula: c.formula,
      nextStep: `Ask ${c.vendor} for a credit of ${dollars(c.overBilledCents)} on invoice ${c.documentNumber}.`,
      dueDay: null,
      eventIds: c.eventIds,
    });
  }
  const otb = input.openToBuy ?? null;
  const reorders = (otb?.reorders ?? []).filter((r) => r.withinBudget !== false);
  for (const cat of [...new Set(reorders.map((r) => r.category))].sort()) {
    const candidates = rows.filter((r) => r.reliability.score !== null && r.categories.includes(cat)).sort((a, b) => a.reliability.rank! - b.reliability.rank!);
    if (candidates.length < 2) continue;
    const best = candidates[0]!;
    const pieces = reorders.filter((r) => r.category === cat);
    const costCents = pieces.reduce((n, r) => n + r.costCents, 0);
    const lead = (r: VendorRow) => (r.leadTime.medianDays === null ? "lead time not known" : `median lead time ${r.leadTime.medianDays} days`);
    action({
      kind: "reorder",
      rule: VENDOR_RULES.reorder,
      vendor: best.vendor,
      vendorKey: best.key,
      recordKind: "reorder_category",
      recordId: vendorRecordId(cat, otb!.months[0] ?? today.slice(0, 7)),
      evidence: [
        `Open to buy says to reorder ${plural(pieces.length, `${words(cat)} piece`)} (${pieces.slice(0, 5).map((r) => r.sku).join(", ")}) inside this month's budget`,
        ...candidates.slice(0, 3).map((r) => `${r.vendor}: reliability ${r.reliability.score}, ${lead(r)}`),
      ],
      valueCents: costCents,
      formula: `${pieces.map((r) => `${r.units} × ${dollars(r.unitCostCents)}`).join(" + ")} = ${dollars(costCents)} at cost, open to buy's reorder`,
      nextStep: `Place the ${words(cat)} reorder with ${best.vendor}, the more reliable ${words(cat)} vendor.`,
      dueDay: null,
      eventIds: pieces.flatMap((r) => r.eventIds).slice(0, CITED),
    });
  }
  for (const g of gaps) {
    action({
      kind: "warranty",
      rule: VENDOR_RULES.warranty,
      vendor: g.vendor,
      vendorKey: vendorKeyOf(g.vendor),
      recordKind: "supplier_document",
      recordId: vendorRecordId(vendorKeyOf(g.vendor), g.documentType, g.documentNumber),
      evidence: [`${g.documentType === "memo" ? "Memo" : "Invoice"} ${g.documentNumber} (${g.documentDate}) lists ${g.lines === 1 ? "a natural diamond" : `${g.lines} natural diamond lines`}`, `no System of Warranties statement was found on it (${g.rule})`],
      valueCents: null,
      formula: null,
      nextStep: `Ask ${g.vendor} for a copy of ${g.documentType} ${g.documentNumber} that carries the statement, and keep it with the purchase records.`,
      dueDay: null,
      eventIds: g.eventIds.slice(0, CITED),
    });
  }

  const spendKnown = rows.filter((r) => r.spend.d365.cents !== null);
  const truncated = [input.orders, input.invoices, input.stock, input.sales].some((r) => r.truncated);
  const missing: string[] = [];
  if (!products) missing.push("Stock on hand isn't read (product performance), so a vendor's sell-through is not known.");
  if (!invoiceLines.length) missing.push("No supplier invoice line has come in, so invoice accuracy is not known.");
  if (!allOrders.some((po) => po.lines)) missing.push("No purchase order gives its lines, so fill rate and invoice accuracy are not known.");
  if (!otb) missing.push("Open to buy isn't worked out, so no reorder is placed with a vendor.");
  const notes: string[] = [];
  if (unnamed) notes.push(`${plural(unnamed, "purchase order names", "purchase orders name")} no vendor, so ${unnamed === 1 ? "it isn't" : "they aren't"} counted.`);
  const unknownLate = openOrders.filter((o) => o.late === null).length;
  if (unknownLate) notes.push(`${plural(unknownLate, "open order has", "open orders have")} no expected date and no lead time on record, so whether ${unknownLate === 1 ? "it is" : "they are"} late is not known.`);
  if (truncated) notes.push("A read reached its cap, so the oldest history may be missing.");
  const systemsAll = [...new Set(rows.flatMap((r) => r.systems))].sort();

  const desk: VendorDesk = {
    organizationId: input.organizationId,
    timeZone: input.timeZone,
    generatedAt: new Date(now).toISOString(),
    today,
    status: !allOrders.length && !supplierLines.length ? "no_data" : truncated ? "partial" : "ok",
    settings: { ...settings, measureDays: VENDOR_MEASURE_DAYS, windows: VENDOR_WINDOWS, weights: VENDOR_WEIGHTS },
    totals: {
      vendors: rows.length,
      openOrders: openOrders.length,
      openValueCents: openOrders.reduce((n, o) => n + (o.valueCents ?? 0), 0),
      openValueUnknown: openOrders.filter((o) => o.valueCents === null).length,
      lateOrders: openOrders.filter((o) => o.late === true).length,
      lateValueCents: openOrders.reduce((n, o) => (o.late === true ? n + (o.valueCents ?? 0) : n), 0),
      overBilledLines: checks.filter((c) => c.overBilledCents > 0).length,
      overBilledCents: checks.reduce((n, c) => n + c.overBilledCents, 0),
      warrantyGaps: gaps.length,
      spend365Cents: spendKnown.length ? spendKnown.reduce((n, r) => n + r.spend.d365.cents!, 0) : null,
    },
    vendors: rows,
    ranking: ranked.map((r) => ({ rank: r.reliability.rank!, vendor: r.vendor, score: r.reliability.score!, formula: r.reliability.formula })),
    openOrders,
    invoiceChecks: checks.map(({ vendorKey: _k, ...c }) => c),
    warrantyGaps: gaps,
    actions,
    known: { stock: !!products, memo: !!memo, openToBuy: !!otb, invoices: invoiceLines.length > 0, orderLines: allOrders.some((po) => po.lines !== null) },
    citation: { eventIds: [...new Set(actions.flatMap((a) => a.eventIds))].slice(0, CITED * 5), systems: systemsAll },
    missing,
    notes,
    text: "",
  };
  desk.text = vendorText(desk);
  return desk;
}

/** The reliability score: the weighted mean of the parts it has, × 100, with its formula. */
export function reliabilityOf(parts: VendorReliability["parts"]): VendorReliability {
  const known = (Object.keys(VENDOR_WEIGHTS) as (keyof typeof VENDOR_WEIGHTS)[]).filter((k) => parts[k] !== null);
  if (!known.length) return { parts, score: null, rank: null, formula: "not ranked: no on-time, fill or invoice figure is on record" };
  const label = { onTime: "on time", fill: "fill rate", accuracy: "invoice accuracy" } as const;
  const weight = known.reduce((n, k) => n + VENDOR_WEIGHTS[k], 0);
  const score = round1((known.reduce((n, k) => n + VENDOR_WEIGHTS[k] * parts[k]!, 0) / weight) * 100);
  const terms = known.map((k) => `${VENDOR_WEIGHTS[k]} × ${pctText(parts[k]!)} ${label[k]}`).join(" + ");
  return { parts, score, rank: null, formula: `(${terms}) ÷ ${round1(weight)} = ${score}` };
}

// ---------------------------------------------------------------------------
// Words

export function vendorOrderLine(o: VendorOpenOrder): string {
  const when = o.dueDay === null ? "lateness not known (no expected date or lead time on record)" : o.daysLate! > 0 ? `${plural(o.daysLate!, "day")} past ${o.dueDay}${o.dueFrom === "lead_time" ? " (estimated from lead time)" : ""}` : `due ${o.dueDay}${o.dueFrom === "lead_time" ? " (estimated from lead time)" : ""}`;
  return `Order ${o.id} from ${o.vendor}, ${o.valueCents === null ? "value not known" : `${dollars(o.valueCents)} at cost`}, ordered ${o.orderedDay}: ${when}.`;
}

export function vendorActionLine(a: VendorAction): string {
  return `${a.nextStep} (${a.rule}: ${a.evidence.join("; ")})${a.formula ? `; ${a.formula}` : ""}.`;
}

export function vendorLine(desk: VendorDesk): string {
  const t = desk.totals;
  if (desk.status === "no_data") return "No purchase order or supplier invoice has come in yet.";
  return `${plural(t.vendors, "vendor")}: ${plural(t.openOrders, "open order")} at ${dollars(t.openValueCents)} at cost${t.openValueUnknown ? ` (${t.openValueUnknown} without a total)` : ""}, ${t.lateOrders} late (${dollars(t.lateValueCents)}); ${plural(t.overBilledLines, "invoice line")} over-billed by ${dollars(t.overBilledCents)}; ${plural(t.warrantyGaps, "document")} without a warranty statement; spend over 365 days ${t.spend365Cents === null ? "not known" : dollars(t.spend365Cents)}.`;
}

function vendorRowLine(r: VendorRow): string {
  const lead = r.leadTime.medianDays === null ? "lead time not known" : `lead time median ${r.leadTime.medianDays} days, 90th percentile ${r.leadTime.p90Days} (${plural(r.leadTime.received, "order")})`;
  const st = r.sellThrough.d90.rate;
  return `${r.reliability.rank ? `${r.reliability.rank}. ` : ""}${r.vendor}: ${lead}; on time ${rateOrUnknown(r.onTime.rate)}; fill ${rateOrUnknown(r.fill.rate)}${r.fill.closedShort ? ` (${r.fill.closedShort} closed short)` : ""}; invoices at order cost ${rateOrUnknown(r.invoices.accuracy)}; sell-through over 90 days ${rateOrUnknown(st)}${r.memoSellThrough ? `, memo ${rateOrUnknown(r.memoSellThrough.d90.rate)}` : ""}; spend over 365 days ${r.spend.d365.cents === null ? "not known" : dollars(r.spend.d365.cents)}; reliability ${r.reliability.score === null ? "not ranked" : r.reliability.formula}.`;
}

export function vendorText(desk: VendorDesk): string {
  if (desk.status === "no_data") return "No purchase order or supplier invoice has come in yet.";
  const lines = [vendorLine(desk)];
  for (const r of [...desk.vendors].sort((a, b) => (a.reliability.rank ?? Infinity) - (b.reliability.rank ?? Infinity) || (a.vendor < b.vendor ? -1 : 1)).slice(0, 10)) lines.push(`- ${vendorRowLine(r)}`);
  if (desk.actions.length) lines.push("To do:");
  for (const a of desk.actions.slice(0, 10)) lines.push(`- ${vendorActionLine(a)}`);
  return [...lines, ...desk.notes, ...desk.missing].join("\n");
}

/** The brief's section: late orders, over-billed lines and warranty gaps. */
export interface BriefVendorDesk {
  lateOrders: number;
  lateValueCents: number;
  overBilledLines: number;
  overBilledCents: number;
  warrantyGaps: number;
  text: string;
  citation: Citation;
}

export function briefVendorDesk(desk: VendorDesk): BriefVendorDesk | null {
  const t = desk.totals;
  if (desk.status === "no_data" || (!t.lateOrders && !t.overBilledLines && !t.warrantyGaps)) return null;
  const rows = desk.actions.filter((a) => a.kind !== "reorder");
  const head = [
    t.lateOrders ? `${plural(t.lateOrders, "order")} late (${dollars(t.lateValueCents)} at cost)` : null,
    t.overBilledLines ? `${plural(t.overBilledLines, "invoice line")} over-billed by ${dollars(t.overBilledCents)}` : null,
    t.warrantyGaps ? `${plural(t.warrantyGaps, "document")} without a warranty statement` : null,
  ].filter(Boolean);
  return {
    lateOrders: t.lateOrders,
    lateValueCents: t.lateValueCents,
    overBilledLines: t.overBilledLines,
    overBilledCents: t.overBilledCents,
    warrantyGaps: t.warrantyGaps,
    text: [`${head.join("; ")}.`, ...rows.slice(0, 5).map((a) => `- ${vendorActionLine(a)}`), ...(rows.length > 5 ? [`- and ${plural(rows.length - 5, "more")}.`] : [])].join("\n"),
    citation: { eventIds: [...new Set(rows.flatMap((a) => a.eventIds))].slice(0, CITED), systems: desk.citation.systems },
  };
}

/** What the money list reads: late orders to chase and over-billed lines to dispute, each with money. */
export interface VendorsForMoneyList {
  today: string;
  chases: VendorAction[];
  disputes: VendorAction[];
}

export function vendorsForMoneyList(desk: VendorDesk): VendorsForMoneyList | null {
  if (desk.status === "no_data") return null;
  const valued = (kind: VendorActionKind) =>
    desk.actions
      .filter((a) => a.kind === kind && a.valueCents !== null && a.valueCents > 0)
      .sort((a, b) => b.valueCents! - a.valueCents! || (a.recordId < b.recordId ? -1 : 1));
  return { today: desk.today, chases: valued("chase").slice(0, VENDOR_MONEY_CHASES), disputes: valued("dispute").slice(0, VENDOR_MONEY_DISPUTES) };
}

// ---------------------------------------------------------------------------
// Asking

/** The text with every run of anything but letters and digits as one space, lowercased: a plain scan. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.toLowerCase()) {
    const letter = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (letter) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

const VENDOR_WORDS = [" vendor ", " vendors ", " supplier ", " suppliers ", " purchase order ", " purchase orders ", " po ", " lead time ", " lead times ", " fill rate ", " over billed ", " overbilled ", " over billing ", " overbilling "];
/** Supplier invoice and warranty questions keep where they go now. */
const NOT_VENDOR = [" invoice ", " invoices ", " warranty ", " warranties "];

/** True when a question is about the store's vendors. */
export function asksVendors(text: string): boolean {
  const t = spaced(text);
  return VENDOR_WORDS.some((w) => t.includes(w)) && !NOT_VENDOR.some((w) => t.includes(w));
}

/** True when a vendor question asks what is late. */
export function asksVendorLate(text: string): boolean {
  const t = spaced(text);
  return [" late ", " overdue ", " chase ", " waiting "].some((w) => t.includes(w));
}

/** The facts an answer cites: counts and dollars. */
export function vendorFacts(desk: VendorDesk): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  if (desk.status === "no_data") return [];
  const c = desk.citation;
  const t = desk.totals;
  return [
    { label: "vendors", value: t.vendors, unit: "count" as const, citation: c },
    { label: "open purchase orders", value: t.openOrders, unit: "count" as const, citation: c },
    { label: "open purchase orders at cost", value: t.openValueCents, unit: "cents" as const, citation: c },
    { label: "late purchase orders", value: t.lateOrders, unit: "count" as const, citation: c },
    { label: "late purchase orders at cost", value: t.lateValueCents, unit: "cents" as const, citation: c },
    { label: "money over-billed", value: t.overBilledCents, unit: "cents" as const, citation: c },
    { label: "documents without a warranty statement", value: t.warrantyGaps, unit: "count" as const, citation: c },
    ...(t.spend365Cents === null ? [] : [{ label: "spend over 365 days", value: t.spend365Cents, unit: "cents" as const, citation: c }]),
  ];
}

export function vendorAnswerText(desk: VendorDesk, question: string): string {
  if (asksVendorLate(question)) {
    const late = desk.openOrders.filter((o) => o.late === true);
    if (!late.length) return `No purchase order is late. ${vendorLine(desk)}`;
    return [`${plural(late.length, "purchase order")} late, ${dollars(desk.totals.lateValueCents)} at cost:`, ...late.slice(0, 10).map((o) => `- ${vendorOrderLine(o)}`)].join("\n");
  }
  return desk.text;
}

/**
 * For calibrating PO_LATE_GRACE_DAYS: the whole days past its expected date each order received late in [from, to)
 * came in, sorted.
 */
export function vendorLatenessSample(events: readonly StoredEvent[], timeZone: string, from: string, to: string): number[] {
  const { orders } = readOrders(events, Date.parse(to), timeZone);
  const f = Date.parse(from);
  const t = Date.parse(to);
  return [...orders.values()]
    .filter((po) => !po.notOrdered && po.expectedBy !== null && po.receivedAt !== null && po.receivedAt >= f && po.receivedAt < t && po.receivedDay! > po.expectedBy)
    .map((po) => daysBetween(po.expectedBy!, po.receivedDay!))
    .sort((a, b) => a - b);
}
