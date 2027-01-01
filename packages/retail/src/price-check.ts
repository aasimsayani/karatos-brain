import type { StoredEvent } from "@karatos/core";
import { durableEvent, meltValueCents, payloadGone, purity, TROY_OUNCE_GRAMS, type Metal } from "@karatos/core";
import { cite, isTimeZone, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { METALS } from "./departments/inventory.js";
import { METAL_PRICE_MOVE, metalPriceMove } from "./departments/metals.js";
import { stableDigest } from "./lead-desk.js";
import { catalogStanding, CATALOG_TYPES, CATALOG_WEBSITES, CATALOG_NOT_LIVE } from "./catalog-gaps.js";
import { visitsFromSales } from "./pairings.js";
import type { PaceRead } from "./sales-pace.js";

export { METAL_PRICE_MOVE, metalPriceMove };

/**
 * The price check: whether each piece for sale is priced to cover its metal, its cost and the store's target margin,
 * so a move in gold or platinum never leaves a listed price behind, and every sale counts. For each piece the store's
 * own records say enough about, it works out, with nothing guessed:
 *
 * - Metal value today: the weight × the purity of its metal and karat (the tables in @karatos/core's jewelry.ts) ×
 *   today's spot price, from the metal price feed (Metals-API or nFusion).
 * - The known cost: the cost the product record carries (the point of sale's receipt or its product), else the latest
 *   supplier invoice line for the SKU (a supplier invoice import, or a Stuller invoice line whose item number is the SKU).
 * - The current price (the live website listing's, else the point of sale's), the implied margin and the price at
 *   PRICE_TARGET_MARGIN_PERCENT.
 *
 * It flags a piece priced under its metal value × PRICE_METAL_FACTOR, one priced under the target margin, and one whose
 * metal value has risen METAL_PRICE_MOVE or more since its price last changed (where a change in its price is on
 * record). Each flagged piece gets the price that clears every flag, and what correcting it is worth: the forecast units
 * (product performance's pace, the units sold in the last 28 days, over PRICE_FORECAST_DAYS, no more than on hand) × the
 * rise in price. Apart from the flags: pieces that sell well with margin room, and pieces priced well above what similar
 * pieces sell for that haven't sold in PRICE_STALE_DAYS, with a price to review toward that is never under cost.
 *
 * A weight, karat or cost that isn't on record is "not known" for that piece and counted; a weight is never guessed. The
 * metals department's price-move rule (metals.ts) raises a 5% spot move with the pieces in stock; the price check is the
 * per-piece list behind it, using the same move (METAL_PRICE_MOVE) and the same melt value. Pure and read-only: no price
 * is changed and nothing is sent. See docs/price-check.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** The margin a piece's price should leave over its known cost, in percent: PRICE_TARGET_MARGIN_PERCENT's default (keystone). */
export const PRICE_TARGET_MARGIN_PERCENT = 50;
export const PRICE_TARGET_MARGIN_PERCENT_RANGE = { min: 10, max: 80 } as const;
/**
 * A piece priced under its metal value × this leaves too little for its labor, stones and margin once the metal is paid
 * for: the metal floor.
 */
export const PRICE_METAL_FACTOR = 1.25;
/** Days of the pace a forecast is drawn from: product performance's last 28 days. */
export const PRICE_PACE_DAYS = 28;
/** Days ahead the forecast units cover. */
export const PRICE_FORECAST_DAYS = 90;
/** Days of sales read: for the pace, the last sale and what similar pieces sell for. */
export const PRICE_SALES_DAYS = 365;
/** A piece that hasn't sold in this many days, and has been for sale as long, is unsold. */
export const PRICE_STALE_DAYS = 90;
/** Priced this many times the median of what similar pieces sold for, or more, is well above them. */
export const PRICE_HIGH_FACTOR = 1.5;
/** Sales of similar pieces needed before their median price says anything. */
export const PRICE_SIMILAR_MIN = 3;
/** Units sold in PRICE_STALE_DAYS that make a piece one that sells well. */
export const PRICE_STRONG_UNITS = 3;
/** Points of margin over the target that make room. */
export const PRICE_ROOM_POINTS = 10;
/** A spot price older than this says little about today: the metals department's 7 days. */
export const PRICE_SPOT_MAX_AGE_DAYS = 7;
/** Most events read for one report. Past it the report says it is partial. */
export const PRICE_MAX_EVENTS = 50_000;
/** Pieces listed in the report, flagged and worth the most first. */
export const PRICE_PIECES_SHOWN = 100;
/** Pieces listed in each of the two other lists. */
export const PRICE_OTHERS_SHOWN = 20;
/** Flagged pieces given to the money list, worth the most first. */
export const PRICE_MONEY_ENTRIES = 10;
const CITED = 10;
const DAY_MS = 86_400_000;

/** What the price check reads: the catalog and stock, supplier invoice lines, completed sales and metal prices. */
export const PRICE_CATALOG_TYPES = CATALOG_TYPES;
export const PRICE_SUPPLIER_TYPES = ["supplier_invoice.line_imported", "vendor_invoice.received"] as const;
export const PRICE_SALE_TYPES = ["sale.completed"] as const;
export const PRICE_METAL_TYPES = ["metal.price_updated"] as const;

export interface PriceCheckSettings {
  /** PRICE_TARGET_MARGIN_PERCENT. */
  targetMarginPercent: number;
  /**
   * PRICE_USE_SHIPPING_WEIGHT: weigh a piece by its Shopify shipping weight when neither a receipt nor a detail
   * metafield gives its metal weight. Off by default: a shipping weight is the parcel's, often not the metal's.
   */
  useShippingWeight: boolean;
}

export const DEFAULT_PRICE_CHECK_SETTINGS: PriceCheckSettings = { targetMarginPercent: PRICE_TARGET_MARGIN_PERCENT, useShippingWeight: false };

/** Settings checked: a whole percent within its bounds. */
export function priceCheckSettings(settings: Partial<PriceCheckSettings> = {}): PriceCheckSettings {
  const out = { ...DEFAULT_PRICE_CHECK_SETTINGS, ...settings };
  const r = PRICE_TARGET_MARGIN_PERCENT_RANGE;
  if (!Number.isInteger(out.targetMarginPercent) || out.targetMarginPercent < r.min || out.targetMarginPercent > r.max) throw new RangeError(`targetMarginPercent must be a whole number from ${r.min} to ${r.max}`);
  if (typeof out.useShippingWeight !== "boolean") throw new RangeError("useShippingWeight must be true or false");
  return out;
}

/** The windows the server reads, each to now: the catalog (a year and a day), supplier lines and sales (a year), metal prices (a year and a week). */
export function priceCheckWindows(now: Date): { catalog: { from: string; to: string }; sales: { from: string; to: string }; metals: { from: string; to: string } } {
  const at = now.getTime();
  const to = new Date(at + 1).toISOString();
  return {
    catalog: { from: new Date(at - (PRICE_SALES_DAYS + 1) * DAY_MS).toISOString(), to },
    sales: { from: new Date(at - (PRICE_SALES_DAYS + 1) * DAY_MS).toISOString(), to },
    metals: { from: new Date(at - (PRICE_SALES_DAYS + PRICE_SPOT_MAX_AGE_DAYS + 1) * DAY_MS).toISOString(), to },
  };
}

// ---------------------------------------------------------------------------
// Output

export type PriceFlagKind = "below_metal" | "below_target_margin" | "metal_rose";
export type CostSource = "product" | "supplier_invoice" | "stuller";
/**
 * Where a piece's metal, karat or weight came from, in order of precedence: the point of sale's receipt of the piece,
 * else its Shopify detail metafields (SHOPIFY_DETAIL_METAFIELDS), else, for the weight only and only with
 * PRICE_USE_SHIPPING_WEIGHT on, its Shopify shipping weight.
 */
export type DetailSource = "pos_receipt" | "shopify_metafield" | "shipping_weight";
/** What the report couldn't say about a piece. */
export type PriceUnknown = "metal" | "weight" | "karat" | "spot" | "cost" | "price_history";

export interface PriceFlag {
  kind: PriceFlagKind;
  /** The price that clears this flag, rounded up to the dollar. */
  clearsAtCents: number;
  why: string;
}

export interface PriceHistory {
  /** True when a change in the piece's price is on record, so its last change is known. */
  known: boolean;
  /** When the current price was first seen after a different one; null when no change is on record. */
  lastChangedAt: string | null;
  previousPriceCents: number | null;
  /** The piece's metal value at the spot price of that day; null when the price history or that day's spot isn't known. */
  metalValueThenCents: number | null;
  /** The rise in its metal value since then, in percent to the tenth; null when not known. */
  metalRisePercent: number | null;
}

export interface PricePiece {
  /** `prc_` and a digest of the SKU: the same every time it is worked out. */
  id: string;
  sku: string;
  title: string | null;
  category: string;
  metal: string | null;
  karat: number | null;
  weightGrams: number | null;
  /** Where each of metal, karat and weight was read; null when it isn't known. */
  detailSources: { metal: DetailSource | null; karat: DetailSource | null; weight: DetailSource | null };
  /** The variant's Shopify shipping weight, when read, and whether it is the weight used (PRICE_USE_SHIPPING_WEIGHT). */
  shippingWeightGrams: number | null;
  shippingWeightUsed: boolean;
  /** The stone, its carat weight, the size and the finish, as the piece's Shopify detail metafields give them; null when not read. */
  stone: string | null;
  stoneCarat: number | null;
  size: string | null;
  finish: string | null;
  /** Fineness of the metal and karat, from the purity tables; null when the metal (or a gold karat) isn't known. */
  purity: number | null;
  spotPerTroyOunceCents: number | null;
  spotDay: string | null;
  /** weight × purity ÷ 31.1035 g × spot; null when any of them isn't known. */
  metalValueCents: number | null;
  metalValueFormula: string | null;
  costCents: number | null;
  costSource: CostSource | null;
  priceCents: number;
  /** Where the price was read: a website listing's, or the point of sale's. */
  priceSystem: string;
  /** (price − cost) ÷ price, in percent to the tenth; null without a cost. */
  marginPercent: number | null;
  /** cost ÷ (1 − target), rounded up to the dollar; null without a cost. */
  targetPriceCents: number | null;
  priceHistory: PriceHistory;
  onHand: number | null;
  /** Units sold in the last PRICE_PACE_DAYS, PRICE_STALE_DAYS and PRICE_SALES_DAYS days. */
  units28: number;
  units90: number;
  units365: number;
  lastSoldAt: string | null;
  /** When the piece was first seen for sale (received or listed). */
  firstSeenAt: string | null;
  /** What isn't known, each "not known" in the report's words. */
  notKnown: PriceUnknown[];
  flags: PriceFlag[];
  /** The price that clears every flag; null when the piece isn't flagged. */
  correctedPriceCents: number | null;
  /** Units forecast over PRICE_FORECAST_DAYS at the last 28 days' pace, no more than on hand, to the tenth. */
  forecastUnits: number;
  /** forecastUnits × (corrected − price), to the cent; 0 when not flagged. */
  valueCents: number;
  formula: string;
  citation: Citation;
}

export interface PriceSpot {
  metal: string;
  spotPerTroyOunceCents: number;
  at: string;
  day: string;
  /** False when the latest reading is older than PRICE_SPOT_MAX_AGE_DAYS, so no metal value uses it. */
  current: boolean;
  previousPerTroyOunceCents: number | null;
  previousAt: string | null;
  /** The change from the reading before, in percent to the tenth, when it is a move (METAL_PRICE_MOVE or more); else null. */
  movePercent: number | null;
  eventIds: string[];
}

export interface PriceRoomPiece {
  id: string;
  sku: string;
  title: string | null;
  priceCents: number;
  marginPercent: number;
  /** Points of margin over the target. */
  roomPoints: number;
  units90: number;
  why: string;
  citation: Citation;
}

export interface PriceReviewPiece {
  id: string;
  sku: string;
  title: string | null;
  priceCents: number;
  /** Category, metal and karat, in words: "14k gold rings". */
  similar: string;
  similarSales: number;
  similarMedianCents: number;
  /** price ÷ the similar median, to the hundredth. */
  timesSimilar: number;
  onHand: number | null;
  lastSoldAt: string | null;
  /** The price to review toward: the similar median, never under the floor; null when the floor isn't known or isn't lower than the price. */
  reviewPriceCents: number | null;
  /** The lowest price suggested: the target-margin price (so never under cost) and the metal floor, where known. */
  floorCents: number | null;
  why: string;
  nextStep: string;
  citation: Citation;
}

export interface PriceCheck {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  today: string;
  /** no_data: no piece for sale with a price has come in; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  settings: PriceCheckSettings & {
    metalFactor: number;
    metalRisePercent: number;
    paceDays: number;
    forecastDays: number;
    staleDays: number;
    highFactor: number;
    similarMin: number;
    strongUnits: number;
    roomPoints: number;
  };
  /** Each metal's latest spot price and its move; empty when no metal price has come in. */
  spot: PriceSpot[];
  /** True when any metal price has come in. */
  metalsKnown: boolean;
  counts: {
    /** Pieces for sale with a price. */
    pieces: number;
    /** Of those, pieces with a metal value or a cost: enough data to check. */
    checked: number;
    flagged: number;
    belowMetal: number;
    belowTargetMargin: number;
    metalRose: number;
    /** Pieces with each thing not known. */
    notKnown: Record<PriceUnknown, number>;
    /**
     * Pieces whose metal, karat, weight and metal value are known only through the website's details (Shopify detail
     * metafields, or the shipping weight where allowed): each would be "not known" from the receipts alone. Null when
     * no Shopify store is connected and synced (the server's coverage), never 0.
     */
    madeKnown: { metal: number; karat: number; weight: number; metalValue: number } | null;
    /**
     * Pieces for sale whose latest Shopify record was read with its detail metafields (read), and of those the pieces
     * with at least one mapped metafield found (SHOPIFY_DETAIL_METAFIELDS): how well the mapping fits the store's
     * products. Null when no Shopify store is connected and synced, never 0.
     */
    details: { read: number; found: number } | null;
  };
  /** Every flagged piece's value, summed, with how it is worked out. */
  value: { valueCents: number; formula: string };
  /** Flagged pieces first, worth the most first, then the rest; at most PRICE_PIECES_SHOWN. */
  pieces: PricePiece[];
  sellingWell: PriceRoomPiece[];
  review: PriceReviewPiece[];
  missing: string[];
  notes: string[];
  citation: Citation;
  text: string;
}

export interface PriceCheckInput {
  organizationId: string;
  timeZone: string;
  /** When the report is worked out, ISO 8601. */
  now: string;
  /** The catalog and stock (CATALOG_TYPES) over the catalog window. */
  catalog: PaceRead;
  /** Supplier invoice lines (PRICE_SUPPLIER_TYPES). */
  suppliers: PaceRead;
  /** Completed sales over PRICE_SALES_DAYS. */
  sales: PaceRead;
  /** Metal prices (metal.price_updated) over the metals window. */
  metals: PaceRead;
  settings?: Partial<PriceCheckSettings>;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
const posNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const tenth = (n: number) => Math.round(n * 10) / 10;
/** (price − cost) ÷ price, in percent to the tenth: the price check's margin, which the memo desk reuses. */
export const marginPercentOf = (priceCents: number, costCents: number): number => tenth(((priceCents - costCents) / priceCents) * 100);
const upToDollar = (cents: number) => Math.ceil(cents / 100 - 1e-9) * 100;
const isMetal = (v: unknown): v is Metal => typeof v === "string" && (METALS as readonly string[]).includes(v);

/** Readable events, oldest first, and of those that happened at once, the one read later last: what retention kept stands in for a cleared payload. */
function readable(events: readonly StoredEvent[], org: string, types: readonly string[], until: number): StoredEvent[] {
  return events
    .filter((e) => e.organizationId === org && types.includes(e.type))
    .map((e) => durableEvent(e))
    .filter((e) => !payloadGone(e) && Date.parse(e.occurredAt) <= until)
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
}

interface Reading {
  at: number;
  cents: number;
  eventId: string;
}

/** Every reading of each metal's spot price, oldest first. */
function spotReadings(events: readonly StoredEvent[]): Map<Metal, Reading[]> {
  const out = new Map<Metal, Reading[]>();
  for (const e of events) {
    const metal = e.payload.metal;
    const cents = posInt(e.payload.spotPerTroyOunceCents);
    const at = Date.parse(e.occurredAt);
    if (!isMetal(metal) || cents === null || Number.isNaN(at)) continue;
    const list = out.get(metal) ?? [];
    list.push({ at, cents, eventId: e.id });
    out.set(metal, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId));
  return out;
}

/** The latest reading at or before `at`, and no older than PRICE_SPOT_MAX_AGE_DAYS before it; else null. */
function spotAt(readings: readonly Reading[] | undefined, at: number): Reading | null {
  let found: Reading | null = null;
  for (const r of readings ?? []) {
    if (r.at > at) break;
    found = r;
  }
  return found && at - found.at <= PRICE_SPOT_MAX_AGE_DAYS * DAY_MS ? found : null;
}

/** What a piece's latest Shopify product record read with its details says it is made of. */
interface WebDetails {
  metal: Metal | null;
  karat: number | null;
  weightGrams: number | null;
  shippingWeightGrams: number | null;
  stone: string | null;
  stoneCarat: number | null;
  size: string | null;
  finish: string | null;
  eventId: string;
}

interface PieceFacts {
  metal: Metal | null;
  karat: number | null;
  weightGrams: number | null;
  web: WebDetails | null;
  costCents: number | null;
  costSource: CostSource | null;
  costEventId: string | null;
  firstSeen: number | null;
  /** Price readings by system, oldest first. */
  prices: Map<string, { at: number; cents: number; live: boolean; eventId: string }[]>;
  eventIds: string[];
}

const LIVE_SOURCES: ReadonlySet<string> = new Set(CATALOG_WEBSITES);

/** What the catalog says of each piece, by its matching key: metal, karat, weight, its own cost and its prices over time. */
function readPieces(events: readonly StoredEvent[]): Map<string, PieceFacts & { sku: string }> {
  const out = new Map<string, PieceFacts & { sku: string }>();
  const of = (sku: string) => {
    const key = stockSkuKey(sku);
    let p = out.get(key);
    if (!p) out.set(key, (p = { sku, metal: null, karat: null, weightGrams: null, web: null, costCents: null, costSource: null, costEventId: null, firstSeen: null, prices: new Map(), eventIds: [] }));
    return p;
  };
  const price = (p: PieceFacts, system: string, at: number, cents: number, live: boolean, eventId: string) => {
    const list = p.prices.get(system) ?? [];
    list.push({ at, cents, live, eventId });
    p.prices.set(system, list);
  };
  for (const e of events) {
    const at = Date.parse(e.occurredAt);
    if (Number.isNaN(at)) continue;
    const pl = e.payload;
    if (e.type === "inventory.received") {
      const sku = str(pl.sku);
      if (!sku) continue;
      const p = of(sku);
      p.firstSeen = Math.min(p.firstSeen ?? at, at);
      // The latest receipt with each fact stands; one without it leaves the earlier one.
      if (isMetal(pl.metal)) p.metal = pl.metal;
      const karat = posInt(pl.karat);
      if (karat !== null && karat <= 24) p.karat = karat;
      const weight = posNum(pl.weightGrams);
      if (weight !== null) p.weightGrams = weight;
      const cost = posInt(pl.costCents);
      if (cost !== null) {
        p.costCents = cost;
        p.costSource = "product";
        p.costEventId = e.id;
      }
      const retail = posInt(pl.retailPriceCents);
      if (retail !== null) price(p, e.source, at, retail, false, e.id);
      p.eventIds.push(e.id);
      continue;
    }
    if (e.type !== "product.updated") continue;
    const status = str(pl.status)?.toLowerCase() ?? null;
    const live = LIVE_SOURCES.has(e.source) && !(status !== null && CATALOG_NOT_LIVE.has(status)) && pl.visible !== false && pl.published !== false;
    const productCost = posInt(pl.costCents);
    for (const v of Array.isArray(pl.variants) ? (pl.variants as unknown[]) : []) {
      if (!isObject(v)) continue;
      const sku = str(v.sku);
      if (!sku) continue;
      const p = of(sku);
      if (live) p.firstSeen = Math.min(p.firstSeen ?? at, at);
      // The latest Shopify record read with its details stands whole: a detail it lacks was removed. A webhook's copy
      // carries none and leaves it.
      if (e.source === "shopify" && pl.detailsRead === true) {
        const karat = posInt(v.karat);
        p.web = {
          metal: isMetal(v.metal) ? v.metal : null,
          karat: karat !== null && karat <= 24 ? karat : null,
          weightGrams: posNum(v.weightGrams),
          shippingWeightGrams: posNum(v.shippingWeightGrams),
          stone: str(v.stone),
          stoneCarat: posNum(v.stoneCarat),
          size: str(v.size),
          finish: str(v.finish),
          eventId: e.id,
        };
      }
      const cents = posInt(v.priceCents);
      if (cents !== null) price(p, e.source, at, cents, live, e.id);
      const cost = posInt(v.costCents) ?? productCost;
      if (cost !== null) {
        p.costCents = cost;
        p.costSource = "product";
        p.costEventId = e.id;
      }
      p.eventIds.push(e.id);
    }
  }
  return out;
}

/** The latest supplier invoice cost of each piece, by its matching key: a supplier invoice line's, or a Stuller line's. */
function readSupplierCosts(events: readonly StoredEvent[]): Map<string, { cents: number; source: CostSource; at: string; eventId: string }> {
  const out = new Map<string, { cents: number; source: CostSource; at: string; eventId: string }>();
  const set = (sku: string, cents: number, source: CostSource, at: string, eventId: string) => {
    const key = stockSkuKey(sku);
    const seen = out.get(key);
    if (!seen || seen.at <= at) out.set(key, { cents, source, at, eventId });
  };
  for (const e of events) {
    const pl = e.payload;
    if (e.type === "supplier_invoice.line_imported") {
      // A memo line is goods on consignment, not a cost paid.
      const sku = str(pl.sku);
      if (!sku || pl.documentType === "memo") continue;
      const qty = posInt(pl.quantity);
      const cents = posInt(pl.unitCostCents) ?? (qty !== null && posInt(pl.amountCents) !== null ? Math.round((pl.amountCents as number) / qty) : null);
      // A line is dated by its document's date, which is when the import says it happened.
      if (cents !== null) set(sku, cents, "supplier_invoice", e.occurredAt.slice(0, 10), e.id);
      continue;
    }
    if (e.type !== "vendor_invoice.received" || str(pl.vendor) !== "Stuller") continue;
    // A Stuller line is the store's cost of a piece whose SKU is Stuller's item number: its total over the units shipped.
    for (const l of Array.isArray(pl.lines) ? (pl.lines as unknown[]) : []) {
      if (!isObject(l)) continue;
      const item = str(l.itemNumber);
      const shipped = posNum(l.shipQuantity);
      const total = posInt(l.lineTotalCents);
      if (!item || shipped === null || total === null) continue;
      // Dated by the invoice's date, which is when the Stuller sync says it happened.
      set(item, Math.round(total / shipped), "stuller", e.occurredAt.slice(0, 10), e.id);
    }
  }
  return out;
}

interface SaleLine {
  at: number;
  units: number;
  cents: number;
  eventId: string;
}

/** Each piece's sale lines, by its matching key, from completed sales (each order once). */
function readSales(events: readonly StoredEvent[], timeZone: string): Map<string, SaleLine[]> {
  const out = new Map<string, SaleLine[]>();
  for (const v of visitsFromSales(events, timeZone, () => "other")) {
    for (const l of v.lines) {
      const list = out.get(l.key) ?? [];
      list.push({ at: v.at, units: l.units, cents: l.cents, eventId: v.eventIds[0]! });
      out.set(l.key, list);
    }
  }
  return out;
}

const median = (values: readonly number[]): number => {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
};

/** Category, metal and karat in words, for "similar pieces": "14k gold rings", "platinum pendants". */
function similarWords(category: string, metal: Metal | null, karat: number | null): string {
  const c = category.split("_").join(" ");
  const many = c.endsWith("s") ? c : `${c}s`;
  if (!metal) return many;
  return `${metal === "gold" && karat !== null ? `${karat}k ` : ""}${metal} ${many}`;
}

// ---------------------------------------------------------------------------
// The report

/** The metal value of a piece at a spot, with its formula; null when a fact isn't known. */
export function metalValue(input: { metal: Metal | null; karat: number | null; weightGrams: number | null; spotPerTroyOunceCents: number | null; weightSource?: DetailSource | null }): { cents: number; purity: number; formula: string } | null {
  const { metal, karat, weightGrams, spotPerTroyOunceCents: spot } = input;
  const from = input.weightSource === "shopify_metafield" ? " (Shopify metafield)" : input.weightSource === "shipping_weight" ? " (shipping weight)" : "";
  if (!metal || weightGrams === null || spot === null || (metal === "gold" && karat === null)) return null;
  const fine = purity(metal, karat ?? undefined);
  const cents = meltValueCents({ metal, ...(karat !== null ? { karat } : {}), weightGrams, spotPerTroyOunceCents: spot });
  const what = metal === "gold" ? `${karat}k gold (${Math.round(fine * 10_000) / 10_000})` : `${metal} (${fine})`;
  return { cents, purity: fine, formula: `${weightGrams} g${from} × ${what} ÷ ${Math.round(TROY_OUNCE_GRAMS * 10_000) / 10_000} g an ounce × ${dollars(spot)} an ounce = ${dollars(cents)}` };
}

/** The price that leaves the target margin over a cost, rounded up to the dollar. */
export const targetPrice = (costCents: number, targetMarginPercent: number) => upToDollar(costCents / (1 - targetMarginPercent / 100));

/** The id a piece has in the report and the money list: the same every time. */
export const pricePieceId = (sku: string) => `prc_${stableDigest(`price:${stockSkuKey(sku)}`)}`;

export function buildPriceCheck(input: PriceCheckInput): PriceCheck {
  const now = Date.parse(input.now);
  if (Number.isNaN(now)) throw new RangeError("now must be a time");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const settings = priceCheckSettings(input.settings ?? {});
  const target = settings.targetMarginPercent;
  const org = input.organizationId;
  const tz = input.timeZone;
  const today = localDay(now, tz);

  const catalogEvents = readable(input.catalog.events, org, CATALOG_TYPES, now);
  const facts = readPieces(catalogEvents);
  const supplier = readSupplierCosts(readable(input.suppliers.events, org, PRICE_SUPPLIER_TYPES, now));
  const sales = readSales(readable(input.sales.events, org, PRICE_SALE_TYPES, now), tz);
  const readings = spotReadings(readable(input.metals.events, org, PRICE_METAL_TYPES, now));
  const standing = catalogStanding({ generatedAt: new Date(now).toISOString(), catalog: { events: catalogEvents, truncated: false }, sales: { events: readable(input.sales.events, org, PRICE_SALE_TYPES, now), truncated: false } }).pieces;

  // Spot: each metal's latest reading, and whether it moved from the one before as the metals rule reads a move.
  const spot: PriceSpot[] = [];
  for (const metal of METALS) {
    const list = readings.get(metal);
    if (!list?.length) continue;
    const last = list.at(-1)!;
    const before = list.length > 1 ? list.at(-2)! : null;
    const move = before ? metalPriceMove(before.cents, last.cents) : null;
    spot.push({
      metal,
      spotPerTroyOunceCents: last.cents,
      at: new Date(last.at).toISOString(),
      day: localDay(last.at, tz),
      current: now - last.at <= PRICE_SPOT_MAX_AGE_DAYS * DAY_MS,
      previousPerTroyOunceCents: before?.cents ?? null,
      previousAt: before ? new Date(before.at).toISOString() : null,
      movePercent: move === null ? null : tenth(move * 100),
      eventIds: [last.eventId, ...(before ? [before.eventId] : [])],
    });
  }

  const pieces: PricePiece[] = [];
  const madeKnown = { metal: 0, karat: 0, weight: 0, metalValue: 0 };
  const details = { read: 0, found: 0 };
  const unsold: { piece: PricePiece; metal: Metal | null; karat: number | null; key: string }[] = [];
  const similarSales = new Map<string, { cents: number; key: string; eventId: string }[]>();
  const groupOf = (category: string, metal: Metal | null, karat: number | null) => `${category}\u0000${metal ?? ""}\u0000${metal === "gold" ? (karat ?? "") : ""}`;

  for (const [key, f] of [...facts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const st = standing.get(key);
    const category = st?.category ?? "other";
    // Every unit sold, for what similar pieces sell for: whether or not the piece is still for sale.
    const lines = sales.get(key) ?? [];
    for (const l of lines) {
      if (now - l.at > PRICE_SALES_DAYS * DAY_MS) continue;
      const g = groupOf(category, f.metal ?? f.web?.metal ?? null, f.karat ?? f.web?.karat ?? null);
      const list = similarSales.get(g) ?? [];
      for (let u = 0; u < l.units; u++) list.push({ cents: Math.round(l.cents / l.units), key, eventId: l.eventId });
      similarSales.set(g, list);
    }

    // The price: the live website listing's latest, else any listing's or the point of sale's latest.
    let chosen: { system: string; list: { at: number; cents: number; live: boolean; eventId: string }[] } | null = null;
    for (const [system, list] of [...f.prices.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const last = list.at(-1)!;
      const best = chosen?.list.at(-1);
      const rank = (x: { live: boolean; at: number }) => (x.live ? 2 : 1);
      if (!best || rank(last) > rank(best) || (rank(last) === rank(best) && last.at > best.at)) chosen = { system, list };
    }
    if (!chosen) continue;
    const latest = chosen.list.at(-1)!;
    const onHand = st?.storeOnHand ?? null;
    // For sale: live on a website, or on hand in the store's own stock (or received with no count since).
    const forSale = latest.live || st?.live === true || (onHand !== null ? onHand > 0 : chosen.list.some((x) => !x.live));
    if (!forSale) continue;
    const priceCents = latest.cents;

    // Each of metal, karat and weight: the receipt's, else the Shopify detail metafield's, else (the weight only, when
    // allowed) the shipping weight. Never guessed.
    const web = f.web;
    const metal: Metal | null = f.metal ?? web?.metal ?? null;
    const karat = f.karat ?? web?.karat ?? null;
    const shippingUsed = f.weightGrams === null && (web?.weightGrams ?? null) === null && settings.useShippingWeight && (web?.shippingWeightGrams ?? null) !== null;
    const weightGrams = f.weightGrams ?? web?.weightGrams ?? (shippingUsed ? web!.shippingWeightGrams : null);
    const detailSources: PricePiece["detailSources"] = {
      metal: f.metal ? "pos_receipt" : web?.metal ? "shopify_metafield" : null,
      karat: f.karat !== null ? "pos_receipt" : web?.karat != null ? "shopify_metafield" : null,
      weight: f.weightGrams !== null ? "pos_receipt" : web?.weightGrams != null ? "shopify_metafield" : shippingUsed ? "shipping_weight" : null,
    };
    // Readiness: of the pieces whose latest Shopify record was read with its details, those with any mapped detail found.
    if (web) {
      details.read++;
      if (web.metal !== null || web.karat !== null || web.weightGrams !== null || web.stone !== null || web.stoneCarat !== null || web.size !== null || web.finish !== null) details.found++;
    }
    const notKnown: PriceUnknown[] = [];
    if (!metal) notKnown.push("metal");
    if (weightGrams === null) notKnown.push("weight");
    if (metal === "gold" && karat === null) notKnown.push("karat");
    const spotNow = metal ? spotAt(readings.get(metal), now) : null;
    if (metal && !spotNow) notKnown.push("spot");
    const mv = metalValue({ metal, karat, weightGrams, spotPerTroyOunceCents: spotNow?.cents ?? null, weightSource: detailSources.weight });
    // What the receipts alone would give: the pieces the website's details made known.
    const receiptValue = metalValue({ metal: f.metal, karat: f.karat, weightGrams: f.weightGrams, spotPerTroyOunceCents: f.metal ? (spotAt(readings.get(f.metal), now)?.cents ?? null) : null });
    madeKnown.metal += metal !== null && f.metal === null ? 1 : 0;
    madeKnown.karat += metal === "gold" && karat !== null && f.karat === null ? 1 : 0;
    madeKnown.weight += weightGrams !== null && f.weightGrams === null ? 1 : 0;
    madeKnown.metalValue += mv !== null && receiptValue === null ? 1 : 0;

    const own = f.costCents !== null ? { cents: f.costCents, source: f.costSource!, eventId: f.costEventId! } : null;
    const sup = supplier.get(key);
    const cost = own ?? (sup ? { cents: sup.cents, source: sup.source, eventId: sup.eventId } : null);
    if (!cost) notKnown.push("cost");
    const marginPercent = cost ? marginPercentOf(priceCents, cost.cents) : null;
    const tp = cost ? targetPrice(cost.cents, target) : null;

    // The price's history on its own system: its last change is the first reading of the current price after another.
    let changedAt: number | null = null;
    let previous: number | null = null;
    for (let i = chosen.list.length - 1; i > 0; i--) {
      if (chosen.list[i - 1]!.cents !== priceCents) {
        changedAt = chosen.list[i]!.at;
        previous = chosen.list[i - 1]!.cents;
        break;
      }
    }
    const spotThen = changedAt !== null && metal ? spotAt(readings.get(metal), changedAt) : null;
    const mvThen = spotThen ? metalValue({ metal, karat, weightGrams, spotPerTroyOunceCents: spotThen.cents }) : null;
    const rise = mv && mvThen && mvThen.cents > 0 ? (mv.cents - mvThen.cents) / mvThen.cents : null;
    if (changedAt === null) notKnown.push("price_history");
    const priceHistory: PriceHistory = {
      known: changedAt !== null,
      lastChangedAt: changedAt === null ? null : new Date(changedAt).toISOString(),
      previousPriceCents: previous,
      metalValueThenCents: mvThen?.cents ?? null,
      metalRisePercent: rise === null ? null : tenth(rise * 100),
    };

    const flags: PriceFlag[] = [];
    if (mv) {
      const floor = upToDollar(mv.cents * PRICE_METAL_FACTOR);
      if (priceCents < floor) flags.push({ kind: "below_metal", clearsAtCents: floor, why: `Priced at ${dollars(priceCents)}, under its metal value of ${dollars(mv.cents)} × ${PRICE_METAL_FACTOR} (${dollars(floor)}): ${mv.formula}.` });
    }
    if (cost && tp !== null && marginPercent !== null && marginPercent < target) {
      flags.push({ kind: "below_target_margin", clearsAtCents: tp, why: `A ${marginPercent}% margin on its ${dollars(cost.cents)} cost, under the ${target}% target (PRICE_TARGET_MARGIN_PERCENT): ${dollars(tp)} leaves ${target}%.` });
    }
    if (rise !== null && rise >= METAL_PRICE_MOVE && mv && mvThen) {
      const clears = upToDollar(priceCents + (mv.cents - mvThen.cents));
      flags.push({ kind: "metal_rose", clearsAtCents: clears, why: `Its metal value rose ${tenth(rise * 100)}% (${dollars(mvThen.cents)} to ${dollars(mv.cents)}) since its price last changed on ${localDay(changedAt!, tz)}; ${dollars(clears)} passes the ${dollars(mv.cents - mvThen.cents)} rise on.` });
    }
    const corrected = flags.length ? Math.max(...flags.map((x) => x.clearsAtCents)) : null;

    const inDays = (days: number) => lines.filter((l) => now - l.at <= days * DAY_MS).reduce((n, l) => n + l.units, 0);
    const units28 = inDays(PRICE_PACE_DAYS);
    const units90 = inDays(PRICE_STALE_DAYS);
    const units365 = inDays(PRICE_SALES_DAYS);
    const lastSold = lines.reduce<number | null>((m, l) => (m === null || l.at > m ? l.at : m), null);
    const paced = (units28 / PRICE_PACE_DAYS) * PRICE_FORECAST_DAYS;
    const forecastUnits = tenth(onHand !== null ? Math.min(paced, Math.max(0, onHand)) : paced);
    const gap = corrected !== null ? corrected - priceCents : 0;
    const valueCents = corrected !== null ? Math.round(forecastUnits * gap) : 0;
    const formula =
      corrected === null
        ? "Not flagged: nothing to correct."
        : `${units28} sold in the last ${PRICE_PACE_DAYS} days ÷ ${PRICE_PACE_DAYS} × ${PRICE_FORECAST_DAYS} days = ${tenth(paced)} units${onHand !== null && paced > Math.max(0, onHand) ? `, no more than the ${onHand} on hand: ${forecastUnits}` : ""} × (${dollars(corrected)} − ${dollars(priceCents)}) = ${dollars(valueCents)}`;

    const eventIds = [...new Set([latest.eventId, ...(cost ? [cost.eventId] : []), ...(web && (detailSources.metal === "shopify_metafield" || detailSources.karat === "shopify_metafield" || detailSources.weight === "shopify_metafield" || shippingUsed) ? [web.eventId] : []), ...(spotNow ? [spotNow.eventId] : []), ...(spotThen ? [spotThen.eventId] : []), ...f.eventIds.slice(-2), ...lines.slice(-3).map((l) => l.eventId)])].slice(0, CITED);
    const piece: PricePiece = {
      id: pricePieceId(f.sku),
      sku: st?.sku ?? f.sku,
      title: st?.title ?? null,
      category,
      metal,
      karat,
      weightGrams,
      detailSources,
      shippingWeightGrams: web?.shippingWeightGrams ?? null,
      shippingWeightUsed: shippingUsed,
      stone: web?.stone ?? null,
      stoneCarat: web?.stoneCarat ?? null,
      size: web?.size ?? null,
      finish: web?.finish ?? null,
      purity: metal && !(metal === "gold" && karat === null) ? purity(metal, karat ?? undefined) : null,
      spotPerTroyOunceCents: spotNow?.cents ?? null,
      spotDay: spotNow ? localDay(spotNow.at, tz) : null,
      metalValueCents: mv?.cents ?? null,
      metalValueFormula: mv?.formula ?? null,
      costCents: cost?.cents ?? null,
      costSource: cost?.source ?? null,
      priceCents,
      priceSystem: chosen.system,
      marginPercent,
      targetPriceCents: tp,
      priceHistory,
      onHand,
      units28,
      units90,
      units365,
      lastSoldAt: lastSold === null ? null : new Date(lastSold).toISOString(),
      firstSeenAt: f.firstSeen === null ? null : new Date(f.firstSeen).toISOString(),
      notKnown,
      flags,
      correctedPriceCents: corrected,
      forecastUnits,
      valueCents,
      formula,
      citation: { eventIds, systems: [...new Set([chosen.system, ...(cost ? [cost.source === "stuller" ? "stuller" : cost.source === "supplier_invoice" ? "supplier_invoices" : chosen.system] : [])])].sort() },
    };
    pieces.push(piece);
    if (units90 === 0 && f.firstSeen !== null && now - f.firstSeen >= PRICE_STALE_DAYS * DAY_MS && onHand !== 0) unsold.push({ piece, metal, karat, key });
  }

  // Selling well with room: PRICE_STRONG_UNITS or more sold in the last 90 days at PRICE_ROOM_POINTS or more over the target.
  const sellingWell: PriceRoomPiece[] = pieces
    .filter((p) => !p.flags.length && p.marginPercent !== null && p.units90 >= PRICE_STRONG_UNITS && p.marginPercent >= target + PRICE_ROOM_POINTS)
    .sort((a, b) => b.units90 - a.units90 || b.marginPercent! - a.marginPercent! || a.sku.localeCompare(b.sku))
    .slice(0, PRICE_OTHERS_SHOWN)
    .map((p) => {
      const room = tenth(p.marginPercent! - target);
      return {
        id: p.id,
        sku: p.sku,
        title: p.title,
        priceCents: p.priceCents,
        marginPercent: p.marginPercent!,
        roomPoints: room,
        units90: p.units90,
        why: `${p.title ?? p.sku} sold ${p.units90} in the last ${PRICE_STALE_DAYS} days at a ${p.marginPercent}% margin, ${room} points over the ${target}% target: room to feature or promote it without going under target, or to test a higher price. The call is the store's.`,
        citation: p.citation,
      };
    });

  // Priced well above what similar pieces sell for, unsold in PRICE_STALE_DAYS: a price to review, never under the floor.
  const review: PriceReviewPiece[] = [];
  for (const { piece: p, metal, karat, key } of unsold) {
    const g = groupOf(p.category, metal, karat);
    const others = (similarSales.get(g) ?? []).filter((x) => x.key !== key);
    if (p.category === "other" || others.length < PRICE_SIMILAR_MIN) continue;
    const mid = median(others.map((x) => x.cents));
    if (mid <= 0 || p.priceCents < mid * PRICE_HIGH_FACTOR) continue;
    const floors = [p.targetPriceCents, p.metalValueCents === null ? null : upToDollar(p.metalValueCents * PRICE_METAL_FACTOR)].filter((x): x is number => x !== null);
    // Never under cost: without a known cost there is no floor, so no price is suggested.
    const floor = p.targetPriceCents === null ? null : Math.max(...floors);
    const reviewPrice = floor === null ? null : Math.max(upToDollar(mid), floor);
    const suggest = reviewPrice !== null && reviewPrice < p.priceCents ? reviewPrice : null;
    const similar = similarWords(p.category, metal, karat);
    const last = p.lastSoldAt ? `last sold ${p.lastSoldAt.slice(0, 10)}` : `not sold in the last ${PRICE_SALES_DAYS} days`;
    const times = Math.round((p.priceCents / mid) * 100) / 100;
    review.push({
      id: p.id,
      sku: p.sku,
      title: p.title,
      priceCents: p.priceCents,
      similar,
      similarSales: others.length,
      similarMedianCents: mid,
      timesSimilar: times,
      onHand: p.onHand,
      lastSoldAt: p.lastSoldAt,
      reviewPriceCents: suggest,
      floorCents: floor,
      why: `${p.title ?? p.sku} at ${dollars(p.priceCents)} is ${times}× the ${dollars(mid)} median of ${plural(others.length, "sale")} of ${similar} in the last ${PRICE_SALES_DAYS} days, and has sold 0 in the last ${PRICE_STALE_DAYS} days (${last}${p.onHand !== null ? `, ${p.onHand} on hand` : ""}) since it was first for sale on ${p.firstSeenAt!.slice(0, 10)}.`,
      nextStep:
        suggest !== null
          ? `Review its price toward ${dollars(suggest)}: the similar median, never under ${dollars(floor!)} (the ${target}% target margin on its cost${p.metalValueCents !== null ? ` and its metal value × ${PRICE_METAL_FACTOR}` : ""}). KaratOS changes no price.`
          : floor === null
            ? "Review its price against similar pieces: its cost is not known, so no price is suggested (none is ever suggested under cost). KaratOS changes no price."
            : `Its floor (${dollars(floor)}: the ${target}% target margin on its cost${p.metalValueCents !== null ? ` and its metal value × ${PRICE_METAL_FACTOR}` : ""}) is no lower than its price, so no lower price is suggested; feature it or move it instead.`,
      citation: { eventIds: [...new Set([...p.citation.eventIds, ...others.slice(-3).map((x) => x.eventId)])].slice(0, CITED), systems: p.citation.systems },
    });
  }
  review.sort((a, b) => b.timesSimilar - a.timesSimilar || a.sku.localeCompare(b.sku));

  pieces.sort((a, b) => Number(b.flags.length > 0) - Number(a.flags.length > 0) || b.valueCents - a.valueCents || a.sku.localeCompare(b.sku));
  const flagged = pieces.filter((p) => p.flags.length);
  const count = (u: PriceUnknown) => pieces.filter((p) => p.notKnown.includes(u)).length;
  const valueCents = flagged.reduce((n, p) => n + p.valueCents, 0);
  const truncated = input.catalog.truncated || input.suppliers.truncated || input.sales.truncated || input.metals.truncated;
  const report: Omit<PriceCheck, "text"> = {
    organizationId: org,
    timeZone: tz,
    generatedAt: new Date(now).toISOString(),
    today,
    status: pieces.length === 0 ? "no_data" : truncated ? "partial" : "ok",
    settings: {
      targetMarginPercent: target,
      useShippingWeight: settings.useShippingWeight,
      metalFactor: PRICE_METAL_FACTOR,
      metalRisePercent: METAL_PRICE_MOVE * 100,
      paceDays: PRICE_PACE_DAYS,
      forecastDays: PRICE_FORECAST_DAYS,
      staleDays: PRICE_STALE_DAYS,
      highFactor: PRICE_HIGH_FACTOR,
      similarMin: PRICE_SIMILAR_MIN,
      strongUnits: PRICE_STRONG_UNITS,
      roomPoints: PRICE_ROOM_POINTS,
    },
    spot,
    metalsKnown: spot.length > 0,
    counts: {
      pieces: pieces.length,
      checked: pieces.filter((p) => p.metalValueCents !== null || p.costCents !== null).length,
      flagged: flagged.length,
      belowMetal: flagged.filter((p) => p.flags.some((x) => x.kind === "below_metal")).length,
      belowTargetMargin: flagged.filter((p) => p.flags.some((x) => x.kind === "below_target_margin")).length,
      metalRose: flagged.filter((p) => p.flags.some((x) => x.kind === "metal_rose")).length,
      notKnown: { metal: count("metal"), weight: count("weight"), karat: count("karat"), spot: count("spot"), cost: count("cost"), price_history: count("price_history") },
      madeKnown,
      details,
    },
    value: {
      valueCents,
      formula: flagged.length
        ? `For each flagged piece, the units sold in the last ${PRICE_PACE_DAYS} days ÷ ${PRICE_PACE_DAYS} × ${PRICE_FORECAST_DAYS} days (no more than on hand) × (the corrected price − today's price), summed: ${flagged.map((p) => dollars(p.valueCents)).join(" + ")} = ${dollars(valueCents)}`
        : "No piece is flagged, so there is no margin to recover.",
    },
    pieces: pieces.slice(0, PRICE_PIECES_SHOWN),
    sellingWell,
    review: review.slice(0, PRICE_OTHERS_SHOWN),
    missing: [],
    notes: [
      `Metal value is the weight × the purity of its metal and karat (gold karat ÷ 24, silver 0.925, platinum and palladium 0.95) ÷ ${Math.round(TROY_OUNCE_GRAMS * 10_000) / 10_000} g an ounce × the latest spot price, no older than ${PRICE_SPOT_MAX_AGE_DAYS} days. A weight, karat or cost not on record is not known, never guessed.`,
      `Metal, karat and weight come from the point of sale's receipt of the piece, else its Shopify detail metafields (SHOPIFY_DETAIL_METAFIELDS), else, for the weight only, its Shopify shipping weight when PRICE_USE_SHIPPING_WEIGHT is on (${settings.useShippingWeight ? "it is on" : "it is off: a shipping weight is the parcel's, often not the metal's"}). Each piece says which (detailSources).`,
      `Cost is the cost the product record carries (the point of sale's receipt or its product), else the latest supplier invoice line for the SKU (a supplier invoice import, or a Stuller line whose item number is the SKU).`,
      `A piece is flagged when priced under its metal value × ${PRICE_METAL_FACTOR}, under the ${target}% target margin (PRICE_TARGET_MARGIN_PERCENT), or when its metal value has risen ${METAL_PRICE_MOVE * 100}% or more since its price last changed (only where a change in its price is on record). The corrected price clears every flag, rounded up to the dollar.`,
      `The metals department's price-move rule raises a ${METAL_PRICE_MOVE * 100}% spot move between two readings, with the added metal value of the pieces received; this check is the per-piece list behind it. KaratOS changes no price: price writes stay behind the write gate, turned down.`,
    ],
    citation: { eventIds: [...new Set(flagged.flatMap((p) => p.citation.eventIds))].slice(0, CITED), systems: [...new Set(flagged.flatMap((p) => p.citation.systems))].sort() },
  };
  if (truncated) report.notes.push("More events were found than were read, so some pieces, costs or sales may be missing.");
  return { ...report, text: priceCheckText(report) };
}

// ---------------------------------------------------------------------------
// Words

const UNKNOWN_WORDS: Readonly<Record<PriceUnknown, string>> = {
  metal: "metal not known",
  weight: "weight not known",
  karat: "karat not known",
  spot: "spot price not known",
  cost: "cost not known",
  price_history: "price history not known",
};

const flagWords: Readonly<Record<PriceFlagKind, string>> = { below_metal: "under metal value", below_target_margin: "under target margin", metal_rose: "metal up since last priced" };

export function priceCheckLine(r: Pick<PriceCheck, "status" | "counts" | "value" | "settings">): string {
  if (r.status === "no_data") return "Price check: no piece for sale with a price has come in, so nothing can be checked yet.";
  const c = r.counts;
  const head = c.flagged
    ? `Price check: ${plural(c.flagged, "piece")} of ${c.pieces} to reprice (${c.belowMetal} under metal value × ${r.settings.metalFactor}, ${c.belowTargetMargin} under the ${r.settings.targetMarginPercent}% target margin, ${c.metalRose} with metal up ${r.settings.metalRisePercent}% or more since last priced), about ${dollars(r.value.valueCents)} of margin over the next ${r.settings.forecastDays} days at the current pace.`
    : `Price check: none of the ${plural(c.pieces, "piece")} checked is under its metal value, under the ${r.settings.targetMarginPercent}% target margin or behind a metal rise.`;
  const unknown = (Object.keys(c.notKnown) as PriceUnknown[]).filter((k) => k !== "price_history" && c.notKnown[k] > 0).map((k) => `${c.notKnown[k]} ${UNKNOWN_WORDS[k]}`);
  const made = c.madeKnown && c.madeKnown.metalValue > 0 ? ` The website's details made ${c.madeKnown.metalValue} ${c.madeKnown.metalValue === 1 ? "piece's" : "pieces'"} metal value known.` : "";
  return `${head}${unknown.length ? ` Not known: ${unknown.join(", ")}.` : ""}${made}`;
}

export function pricePieceText(p: PricePiece): string {
  const known = (v: number | null, f: (n: number) => string) => (v === null ? "not known" : f(v));
  const facts = [
    `price ${dollars(p.priceCents)} (${p.priceSystem})`,
    `metal value ${known(p.metalValueCents, dollars)}${p.metalValueCents !== null && p.detailSources.weight === "shopify_metafield" ? " (weight from a Shopify metafield)" : p.metalValueCents !== null && p.detailSources.weight === "shipping_weight" ? " (weight from the shipping weight)" : ""}`,
    `cost ${known(p.costCents, dollars)}`,
    `margin ${known(p.marginPercent, (n) => `${n}%`)}`,
    `at target ${known(p.targetPriceCents, dollars)}`,
  ];
  const unknown = p.notKnown.filter((u) => u !== "price_history").map((u) => (u === "weight" && p.shippingWeightGrams !== null ? `${UNKNOWN_WORDS[u]} (its ${p.shippingWeightGrams} g shipping weight isn't used: PRICE_USE_SHIPPING_WEIGHT is off)` : UNKNOWN_WORDS[u]));
  const flags = p.flags.length ? ` ${p.flags.map((f) => flagWords[f.kind]).join(", ")}: reprice to ${dollars(p.correctedPriceCents!)}, about ${dollars(p.valueCents)} (${p.formula}).` : "";
  return `${p.title ?? p.sku} (${p.sku}): ${facts.join(", ")}${unknown.length ? `; ${unknown.join(", ")}` : ""}.${flags} ${cite(p.citation)} {${p.id}}`;
}

function priceCheckText(r: Omit<PriceCheck, "text">): string {
  const lines = [priceCheckLine(r)];
  if (r.status === "no_data") return [...lines, ...r.missing].join("\n");
  for (const s of r.spot) {
    const move = s.movePercent !== null ? `, ${s.movePercent > 0 ? "up" : "down"} ${Math.abs(s.movePercent)}% from ${dollars(s.previousPerTroyOunceCents!)}` : "";
    lines.push(`Spot ${s.metal}: ${dollars(s.spotPerTroyOunceCents)} an ounce on ${s.day}${move}${s.current ? "" : `, older than ${PRICE_SPOT_MAX_AGE_DAYS} days, so no metal value uses it`}.`);
  }
  for (const p of r.pieces.filter((x) => x.flags.length).slice(0, 10)) lines.push(`- ${pricePieceText(p)}`);
  if (r.counts.flagged) lines.push(`Value: ${r.value.formula}.`);
  for (const p of r.sellingWell.slice(0, 5)) lines.push(`- Sells well: ${p.why}`);
  for (const p of r.review.slice(0, 5)) lines.push(`- Review: ${p.why} ${p.nextStep}`);
  lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, the money list and ask

export interface BriefPriceCheck {
  /** Metals that moved METAL_PRICE_MOVE or more on their latest reading, in the day before the brief. */
  moves: { metal: string; movePercent: number; fromCents: number; toCents: number }[];
  /** Pieces flagged now that weren't a day earlier. */
  newlyFlagged: { id: string; sku: string; kinds: PriceFlagKind[]; correctedPriceCents: number; valueCents: number }[];
  flagged: number;
  valueCents: number;
  text: string;
}

/**
 * The brief's section: shown when a metal moved on its latest reading within the day, or a piece is flagged that wasn't
 * a day earlier. The move is named once, as the metals rule's finding raises it, so it isn't a second recommendation.
 */
export function briefPriceCheck(now: PriceCheck, dayBefore: PriceCheck | null): BriefPriceCheck | null {
  if (now.status === "no_data") return null;
  const at = Date.parse(now.generatedAt);
  const moves = now.spot
    .filter((s) => s.movePercent !== null && s.current && at - Date.parse(s.at) <= DAY_MS)
    .map((s) => ({ metal: s.metal, movePercent: s.movePercent!, fromCents: s.previousPerTroyOunceCents!, toCents: s.spotPerTroyOunceCents }));
  const before = new Set((dayBefore?.pieces ?? []).filter((p) => p.flags.length).map((p) => p.id));
  const newlyFlagged = now.pieces
    .filter((p) => p.flags.length && !before.has(p.id))
    .map((p) => ({ id: p.id, sku: p.sku, kinds: p.flags.map((f) => f.kind), correctedPriceCents: p.correctedPriceCents!, valueCents: p.valueCents }));
  if (!moves.length && !newlyFlagged.length) return null;
  const text = [
    ...moves.map((m) => `${m.metal[0]!.toUpperCase()}${m.metal.slice(1)} ${m.movePercent > 0 ? "rose" : "fell"} ${Math.abs(m.movePercent)}% (${dollars(m.fromCents)} to ${dollars(m.toCents)} an ounce), the move the metals department raises (metals.price-move).`),
    ...newlyFlagged.slice(0, 5).map((n) => {
      const p = now.pieces.find((x) => x.id === n.id)!;
      return `Newly flagged: ${p.title ?? p.sku} (${p.sku}) ${p.flags.map((f) => flagWords[f.kind]).join(", ")}: ${dollars(p.priceCents)} to ${dollars(n.correctedPriceCents)}, about ${dollars(n.valueCents)}. {${n.id}}`;
    }),
    ...(newlyFlagged.length > 5 ? [`And ${newlyFlagged.length - 5} more newly flagged.`] : []),
    `${plural(now.counts.flagged, "piece")} to reprice in all, about ${dollars(now.value.valueCents)}. See GET /v1/prices for every piece and its formula. KaratOS changes no price.`,
  ];
  return { moves, newlyFlagged, flagged: now.counts.flagged, valueCents: now.value.valueCents, text: text.join("\n") };
}

export interface PriceFixEntry {
  id: string;
  sku: string;
  title: string | null;
  priceCents: number;
  correctedPriceCents: number;
  priceSystem: string;
  valueCents: number;
  why: string;
  formula: string;
  eventIds: string[];
}

export interface PriceCheckForMoneyList {
  fixes: PriceFixEntry[];
}

/** The flagged pieces worth something, for the money list: at most PRICE_MONEY_ENTRIES, worth the most first. */
export function priceCheckForMoneyList(r: PriceCheck): PriceCheckForMoneyList | null {
  if (r.status === "no_data") return null;
  const fixes = r.pieces
    .filter((p) => p.flags.length && p.valueCents > 0 && p.correctedPriceCents !== null)
    .slice(0, PRICE_MONEY_ENTRIES)
    .map((p) => ({ id: p.id, sku: p.sku, title: p.title, priceCents: p.priceCents, correctedPriceCents: p.correctedPriceCents!, priceSystem: p.priceSystem, valueCents: p.valueCents, why: p.flags.map((f) => f.why).join(" "), formula: p.formula, eventIds: p.citation.eventIds }));
  return fixes.length ? { fixes } : null;
}

/** A price fix's money list record id: the SKU, the price it was at and the price suggested, so the result can be read. */
export const priceFixRecordId = (sku: string, fromCents: number, toCents: number) => `${sku}|${fromCents}|${toCents}`;

/** A price fix record id's SKU, the price it was at and the price suggested, or null when it isn't one. */
export function priceFixRecordSides(id: string): { sku: string; fromCents: number; toCents: number } | null {
  const parts = id.split("|");
  if (parts.length < 3) return null;
  const to = Number(parts.at(-1));
  const from = Number(parts.at(-2));
  const sku = parts.slice(0, -2).join("|");
  if (!sku || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= 0) return null;
  return { sku, fromCents: from, toCents: to };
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

/** Phrases that ask whether pieces are priced right. */
const PRICE_PHRASES = [
  "underpriced",
  "under priced",
  "overpriced",
  "over priced",
  "underpricing",
  "under pricing",
  "reprice",
  "repriced",
  "repricing",
  "re price",
  "re pricing",
  "price check",
  "price checks",
  "pricing check",
  "check our prices",
  "check prices",
  "check our pricing",
  "priced below",
  "priced under",
  "priced too low",
  "priced too high",
  "priced right",
  "priced correctly",
  "below cost",
  "under cost",
  "below melt",
  "under melt",
  "below metal value",
  "under metal value",
  "metal value",
  "melt value of our pieces",
  "raise prices",
  "raise our prices",
  "raise the price",
  "raise the prices",
  "prices up",
  "price increase",
  "price increases",
  "target margin",
  "our margins",
  "margin room",
  "thin margin",
  "thin margins",
  "low margin",
  "low margins",
  "under margin",
  "below margin",
  "keep up with gold",
  "keeping up with gold",
  "keeping up with the gold",
  "keeping up with platinum",
  "keep up with the gold",
  "keep up with platinum",
];

/** Words that make a question about buying metal or refining, which the metals department's own rules answer. */
const BUYING_WORDS = [" buy ", " buying ", " bought ", " paid ", " paying ", " scrap ", " refiner ", " refining ", " settlement "];

/** True when text asks whether pieces are priced right: "are any pieces underpriced?", "do we need to reprice for gold?". */
export function asksPriceCheck(text: string): boolean {
  const s = spaced(text);
  if (BUYING_WORDS.some((w) => s.includes(w))) return false;
  return PRICE_PHRASES.some((p) => s.includes(` ${p} `));
}

/** The report's figures for ask, each cited. */
export function priceCheckFacts(r: PriceCheck): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  if (r.status === "no_data" || !r.citation.eventIds.length) return out;
  if (r.counts.flagged) out.push({ label: "pieces to reprice", value: r.counts.flagged, unit: "count", citation: r.citation });
  if (r.value.valueCents > 0) out.push({ label: "margin recovered on the forecast units at the corrected prices", value: r.value.valueCents, unit: "cents", citation: r.citation });
  return out;
}

/** Pieces, prices and values only, for the Slack agents: never a customer. */
export function priceCheckSummary(r: Pick<PriceCheck, "generatedAt" | "text">): string {
  return `Price check as of ${r.generatedAt} (each piece's price against its metal value at spot, its known cost and the target margin; KaratOS changes no price).\n${r.text}`;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * For PRICE_TARGET_MARGIN_PERCENT: the margin of each unit the store sold in [from, to) whose cost is known, in percent
 * ((the unit's price after discount − its cost) ÷ that price). The store's own sold margins.
 */
export function soldMargins(input: { catalog: readonly StoredEvent[]; suppliers: readonly StoredEvent[]; sales: readonly StoredEvent[]; timeZone: string; from: string; to: string }): number[] {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const all = (events: readonly StoredEvent[], types: readonly string[]) =>
    events
      .filter((e) => types.includes(e.type))
      .map((e) => durableEvent(e))
      .filter((e) => !payloadGone(e))
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  const facts = readPieces(all(input.catalog, CATALOG_TYPES));
  const supplier = readSupplierCosts(all(input.suppliers, PRICE_SUPPLIER_TYPES));
  const out: number[] = [];
  for (const [key, lines] of readSales(all(input.sales, PRICE_SALE_TYPES), input.timeZone)) {
    const cost = facts.get(key)?.costCents ?? supplier.get(key)?.cents ?? null;
    if (cost === null) continue;
    for (const l of lines) {
      if (l.at < from || l.at >= to || l.units <= 0 || l.cents <= 0) continue;
      const unit = l.cents / l.units;
      for (let u = 0; u < l.units; u++) out.push(tenth(((unit - cost) / unit) * 100));
    }
  }
  return out.sort((a, b) => a - b);
}

/** A piece's known cost, as the price check takes it: where it came from and the event it was read from. */
export interface KnownCost {
  cents: number;
  source: CostSource;
  eventId: string;
}

/**
 * Each piece's known cost by its matching key (stockSkuKey), in the price check's precedence: the cost the product
 * record carries (the point of sale's receipt or its product), else the latest supplier invoice line for the SKU (a
 * supplier invoice import, or a Stuller line whose item number is the SKU). Open to buy values stock and what is on
 * order with it. Old events are read from the fields retention kept (DURABLE_FIELDS).
 */
export function knownCosts(input: { catalog: readonly StoredEvent[]; suppliers: readonly StoredEvent[] }): Map<string, KnownCost> {
  const all = (events: readonly StoredEvent[], types: readonly string[]) =>
    events
      .filter((e) => types.includes(e.type))
      .map((e) => durableEvent(e))
      .filter((e) => !payloadGone(e))
      .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  const facts = readPieces(all(input.catalog, CATALOG_TYPES));
  const supplier = readSupplierCosts(all(input.suppliers, PRICE_SUPPLIER_TYPES));
  const out = new Map<string, KnownCost>();
  for (const [key, s] of supplier) out.set(key, { cents: s.cents, source: s.source, eventId: s.eventId });
  for (const [key, f] of facts) if (f.costCents !== null) out.set(key, { cents: f.costCents, source: f.costSource!, eventId: f.costEventId! });
  return out;
}

/** The day a brief's comparison is read against: the report a day earlier. */
export const priceCheckDayBefore = (now: Date) => new Date(now.getTime() - DAY_MS);

