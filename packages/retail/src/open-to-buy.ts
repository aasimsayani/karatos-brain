import type { StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, cite, dayBounds, isTimeZone, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { storeOpensOn } from "./lead-scorecard.js";
import { catalogStanding, CATALOG_TYPES, type CatalogStanding } from "./catalog-gaps.js";
import { knownCosts, PRICE_SUPPLIER_TYPES, type KnownCost } from "./price-check.js";
import { PACE_YOY_DAYS, yearOverYearPace, type PaceRead, type YearOverYearPace } from "./sales-pace.js";
import { SEASON_EVENTS, seasonOccurrence, type SeasonEvent, type SeasonPlan } from "./season-plan.js";
import type { ProductCallout } from "./product-performance.js";
import type { PartnerOut } from "./pairings.js";
import type { StoreHours } from "./store-hours.js";

/**
 * Open to buy: how much stock the store can buy in each category for each of the next few months, so it has enough of
 * what sells for each season without tying cash up in pieces that sit. Retail buyers plan it as
 *
 *   OTB = planned sales + planned end-of-month inventory − beginning inventory − on order,
 *
 * every figure at cost. Worked out from what the instance already keeps, with nothing made up:
 *
 * - Planned sales: last year's same month (the rest of this month for the first) by category, from the store's own
 *   completed sales, with the season plan's peaks moved to where they fall this year, × the store's year-over-year pace
 *   (sales pace's last 28 days against the same weekdays a year back), turned to cost at the category's own cost ratio.
 *   No history or no pace: no plan, never a guess.
 * - Planned end inventory: next month's planned sales × OTB_STOCK_TO_SALES (3.0 unless set).
 * - Beginning inventory: this month's is the stock on hand now, at its known cost (the price check's cost precedence)
 *   or at retail × the cost ratio, labelled; each later month's is the month before's planned end.
 * - On order: what a stock system says is on order (Cin7 Core's and NetSuite's on-order counts, at cost) and open
 *   purchase orders not split by piece. With neither read, it says "on order not read", never $0.
 *
 * Positive is room to buy; negative is overbought. Per category it also gives weeks of supply, sell-through over 90 days
 * and aged stock (nothing sold in OTB_AGED_DAYS) as cash tied up, the top pieces to reorder within the budget (product
 * performance's restock callouts, the season plan's short top movers and pairings' partners out of stock) and the aged
 * pieces to mark down or move, never to a price under cost. Pure and read-only: nothing is ordered, priced or sent.
 * See docs/open-to-buy.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Months planned, the current one first: OTB_MONTHS's default. */
export const OTB_MONTHS = 3;
export const OTB_MONTHS_RANGE = { min: 1, max: 6 } as const;
/** Stock to carry at the end of a month, as a multiple of the next month's planned sales: OTB_STOCK_TO_SALES's default. */
export const OTB_STOCK_TO_SALES = 3;
export const OTB_STOCK_TO_SALES_RANGE = { min: 0.5, max: 12 } as const;
/** A piece with stock and no sale in this many days is aged: cash tied up. */
export const OTB_AGED_DAYS = 180;
/** Days of sales sell-through and weeks of supply are read over. */
export const OTB_SELL_THROUGH_DAYS = 90;
/** Days of supply a reorder brings a piece up to, at its recent pace. */
export const OTB_REORDER_COVER_DAYS = 30;
/** The cost ratio used when the store's own sales say nothing: keystone, a 50% margin. */
export const OTB_DEFAULT_COST_RATIO = 0.5;
/** Units sold with a known cost in the last year before a category's (or the store's) own cost ratio is used. */
export const OTB_MIN_COSTED_UNITS = 10;
/** A markdown suggested for an aged piece: this share off its price, never under its cost. */
export const OTB_MARKDOWN_SHARE = 0.2;
/** Days of sales the cost ratio is measured over. */
export const OTB_COST_RATIO_DAYS = 365;
/** Days read back for last year's months, their peaks and aged stock. */
export const OTB_HISTORY_DAYS = 460;
/**
 * Days read back of the catalog, stock readings and supplier invoices: longer than the sales history, since a piece's
 * category, price and cost come from its receipt or record, which can be years older than its latest count.
 */
export const OTB_CATALOG_DAYS = 1095;
/** Pieces listed to reorder and to mark down; and given to the money list. */
export const OTB_REORDERS_SHOWN = 20;
export const OTB_AGED_SHOWN = 20;
export const OTB_MONEY_REORDERS = 10;
/** Orders a year back under which the pace is said to rest on too few to trust far. */
export const OTB_THIN_PACE_ORDERS = 10;
/** Most events read for one part of the report. Past it the report says it is partial. */
export const OTB_MAX_EVENTS = 50_000;
const CITED = 20;
const DAY_MS = 86_400_000;

/** What open to buy reads: completed sales, the catalog and stock (with on-order counts), supplier invoices and purchase orders. */
export const OTB_SALE_TYPES = ["sale.completed"] as const;
export const OTB_CATALOG_TYPES = CATALOG_TYPES;
export const OTB_SUPPLIER_TYPES = PRICE_SUPPLIER_TYPES;
export const OTB_ORDER_TYPES = ["purchase_order.created", "purchase_order.received", "accounting.purchase_order_updated"] as const;

/** Purchase order states that mean it is no longer on order (Cin7 Core's and NetSuite's, as their connectors write them). */
const PO_CLOSED: ReadonlySet<string> = new Set(["draft", "closed", "closed_short", "fully_billed", "billed", "received", "completed", "complete", "invoiced", "voided", "void", "cancelled", "canceled", "deleted", "rejected"]);

export interface OtbSettings {
  /** OTB_MONTHS. */
  months: number;
  /** OTB_STOCK_TO_SALES. */
  stockToSales: number;
}

export const DEFAULT_OTB_SETTINGS: OtbSettings = { months: OTB_MONTHS, stockToSales: OTB_STOCK_TO_SALES };

/** Settings checked: whole months and a ratio within their bounds. */
export function otbSettings(settings: Partial<OtbSettings> = {}): OtbSettings {
  const out = { ...DEFAULT_OTB_SETTINGS, ...settings };
  if (!Number.isInteger(out.months) || out.months < OTB_MONTHS_RANGE.min || out.months > OTB_MONTHS_RANGE.max) throw new RangeError(`months must be a whole number from ${OTB_MONTHS_RANGE.min} to ${OTB_MONTHS_RANGE.max}`);
  if (typeof out.stockToSales !== "number" || !Number.isFinite(out.stockToSales) || out.stockToSales < OTB_STOCK_TO_SALES_RANGE.min || out.stockToSales > OTB_STOCK_TO_SALES_RANGE.max) {
    throw new RangeError(`stockToSales must be a number from ${OTB_STOCK_TO_SALES_RANGE.min} to ${OTB_STOCK_TO_SALES_RANGE.max}`);
  }
  return { months: out.months, stockToSales: Math.round(out.stockToSales * 100) / 100 };
}

// ---------------------------------------------------------------------------
// Input and output

export interface OpenToBuyInput {
  organizationId: string;
  timeZone: string;
  /** When the plan is worked out, ISO 8601. */
  now: string;
  /** Completed sales from OTB_HISTORY_DAYS back to now. */
  sales: PaceRead;
  /** The earliest sale the instance has, so a month before it is "no history", not "no sales". */
  firstSale: StoredEvent | null;
  /** The catalog and stock readings (CATALOG_TYPES, with on-order counts) from OTB_CATALOG_DAYS back to now. */
  catalog: PaceRead;
  /** Supplier invoice lines and Stuller invoices, for known costs. */
  suppliers: PaceRead;
  /** Purchase orders (OTB_ORDER_TYPES). */
  orders: PaceRead;
  /** The season plan's calendar, so its peaks are moved to where they fall this year. Absent: the built-in peaks. */
  calendar?: readonly SeasonEvent[];
  settings?: Partial<OtbSettings>;
  /** Product performance's restock callouts: strong sellers with low cover. Absent or null: none read. */
  restock?: readonly ProductCallout[] | null;
  /** The season plan, for its top movers out or short of what the next peak needs. Absent or null: none read. */
  season?: SeasonPlan | null;
  /** Pairings' partners out of stock. Absent or null: none read. */
  partnersOut?: readonly PartnerOut[] | null;
  /**
   * True when a connector that reads what is on order (Cin7 Core or NetSuite) is connected and synced: with no on-order
   * count or open purchase order read, on order is then a real $0, not "not read". Absent: on order is read only from
   * what has come in.
   */
  onOrderSynced?: boolean;
  /** A month (YYYY-MM) the plan must reach, when a question names one: the plan runs to it, up to OTB_MONTHS_RANGE.max months. */
  throughMonth?: string;
}

/** A season peak in a month, and how much its moving from last year's dates moves the month's plan. */
export interface OtbPeak {
  id: string;
  name: string;
  peak: string;
  windowFrom: string;
  windowTo: string;
  /** Days of this year's window in the month. */
  daysInMonth: number;
  /** Last year's window sales on the days that line up (by their distance from the peak) with this year's days in the month, less what last year's same month had of the window: 0 for a peak on a fixed date. */
  adjustmentCents: number;
}

export interface OtbCostRatio {
  /** Cost over revenue, to three places. */
  ratio: number;
  /** category: the category's own sold units with a known cost; store: the store's; keystone: OTB_DEFAULT_COST_RATIO. */
  from: "category" | "store" | "keystone";
  units: number;
  label: string;
}

export interface OtbMonth {
  /** YYYY-MM. */
  month: string;
  fromDay: string;
  toDay: string;
  days: number;
  /** The first month is the rest of this month, from today. */
  partial: boolean;
  /** Last year's same days, by category, before the peaks are moved. Null when the history doesn't reach them. */
  lastYearCents: number | null;
  peaks: OtbPeak[];
  /** (last year + peak moves) × the pace, at retail. Null with no history or no pace. */
  plannedSalesRetailCents: number | null;
  /** The same at cost. */
  plannedSalesCents: number | null;
  /** Next month's planned sales at cost × OTB_STOCK_TO_SALES. */
  plannedEndCents: number | null;
  /** The stock on hand now at cost for the first month; the month before's planned end for the rest. */
  beginningCents: number | null;
  /** What is on order arriving in the month, at cost; null when no purchase order or on-order count is read. */
  onOrderCents: number | null;
  /** planned sales + planned end − beginning − on order (on order as 0 when it isn't read). Null when a part isn't known. */
  otbCents: number | null;
  status: "room" | "overbought" | "even" | null;
  formula: string;
}

export interface OtbStock {
  units: number;
  /** Stock valued at its known cost. */
  knownCostCents: number;
  knownCostUnits: number;
  /** Stock with no known cost, valued at its retail price × the cost ratio. */
  estimatedCents: number;
  estimatedUnits: number;
  /** Units with neither a cost nor a price: not valued. */
  unvaluedUnits: number;
  costCents: number;
  retailCents: number;
}

export interface OtbCategory {
  category: string;
  costRatio: OtbCostRatio;
  months: OtbMonth[];
  stock: OtbStock;
  /** Units sold in the last OTB_SELL_THROUGH_DAYS. */
  soldUnits90: number;
  /** Units on hand over the average week's units sold in the last 90 days; null with none sold (or no stock known). */
  weeksOfSupply: number | null;
  /** Units sold over units sold plus on hand, last 90 days; null when the history doesn't reach 90 days or stock isn't known. */
  sellThrough90: number | null;
  /** Units on order now (on-order counts), and their cost. Null when not read. */
  onOrderUnits: number | null;
  /** Pieces with stock and no sale in OTB_AGED_DAYS: cash tied up at cost. Null when the history doesn't reach that far. */
  aged: { skus: number; units: number; costCents: number } | null;
}

export interface OtbHeaderOrder {
  id: string;
  system: string;
  totalCents: number;
  /** When it is expected; null when the record doesn't say. */
  expectedBy: string | null;
  /** The plan month it is counted in, or null when it is expected after the plan. */
  month: string | null;
  eventId: string;
}

export interface OtbReorder {
  /** `otbr_` and a digest of the first month and the SKU: the same all month. */
  id: string;
  sku: string;
  title: string | null;
  category: string;
  /** Why: restock (low cover), season (a top mover short for the next peak), pairing (a top pair's partner out). */
  reasons: ("restock" | "season" | "pairing")[];
  why: string;
  units: number;
  unitCostCents: number;
  /** product: its known cost; supplier_invoice or stuller: a supplier's line; estimated: retail × the cost ratio. */
  costFrom: "product" | "supplier_invoice" | "stuller" | "estimated";
  costCents: number;
  unitPriceCents: number;
  retailCents: number;
  /** Inside the category's room in the first month: true; past it: false; null when the category's plan isn't known. */
  withinBudget: boolean | null;
  formula: string;
  nextStep: string;
  eventIds: string[];
}

export interface OtbAgedPiece {
  /** `otba_` and a digest of the SKU. */
  id: string;
  sku: string;
  title: string | null;
  category: string;
  onHand: number;
  unitCostCents: number | null;
  costFrom: "product" | "supplier_invoice" | "stuller" | "estimated" | null;
  /** Cash tied up at cost; null when neither a cost nor a price is known. */
  costCents: number | null;
  priceCents: number | null;
  lastSaleDay: string | null;
  daysSinceSale: number | null;
  firstSeenDay: string;
  /** markdown: a price that is never under cost; move: feature, transfer, return or melt it (no lower price clears cost). */
  action: "markdown" | "move";
  markdownPriceCents: number | null;
  evidence: string;
  nextStep: string;
  eventIds: string[];
}

export interface OpenToBuy {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  today: string;
  /** no_data: no sale has synced; no_history: the history doesn't reach last year's months; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_history" | "no_data";
  settings: OtbSettings & { agedDays: number; sellThroughDays: number; reorderCoverDays: number; markdownShare: number; yoyDays: number; defaultCostRatio: number };
  pace: YearOverYearPace;
  months: string[];
  categories: OtbCategory[];
  totals: OtbMonth[];
  stockKnown: boolean;
  /** Whether anything on order was read: an on-order count or a purchase order. */
  onOrderRead: boolean;
  onOrderSystems: string[];
  /** Purchase orders not split by piece, open, by the month they are expected. */
  headerOrders: OtbHeaderOrder[];
  overbought: { category: string; month: string; otbCents: number }[];
  reorders: OtbReorder[];
  /** Reorders inside the budget: their cost. */
  reorderBudgetCents: number;
  aged: OtbAgedPiece[];
  /** All aged stock at cost; null when the history doesn't reach OTB_AGED_DAYS. */
  agedCostCents: number | null;
  /** The month a question named, when it did. */
  focusMonth: string | null;
  citation: Citation;
  missing: string[];
  notes: string[];
  text: string;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const round1 = (n: number) => Math.round(n * 10) / 10;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const isDayText = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const words = (category: string) => category.split("_").join(" ");

/** The same day a year back: February 29 is February 28. */
export function lastYearDay(day: string): string {
  const y = Number(day.slice(0, 4)) - 1;
  const m = Number(day.slice(5, 7));
  const d = Math.min(Number(day.slice(8, 10)), daysInMonth(y, m));
  return `${y}-${day.slice(5, 7)}-${String(d).padStart(2, "0")}`;
}

/** A month's last day. */
const monthEnd = (month: string) => `${month}-${String(daysInMonth(Number(month.slice(0, 4)), Number(month.slice(5, 7)))).padStart(2, "0")}`;
/** The month after. */
function nextMonth(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

interface Line {
  key: string;
  sku: string;
  day: string;
  at: number;
  units: number;
  cents: number;
  eventId: string;
  system: string;
}

/** Each completed sale's lines, each order once; an order with no lines counts at its total under no piece. */
function readSales(events: readonly StoredEvent[], timeZone: string, now: number): { lines: Line[]; ids: string[]; systems: Set<string> } {
  const lines: Line[] = [];
  const seen = new Set<string>();
  const ids: string[] = [];
  const systems = new Set<string>();
  for (const event of events) {
    // An old sale is read from the fields retention kept of it (DURABLE_FIELDS), the same as a new one.
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || e.type !== "sale.completed" || Number.isNaN(at) || at > now) continue;
    const key = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const day = localDay(at, timeZone);
    let any = false;
    for (const raw of Array.isArray(e.payload.lines) ? (e.payload.lines as unknown[]) : []) {
      if (!isObject(raw)) continue;
      const sku = str(raw.sku);
      const units = nonNegInt(raw.quantity);
      if (!sku || !units) continue;
      const unit = nonNegInt(raw.unitPriceCents) ?? 0;
      const discount = nonNegInt(raw.discountCents) ?? 0;
      lines.push({ key: stockSkuKey(sku), sku, day, at, units, cents: Math.max(0, unit * units - discount), eventId: e.id, system: e.source });
      any = true;
    }
    const total = nonNegInt(e.payload.totalCents);
    if (!any && total) lines.push({ key: "", sku: "", day, at, units: 0, cents: total, eventId: e.id, system: e.source });
    if (ids.length < CITED) ids.push(e.id);
    systems.add(e.source);
  }
  return { lines, ids, systems };
}

/** What each stock system says is on order of each piece now: its latest count at each place (and bin and batch), added up. */
function readOnOrder(events: readonly StoredEvent[], now: number): { units: Map<string, number>; systems: Set<string>; eventIds: Map<string, string[]> } {
  const latest = new Map<string, { key: string; units: number; at: number; system: string; eventId: string }>();
  const sorted = [...events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  for (const event of sorted) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || e.type !== "inventory.counted" || Number.isNaN(at) || at > now) continue;
    const p = e.payload;
    const sku = str(p.sku);
    if (!sku || typeof p.onOrder !== "number" || !Number.isFinite(p.onOrder)) continue;
    // Cin7 Core splits a product's stock at a location by bin and batch, each its own count, so each is a place.
    const place = [str(p.locationId) ?? str(p.location) ?? "", str(p.bin) ?? "", str(p.batch) ?? ""].join("\u0000");
    latest.set(`${e.source}\u0000${stockSkuKey(sku)}\u0000${place}`, { key: stockSkuKey(sku), units: Math.max(0, Math.round(p.onOrder)), at, system: e.source, eventId: e.id });
  }
  const units = new Map<string, number>();
  const eventIds = new Map<string, string[]>();
  const systems = new Set<string>();
  for (const r of latest.values()) {
    systems.add(r.system);
    units.set(r.key, (units.get(r.key) ?? 0) + r.units);
    eventIds.set(r.key, [...(eventIds.get(r.key) ?? []), r.eventId].slice(-3));
  }
  return { units, systems, eventIds };
}

/** Open purchase orders not split by piece: the buying department's, and the books' and stock systems' own records. */
function readHeaderOrders(events: readonly StoredEvent[], now: number, skipSystems: ReadonlySet<string>): { open: Omit<OtbHeaderOrder, "month">[]; read: boolean; systems: Set<string> } {
  const created = new Map<string, { id: string; system: string; totalCents: number; expectedBy: string | null; eventId: string }>();
  const received = new Set<string>();
  const books = new Map<string, { id: string; system: string; totalCents: number | null; expectedBy: string | null; status: string | null; at: number; eventId: string }>();
  const systems = new Set<string>();
  let read = false;
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now) continue;
    const p = e.payload;
    if (e.type === "purchase_order.created") {
      const id = str(p.poId);
      const total = nonNegInt(p.totalCents);
      if (!id || total === null) continue;
      read = true;
      systems.add(e.source);
      created.set(`${e.source}\u0000${id}`, { id, system: e.source, totalCents: total, expectedBy: isDayText(p.expectedBy) ? p.expectedBy : null, eventId: e.id });
    } else if (e.type === "purchase_order.received") {
      const id = str(p.poId);
      if (id) received.add(`${e.source}\u0000${id}`);
    } else if (e.type === "accounting.purchase_order_updated") {
      const id = str(p.purchaseOrderId);
      if (!id) continue;
      read = true;
      systems.add(e.source);
      const k = `${e.source}\u0000${id}`;
      const was = books.get(k);
      if (was && was.at > at) continue;
      books.set(k, { id, system: e.source, totalCents: nonNegInt(p.totalCents), expectedBy: isDayText(p.requiredBy) ? p.requiredBy : null, status: str(p.status)?.toLowerCase() ?? null, at, eventId: e.id });
    }
  }
  const open: Omit<OtbHeaderOrder, "month">[] = [];
  for (const [k, o] of created) if (!received.has(k)) open.push(o);
  // A system that sends what is on order of each piece (its stock counts) is read from those, so its orders aren't counted twice.
  for (const o of books.values()) {
    if (skipSystems.has(o.system) || o.totalCents === null || (o.status !== null && PO_CLOSED.has(o.status))) continue;
    open.push({ id: o.id, system: o.system, totalCents: o.totalCents, expectedBy: o.expectedBy, eventId: o.eventId });
  }
  open.sort((a, b) => (a.expectedBy ?? "").localeCompare(b.expectedBy ?? "") || a.id.localeCompare(b.id));
  return { open, read, systems };
}

/** The first day each piece was seen in the catalog or a stock count, by its matching key. */
function firstSeen(events: readonly StoredEvent[], timeZone: string): Map<string, string> {
  const out = new Map<string, string>();
  const see = (sku: string | null, day: string) => {
    if (!sku) return;
    const k = stockSkuKey(sku);
    const was = out.get(k);
    if (!was || day < was) out.set(k, day);
  };
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at)) continue;
    const day = localDay(at, timeZone);
    if (e.type === "product.updated") for (const v of Array.isArray(e.payload.variants) ? (e.payload.variants as unknown[]) : []) see(isObject(v) ? str(v.sku) : null, day);
    else see(str(e.payload.sku), day);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The plan

interface Span {
  month: string;
  fromDay: string;
  toDay: string;
  days: number;
  partial: boolean;
  lyFrom: string;
  lyTo: string;
}

/** The months planned (the rest of this one first) and one more, whose planned sales set the last month's end. */
function spans(today: string, count: number): Span[] {
  const out: Span[] = [];
  let month = today.slice(0, 7);
  for (let i = 0; i <= count; i++) {
    const fromDay = i === 0 ? today : `${month}-01`;
    const toDay = monthEnd(month);
    out.push({ month, fromDay, toDay, days: daysBetween(fromDay, toDay) + 1, partial: i === 0 && fromDay !== `${month}-01`, lyFrom: lastYearDay(fromDay), lyTo: lastYearDay(toDay) });
    month = nextMonth(month);
  }
  return out;
}

/** The months a plan as of `today` covers for a question about `through`: OTB_MONTHS, or more to reach it, up to the most. */
export function otbMonthsFor(today: string, months: number, through?: string): number {
  if (!through) return months;
  const from = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7));
  const to = Number(through.slice(0, 4)) * 12 + Number(through.slice(5, 7));
  return Math.max(months, Math.min(OTB_MONTHS_RANGE.max, to - from + 1));
}

/** The days the server reads, each to now. */
export function otbWindows(now: Date): { sales: { from: string; to: string }; catalog: { from: string; to: string }; orders: { from: string; to: string } } {
  const at = now.getTime();
  const to = new Date(at + 1).toISOString();
  const from = new Date(at - OTB_HISTORY_DAYS * DAY_MS).toISOString();
  return { sales: { from, to }, catalog: { from: new Date(at - OTB_CATALOG_DAYS * DAY_MS).toISOString(), to }, orders: { from, to } };
}

/** Builds the plan as of `now`. Pure: the same events and settings give the same plan. */
export function buildOpenToBuy(input: OpenToBuyInput): OpenToBuy {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  if (input.throughMonth !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.throughMonth)) throw new RangeError("throughMonth must be a month written YYYY-MM");
  const settings = otbSettings(input.settings);
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const count = otbMonthsFor(today, settings.months, input.throughMonth);
  const plan = spans(today, count);
  const firstDay = input.firstSale ? localDay(Date.parse(input.firstSale.occurredAt), tz) : null;
  const calendar = input.calendar ?? SEASON_EVENTS;
  const missing: string[] = [];
  const notes: string[] = [];

  const sales = readSales(input.sales.events, tz, nowMs);
  const pace = yearOverYearPace(input.sales.events, tz, today, firstDay);
  const standing = catalogStanding({ generatedAt: new Date(nowMs).toISOString(), catalog: input.catalog, sales: { events: input.sales.events.filter((e) => Date.parse(e.occurredAt) >= nowMs - 14 * DAY_MS), truncated: false } });
  const costs = knownCosts({ catalog: input.catalog.events, suppliers: input.suppliers.events });
  const seen = firstSeen(input.catalog.events, tz);
  const onOrder = readOnOrder(input.catalog.events, nowMs);
  const headers = readHeaderOrders(input.orders.events, nowMs, onOrder.systems);
  const onOrderRead = onOrder.systems.size > 0 || headers.read || input.onOrderSynced === true;
  const pieceOf = (key: string): CatalogStanding | undefined => standing.pieces.get(key);
  const categoryOf = (key: string) => (key ? (pieceOf(key)?.category ?? "other") : "other");

  // Each category's sales by day, and each piece's units, last sale and price, from the lines.
  const byCategoryDay = new Map<string, Map<string, number>>();
  const lastSale = new Map<string, string>();
  const soldPrice = new Map<string, { units: number; cents: number }>();
  const sold90 = new Map<string, number>();
  const sold90Key = new Map<string, number>();
  const from90 = addDays(today, -OTB_SELL_THROUGH_DAYS);
  const fromCost = addDays(today, -OTB_COST_RATIO_DAYS);
  const costed = new Map<string, { cost: number; cents: number; units: number }>();
  for (const l of sales.lines) {
    const c = categoryOf(l.key);
    const days = byCategoryDay.get(c) ?? new Map<string, number>();
    days.set(l.day, (days.get(l.day) ?? 0) + l.cents);
    byCategoryDay.set(c, days);
    if (!l.key) continue;
    if ((lastSale.get(l.key) ?? "") < l.day) lastSale.set(l.key, l.day);
    const p = soldPrice.get(l.key) ?? { units: 0, cents: 0 };
    p.units += l.units;
    p.cents += l.cents;
    soldPrice.set(l.key, p);
    if (l.day >= from90 && l.day < today) {
      sold90.set(c, (sold90.get(c) ?? 0) + l.units);
      sold90Key.set(l.key, (sold90Key.get(l.key) ?? 0) + l.units);
    }
    const cost = costs.get(l.key);
    if (cost && l.day >= fromCost && l.day < today && l.cents > 0) {
      for (const k of [c, "\u0000store"]) {
        const r = costed.get(k) ?? { cost: 0, cents: 0, units: 0 };
        r.cost += cost.cents * l.units;
        r.cents += l.cents;
        r.units += l.units;
        costed.set(k, r);
      }
    }
  }
  const salesIn = (category: string, from: string, to: string) => {
    let n = 0;
    for (const [day, cents] of byCategoryDay.get(category) ?? []) if (day >= from && day <= to) n += cents;
    return n;
  };
  const ratioOf = (category: string): OtbCostRatio => {
    const own = costed.get(category);
    if (own && own.units >= OTB_MIN_COSTED_UNITS && own.cents > 0) return { ratio: round3(own.cost / own.cents), from: "category", units: own.units, label: `the ${words(category)} category's own cost ratio: the known cost of its ${own.units} units sold in the last ${OTB_COST_RATIO_DAYS} days over their sales` };
    const store = costed.get("\u0000store");
    if (store && store.units >= OTB_MIN_COSTED_UNITS && store.cents > 0) return { ratio: round3(store.cost / store.cents), from: "store", units: store.units, label: `the store's own cost ratio (fewer than ${OTB_MIN_COSTED_UNITS} ${words(category)} units sold with a known cost): the known cost of ${store.units} units sold in the last ${OTB_COST_RATIO_DAYS} days over their sales` };
    return { ratio: OTB_DEFAULT_COST_RATIO, from: "keystone", units: own?.units ?? 0, label: `keystone (a 50% margin, OTB_DEFAULT_COST_RATIO): fewer than ${OTB_MIN_COSTED_UNITS} units sold with a known cost` };
  };

  // Stock now, valued at cost: the store's own count, else the website's.
  const stockKnown = [...standing.pieces.values()].some((p) => p.storeOnHand !== null || p.websiteOnHand !== null);
  const unitPrice = (key: string): number | null => {
    const p = pieceOf(key)?.priceCents;
    if (p) return p;
    const s = soldPrice.get(key);
    return s && s.units ? Math.round(s.cents / s.units) : null;
  };
  const unitCost = (key: string, category: string): { cents: number; from: OtbReorder["costFrom"] } | null => {
    const c: KnownCost | undefined = costs.get(key);
    if (c) return { cents: c.cents, from: c.source };
    const price = unitPrice(key);
    return price !== null ? { cents: Math.round(price * ratioOf(category).ratio), from: "estimated" } : null;
  };
  const stockOf = new Map<string, OtbStock>();
  const onHandOf = new Map<string, number>();
  const emptyStock = (): OtbStock => ({ units: 0, knownCostCents: 0, knownCostUnits: 0, estimatedCents: 0, estimatedUnits: 0, unvaluedUnits: 0, costCents: 0, retailCents: 0 });
  for (const [key, p] of standing.pieces) {
    const onHand = p.storeOnHand ?? p.websiteOnHand;
    if (onHand === null) continue;
    const units = Math.max(0, onHand);
    onHandOf.set(key, units);
    const s = stockOf.get(p.category) ?? emptyStock();
    stockOf.set(p.category, s);
    if (!units) continue;
    s.units += units;
    const known = costs.get(key);
    const price = unitPrice(key);
    if (price !== null) s.retailCents += units * price;
    if (known) {
      s.knownCostCents += units * known.cents;
      s.knownCostUnits += units;
    } else if (price !== null) {
      s.estimatedCents += units * Math.round(price * ratioOf(p.category).ratio);
      s.estimatedUnits += units;
    } else s.unvaluedUnits += units;
    s.costCents = s.knownCostCents + s.estimatedCents;
  }

  // On order by category, at cost, all counted in the first month: stock systems don't say when it arrives.
  const onOrderByCategory = new Map<string, { units: number; cents: number }>();
  for (const [key, units] of onOrder.units) {
    if (!units) continue;
    const c = categoryOf(key);
    const cost = unitCost(key, c);
    const r = onOrderByCategory.get(c) ?? { units: 0, cents: 0 };
    r.units += units;
    r.cents += units * (cost?.cents ?? 0);
    onOrderByCategory.set(c, r);
  }
  const lastPlanned = plan[count - 1]!;
  const headerOrders: OtbHeaderOrder[] = headers.open.map((o) => {
    const month = o.expectedBy === null || o.expectedBy <= plan[0]!.toDay ? plan[0]!.month : o.expectedBy <= lastPlanned.toDay ? o.expectedBy.slice(0, 7) : null;
    return { ...o, month };
  });

  // Last year's months, the peaks moved to this year's dates, × the pace.
  const reaches = (span: Span) => firstDay !== null && firstDay <= span.lyFrom;
  const categories = new Set<string>();
  for (const [c, days] of byCategoryDay) for (const [day, cents] of days) if (cents > 0 && plan.some((s) => day >= s.lyFrom && day <= s.lyTo)) categories.add(c);
  for (const [c, s] of stockOf) if (s.units > 0) categories.add(c);
  for (const c of onOrderByCategory.keys()) categories.add(c);
  const peaksIn = (span: Span, category: string | null): OtbPeak[] => {
    const out: OtbPeak[] = [];
    const year = Number(span.fromDay.slice(0, 4));
    for (const event of calendar) {
      if (category !== null && event.categories && !event.categories.includes(category)) continue;
      for (const y of [year - 1, year, year + 1]) {
        const o = seasonOccurrence(event, y);
        if (!o) continue;
        const overlapFrom = o.windowFrom > span.fromDay ? o.windowFrom : span.fromDay;
        const overlapTo = o.windowTo < span.toDay ? o.windowTo : span.toDay;
        if (overlapFrom > overlapTo) continue;
        const inMonth = daysBetween(overlapFrom, overlapTo) + 1;
        const lo = seasonOccurrence(event, y - 1);
        let adjustment = 0;
        if (lo && category !== null && firstDay !== null && firstDay <= lo.windowFrom) {
          // What last year's window sold on the days that line up, by their distance from the peak, with this year's
          // days in the month, less what last year's same month had of the window: 0 for a peak on a fixed date.
          const shift = daysBetween(o.peak, lo.peak);
          const expected = salesIn(category, addDays(overlapFrom, shift), addDays(overlapTo, shift));
          const lyFrom = lo.windowFrom > span.lyFrom ? lo.windowFrom : span.lyFrom;
          const lyTo = lo.windowTo < span.lyTo ? lo.windowTo : span.lyTo;
          const had = lyFrom <= lyTo ? salesIn(category, lyFrom, lyTo) : 0;
          adjustment = expected - had;
        }
        out.push({ id: event.id, name: event.name, peak: o.peak, windowFrom: o.windowFrom, windowTo: o.windowTo, daysInMonth: inMonth, adjustmentCents: adjustment });
      }
    }
    return out.sort((a, b) => a.peak.localeCompare(b.peak) || a.id.localeCompare(b.id));
  };
  const share = pace.share;
  const planned = (category: string, span: Span): { ly: number | null; peaks: OtbPeak[]; retail: number | null; cost: number | null; ratio: OtbCostRatio } => {
    const ratio = ratioOf(category);
    const peaks = peaksIn(span, category);
    if (!reaches(span)) return { ly: null, peaks, retail: null, cost: null, ratio };
    const ly = salesIn(category, span.lyFrom, span.lyTo);
    if (share === null) return { ly, peaks, retail: null, cost: null, ratio };
    const moved = peaks.reduce((n, p) => n + p.adjustmentCents, 0);
    const retail = Math.max(0, Math.round((ly + moved) * share));
    return { ly, peaks, retail, cost: Math.round(retail * ratio.ratio), ratio };
  };
  const ssr = settings.stockToSales;
  const monthsFor = (category: string): OtbMonth[] => {
    const rows = plan.map((s) => ({ span: s, ...planned(category, s) }));
    const out: OtbMonth[] = [];
    let beginning: number | null = stockKnown ? (stockOf.get(category)?.costCents ?? 0) : null;
    for (let i = 0; i < count; i++) {
      const r = rows[i]!;
      const next = rows[i + 1]!;
      const end = next.cost === null ? null : Math.round(next.cost * ssr);
      const order = onOrderRead ? (i === 0 ? (onOrderByCategory.get(category)?.cents ?? 0) : 0) : null;
      const otb = r.cost === null || end === null || beginning === null ? null : r.cost + end - beginning - (order ?? 0);
      out.push({
        month: r.span.month,
        fromDay: r.span.fromDay,
        toDay: r.span.toDay,
        days: r.span.days,
        partial: r.span.partial,
        lastYearCents: r.ly,
        peaks: r.peaks,
        plannedSalesRetailCents: r.retail,
        plannedSalesCents: r.cost,
        plannedEndCents: end,
        beginningCents: beginning,
        onOrderCents: order,
        otbCents: otb,
        status: otb === null ? null : otb > 0 ? "room" : otb < 0 ? "overbought" : "even",
        formula: monthFormula(r, next, end, beginning, order, otb, i === 0, ssr, pace),
      });
      beginning = end;
    }
    return out;
  };

  const ordered = [...categories];
  const out: OtbCategory[] = ordered.map((category) => {
    const stock = stockOf.get(category) ?? emptyStock();
    const units90 = sold90.get(category) ?? 0;
    const months = monthsFor(category);
    const order = onOrderByCategory.get(category);
    return {
      category,
      costRatio: ratioOf(category),
      months,
      stock,
      soldUnits90: units90,
      weeksOfSupply: stockKnown && units90 > 0 ? round1(stock.units / (units90 / (OTB_SELL_THROUGH_DAYS / 7))) : null,
      sellThrough90: stockKnown && firstDay !== null && firstDay <= from90 && units90 + stock.units > 0 ? round3(units90 / (units90 + stock.units)) : null,
      onOrderUnits: onOrder.systems.size || input.onOrderSynced === true ? (order?.units ?? 0) : null,
      aged: null,
    };
  });
  out.sort((a, b) => (b.months[0]?.plannedSalesCents ?? -1) - (a.months[0]?.plannedSalesCents ?? -1) || b.stock.costCents - a.stock.costCents || a.category.localeCompare(b.category));

  // Aged stock: pieces with stock and no sale in OTB_AGED_DAYS, seen that long, at cost.
  const agedFrom = addDays(today, -OTB_AGED_DAYS);
  const agedReaches = firstDay !== null && firstDay <= agedFrom;
  const aged: OtbAgedPiece[] = [];
  if (agedReaches && stockKnown) {
    for (const [key, units] of onHandOf) {
      if (!units) continue;
      const last = lastSale.get(key) ?? null;
      const first = seen.get(key) ?? today;
      if ((last !== null && last > agedFrom) || first > agedFrom) continue;
      const p = pieceOf(key)!;
      const cost = unitCost(key, p.category);
      const price = unitPrice(key);
      const costCents = cost ? cost.cents * units : null;
      const since = last ? daysBetween(last, today) : null;
      const markdown = cost && price !== null ? Math.max(Math.ceil(cost.cents / 100) * 100, Math.floor((price * (1 - OTB_MARKDOWN_SHARE)) / 100) * 100) : null;
      const action: OtbAgedPiece["action"] = markdown !== null && price !== null && markdown < price ? "markdown" : "move";
      const name = p.title ? `${p.title} (${p.sku})` : p.sku;
      const evidence = `${name}: ${plural(units, "unit")} on hand, ${last ? `last sold ${last}, ${since} days ago` : `no sale since it was first seen on ${first}`}${cost ? `; ${dollars(costCents!)} at cost${cost.from === "estimated" ? " (estimated: retail × the cost ratio)" : ""}` : ""}${price !== null ? `; priced ${dollars(price)}` : ""}.`;
      aged.push({
        id: `otba_${stableDigest(key)}`,
        sku: p.sku,
        title: p.title,
        category: p.category,
        onHand: units,
        unitCostCents: cost?.cents ?? null,
        costFrom: cost?.from ?? null,
        costCents,
        priceCents: price,
        lastSaleDay: last,
        daysSinceSale: since,
        firstSeenDay: first,
        action,
        markdownPriceCents: action === "markdown" ? markdown : null,
        evidence,
        nextStep:
          action === "markdown"
            ? `Mark ${name} down from ${dollars(price!)} to ${dollars(markdown!)} (${pctText(OTB_MARKDOWN_SHARE)} off, never under its ${dollars(cost!.cents)} cost), or feature it in the case and online. KaratOS changes no price.`
            : cost === null
              ? `Move ${name}: feature it, show it at an event or trunk show, or return it to the vendor. Its cost isn't known, so no lower price is suggested (none is ever suggested under cost).`
              : `Move ${name}: feature it, show it at an event, return it to the vendor or have it remade; ${pctText(OTB_MARKDOWN_SHARE)} off would put it under its ${dollars(cost.cents)} cost, so no markdown is suggested.`,
        eventIds: p.eventIds.slice(-5),
      });
    }
    aged.sort((a, b) => (b.costCents ?? 0) - (a.costCents ?? 0) || a.sku.localeCompare(b.sku));
    for (const c of out) {
      const mine = aged.filter((a) => a.category === c.category);
      c.aged = { skus: mine.length, units: mine.reduce((n, a) => n + a.onHand, 0), costCents: mine.reduce((n, a) => n + (a.costCents ?? 0), 0) };
    }
  }
  const agedCostCents = agedReaches && stockKnown ? aged.reduce((n, a) => n + (a.costCents ?? 0), 0) : null;

  // Totals by month: every category, less the purchase orders not split by piece.
  const totals: OtbMonth[] = plan.slice(0, count).map((s, i) => {
    const rows = out.map((c) => c.months[i]!);
    const sum = (f: (m: OtbMonth) => number | null): number | null => (rows.length === 0 ? null : rows.some((m) => f(m) === null) ? null : rows.reduce((n, m) => n + f(m)!, 0));
    const header = headerOrders.filter((h) => h.month === s.month).reduce((n, h) => n + h.totalCents, 0);
    const order = onOrderRead ? (sum((m) => m.onOrderCents) ?? 0) + header : null;
    const cat = sum((m) => m.otbCents);
    const otb = cat === null ? null : cat - header;
    const ly = sum((m) => m.lastYearCents);
    return {
      month: s.month,
      fromDay: s.fromDay,
      toDay: s.toDay,
      days: s.days,
      partial: s.partial,
      lastYearCents: ly,
      peaks: peaksIn(s, null),
      plannedSalesRetailCents: sum((m) => m.plannedSalesRetailCents),
      plannedSalesCents: sum((m) => m.plannedSalesCents),
      plannedEndCents: sum((m) => m.plannedEndCents),
      beginningCents: sum((m) => m.beginningCents),
      onOrderCents: order,
      otbCents: otb,
      status: otb === null ? null : otb > 0 ? "room" : otb < 0 ? "overbought" : "even",
      formula: otb === null ? "Not known: a category's plan isn't known." : `${out.length} categories' open to buy${header ? ` − ${dollars(header)} of purchase orders not split by piece` : ""} = ${dollars(otb)}`,
    };
  });
  const overbought = out.flatMap((c) => c.months.filter((m) => m.status === "overbought").map((m) => ({ category: c.category, month: m.month, otbCents: m.otbCents! })));

  // Reorders: strong sellers with low cover, season top movers short for the peak, and pairings' partners out.
  const drafts = new Map<string, { key: string; sku: string; reasons: Set<OtbReorder["reasons"][number]>; why: string[]; units: number; eventIds: string[] }>();
  const add = (sku: string, reason: OtbReorder["reasons"][number], units: number, why: string, eventIds: readonly string[]) => {
    const key = stockSkuKey(sku);
    const d = drafts.get(key) ?? { key, sku, reasons: new Set(), why: [], units: 0, eventIds: [] };
    d.reasons.add(reason);
    d.why.push(why);
    d.units = Math.max(d.units, units);
    d.eventIds.push(...eventIds);
    drafts.set(key, d);
  };
  const ordering = (key: string) => onOrder.units.get(key) ?? 0;
  for (const r of input.restock ?? []) {
    const sku = r.skus[0];
    if (!sku) continue;
    const key = stockSkuKey(sku);
    const units = Math.ceil((r.units28 / 28) * OTB_REORDER_COVER_DAYS - 1e-9) - (r.onHand ?? 0) - ordering(key);
    if (units > 0) add(sku, "restock", units, `${r.units28} sold in the last 28 days with ${r.daysOfCover ?? "no"} days of cover (product performance).`, r.eventIds);
  }
  const s = input.season;
  if (s?.event && s.event.peak <= lastPlanned.toDay) {
    for (const m of s.topMovers) {
      if (m.stock !== "out" && m.stock !== "short") continue;
      const units = m.neededUnits - (m.onHand ?? 0) - ordering(stockSkuKey(m.sku));
      if (units > 0) add(m.sku, "season", units, `sold ${plural(m.units, "unit")} last ${s.event.name}; ${m.neededUnits} needed for ${s.event.peak}, ${m.onHand ?? 0} on hand (season plan).`, []);
    }
  }
  for (const p of input.partnersOut ?? []) {
    if (p.level !== "product" || !p.partner.sku) continue;
    const key = stockSkuKey(p.partner.sku);
    const pace = sold90Key.get(key) ?? 0;
    const units = Math.max(1, Math.ceil((pace / OTB_SELL_THROUGH_DAYS) * OTB_REORDER_COVER_DAYS - 1e-9)) - (onHandOf.get(key) ?? 0) - ordering(key);
    if (units > 0) add(p.partner.sku, "pairing", units, `sells with ${p.piece.name} (${pctText(p.attachRate)} of its visits) and is out of stock (pairings).`, p.eventIds);
  }
  const room = new Map(out.map((c) => [c.category, c.months[0]?.otbCents ?? null]));
  const used = new Map<string, number>();
  const reorders: OtbReorder[] = [...drafts.values()]
    .flatMap((d) => {
      const p = pieceOf(d.key);
      const category = p?.category ?? "other";
      const cost = unitCost(d.key, category);
      const price = unitPrice(d.key);
      if (!cost || price === null) return [];
      return [{ d, p, category, cost, price }];
    })
    .sort((a, b) => b.d.units * b.price - a.d.units * a.price || a.d.sku.localeCompare(b.d.sku))
    .map(({ d, p, category, cost, price }) => {
      const costCents = d.units * cost.cents;
      const budget = room.get(category) ?? null;
      const spent = used.get(category) ?? 0;
      const within = budget === null ? null : spent + costCents <= budget;
      if (within) used.set(category, spent + costCents);
      const name = p?.title ? `${p.title} (${d.sku})` : d.sku;
      const reasons = [...d.reasons].sort() as OtbReorder["reasons"];
      return {
        id: `otbr_${stableDigest(`${plan[0]!.month}\u0000${d.key}`)}`,
        sku: d.sku,
        title: p?.title ?? null,
        category,
        reasons,
        why: `${name} ${d.why.join(" ")}`,
        units: d.units,
        unitCostCents: cost.cents,
        costFrom: cost.from,
        costCents,
        unitPriceCents: price,
        retailCents: d.units * price,
        withinBudget: within,
        formula: `${d.units} × ${dollars(cost.cents)} ${cost.from === "estimated" ? "estimated cost (retail × the cost ratio)" : "cost"} = ${dollars(costCents)}; at retail ${d.units} × ${dollars(price)} = ${dollars(d.units * price)}`,
        nextStep:
          within === true
            ? `Order ${plural(d.units, "unit")} of ${name} (about ${dollars(costCents)} at cost), inside ${words(category)}'s ${dollars(budget!)} open to buy for ${plan[0]!.month}. KaratOS orders nothing.`
            : within === false
              ? `${name} would take ${words(category)} past its ${dollars(Math.max(0, budget!))} open to buy for ${plan[0]!.month}: order it only in place of something planned, or once aged ${words(category)} stock moves. KaratOS orders nothing.`
              : `Order ${plural(d.units, "unit")} of ${name} (about ${dollars(costCents)} at cost); ${words(category)}'s open to buy isn't known, so check it against what is planned. KaratOS orders nothing.`,
        eventIds: [...new Set(d.eventIds)].slice(0, CITED),
      };
    });
  const reorderBudgetCents = reorders.filter((r) => r.withinBudget === true).reduce((n, r) => n + r.costCents, 0);

  // Status, what isn't known and how it was worked out.
  let status: OpenToBuy["status"] = !input.firstSale && sales.lines.length === 0 ? "no_data" : "ok";
  if (status === "ok" && !reaches(plan[0]!)) status = "no_history";
  if (status === "ok" && (input.sales.truncated || input.catalog.truncated || input.suppliers.truncated || input.orders.truncated)) status = "partial";
  if (status === "no_history") missing.push(`No history: the store's sales history ${firstDay ? `starts on ${firstDay}, after` : "doesn't reach"} last year's ${plan[0]!.lyFrom}, so there is no plan. KaratOS doesn't make up a forecast.`);
  else if (share === null && status !== "no_data") missing.push(`No year-over-year pace: ${pace.reason}. Last year's months are shown, but nothing is planned from them.`);
  if (status !== "no_data" && !stockKnown) missing.push("Stock isn't known: no point of sale, inventory system or website store has sent stock counts, so beginning inventory, weeks of supply, sell-through and aged stock are not known, not 0.");
  if (status !== "no_data" && !onOrderRead) missing.push("On order not read: no connector here reads purchase orders or on-order counts (Cin7 Core and NetSuite do), so each month's open to buy is before what is already on order.");
  if (status !== "no_data" && !agedReaches) missing.push(`Aged stock isn't known: the store's sales history doesn't reach ${OTB_AGED_DAYS} days back, to ${agedFrom}.`);
  if (share !== null && pace.lastYearOrders < OTB_THIN_PACE_ORDERS) notes.push(`The pace (${share}) compares ${plural(pace.currentOrders, "order")} with ${plural(pace.lastYearOrders, "order")} a year back: with so few last year, it can swing far, so check the plan against what the store expects.`);
  if (input.sales.truncated || input.catalog.truncated) notes.push("More events were found than were read, so some sales or pieces may be missing.");
  const unvalued = out.reduce((n, c) => n + c.stock.unvaluedUnits, 0);
  if (unvalued) notes.push(`${plural(unvalued, "unit")} on hand ${unvalued === 1 ? "has" : "have"} neither a known cost nor a price, so ${unvalued === 1 ? "it isn't" : "they aren't"} in beginning inventory.`);
  const later = headerOrders.filter((h) => h.month === null);
  if (later.length) notes.push(`${plural(later.length, "purchase order")} (${dollars(later.reduce((n, h) => n + h.totalCents, 0))}) ${later.length === 1 ? "is" : "are"} expected after ${lastPlanned.month}, so not counted.`);
  for (const e of calendar) if (e.rule.kind === "once" && plan.slice(0, count).some((sp) => e.rule.kind === "once" && e.rule.date >= sp.fromDay && e.rule.date <= sp.toDay)) notes.push(`${e.name} is a one-time event, so there is no last year to plan it from: it isn't in the plan.`);
  notes.push(
    `Planned sales are last year's same days by category (the rest of this month for the first), from the store's own completed sales, with each season peak moved to where its window falls this year, × the year-over-year pace: the last ${PACE_YOY_DAYS} whole days against the same weekdays 52 weeks back. At cost, they are × each category's cost ratio.`,
    `Planned end inventory is next month's planned sales × OTB_STOCK_TO_SALES (${ssr}). Beginning inventory is the stock on hand now, at known cost (the price check's precedence: the product record's cost, else the latest supplier invoice line), or at retail × the cost ratio where no cost is known; each later month begins with the month before's planned end.`,
    "On order is what a stock system says is on order of each piece (counted in the first month: it doesn't say when it arrives) and open purchase orders not split by piece, by the month they are expected. Positive is room to buy; negative is overbought.",
    `Weeks of supply is units on hand over the average week's units sold in the last ${OTB_SELL_THROUGH_DAYS} days; sell-through is units sold over units sold plus on hand. Aged stock is a piece with stock and no sale in ${OTB_AGED_DAYS} days, at cost. A markdown is never under cost. KaratOS orders, prices and sends nothing.`,
  );

  const report: Omit<OpenToBuy, "text"> = {
    organizationId: input.organizationId,
    timeZone: tz,
    generatedAt: new Date(nowMs).toISOString(),
    today,
    status,
    settings: { ...settings, agedDays: OTB_AGED_DAYS, sellThroughDays: OTB_SELL_THROUGH_DAYS, reorderCoverDays: OTB_REORDER_COVER_DAYS, markdownShare: OTB_MARKDOWN_SHARE, yoyDays: PACE_YOY_DAYS, defaultCostRatio: OTB_DEFAULT_COST_RATIO },
    pace,
    months: plan.slice(0, count).map((p) => p.month),
    categories: out,
    totals,
    stockKnown,
    onOrderRead,
    onOrderSystems: [...new Set([...onOrder.systems, ...headers.systems])].sort(),
    headerOrders,
    overbought,
    reorders: reorders.slice(0, OTB_REORDERS_SHOWN),
    reorderBudgetCents,
    aged: aged.slice(0, OTB_AGED_SHOWN),
    agedCostCents,
    focusMonth: input.throughMonth ?? null,
    citation: { eventIds: sales.ids, systems: [...sales.systems].sort() },
    missing,
    notes,
  };
  return { ...report, text: otbText(report) };
}

function monthFormula(
  r: { span: Span; ly: number | null; peaks: OtbPeak[]; retail: number | null; cost: number | null; ratio: OtbCostRatio },
  next: { span: Span; cost: number | null },
  end: number | null,
  beginning: number | null,
  order: number | null,
  otb: number | null,
  first: boolean,
  ssr: number,
  pace: YearOverYearPace,
): string {
  if (r.ly === null) return `Not known: the store's sales history doesn't reach ${r.span.lyFrom}, and KaratOS doesn't make up a forecast.`;
  if (r.retail === null || pace.share === null) return `Not known: ${pace.reason ?? "there is no year-over-year pace"}. Last year: ${dollars(r.ly)}.`;
  const moved = r.peaks.filter((p) => p.adjustmentCents !== 0);
  const peaks = moved.length ? ` ${moved.map((p) => `${p.adjustmentCents > 0 ? "+" : "−"} ${dollars(Math.abs(p.adjustmentCents))} ${p.name} moved`).join(" ")}` : "";
  const sales = `planned sales (${dollars(r.ly)} last year ${r.span.lyFrom} to ${r.span.lyTo}${peaks}) × ${pace.share} pace = ${dollars(r.retail)} retail × ${r.ratio.ratio} cost ratio = ${dollars(r.cost!)}`;
  const endText = end === null ? `planned end not known (${next.span.month} has no plan)` : `planned end (${next.span.month}'s ${dollars(next.cost!)} × ${ssr}) ${dollars(end)}`;
  const begin = beginning === null ? "beginning inventory not known" : `${first ? "stock on hand now" : "beginning (last month's planned end)"} ${dollars(beginning)}`;
  const orderText = order === null ? "on order not read" : `on order ${dollars(order)}`;
  return `${sales} + ${endText} − ${begin} − ${orderText}${otb === null ? ": not known" : ` = ${dollars(otb)}`}`;
}

// ---------------------------------------------------------------------------
// Words

const monthName = (month: string) => new Date(`${month}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

/** One month's open to buy in words: "January 2027: $4,200.00 to buy". */
export function otbMonthWords(m: Pick<OtbMonth, "month" | "otbCents" | "partial" | "fromDay">): string {
  const name = m.partial ? `the rest of ${monthName(m.month)} (from ${m.fromDay})` : monthName(m.month);
  if (m.otbCents === null) return `${name}: not known`;
  return m.otbCents > 0 ? `${name}: ${dollars(m.otbCents)} to buy` : m.otbCents < 0 ? `${name}: overbought by ${dollars(-m.otbCents)}` : `${name}: even, nothing to buy`;
}

/** The headline: the store's open to buy each month, the overbought categories and the cash tied up in aged stock. */
export function otbLine(r: Pick<OpenToBuy, "status" | "totals" | "overbought" | "agedCostCents" | "missing">): string {
  if (r.status === "no_data") return "Open to buy: no sale has synced yet, so there is nothing to plan from.";
  if (r.status === "no_history") return `Open to buy: ${r.missing[0] ?? "no history to plan from."}`;
  const months = r.totals.map((m) => otbMonthWords(m)).join("; ");
  const over = r.overbought.filter((o) => o.month === r.totals[0]?.month);
  const overText = over.length ? ` Overbought this month: ${over.map((o) => `${words(o.category)} by ${dollars(-o.otbCents)}`).join(", ")}.` : "";
  const agedText = r.agedCostCents ? ` ${dollars(r.agedCostCents)} at cost is tied up in aged stock.` : "";
  return `Open to buy at cost: ${months}.${overText}${agedText}`;
}

function otbText(r: Omit<OpenToBuy, "text">): string {
  const lines = [otbLine(r)];
  if (r.status === "no_data") return lines.join("\n");
  if (r.pace.share !== null) lines.push(`Pace: ${r.pace.share} (${dollars(r.pace.currentCents)} from ${r.pace.fromDay} to ${r.pace.toDay} against ${dollars(r.pace.lastYearCents)} from ${r.pace.lastYearFromDay} to ${r.pace.lastYearToDay}). Stock-to-sales: ${r.settings.stockToSales}.`);
  for (const c of r.categories.slice(0, 12)) {
    const m = r.categories.length ? c.months.map((x) => otbMonthWords(x)).join("; ") : "";
    const stats = [
      r.stockKnown ? `${plural(c.stock.units, "unit")} on hand, ${dollars(c.stock.costCents)} at cost${c.stock.estimatedUnits ? ` (${c.stock.estimatedUnits} estimated at retail × ${c.costRatio.ratio})` : ""}` : null,
      c.weeksOfSupply !== null ? `${c.weeksOfSupply} weeks of supply` : null,
      c.sellThrough90 !== null ? `${pctText(c.sellThrough90)} sell-through over ${OTB_SELL_THROUGH_DAYS} days` : null,
      c.aged && c.aged.costCents ? `${dollars(c.aged.costCents)} aged` : null,
    ].filter((x): x is string => x !== null);
    lines.push(`- ${words(c.category)}: ${m}.${stats.length ? ` ${stats.join(", ")}.` : ""}`);
  }
  if (r.categories.length > 12) lines.push(`and ${plural(r.categories.length - 12, "more category", "more categories")}.`);
  const peaks = r.totals.flatMap((t) => t.peaks.map((p) => `${p.name} (${p.peak}) in ${t.month}`));
  if (peaks.length) lines.push(`Peaks in the plan: ${[...new Set(peaks)].join(", ")}.`);
  for (const o of r.reorders.filter((x) => x.withinBudget !== false).slice(0, 5)) lines.push(`- Reorder: ${o.why} ${o.nextStep} {${o.id}}`);
  for (const a of r.aged.slice(0, 5)) lines.push(`- Aged: ${a.evidence} ${a.nextStep} {${a.id}}`);
  if (r.citation.eventIds.length) lines.push(`Based on ${cite(r.citation)}.`);
  lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, the money list and ask

export interface BriefOpenToBuy {
  date: string;
  /** monthly: the first open day of the month; alert: a category went overbought since the day before. */
  kind: "monthly" | "alert";
  month: string;
  otbCents: number | null;
  newlyOverbought: { category: string; month: string; otbCents: number }[];
  text: string;
}

/** The first day of `day`'s month the store opens on, or the 1st when the hours say none. */
export function firstOpenDayOfMonth(day: string, hours: StoreHours | undefined): string {
  const first = `${day.slice(0, 7)}-01`;
  if (!hours) return first;
  for (let d = first; d.slice(0, 7) === day.slice(0, 7); d = addDays(d, 1)) if (storeOpensOn(d, hours)) return d;
  return first;
}

/**
 * The brief's section for the morning `readOn`: on the first open day of the month, the month's open to buy by category,
 * the top reorders and the aged stock; on any other morning, only an alert when a category went overbought this month
 * that wasn't the day before. Null otherwise, or when there is no plan.
 */
export function briefOpenToBuy(now: OpenToBuy, dayBefore: OpenToBuy | null, readOn: string, hours?: StoreHours): BriefOpenToBuy | null {
  if (now.status === "no_data" || now.status === "no_history") return null;
  const ahead = daysBetween(now.today, readOn);
  if (ahead < 0 || ahead > 1) return null;
  const month = now.totals[0];
  if (!month) return null;
  const before = new Set((dayBefore?.overbought ?? []).map((o) => `${o.category}\u0000${o.month}`));
  const fresh = now.overbought.filter((o) => o.month === month.month && !before.has(`${o.category}\u0000${o.month}`));
  const monthly = readOn === firstOpenDayOfMonth(readOn, hours) && readOn.slice(0, 7) === month.month;
  if (!monthly && !fresh.length) return null;
  const lines: string[] = [];
  if (monthly) {
    lines.push(otbLine(now));
    for (const c of now.categories.slice(0, 6)) {
      const m = c.months[0]!;
      lines.push(`- ${words(c.category)}: ${otbMonthWords(m)}${c.weeksOfSupply !== null ? `, ${c.weeksOfSupply} weeks of supply` : ""}${c.sellThrough90 !== null ? `, ${pctText(c.sellThrough90)} sell-through` : ""}.`);
    }
    for (const r of now.reorders.filter((x) => x.withinBudget === true).slice(0, 3)) lines.push(`- Reorder ${r.title ?? r.sku} (${r.sku}): ${plural(r.units, "unit")}, ${dollars(r.costCents)} at cost. {${r.id}}`);
    const top = now.aged[0];
    if (top) lines.push(`- Aged: ${top.evidence} {${top.id}}`);
  } else {
    for (const o of fresh) lines.push(`${words(o.category)} is overbought for ${monthName(o.month)} by ${dollars(-o.otbCents)} at cost: hold its orders, and move aged ${words(o.category)} stock first.`);
  }
  lines.push("See GET /v1/open-to-buy for every category, month and formula. KaratOS orders nothing.");
  return { date: readOn, kind: monthly ? "monthly" : "alert", month: month.month, otbCents: month.otbCents, newlyOverbought: fresh, text: lines.join("\n") };
}

/** What the money list takes: the reorders inside the budget, and the largest aged category. */
export interface OtbForMoneyList {
  month: string;
  reorders: OtbReorder[];
  aged: { category: string; skus: string[]; units: number; costCents: number; why: string; nextStep: string; eventIds: string[] } | null;
}

/** The reorders inside the budget (at most OTB_MONEY_REORDERS) and the largest aged category, or null with neither. */
export function otbForMoneyList(r: OpenToBuy): OtbForMoneyList | null {
  if (r.status === "no_data") return null;
  const reorders = r.reorders.filter((x) => x.withinBudget === true).slice(0, OTB_MONEY_REORDERS);
  const biggest = [...r.categories].filter((c) => c.aged && c.aged.costCents > 0).sort((a, b) => b.aged!.costCents - a.aged!.costCents || a.category.localeCompare(b.category))[0];
  let aged: OtbForMoneyList["aged"] = null;
  if (biggest?.aged) {
    const pieces = r.aged.filter((a) => a.category === biggest.category);
    const top = pieces.slice(0, 10);
    aged = {
      category: biggest.category,
      skus: top.map((a) => a.sku),
      units: biggest.aged.units,
      costCents: biggest.aged.costCents,
      why: `${dollars(biggest.aged.costCents)} at cost is tied up in ${plural(biggest.aged.skus, `aged ${words(biggest.category)} piece`)} (${plural(biggest.aged.units, "unit")}) with no sale in ${OTB_AGED_DAYS} days or more, the most of any category.`,
      nextStep: `${top.slice(0, 3).map((a) => a.nextStep).join(" ")}`,
      eventIds: top.flatMap((a) => a.eventIds).slice(0, CITED),
    };
  }
  if (!reorders.length && !aged) return null;
  return { month: r.months[0]!, reorders, aged };
}

/** An aged stock entry's money list record id: its category and the SKUs it names, so a sale of any of them follows it. */
export const agedRecordId = (category: string, skus: readonly string[]) => [category, ...skus].join("|");

/** An aged stock record id's category and SKUs, or null when it isn't one. */
export function agedRecordSides(id: string): { category: string; skus: string[] } | null {
  const parts = id.split("|");
  if (parts.length < 2 || !parts[0]) return null;
  const skus = parts.slice(1).filter(Boolean);
  return skus.length ? { category: parts[0], skus } : null;
}

function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/** Phrases that ask how much to buy, or whether the store is over- or understocked. */
const OTB_PHRASES = [
  "open to buy",
  "otb",
  "how much should we buy",
  "how much should i buy",
  "how much can we buy",
  "how much can i buy",
  "how much to buy",
  "how much do we buy",
  "how much stock should we buy",
  "how much inventory should we buy",
  "how much should we order",
  "how much can we order",
  "how much to order",
  "buying budget",
  "buy budget",
  "purchase budget",
  "purchasing budget",
  "inventory budget",
  "stock budget",
  "overstocked",
  "over stocked",
  "overstock",
  "over stock",
  "overbought",
  "over bought",
  "too much stock",
  "too much inventory",
  "understocked",
  "under stocked",
  "stock to sales",
  "weeks of supply",
  "sell through",
  "sellthrough",
  "aged stock",
  "aged inventory",
  "old stock",
  "dead stock",
  "cash tied up",
  "tied up in stock",
  "tied up in inventory",
  "mark down",
  "markdown",
  "markdowns",
];

/** True when a request asks how much to buy or whether the store is overstocked: "how much should we buy for February?", "are we overstocked?". */
export function asksOpenToBuy(text: string): boolean {
  const t = spaced(text);
  return OTB_PHRASES.some((p) => t.includes(` ${p} `));
}

const MONTH_WORDS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/**
 * The month a question names, the next one on or after `today`'s month (YYYY-MM): "February" in December is next
 * February. Null when it names none. "May" counts only as "for May" or "in May", since it is also a verb.
 */
export function otbMonthOf(text: string, today: string): string | null {
  const t = spaced(text);
  for (let i = 0; i < 12; i++) {
    const name = MONTH_WORDS[i]!;
    const short = name.slice(0, 3);
    const hit = name === "may" ? [" for may ", " in may ", " of may ", " through may "].some((p) => t.includes(p)) : t.includes(` ${name} `) || (short !== "mar" && t.includes(` ${short} `)) || (name === "september" && t.includes(" sept "));
    if (!hit) continue;
    const y = Number(today.slice(0, 4));
    const m = i + 1;
    const year = m < Number(today.slice(5, 7)) ? y + 1 : y;
    return `${year}-${String(m).padStart(2, "0")}`;
  }
  return null;
}

/** The plan's figures for ask, each cited. */
export function otbFacts(r: OpenToBuy, month?: string | null): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  if (r.status === "no_data" || !r.citation.eventIds.length) return [];
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  const m = r.totals.find((t) => t.month === month) ?? r.totals[0];
  if (m && m.otbCents !== null) out.push({ label: `open to buy at cost, ${m.month}`, value: m.otbCents, unit: "cents", citation: r.citation });
  if (m && m.plannedSalesRetailCents !== null) out.push({ label: `planned sales at retail, ${m.month}`, value: m.plannedSalesRetailCents, unit: "cents", citation: r.citation });
  if (r.agedCostCents) out.push({ label: "aged stock at cost", value: r.agedCostCents, unit: "cents", citation: r.citation });
  if (r.overbought.length) out.push({ label: "category months overbought", value: r.overbought.length, unit: "count", citation: r.citation });
  return out;
}

/** The answer's text: the month asked about first, when one was. */
export function otbAnswerText(r: OpenToBuy, month: string | null): string {
  if (!month || r.status === "no_data" || r.status === "no_history") return r.text;
  const i = r.months.indexOf(month);
  if (i < 0) return `${monthName(month)} is more than ${OTB_MONTHS_RANGE.max} months out, past what open to buy plans.\n${r.text}`;
  const head = [`${otbMonthWords(r.totals[i]!)}.`, ...r.categories.map((c) => `- ${words(c.category)}: ${otbMonthWords(c.months[i]!)}. ${c.months[i]!.formula}`)];
  return [...head, r.text].join("\n");
}

/** Categories, months and pieces only, for the Slack agents: never a customer. */
export function otbSummary(r: Pick<OpenToBuy, "generatedAt" | "text">): string {
  return `Open to buy as of ${r.generatedAt} (planned sales from last year's same months × the year-over-year pace, planned end inventory, stock on hand and on order, all at cost; KaratOS orders, prices and sends nothing).\n${r.text}`;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * For OTB_STOCK_TO_SALES: in the store's best-selling months of the period (the top quarter by sales, at least one),
 * each week's stock at retail at its start, by category, over that week's sales a month long (× 365 ÷ 12 ÷ 7): the
 * stock-to-sales the store ran at when it sold best. Weeks with no stock reading or no sales are left out.
 */
export function stockToSalesRatios(input: { sales: readonly StoredEvent[]; catalog: readonly StoredEvent[]; timeZone: string; fromDay: string; toDay: string }): number[] {
  const tz = input.timeZone;
  const lines = readSales(input.sales, tz, Number.POSITIVE_INFINITY).lines.filter((l) => l.key && l.day >= input.fromDay && l.day <= input.toDay);
  const standingAt = (day: string) => catalogStanding({ generatedAt: dayBounds(day, tz).from, catalog: { events: input.catalog, truncated: false } }).pieces;
  const latest = catalogStanding({ generatedAt: new Date(Date.parse(dayBounds(input.toDay, tz).to) - 1).toISOString(), catalog: { events: input.catalog, truncated: false } }).pieces;
  const category = (key: string) => latest.get(key)?.category ?? "other";
  const byMonth = new Map<string, number>();
  for (const l of lines) byMonth.set(l.day.slice(0, 7), (byMonth.get(l.day.slice(0, 7)) ?? 0) + l.cents);
  // Whole months only: a month the period cuts into isn't compared with whole ones.
  const whole = [...byMonth.entries()].filter(([m]) => `${m}-01` >= input.fromDay && monthEnd(m) <= input.toDay);
  const best = whole.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, Math.max(1, Math.floor(whole.length / 4)));
  const out: number[] = [];
  for (const [month] of best) {
    for (let start = `${month}-01`; start <= monthEnd(month); start = addDays(start, 7)) {
      const end = addDays(start, 6) < monthEnd(month) ? addDays(start, 6) : monthEnd(month);
      const days = daysBetween(start, end) + 1;
      const pieces = standingAt(start);
      const stock = new Map<string, number>();
      for (const p of pieces.values()) {
        const onHand = p.storeOnHand ?? p.websiteOnHand;
        if (onHand === null || onHand <= 0 || !p.priceCents) continue;
        stock.set(p.category, (stock.get(p.category) ?? 0) + onHand * p.priceCents);
      }
      const sold = new Map<string, number>();
      for (const l of lines) if (l.day >= start && l.day <= end) sold.set(category(l.key), (sold.get(category(l.key)) ?? 0) + l.cents);
      for (const [c, cents] of sold) {
        const s = stock.get(c);
        if (!s || cents <= 0) continue;
        out.push(Math.round((s / ((cents / days) * (365 / 12))) * 100) / 100);
      }
    }
  }
  return out.sort((a, b) => a - b);
}

/** For OTB_MONTHS: days from each purchase order created in [from, to) to its receipt, the store's own lead time. */
export function purchaseOrderLeadDays(events: readonly StoredEvent[], from: string, to: string): number[] {
  const created = new Map<string, number>();
  const received = new Map<string, number>();
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    const id = str(e.payload.poId);
    if (payloadGone(e) || Number.isNaN(at) || !id) continue;
    const k = `${e.source}\u0000${id}`;
    if (e.type === "purchase_order.created") created.set(k, Math.min(created.get(k) ?? at, at));
    else if (e.type === "purchase_order.received") received.set(k, Math.min(received.get(k) ?? at, at));
  }
  const out: number[] = [];
  const f = Date.parse(from);
  const t = Date.parse(to);
  for (const [k, at] of created) {
    const got = received.get(k);
    if (got === undefined || at < f || at >= t || got < at) continue;
    out.push(Math.round(((got - at) / DAY_MS) * 10) / 10);
  }
  return out.sort((a, b) => a - b);
}
