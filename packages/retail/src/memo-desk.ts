import type { Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { CATEGORIES } from "./departments/inventory.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { catalogStanding, CATALOG_TYPES } from "./catalog-gaps.js";
import { marginPercentOf } from "./price-check.js";
import type { PaceRead } from "./sales-pace.js";
import type { ProductPerformance, ProductPiece } from "./product-performance.js";
import type { OpenToBuy } from "./open-to-buy.js";

/**
 * The memo desk: memo (consignment) stock is a vendor's until the store buys it. The desk lists each piece on memo by
 * vendor with its value at cost, days on memo and due-back day (the system's own, else the memo date + MEMO_TERM_DAYS,
 * labelled as an estimate); those overdue and due soon; memo sell-through by vendor and category against owned stock's;
 * and for each piece whether to buy it (it sells), ask to extend it (it has interest) or send it back before it is due
 * (no interest), each with a named rule, its evidence and its value: the margin a conversion gains (the price check's
 * margin, drawing on open to buy's budget) and the cash a return on time doesn't spend.
 *
 * Memo stock comes from `inventory.received` with `onMemo` (and optional `memoVendor`, `memoDate`, `memoDueAt`), memo
 * lines (`memo.received`) and settlements (`memo.settled`), returns to vendors (`inventory.adjusted`, returned_to_vendor)
 * and sales. Read-only: KaratOS buys, returns and sends nothing. See docs/memo-desk.md.
 */

const DAY_MS = 86_400_000;
const CITED = 20;

// ---------------------------------------------------------------------------
// Settings

/** MEMO_TERM_DAYS: days a memo runs when its system gives no due-back day. */
export const MEMO_TERM_DAYS = 60;
export const MEMO_TERM_DAYS_RANGE = { min: 7, max: 365 } as const;
/** Days ahead a piece counts as due soon. */
export const MEMO_DUE_SOON_DAYS = 14;
/** Days ahead the brief shows a piece. */
export const MEMO_BRIEF_DAYS = 7;
/** Sell-through windows, in days. */
export const MEMO_WINDOWS = [90, 365] as const;
/** Days of pace a piece's and its category's sales are read over. */
export const MEMO_PACE_DAYS = 28;
/** Units a category sells in MEMO_PACE_DAYS for its pieces to be worth buying on the category's pace. */
export const MEMO_BUY_CATEGORY_UNITS = 3;
/** The category's 90-day sell-through its pieces need to be worth buying on the category's pace. */
export const MEMO_BUY_SELL_THROUGH = 0.5;
/** Days of receipts, memo lines and sales read. */
export const MEMO_HISTORY_DAYS = 730;
/** Days of bookings read. */
export const MEMO_APPOINTMENT_DAYS = 400;
/** The most events of each kind read. */
export const MEMO_MAX_EVENTS = 50_000;
/** The most pieces listed. */
export const MEMO_PIECES_SHOWN = 200;
/** The money list's conversions and returns. */
export const MEMO_MONEY_CONVERSIONS = 5;
export const MEMO_MONEY_RETURNS = 10;

// ---------------------------------------------------------------------------
// Rules and what is read

export const MEMO_RULES = { buy: "memo.buy_sells_well", extend: "memo.extend_interest", return: "memo.return_no_interest" } as const;
export type MemoDecision = keyof typeof MEMO_RULES;

/** The catalog and stock, with returns to vendors. */
export const MEMO_STOCK_TYPES = [...CATALOG_TYPES, "inventory.adjusted"] as const;
export const MEMO_TYPES = ["memo.received", "memo.settled"] as const;
export const MEMO_SALE_TYPES = ["sale.completed"] as const;
export const MEMO_APPOINTMENT_TYPES = ["appointment.booked"] as const;
/** The quote signals read for interest. */
export const MEMO_QUOTE_SIGNAL_KINDS = ["custom.quote"] as const;

export interface MemoSettings {
  /** MEMO_TERM_DAYS. */
  termDays: number;
}

/** Settings checked: whole days within MEMO_TERM_DAYS_RANGE. */
export function memoSettings(settings: Partial<MemoSettings> = {}): MemoSettings {
  const termDays = settings.termDays ?? MEMO_TERM_DAYS;
  if (!Number.isInteger(termDays) || termDays < MEMO_TERM_DAYS_RANGE.min || termDays > MEMO_TERM_DAYS_RANGE.max) {
    throw new RangeError(`termDays must be a whole number of days from ${MEMO_TERM_DAYS_RANGE.min} to ${MEMO_TERM_DAYS_RANGE.max}`);
  }
  return { termDays };
}

// ---------------------------------------------------------------------------
// Input and output

export interface MemoDeskInput {
  organizationId: string;
  timeZone: string;
  /** When the desk is worked out, ISO 8601. */
  now: string;
  /** MEMO_STOCK_TYPES over MEMO_HISTORY_DAYS. */
  stock: PaceRead;
  /** MEMO_TYPES over MEMO_HISTORY_DAYS. */
  memos: PaceRead;
  /** Completed sales over MEMO_HISTORY_DAYS. */
  sales: PaceRead;
  /** The earliest sale the instance has, so a window before it is "history doesn't reach", not "nothing sold". */
  firstSale: StoredEvent | null;
  /** Bookings over MEMO_APPOINTMENT_DAYS. */
  appointments: PaceRead;
  /** custom.quote signals. */
  quotes: readonly Signal[];
  /** Product performance, every piece: views and the 28-day pace. Absent or null: the store's own sales give the pace and views aren't known. */
  products?: ProductPerformance | null;
  /** Open to buy's plan, for each category's room this month. Absent or null: no budget is read. */
  openToBuy?: OpenToBuy | null;
  /** Whether bookings and quotes are read at all (their coverage); absent: known when any has come in. */
  known?: { appointments?: boolean; quotes?: boolean };
  settings?: Partial<MemoSettings>;
}

export interface MemoSellThrough {
  /** Units sold in the window (while on memo, or not on memo for owned stock). */
  sold: number;
  /** Units on hand now. */
  onHand: number;
  /** sold ÷ (sold + on hand), to three places; null with neither, or when the sales history doesn't reach the window. */
  rate: number | null;
}

export interface MemoWindows {
  d90: MemoSellThrough;
  d365: MemoSellThrough;
}

export interface MemoInterest {
  /** Product views in product performance's 56 days; null when Google Analytics isn't read. */
  views: number | null;
  /** Bookings since the piece came in that name it (their `skus`, or its SKU in their title); null when bookings aren't read. */
  appointments: number | null;
  /** Quotes sent since it came in that name it (their `skus`, or its SKU in their description); null when quotes aren't read. */
  quotes: number | null;
  /** Units of the SKU sold in the last 28 days, and where the pace came from. */
  skuUnits28: number;
  categoryUnits28: number;
  paceFrom: "product_performance" | "store_sales";
}

export interface MemoBudget {
  /** Open to buy's first month (this one). */
  month: string;
  /** The category's open to buy this month, before any conversion; negative is overbought. */
  roomCents: number;
  /** This conversion's cost at memo cost. */
  drawCents: number;
  /** Room left after this and the conversions before it (most valuable first). */
  leftCents: number;
}

export interface MemoPiece {
  /** `memo_` and a digest of the SKU and the day it came in on memo: the same while it is on memo. */
  id: string;
  /** The money list's record id: the SKU and the memo number (memoRecordId). */
  recordId: string;
  sku: string;
  title: string | null;
  category: string;
  vendor: string;
  memoId: string | null;
  units: number;
  unitCostCents: number | null;
  /** Value at cost: units × unit cost; null when the cost isn't known. */
  costCents: number | null;
  priceCents: number | null;
  memoDate: string;
  daysOnMemo: number;
  dueDay: string;
  /** system: the memo's own due-back date; term: memo date + MEMO_TERM_DAYS, an estimate. */
  dueFrom: "system" | "term";
  dueLabel: string;
  /** Days to the due-back day; negative once overdue. */
  daysLeft: number;
  state: "overdue" | "due_soon" | "open";
  /** Units of it sold while on memo (owed to the vendor). */
  soldOnMemo: number;
  interest: MemoInterest;
  decision: MemoDecision;
  rule: string;
  evidence: string[];
  /** (price − cost) ÷ price, in percent to the tenth, the price check's margin; null without both. */
  marginPercent: number | null;
  /** buy: margin gained; return: cash avoided; extend: null. Null when the figures aren't known. */
  valueCents: number | null;
  formula: string | null;
  /** For a conversion: its draw on open to buy; null when the category has no plan. */
  budget: MemoBudget | null;
  /** For a conversion: inside the category's room this month; null when no plan is read. Null for the rest. */
  withinBudget: boolean | null;
  nextStep: string;
  systems: string[];
  eventIds: string[];
}

export interface MemoVendorRow {
  vendor: string;
  pieces: number;
  units: number;
  costCents: number;
  overdue: number;
  dueSoon: number;
  sellThrough: MemoWindows;
}

export interface MemoCategoryRow {
  category: string;
  pieces: number;
  costCents: number;
  memo: MemoWindows;
  /** Owned stock of the category; null when no owned stock on hand is known. */
  owned: MemoWindows | null;
}

export interface MemoDueRow {
  id: string;
  sku: string;
  vendor: string;
  dueDay: string;
  dueFrom: "system" | "term";
  daysLeft: number;
  costCents: number | null;
  decision: MemoDecision;
}

export interface MemoDesk {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  today: string;
  /** no_data: nothing on memo has ever come in; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  settings: MemoSettings & { dueSoonDays: number; briefDays: number; paceDays: number; buyCategoryUnits: number; buySellThrough: number; windows: readonly number[] };
  totals: {
    pieces: number;
    units: number;
    /** Open pieces at their known cost. */
    costCents: number;
    /** Pieces whose cost isn't known, not counted in costCents. */
    costUnknown: number;
    vendors: number;
    overdue: number;
    dueSoon: number;
    /** Pieces whose due-back day is an estimate (memo date + MEMO_TERM_DAYS). */
    estimatedDue: number;
    buy: number;
    extend: number;
    return: number;
  };
  pieces: MemoPiece[];
  overdue: MemoDueRow[];
  dueSoon: MemoDueRow[];
  vendors: MemoVendorRow[];
  sellThrough: { memo: MemoWindows; owned: MemoWindows | null; categories: MemoCategoryRow[] };
  /** Pieces that left memo in the last 90 days, by how. */
  left: { sold: number; bought: number; returned: number };
  value: { marginGainedCents: number; cashAvoidedCents: number; formula: string };
  openToBuy: { read: boolean; month: string | null; categories: { category: string; roomCents: number; drawCents: number; leftCents: number }[] };
  known: { views: boolean; appointments: boolean; quotes: boolean; openToBuy: boolean; pace: "product_performance" | "store_sales" };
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
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const isDayText = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(Date.parse(`${v}T00:00:00Z`)).toISOString().slice(0, 10) === v;
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const words = (category: string) => category.split("_").join(" ");
/** "a", "a or b", "a, b or c". */
const orList = (items: readonly string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}` : (items[0] ?? ""));

/** A day a payload gives as a day (YYYY-MM-DD) or a time, as the store's own day; null for anything else. */
export function memoDayOf(v: unknown, timeZone: string): string | null {
  if (isDayText(v)) return v;
  const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
  return typeof v === "string" && v.length > 10 && !Number.isNaN(t) ? localDay(t, timeZone) : null;
}

/** A memo piece's money list record id: its SKU and its memo number, each written so neither can be mistaken for the other. */
export const memoRecordId = (sku: string, memoId: string | null) => `${encodeURIComponent(sku)}|${encodeURIComponent(memoId ?? "")}`;

/** A memo record id's SKU and memo number, or null when it isn't one. */
export function memoRecordSides(id: string): { sku: string; memoId: string | null } | null {
  const at = id.indexOf("|");
  if (at <= 0 || id.indexOf("|", at + 1) !== -1) return null;
  try {
    const sku = decodeURIComponent(id.slice(0, at));
    const memoId = decodeURIComponent(id.slice(at + 1));
    return sku ? { sku, memoId: memoId || null } : null;
  } catch {
    return null;
  }
}

/** True when a text names the SKU as a whole word (letters, digits and dashes), case ignored. A scan, never a pattern. */
export function namesSku(text: string, sku: string): boolean {
  const want = stockSkuKey(sku);
  if (!want) return false;
  let word = "";
  for (const ch of `${text} `) {
    const c = ch.toUpperCase();
    if ((c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || ch === "-" || ch === "_" || ch === ".") {
      word += ch;
      continue;
    }
    let end = word.length;
    while (end > 0 && word[end - 1] === ".") end -= 1;
    if (end > 0 && stockSkuKey(word.slice(0, end)) === want) return true;
    word = "";
  }
  return false;
}

interface Stint {
  key: string;
  sku: string;
  title: string | null;
  category: string | null;
  vendor: string | null;
  memoId: string | null;
  unitCostCents: number | null;
  retailCents: number | null;
  memoDate: string;
  memoDateGiven: boolean;
  dueDay: string | null;
  received: number;
  sold: number;
  returned: number;
  /** null while on memo. */
  left: { how: "sold" | "bought" | "returned"; at: number } | null;
  systems: Set<string>;
  eventIds: string[];
}

interface MemoSale {
  at: number;
  units: number;
  key: string;
  vendor: string;
  category: string;
}

interface OwnedSale {
  at: number;
  units: number;
  key: string;
}

type Step =
  | { at: number; id: string; kind: "memo_receipt"; e: StoredEvent }
  | { at: number; id: string; kind: "owned_receipt"; e: StoredEvent }
  | { at: number; id: string; kind: "memo_line"; e: StoredEvent }
  | { at: number; id: string; kind: "settled"; e: StoredEvent }
  | { at: number; id: string; kind: "adjusted"; e: StoredEvent }
  | { at: number; id: string; kind: "sale"; e: StoredEvent };

/** Every memo stint, oldest first, with what sold on memo and what sold owned. Old events are read from what retention kept. */
function readStints(input: Pick<MemoDeskInput, "stock" | "memos" | "sales" | "timeZone">, now: number) {
  const steps: Step[] = [];
  const add = (events: readonly StoredEvent[]) => {
    for (const event of events) {
      const e = durableEvent(event);
      const at = Date.parse(e.occurredAt);
      if (payloadGone(e) || Number.isNaN(at) || at > now) continue;
      const kind =
        e.type === "inventory.received"
          ? e.payload.onMemo === true
            ? "memo_receipt"
            : "owned_receipt"
          : e.type === "memo.received"
            ? "memo_line"
            : e.type === "memo.settled"
              ? "settled"
              : e.type === "inventory.adjusted"
                ? "adjusted"
                : e.type === "sale.completed"
                  ? "sale"
                  : null;
      if (kind) steps.push({ at, id: e.id, kind, e } as Step);
    }
  };
  add(input.stock.events);
  add(input.memos.events);
  add(input.sales.events);
  // Receipts and memo lines before sales at the same moment, so a piece sold the minute it came in sold on memo.
  const order: Record<Step["kind"], number> = { memo_receipt: 0, memo_line: 0, owned_receipt: 1, settled: 2, adjusted: 2, sale: 3 };
  steps.sort((a, b) => a.at - b.at || order[a.kind] - order[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const open = new Map<string, Stint>();
  const stints: Stint[] = [];
  const memoKeys = new Map<string, string>();
  const memoSales: MemoSale[] = [];
  const ownedSales: OwnedSale[] = [];
  const seenSales = new Set<string>();
  // Pieces last sent back to their vendor: not the store's stock, whatever a count from before says.
  const returnedKeys = new Set<string>();
  const vendorOf = (s: Stint) => s.vendor ?? "vendor not named";
  const start = (key: string, sku: string, day: string): Stint => {
    const s: Stint = { key, sku, title: null, category: null, vendor: null, memoId: null, unitCostCents: null, retailCents: null, memoDate: day, memoDateGiven: false, dueDay: null, received: 1, sold: 0, returned: 0, left: null, systems: new Set(), eventIds: [] };
    open.set(key, s);
    stints.push(s);
    return s;
  };
  const leave = (s: Stint, how: "sold" | "bought" | "returned", at: number) => {
    s.left = { how, at };
    open.delete(s.key);
    if (how === "returned") returnedKeys.add(s.key);
    else returnedKeys.delete(s.key);
  };
  const cite = (s: Stint, e: StoredEvent) => {
    s.systems.add(e.source);
    if (!s.eventIds.includes(e.id)) s.eventIds.push(e.id);
  };
  for (const step of steps) {
    const { e, at } = step;
    const p = e.payload;
    const day = localDay(at, input.timeZone);
    if (step.kind === "memo_receipt" || step.kind === "memo_line") {
      const sku = str(p.sku);
      if (!sku || !stockSkuKey(sku)) continue;
      const key = stockSkuKey(sku);
      const s = open.get(key) ?? start(key, sku, day);
      returnedKeys.delete(key);
      cite(s, e);
      if (step.kind === "memo_receipt") {
        s.sku = sku;
        s.title = str(p.title) ?? s.title;
        const category = str(p.category);
        if (category && category !== "other" && (CATEGORIES as readonly string[]).includes(category)) s.category = category;
        s.vendor = str(p.memoVendor) ?? str(p.vendorId) ?? s.vendor;
        const cost = posInt(p.costCents);
        if (cost !== null) s.unitCostCents = cost;
        const retail = posInt(p.retailPriceCents);
        if (retail !== null) s.retailCents = retail;
        const q = posInt(p.quantity);
        // A receipt says how many are on memo now: those and what already sold or went back.
        if (q !== null) s.received = q + s.sold + s.returned;
        const memoDate = memoDayOf(p.memoDate, input.timeZone);
        if (memoDate && isDayText(memoDate)) {
          s.memoDate = memoDate;
          s.memoDateGiven = true;
        }
        const due = memoDayOf(p.memoDueAt, input.timeZone);
        if (due) s.dueDay = due;
      } else {
        const memoId = str(p.memoId);
        if (memoId) {
          s.memoId = memoId;
          memoKeys.set(memoId, key);
        }
        s.vendor ??= str(p.vendorId);
        const cost = posInt(p.costCents);
        if (cost !== null && s.unitCostCents === null) s.unitCostCents = cost;
        const due = memoDayOf(p.dueBack, input.timeZone);
        if (due) s.dueDay = due;
      }
    } else if (step.kind === "owned_receipt") {
      const sku = str(p.sku);
      const s = sku ? open.get(stockSkuKey(sku)) : undefined;
      if (sku) returnedKeys.delete(stockSkuKey(sku));
      // A piece on memo received again as the store's own: it was bought.
      if (s) {
        cite(s, e);
        leave(s, "bought", at);
      }
    } else if (step.kind === "settled") {
      const memoId = str(p.memoId);
      const key = memoId ? memoKeys.get(memoId) : undefined;
      const s = key ? open.get(key) : undefined;
      const outcome = str(p.outcome);
      if (!s || s.memoId !== memoId || (outcome !== "returned" && outcome !== "purchased")) continue;
      cite(s, e);
      leave(s, outcome === "returned" ? "returned" : "bought", at);
    } else if (step.kind === "adjusted") {
      const sku = str(p.sku);
      const s = sku ? open.get(stockSkuKey(sku)) : undefined;
      const delta = typeof p.delta === "number" && Number.isSafeInteger(p.delta) ? p.delta : 0;
      if (!s || str(p.reason) !== "returned_to_vendor" || delta >= 0) continue;
      cite(s, e);
      s.returned += Math.min(-delta, s.received - s.sold - s.returned);
      if (s.received - s.sold - s.returned <= 0) leave(s, "returned", at);
    } else {
      const saleKey = `${e.source}\u0000${str(p.saleId) ?? e.id}`;
      if (seenSales.has(saleKey)) continue;
      seenSales.add(saleKey);
      for (const raw of Array.isArray(p.lines) ? (p.lines as unknown[]) : []) {
        if (!isObject(raw)) continue;
        const sku = str(raw.sku);
        const q = nonNegInt(raw.quantity);
        if (!sku || !q || !stockSkuKey(sku)) continue;
        const key = stockSkuKey(sku);
        const s = open.get(key);
        if (!s) {
          ownedSales.push({ at, units: q, key });
          continue;
        }
        cite(s, e);
        const onMemo = Math.min(q, s.received - s.sold - s.returned);
        s.sold += onMemo;
        memoSales.push({ at, units: onMemo, key, vendor: vendorOf(s), category: s.category ?? "other" });
        if (q > onMemo) ownedSales.push({ at, units: q - onMemo, key });
        if (s.received - s.sold - s.returned <= 0) leave(s, "sold", at);
      }
    }
  }
  return { stints, memoSales, ownedSales, vendorOf, returnedKeys };
}

/** Bookings by the SKUs they name: their `skus`, or a SKU named in their title. Only a booking's latest version counts. */
function readBookings(events: readonly StoredEvent[], now: number): { at: number; skus: string[]; title: string; id: string }[] {
  const latest = new Map<string, { at: number; skus: string[]; title: string; id: string }>();
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now || e.type !== "appointment.booked") continue;
    const p = e.payload;
    const key = `${e.source}\u0000${str(p.appointmentId) ?? e.id}`;
    const seen = latest.get(key);
    if (seen && seen.at > at) continue;
    latest.set(key, { at, skus: Array.isArray(p.skus) ? (p.skus as unknown[]).flatMap((s) => str(s) ?? []) : [], title: str(p.title) ?? "", id: e.id });
  }
  return [...latest.values()];
}

const emptyWindows = (): MemoWindows => ({ d90: { sold: 0, onHand: 0, rate: null }, d365: { sold: 0, onHand: 0, rate: null } });

// ---------------------------------------------------------------------------
// Building

/** The days the server reads, each to now. */
export function memoWindows(now: Date): { history: { from: string; to: string }; appointments: { from: string; to: string } } {
  const to = new Date(now.getTime() + 1).toISOString();
  return {
    history: { from: new Date(now.getTime() - MEMO_HISTORY_DAYS * DAY_MS).toISOString(), to },
    appointments: { from: new Date(now.getTime() - MEMO_APPOINTMENT_DAYS * DAY_MS).toISOString(), to },
  };
}

interface SaleRow {
  at: number;
  units: number;
  key: string;
}

/** sold ÷ (sold + on hand) for each window; null where the sales history doesn't reach the window, or with neither. */
function windowsOf(sales: readonly SaleRow[], onHand: number, now: number, historyFrom: number | null): MemoWindows {
  const one = (days: number): MemoSellThrough => {
    const from = now - days * DAY_MS;
    const sold = sales.reduce((n, s) => (s.at >= from && s.at <= now ? n + s.units : n), 0);
    const reaches = historyFrom !== null && historyFrom <= from;
    return { sold, onHand, rate: reaches && sold + onHand > 0 ? round3(sold / (sold + onHand)) : null };
  };
  return { d90: one(MEMO_WINDOWS[0]), d365: one(MEMO_WINDOWS[1]) };
}

/** What a quote signal names: its SKUs and its description, with when it was sent. */
function readQuotes(signals: readonly Signal[], now: number): { at: number; skus: string[]; text: string; id: string; eventIds: string[] }[] {
  const latest = new Map<string, { at: number; skus: string[]; text: string; id: string; eventIds: string[] }>();
  for (const s of signals) {
    if (!(MEMO_QUOTE_SIGNAL_KINDS as readonly string[]).includes(s.kind) || !isObject(s.value)) continue;
    const v = s.value;
    const at = Date.parse(str(v.sentAt) ?? s.observedAt);
    if (Number.isNaN(at) || at > now) continue;
    const key = str(v.quoteId) ?? s.id;
    const seen = latest.get(key);
    if (seen && seen.at > at) continue;
    latest.set(key, { at, skus: Array.isArray(v.skus) ? (v.skus as unknown[]).flatMap((x) => str(x) ?? []) : [], text: str(v.description) ?? "", id: s.id, eventIds: s.derivedFromEventIds });
  }
  return [...latest.values()];
}

const names = (skus: readonly string[], text: string, sku: string) => skus.some((s) => stockSkuKey(s) === stockSkuKey(sku)) || namesSku(text, sku);

/** Works out the memo desk. */
export function buildMemoDesk(input: MemoDeskInput): MemoDesk {
  const settings = memoSettings(input.settings);
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) throw new RangeError("now must be a time");
  const today = localDay(now, input.timeZone);
  const { stints, memoSales, ownedSales, vendorOf, returnedKeys } = readStints(input, now);
  const standing = catalogStanding({ generatedAt: new Date(now).toISOString(), catalog: input.stock, sales: input.sales }).pieces;
  const firstSaleAt = input.firstSale ? Date.parse(input.firstSale.occurredAt) : Number.NaN;
  const historyFrom = Number.isNaN(firstSaleAt) ? (memoSales.length || ownedSales.length ? Math.min(...memoSales.map((s) => s.at), ...ownedSales.map((s) => s.at)) : null) : firstSaleAt;
  const onHandOf = (s: Stint) => Math.max(0, s.received - s.sold - s.returned);
  const open = stints.filter((s) => s.left === null && onHandOf(s) > 0);
  const openKeys = new Set(open.map((s) => s.key));

  // Product performance, by each SKU's key.
  const products = input.products ?? null;
  const byKey = new Map<string, ProductPiece>();
  for (const piece of products?.pieces ?? []) for (const sku of piece.skus) byKey.set(stockSkuKey(sku), piece);
  const viewsKnown = !!products && products.sources.analytics.length > 0;
  const rollup = new Map((products?.rollups.category ?? []).map((r) => [r.key, r.last28.current.units]));

  // Store sales over the pace days, by key and by category, for pieces product performance doesn't know.
  const paceFrom = now - MEMO_PACE_DAYS * DAY_MS;
  const categoryOfKey = (key: string): string => open.find((s) => s.key === key)?.category ?? stints.find((s) => s.key === key && s.category)?.category ?? standing.get(key)?.category ?? "other";
  const skuPace = new Map<string, number>();
  const categoryPace = new Map<string, number>();
  for (const s of [...memoSales, ...ownedSales]) {
    if (s.at < paceFrom || s.at > now) continue;
    skuPace.set(s.key, (skuPace.get(s.key) ?? 0) + s.units);
    const c = categoryOfKey(s.key);
    categoryPace.set(c, (categoryPace.get(c) ?? 0) + s.units);
  }

  // Owned stock: what the store's systems have on hand that isn't on memo or sent back.
  const owned = [...standing.entries()].filter(([key, p]) => !openKeys.has(key) && !returnedKeys.has(key) && p.storeOnHand !== null);
  const ownedKeys = new Set(owned.map(([key]) => key));
  const ownedRows = ownedSales.filter((s) => ownedKeys.has(s.key));
  const ownedOnHand = owned.reduce((n, [, p]) => n + (p.storeOnHand ?? 0), 0);
  const ownedWindows = owned.length ? windowsOf(ownedRows, ownedOnHand, now, historyFrom) : null;

  // Memo sell-through: sales on memo against what is on memo now.
  const memoUnits = open.reduce((n, s) => n + onHandOf(s), 0);
  const memoWindowsAll = windowsOf(memoSales, memoUnits, now, historyFrom);
  const categoryNames = [...new Set(open.map((s) => s.category ?? "other"))].sort();
  const categoryMemo = (c: string) => windowsOf(memoSales.filter((s) => s.category === c), open.filter((s) => (s.category ?? "other") === c).reduce((n, s) => n + onHandOf(s), 0), now, historyFrom);
  const categoryOwned = (c: string) => {
    const rows = owned.filter(([, p]) => p.category === c);
    if (!rows.length) return null;
    const keys = new Set(rows.map(([key]) => key));
    return windowsOf(ownedRows.filter((s) => keys.has(s.key)), rows.reduce((n, [, p]) => n + (p.storeOnHand ?? 0), 0), now, historyFrom);
  };
  const categoryRows: MemoCategoryRow[] = categoryNames.map((category) => {
    const rows = open.filter((s) => (s.category ?? "other") === category);
    return { category, pieces: rows.length, costCents: rows.reduce((n, s) => n + (s.unitCostCents ?? 0) * onHandOf(s), 0), memo: categoryMemo(category), owned: categoryOwned(category) };
  });

  // Interest: bookings and quotes since the piece came in.
  const bookings = readBookings(input.appointments.events, now);
  const quotes = readQuotes(input.quotes, now);
  const appointmentsKnown = input.known?.appointments ?? bookings.length > 0;
  const quotesKnown = input.known?.quotes ?? quotes.length > 0;

  // Open to buy's room this month, by category.
  const otb = input.openToBuy ?? null;
  const otbMonth = otb?.months[0] ?? null;
  const room = new Map<string, number>();
  for (const c of otb?.categories ?? []) {
    const first = c.months[0];
    if (first && first.month === otbMonth && first.otbCents !== null) room.set(c.category, first.otbCents);
  }
  const drawn = new Map<string, number>();

  const pieces: MemoPiece[] = open.map((s) => {
    const units = onHandOf(s);
    const category = s.category ?? standing.get(s.key)?.category ?? "other";
    const vendor = vendorOf(s);
    const dueDay = s.dueDay ?? addDays(s.memoDate, settings.termDays);
    const dueFrom = s.dueDay ? ("system" as const) : ("term" as const);
    const daysLeft = daysBetween(today, dueDay);
    const state = daysLeft < 0 ? ("overdue" as const) : daysLeft <= MEMO_DUE_SOON_DAYS ? ("due_soon" as const) : ("open" as const);
    const since = Date.parse(`${s.memoDate}T00:00:00Z`) - DAY_MS;
    const perf = byKey.get(s.key);
    const views = viewsKnown ? (perf ? perf.periods.last28.current.views + perf.periods.last28.previous.views : 0) : null;
    const appointments = appointmentsKnown ? bookings.filter((b) => b.at >= since && names(b.skus, b.title, s.sku)).length : null;
    const quoted = quotesKnown ? quotes.filter((q) => q.at >= since && names(q.skus, q.text, s.sku)).length : null;
    const fromProducts = !!perf;
    const skuUnits28 = perf ? perf.periods.last28.current.units : (skuPace.get(s.key) ?? 0);
    const categoryUnits28 = products && rollup.has(category) ? rollup.get(category)! : (categoryPace.get(category) ?? 0);
    const catRate = categoryMemo(category).d90.rate;
    const ownedRate = categoryOwned(category)?.d90.rate ?? null;
    const categoryRate = Math.max(catRate ?? 0, ownedRate ?? 0);
    const priceCents = s.retailCents ?? standing.get(s.key)?.priceCents ?? perf?.priceCents ?? null;
    const costCents = s.unitCostCents !== null ? s.unitCostCents * units : null;
    const marginPercent = priceCents !== null && s.unitCostCents !== null && priceCents > 0 ? marginPercentOf(priceCents, s.unitCostCents) : null;
    const evidence: string[] = [];
    let decision: MemoDecision;
    if (s.sold > 0 || skuUnits28 > 0) {
      decision = "buy";
      if (s.sold > 0) evidence.push(`${plural(s.sold, "unit")} sold while on memo`);
      if (skuUnits28 > 0) evidence.push(`${plural(skuUnits28, "unit")} of it sold in the last ${MEMO_PACE_DAYS} days`);
    } else if (categoryUnits28 >= MEMO_BUY_CATEGORY_UNITS && categoryRate >= MEMO_BUY_SELL_THROUGH) {
      decision = "buy";
      evidence.push(`${words(category)} sold ${plural(categoryUnits28, "unit")} in the last ${MEMO_PACE_DAYS} days, with ${pctText(categoryRate)} sell-through over ${MEMO_WINDOWS[0]} days`);
    } else if ((views ?? 0) > 0 || (appointments ?? 0) > 0 || (quoted ?? 0) > 0) {
      decision = "extend";
      if ((views ?? 0) > 0) evidence.push(`${plural(views!, "product view")} in the last ${MEMO_PACE_DAYS * 2} days`);
      if ((appointments ?? 0) > 0) evidence.push(`${plural(appointments!, "appointment")} naming it since it came in`);
      if ((quoted ?? 0) > 0) evidence.push(`${plural(quoted!, "quote")} naming it since it came in`);
      evidence.push("no sale yet");
    } else {
      decision = "return";
      const read = [views !== null ? "views" : null, "sales", appointments !== null ? "appointments" : null, quoted !== null ? "quotes" : null].filter((w): w is string => w !== null);
      evidence.push(`No ${orList(read)} since it came in on ${s.memoDate}`);
      const unknown = [views === null ? "views" : null, appointments === null ? "appointments" : null, quoted === null ? "quotes" : null].filter((w): w is string => w !== null);
      if (unknown.length) evidence.push(`${orList(unknown).replace(" or ", " and ")} aren't read`);
    }
    let valueCents: number | null = null;
    let formula: string | null = null;
    if (decision === "buy" && priceCents !== null && s.unitCostCents !== null) {
      valueCents = units * (priceCents - s.unitCostCents);
      formula = `${units} × (${dollars(priceCents)} − ${dollars(s.unitCostCents)}) = ${dollars(valueCents)}${marginPercent !== null ? `, a ${marginPercent}% margin` : ""}`;
    } else if (decision === "return" && costCents !== null) {
      valueCents = costCents;
      formula = `${units} × ${dollars(s.unitCostCents!)} at cost = ${dollars(costCents)}`;
    }
    const nextStep =
      decision === "buy"
        ? `Ask ${vendor} to invoice ${s.sku} and take it into stock.`
        : decision === "extend"
          ? `Ask ${vendor} to extend ${s.sku} past ${dueDay}.`
          : `Send ${s.sku} back to ${vendor} by ${dueDay}.`;
    const memoDays = daysBetween(s.memoDate, today);
    return {
      id: `memo_${stableDigest(`${s.key}\u0000${s.memoDate}`)}`,
      recordId: memoRecordId(s.sku, s.memoId),
      sku: s.sku,
      title: s.title,
      category,
      vendor,
      memoId: s.memoId,
      units,
      unitCostCents: s.unitCostCents,
      costCents,
      priceCents,
      memoDate: s.memoDate,
      daysOnMemo: Math.max(0, memoDays),
      dueDay,
      dueFrom,
      dueLabel: dueFrom === "system" ? `due back ${dueDay}` : `due back ${dueDay} (estimated: memo date + ${settings.termDays} days)`,
      daysLeft,
      state,
      soldOnMemo: s.sold,
      interest: { views, appointments, quotes: quoted, skuUnits28, categoryUnits28, paceFrom: fromProducts || (products && rollup.has(category)) ? "product_performance" : "store_sales" },
      decision,
      rule: MEMO_RULES[decision],
      evidence,
      marginPercent,
      valueCents,
      formula,
      budget: null,
      withinBudget: null,
      nextStep,
      systems: [...s.systems].sort(),
      eventIds: s.eventIds.slice(-CITED),
    };
  });

  // Conversions draw on open to buy, most valuable first.
  const buys = pieces.filter((p) => p.decision === "buy").sort((a, b) => (b.valueCents ?? -1) - (a.valueCents ?? -1) || (a.sku < b.sku ? -1 : 1));
  for (const p of buys) {
    const r = room.get(p.category);
    if (r === undefined || otbMonth === null || p.costCents === null) continue;
    const before = drawn.get(p.category) ?? 0;
    const leftCents = r - before - p.costCents;
    drawn.set(p.category, before + p.costCents);
    p.budget = { month: otbMonth, roomCents: r, drawCents: p.costCents, leftCents };
    p.withinBudget = leftCents >= 0;
    if (!p.withinBudget) p.nextStep = `${p.nextStep.slice(0, -1)} only if the ${words(p.category)} budget allows: it is ${dollars(-leftCents)} past ${otbMonth}'s open to buy; otherwise ask to extend it.`;
  }

  const rank: Record<MemoPiece["state"], number> = { overdue: 0, due_soon: 1, open: 2 };
  pieces.sort((a, b) => rank[a.state] - rank[b.state] || a.daysLeft - b.daysLeft || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
  const due = (p: MemoPiece): MemoDueRow => ({ id: p.id, sku: p.sku, vendor: p.vendor, dueDay: p.dueDay, dueFrom: p.dueFrom, daysLeft: p.daysLeft, costCents: p.costCents, decision: p.decision });

  const vendors: MemoVendorRow[] = [...new Set(pieces.map((p) => p.vendor))].sort().map((vendor) => {
    const rows = pieces.filter((p) => p.vendor === vendor);
    const units = rows.reduce((n, p) => n + p.units, 0);
    return {
      vendor,
      pieces: rows.length,
      units,
      costCents: rows.reduce((n, p) => n + (p.costCents ?? 0), 0),
      overdue: rows.filter((p) => p.state === "overdue").length,
      dueSoon: rows.filter((p) => p.state === "due_soon").length,
      sellThrough: windowsOf(memoSales.filter((s) => s.vendor === vendor), units, now, historyFrom),
    };
  });

  const leftFrom = now - MEMO_WINDOWS[0] * DAY_MS;
  const left = { sold: 0, bought: 0, returned: 0 };
  for (const s of stints) if (s.left && s.left.at >= leftFrom) left[s.left.how] += 1;

  const marginGainedCents = pieces.reduce((n, p) => (p.decision === "buy" && p.withinBudget !== false && p.valueCents !== null ? n + p.valueCents : n), 0);
  const cashAvoidedCents = pieces.reduce((n, p) => (p.decision === "return" && p.valueCents !== null ? n + p.valueCents : n), 0);
  const count = (d: MemoDecision) => pieces.filter((p) => p.decision === d).length;
  const truncated = [input.stock, input.memos, input.sales, input.appointments].some((r) => r.truncated);
  const shown = pieces.slice(0, MEMO_PIECES_SHOWN);
  const missing: string[] = [];
  if (!viewsKnown) missing.push("Product views aren't read (connect Google Analytics), so a piece's interest is its sales, appointments and quotes.");
  if (!appointmentsKnown) missing.push("Appointments aren't read, so a booking naming a piece isn't counted as interest.");
  if (!quotesKnown) missing.push("Quotes aren't read, so a quote naming a piece isn't counted as interest.");
  if (!otb || otbMonth === null) missing.push("Open to buy isn't worked out, so conversions aren't checked against a budget.");
  const notes: string[] = [];
  const estimated = pieces.filter((p) => p.dueFrom === "term").length;
  if (estimated) notes.push(`${plural(estimated, "piece's due-back day is", "pieces' due-back days are")} estimated: the memo date + MEMO_TERM_DAYS (${settings.termDays} days), as their system gives none.`);
  const costUnknown = pieces.filter((p) => p.costCents === null).length;
  if (costUnknown) notes.push(`${plural(costUnknown, "piece has", "pieces have")} no known cost, so ${costUnknown === 1 ? "it isn't" : "they aren't"} in the value at cost.`);
  if (pieces.length > shown.length) notes.push(`Showing ${shown.length} of ${pieces.length} pieces on memo, the soonest due first.`);
  if (truncated) notes.push("A read reached its cap, so the oldest history may be missing.");

  const desk: MemoDesk = {
    organizationId: input.organizationId,
    timeZone: input.timeZone,
    generatedAt: new Date(now).toISOString(),
    today,
    status: !stints.length ? "no_data" : truncated ? "partial" : "ok",
    settings: { ...settings, dueSoonDays: MEMO_DUE_SOON_DAYS, briefDays: MEMO_BRIEF_DAYS, paceDays: MEMO_PACE_DAYS, buyCategoryUnits: MEMO_BUY_CATEGORY_UNITS, buySellThrough: MEMO_BUY_SELL_THROUGH, windows: MEMO_WINDOWS },
    totals: {
      pieces: pieces.length,
      units: memoUnits,
      costCents: pieces.reduce((n, p) => n + (p.costCents ?? 0), 0),
      costUnknown,
      vendors: vendors.length,
      overdue: pieces.filter((p) => p.state === "overdue").length,
      dueSoon: pieces.filter((p) => p.state === "due_soon").length,
      estimatedDue: estimated,
      buy: count("buy"),
      extend: count("extend"),
      return: count("return"),
    },
    pieces: shown,
    overdue: pieces.filter((p) => p.state === "overdue").map(due),
    dueSoon: pieces.filter((p) => p.state === "due_soon").map(due),
    vendors,
    sellThrough: { memo: memoWindowsAll, owned: ownedWindows, categories: categoryRows },
    left,
    value: { marginGainedCents, cashAvoidedCents, formula: "margin gained = units × (price − memo cost) for each piece to buy inside the budget; cash avoided = units × memo cost for each piece to send back" },
    openToBuy: { read: !!otb && otbMonth !== null, month: otbMonth, categories: [...drawn.entries()].sort().map(([category, drawCents]) => ({ category, roomCents: room.get(category)!, drawCents, leftCents: room.get(category)! - drawCents })) },
    known: { views: viewsKnown, appointments: appointmentsKnown, quotes: quotesKnown, openToBuy: !!otb && otbMonth !== null, pace: products ? "product_performance" : "store_sales" },
    citation: { eventIds: [...new Set(shown.flatMap((p) => p.eventIds))].slice(0, CITED * 5), systems: [...new Set(pieces.flatMap((p) => p.systems))].sort() },
    missing,
    notes,
    text: "",
  };
  desk.text = memoText(desk);
  return desk;
}

// ---------------------------------------------------------------------------
// Words

const dueWords = (p: Pick<MemoPiece, "daysLeft" | "dueDay" | "dueFrom">) =>
  `${p.daysLeft < 0 ? `${plural(-p.daysLeft, "day")} overdue (due ${p.dueDay})` : p.daysLeft === 0 ? `due back today (${p.dueDay})` : `due back ${p.dueDay}, in ${plural(p.daysLeft, "day")}`}${p.dueFrom === "term" ? ", estimated" : ""}`;

/** One piece in a line. */
export function memoPieceLine(p: MemoPiece): string {
  const cost = p.costCents !== null ? dollars(p.costCents) : "cost unknown";
  const act = p.decision === "buy" ? "buy" : p.decision === "extend" ? "ask to extend" : "send back";
  return `${p.sku}${p.title ? ` (${p.title})` : ""} from ${p.vendor}, ${cost} at cost, ${dueWords(p)}: ${act} (${p.rule}: ${p.evidence.join("; ")})${p.formula ? `; ${p.formula}` : ""}.`;
}

export function memoLine(desk: MemoDesk): string {
  const t = desk.totals;
  if (!t.pieces) return "Nothing is on memo now.";
  return `${plural(t.pieces, "piece")} on memo from ${plural(t.vendors, "vendor")}, ${dollars(t.costCents)} at cost${t.costUnknown ? ` (${t.costUnknown} without a cost)` : ""}: ${t.overdue} overdue, ${t.dueSoon} due within ${MEMO_DUE_SOON_DAYS} days; ${t.buy} to buy, ${t.extend} to ask to extend, ${t.return} to send back.`;
}

export function memoText(desk: MemoDesk): string {
  if (desk.status === "no_data") return "Nothing has come in on memo yet.";
  const lines = [memoLine(desk)];
  for (const p of desk.pieces.slice(0, 10)) lines.push(`- ${memoPieceLine(p)}`);
  if (desk.pieces.length > 10) lines.push(`- and ${plural(desk.pieces.length - 10, "more piece")}.`);
  const m = desk.sellThrough.memo.d90.rate;
  const o = desk.sellThrough.owned?.d90.rate ?? null;
  if (m !== null || o !== null) lines.push(`Sell-through over ${MEMO_WINDOWS[0]} days: memo ${m !== null ? pctText(m) : "not known"}, owned stock ${o !== null ? pctText(o) : "not known"}.`);
  if (desk.value.marginGainedCents || desk.value.cashAvoidedCents) lines.push(`Margin gained by buying: ${dollars(desk.value.marginGainedCents)}. Cash not spent by sending back: ${dollars(desk.value.cashAvoidedCents)}.`);
  return [...lines, ...desk.notes, ...desk.missing].join("\n");
}

/** The brief's section: pieces due within MEMO_BRIEF_DAYS or overdue. */
export interface BriefMemoDesk {
  overdue: number;
  dueThisWeek: number;
  costCents: number;
  pieces: { sku: string; vendor: string; dueDay: string; dueFrom: "system" | "term"; daysLeft: number; decision: MemoDecision; costCents: number | null }[];
  text: string;
  citation: Citation;
}

export function briefMemoDesk(desk: MemoDesk): BriefMemoDesk | null {
  const rows = desk.pieces.filter((p) => p.daysLeft <= MEMO_BRIEF_DAYS);
  if (!rows.length) return null;
  const overdue = rows.filter((p) => p.daysLeft < 0).length;
  const costCents = rows.reduce((n, p) => n + (p.costCents ?? 0), 0);
  const head = `${[overdue ? `${overdue} overdue` : null, rows.length - overdue ? `${rows.length - overdue} due back within ${MEMO_BRIEF_DAYS} days` : null].filter(Boolean).join(" and ")} on memo, ${dollars(costCents)} at cost.`;
  return {
    overdue,
    dueThisWeek: rows.length - overdue,
    costCents,
    pieces: rows.map((p) => ({ sku: p.sku, vendor: p.vendor, dueDay: p.dueDay, dueFrom: p.dueFrom, daysLeft: p.daysLeft, decision: p.decision, costCents: p.costCents })),
    text: [head, ...rows.slice(0, 5).map((p) => `- ${memoPieceLine(p)}`), ...(rows.length > 5 ? [`- and ${plural(rows.length - 5, "more")}.`] : [])].join("\n"),
    citation: { eventIds: [...new Set(rows.flatMap((p) => p.eventIds))].slice(0, CITED), systems: [...new Set(rows.flatMap((p) => p.systems))].sort() },
  };
}

/** What the money list reads: overdue returns and the most valuable conversions inside the budget. */
export interface MemoForMoneyList {
  today: string;
  returns: MemoPiece[];
  conversions: MemoPiece[];
}

export function memoForMoneyList(desk: MemoDesk): MemoForMoneyList {
  const returns = desk.pieces.filter((p) => p.decision === "return" && p.state === "overdue" && p.valueCents !== null).slice(0, MEMO_MONEY_RETURNS);
  const conversions = desk.pieces
    .filter((p) => p.decision === "buy" && p.withinBudget !== false && p.valueCents !== null && p.valueCents > 0)
    .sort((a, b) => b.valueCents! - a.valueCents! || (a.sku < b.sku ? -1 : 1))
    .slice(0, MEMO_MONEY_CONVERSIONS);
  return { today: desk.today, returns, conversions };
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

const MEMO_WORDS = [" memo ", " memos ", " on memo ", " consignment ", " consigned "];
const NOT_MEMO = [" memorial ", " memory ", " memorandum "];

/** True when a question is about memo stock. */
export function asksMemo(text: string): boolean {
  const t = spaced(text);
  return MEMO_WORDS.some((w) => t.includes(w)) && !NOT_MEMO.some((w) => t.includes(w));
}

/** True when a memo question asks what to buy. */
export function asksMemoBuy(text: string): boolean {
  const t = spaced(text);
  return [" buy ", " keep ", " convert ", " purchase "].some((w) => t.includes(w));
}

/** The facts an answer cites: counts and dollars, each citing the pieces' events. */
export function memoFacts(desk: MemoDesk): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  if (desk.status === "no_data" || !desk.totals.pieces) return [];
  const c = desk.citation;
  const t = desk.totals;
  return [
    { label: "pieces on memo", value: t.pieces, unit: "count", citation: c },
    { label: "memo stock at cost", value: t.costCents, unit: "cents", citation: c },
    { label: "memo pieces overdue", value: t.overdue, unit: "count", citation: c },
    { label: `memo pieces due within ${MEMO_DUE_SOON_DAYS} days`, value: t.dueSoon, unit: "count", citation: c },
    { label: "memo pieces to buy", value: t.buy, unit: "count", citation: c },
    { label: "memo pieces to send back", value: t.return, unit: "count", citation: c },
    { label: "margin gained by buying", value: desk.value.marginGainedCents, unit: "cents", citation: c },
    { label: "cash not spent by sending back", value: desk.value.cashAvoidedCents, unit: "cents", citation: c },
  ];
}

export function memoAnswerText(desk: MemoDesk, question: string): string {
  if (!desk.totals.pieces) return "Nothing is on memo now.";
  if (asksMemoBuy(question)) {
    const buys = desk.pieces.filter((p) => p.decision === "buy");
    if (!buys.length) return `None of the ${plural(desk.totals.pieces, "piece")} on memo sells well enough to buy. ${memoLine(desk)}`;
    return [`${plural(buys.length, "piece")} on memo to buy:`, ...buys.slice(0, 10).map((p) => `- ${memoPieceLine(p)}${p.withinBudget === false ? " It is past this month's open to buy." : ""}`)].join("\n");
  }
  const due = desk.pieces.filter((p) => p.state !== "open");
  if (!due.length) return `Nothing on memo is due back within ${MEMO_DUE_SOON_DAYS} days. ${memoLine(desk)}`;
  return [memoLine(desk), ...due.slice(0, 10).map((p) => `- ${memoPieceLine(p)}`)].join("\n");
}

export function memoSummary(desk: MemoDesk): string {
  return memoLine(desk);
}

/**
 * For calibrating MEMO_TERM_DAYS: the days each memo whose system gives its own due-back day ran from its memo date to
 * that day, sorted.
 */
export function memoTermDays(input: Pick<MemoDeskInput, "stock" | "memos" | "timeZone">, now: number): number[] {
  const { stints } = readStints({ ...input, sales: { events: [], truncated: false } }, now);
  return stints
    .filter((s) => s.dueDay !== null)
    .map((s) => daysBetween(s.memoDate, s.dueDay!))
    .filter((d) => d > 0)
    .sort((a, b) => a - b);
}
