import { durableEvent, payloadGone, type StoredEvent } from "@karatos/core";
import { addDays, cite, dayBounds, isTimeZone, localDay, type Citation } from "./brief.js";
import { ASSUMPTIONS, dollars } from "./department.js";
import { CATEGORIES, METALS } from "./departments/inventory.js";
import { stableDigest } from "./lead-desk.js";
import { nearestRank } from "./lead-scorecard.js";
import { analyticsItemIndex, latestAnalyticsRows, PACE_INTENT_TYPES, type PaceRead } from "./sales-pace.js";

/**
 * Product performance: which pieces to push, which to fix and which to
 * restock, so a store sells more online. Worked out per piece from what the
 * instance already keeps:
 *
 * - Google Analytics 4's product rows (`analytics.product_views_reported`):
 *   views, adds to cart, purchases and item revenue, each day at its latest
 *   version, matched to the catalog's SKUs the way sales pace matches them
 *   (analyticsItemIndex: by SKU, variant id, Shopify's Google channel id,
 *   product id, then a title only one product has);
 * - the store's own sales (`sale.completed`, the same orders the sales
 *   department turns into `sale.line` signals), online and in all, for units
 *   and revenue as the store observed them, beside GA4's own figure;
 * - stock readings and the catalog (`product.updated`, `inventory.counted`,
 *   `inventory.received`) for what is on hand, prices, whether a piece is
 *   listed, its category and its metal.
 *
 * For the last 7 and 28 whole days against the period before each, every
 * piece has its views, add-to-cart rate, purchase rate, units, revenue
 * (store-observed beside GA4's), stock on hand, days of cover at the last 28
 * days' pace and days since its last sale, with rollups by category and
 * metal. Rates resting on fewer than PRODUCT_MIN_PURCHASES purchases or
 * PRODUCT_MIN_VIEWS views are marked too few to judge, as the other reports
 * mark them.
 *
 * Four callouts, each with a dollar estimate (a base amount times a named
 * rate, as the money list values its entries) and a plain next step: push a
 * piece that converts well but few people see, fix the page of one that many
 * view and add to their carts but few buy, restock a strong seller with
 * under PRODUCT_COVER_DAYS of cover before it sells out, and deal with dead
 * weight: a piece listed and viewed with no sale in PRODUCT_DEAD_DAYS days.
 * A piece the inventory department's reorder or aged-stock rule has already
 * raised says so, so the same piece isn't raised twice.
 *
 * Pure and read-only: nothing is sent to a customer or a vendor, and nothing
 * at a storefront or ad platform is changed. See docs/product-performance.md.
 */

/** GA4 product rows. */
export const PRODUCT_ANALYTICS_TYPES = PACE_INTENT_TYPES;
/** Completed sales: each line's SKU, quantity and price, and the channel. */
export const PRODUCT_SALE_TYPES = ["sale.completed"] as const;
/** The catalog and stock readings. */
export const PRODUCT_CATALOG_TYPES = ["product.updated", "inventory.counted", "inventory.received"] as const;

/** Days read back from yesterday for views and sales: the last 28 and the 28 before them. */
export const PRODUCT_LOOKBACK_DAYS = 56;
/** Days of sales read for each piece's last sale. */
export const PRODUCT_SALES_HISTORY_DAYS = 365;
/** Days of catalog and stock readings read. */
export const PRODUCT_CATALOG_DAYS = 366;
/** Purchases behind a piece's rates before they are judged. */
export const PRODUCT_MIN_PURCHASES = 5;
/** Views behind a piece's rates before they are judged. */
export const PRODUCT_MIN_VIEWS = 100;
/** A strong seller with fewer days of cover than this is called out to restock: PRODUCT_COVER_DAYS's default. */
export const PRODUCT_COVER_DAYS = 14;
/** The bounds PRODUCT_COVER_DAYS can be set within. */
export const PRODUCT_COVER_DAYS_RANGE = { min: 3, max: 90 } as const;
/** Units sold in all channels over the last 28 days that make a piece a strong seller. */
export const PRODUCT_STRONG_UNITS = 5;
/** A listed, viewed piece with no sale in this many days is dead weight online. */
export const PRODUCT_DEAD_DAYS = 60;
/** A piece's purchase rate must be at least this many times the store's to be pushed. */
export const PRODUCT_PUSH_FACTOR = 1.5;
/** A piece's purchase rate at or under this share of the store's, with many views and adds, means its page needs fixing. */
export const PRODUCT_FIX_FACTOR = 0.5;
/** Adds to cart a piece needs over 28 days before its page is called out. */
export const PRODUCT_FIX_MIN_ADDS = 10;
/** Most events of each kind read for one report. Past it the report says it is partial. */
export const PRODUCT_MAX_EVENTS = 50_000;
/** Pieces listed in the report, best sellers first; the rest are counted. */
export const PRODUCT_PIECES_SHOWN = 100;
/** Callouts of each kind listed; the rest are counted. */
export const PRODUCT_CALLOUTS_SHOWN = 10;
/** Event ids cited per piece or callout. */
const CITED = 20;
const DAY_MS = 86_400_000;

export type ProductRateName = "productPush" | "productFixPage" | "productRestock" | "productDeadWeight";

/** One rate an estimate is worked out with: its value and what it means. Planning figures until the store's own data can say. */
export interface ProductRate {
  rate: number;
  label: string;
  from: "store" | "default";
}

export const PRODUCT_RATES: Readonly<Record<ProductRateName, ProductRate>> = {
  productPush: { rate: 0.25, label: "more of a piece's online sales come in when it is featured, emailed and given ad budget", from: "default" },
  productFixPage: { rate: 0.1, label: "of the value left in carts is won once the page's price, photos, sizing and shipping are fixed", from: "default" },
  productRestock: { rate: 0.5, label: "of a month of sales is kept by restocking before the piece sells out", from: "default" },
  productDeadWeight: { rate: ASSUMPTIONS.carryingRate.likely, label: "of the stock's retail value comes back as sales by featuring, moving or marking down a stale listing", from: "default" },
};

// ---------------------------------------------------------------------------
// Input and output

export interface ProductPerformanceSettings {
  /** PRODUCT_COVER_DAYS: under this many days of cover, a strong seller is called out to restock. */
  coverDays: number;
}

export interface ProductPerformanceInput {
  organizationId: string;
  timeZone: string;
  /** When the report is worked out, ISO 8601. Periods are whole store days ending the day before. */
  generatedAt: string;
  /** GA4 product rows over the lookback, a day either side. */
  analytics: PaceRead;
  /** Completed sales over PRODUCT_SALES_HISTORY_DAYS. */
  sales: PaceRead;
  /** Catalog and stock readings over PRODUCT_CATALOG_DAYS. */
  catalog: PaceRead;
  /** SKUs the inventory department's rules have open findings for: reorder and aged stock. Absent: none known. */
  raised?: { reorder?: readonly string[]; agedStock?: readonly string[] };
  settings?: Partial<ProductPerformanceSettings>;
  /** Callouts of each kind listed: PRODUCT_CALLOUTS_SHOWN unless given. The money list and the rule ask for every one. */
  calloutsShown?: number;
  /** Pieces listed; PRODUCT_PIECES_SHOWN unless set (the memo desk reads every piece). */
  piecesShown?: number;
}

/** One period's figures for a piece, a rollup or the store. */
export interface ProductFigures {
  /** GA4's item views. */
  views: number;
  addedToCart: number;
  /** GA4's item purchases. */
  purchased: number;
  /** GA4's item revenue: its own figure, beside the store's. */
  analyticsRevenueCents: number;
  /** Units sold in every channel, as the store's own sales record them. */
  units: number;
  /** Units sold online. */
  onlineUnits: number;
  /** Revenue from those units, after line discounts, as the store observed it. */
  revenueCents: number;
  onlineRevenueCents: number;
  /** Adds to cart over views; null without views. */
  addToCartRate: number | null;
  /** GA4 purchases over views; null without views. */
  purchaseRate: number | null;
  /** Fewer than PRODUCT_MIN_PURCHASES purchases or PRODUCT_MIN_VIEWS views behind the rates. */
  tooFewToJudge: boolean;
}

export interface ProductPeriods {
  last7: { current: ProductFigures; previous: ProductFigures };
  last28: { current: ProductFigures; previous: ProductFigures };
}

export interface ProductPiece {
  /** The SKU; `product:<system>:<productId>` for a product GA4 reports as a whole; `item:<itemId>` for an item the catalog doesn't know. */
  id: string;
  kind: "sku" | "product" | "analytics_item";
  skus: string[];
  /** GA4 item ids matched to the piece. */
  itemIds: string[];
  /** How GA4's items were matched to it; null when GA4 has no row for it. */
  matchedBy: "sku" | "variant" | "product" | "title" | "unmatched" | null;
  title: string | null;
  category: string;
  metal: string;
  priceCents: number | null;
  /** On hand at the latest reading, across its SKUs; null when no reading is known. */
  onHand: number | null;
  /** Days the stock lasts at the last 28 days' pace (all channels); null without stock or sales. */
  daysOfCover: number | null;
  lastSaleAt: string | null;
  /** Whole days since its last sale in the PRODUCT_SALES_HISTORY_DAYS read; null when it didn't sell in them. */
  daysSinceLastSale: number | null;
  /** True when a storefront lists it now (a product.updated that isn't draft or archived). */
  listed: boolean;
  periods: ProductPeriods;
  eventIds: string[];
}

export interface ProductRollup {
  key: string;
  pieces: number;
  onHand: number;
  last28: { current: ProductFigures; previous: ProductFigures };
}

export type ProductCalloutKind = "push" | "fix_page" | "restock" | "dead_weight";

export interface ProductCallout {
  /** `ppc_` and a digest of the kind and the piece: the same every time it is worked out. */
  id: string;
  kind: ProductCalloutKind;
  piece: string;
  title: string;
  skus: string[];
  why: string;
  nextStep: string;
  baseCents: number;
  baseLabel: string;
  rate: number;
  rateName: ProductRateName;
  rateLabel: string;
  /** baseCents × rate, to the cent. */
  valueCents: number;
  formula: string;
  /** The piece's days of cover, stock on hand, units sold in all channels over the last 28 days and price, as the report has them. */
  daysOfCover: number | null;
  onHand: number | null;
  units28: number;
  priceCents: number | null;
  /** The inventory rules that have raised the same piece: inventory.reorder, inventory.aged-stock. */
  alsoRaisedBy: string[];
  eventIds: string[];
}

export interface ProductCalloutList {
  items: ProductCallout[];
  count: number;
  valueCents: number;
}

export interface ProductPerformance {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  /** no_data: no GA4 product rows, no online sales and no storefront catalog; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  periods: { last7: { current: DaySpan; previous: DaySpan }; last28: { current: DaySpan; previous: DaySpan } };
  sources: { analytics: string[]; storefronts: string[]; catalog: string[] };
  settings: ProductPerformanceSettings & { minPurchases: number; minViews: number; strongUnits: number; deadDays: number; pushFactor: number; fixFactor: number; fixMinAdds: number };
  /** The store's own totals, for the rates pieces are set against. */
  store: ProductPeriods;
  /** Median views a viewed piece had over the last 28 days; null with none viewed. */
  medianViews: number | null;
  pieces: ProductPiece[];
  /** Every piece, listed or not. */
  count: number;
  rollups: { category: ProductRollup[]; metal: ProductRollup[] };
  callouts: { push: ProductCalloutList; fixPage: ProductCalloutList; restock: ProductCalloutList; deadWeight: ProductCalloutList };
  rates: Record<ProductRateName, ProductRate>;
  missing: string[];
  notes: string[];
  citation: Citation;
  text: string;
}

export interface DaySpan {
  fromDay: string;
  toDay: string;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDayText = (v: unknown): v is string => typeof v === "string" && v.length === 10 && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(Date.parse(`${v}T00:00:00Z`)).toISOString().slice(0, 10) === v;
const ratio = (top: number, bottom: number) => (bottom > 0 ? Math.round((top / bottom) * 1000) / 1000 : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;

/** Statuses that say a storefront isn't showing a product, lowercased. */
const UNLISTED = new Set(["draft", "archived", "inactive", "deleted", "unlisted", "hidden"]);

/** Words that name a metal, as whole words, in a title, a product type or the tags. */
const METAL_WORDS: readonly [string, ReadonlySet<string>][] = [
  ["platinum", new Set(["platinum", "pt950", "plat"])],
  ["palladium", new Set(["palladium"])],
  ["gold", new Set(["gold", "10k", "14k", "18k", "22k", "24k", "10kt", "14kt", "18kt", "karat"])],
  ["silver", new Set(["silver", "sterling", "925"])],
];

/** Words that name a category, tried in order: "pendant necklace" is a pendant, "engagement ring" an engagement ring. */
const CATEGORY_WORDS: readonly [(typeof CATEGORIES)[number], ReadonlySet<string>][] = [
  ["engagement_ring", new Set(["engagement", "solitaire", "bridal"])],
  ["wedding_band", new Set(["wedding", "band", "bands", "eternity"])],
  ["earrings", new Set(["earring", "earrings", "studs", "hoops", "huggies"])],
  ["pendant", new Set(["pendant", "pendants", "charm", "charms", "locket"])],
  ["necklace", new Set(["necklace", "necklaces", "chain", "chains", "choker"])],
  ["bracelet", new Set(["bracelet", "bracelets", "bangle", "bangles", "cuff"])],
  ["watch", new Set(["watch", "watches"])],
  ["loose_stone", new Set(["loose"])],
  ["ring", new Set(["ring", "rings"])],
];

/** The whole words of a text, lowercased: letters and digits, everything else a break. A scan, never a pattern. */
function wordsOf(text: string): Set<string> {
  const out = new Set<string>();
  let word = "";
  for (const ch of `${text.slice(0, 2_000).toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      word += ch;
      continue;
    }
    if (word) out.add(word);
    word = "";
  }
  return out;
}

/** The metal a piece's words name, or "unknown". */
export function metalOf(text: string): string {
  const words = wordsOf(text);
  return METAL_WORDS.find(([, set]) => [...set].some((w) => words.has(w)))?.[0] ?? "unknown";
}

/** The category a piece's words name, or "other". */
export function categoryOf(text: string): string {
  const words = wordsOf(text);
  return CATEGORY_WORDS.find(([, set]) => [...set].some((w) => words.has(w)))?.[0] ?? "other";
}

interface CatalogSku {
  sku: string;
  title: string | null;
  priceCents: number | null;
  onHand: number | null;
  onHandAt: number;
  firstSeen: number;
  /** The latest product.updated status for it, lowercased; null when no storefront lists it. */
  status: string | null;
  listedAt: number;
  category: string | null;
  metal: string | null;
  words: string;
  eventIds: string[];
}

function readCatalog(events: readonly StoredEvent[], now: number): Map<string, CatalogSku> {
  const skus = new Map<string, CatalogSku>();
  const line = (sku: string, at: number) => {
    let l = skus.get(sku);
    if (!l) skus.set(sku, (l = { sku, title: null, priceCents: null, onHand: null, onHandAt: Number.NEGATIVE_INFINITY, firstSeen: at, status: null, listedAt: Number.NEGATIVE_INFINITY, category: null, metal: null, words: "", eventIds: [] }));
    l.firstSeen = Math.min(l.firstSeen, at);
    return l;
  };
  const reading = (l: CatalogSku, q: number | null, at: number) => {
    if (q !== null && at >= l.onHandAt) {
      l.onHand = q;
      l.onHandAt = at;
    }
  };
  const sorted = [...events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  for (const event of sorted) {
    // Catalog facts and stock readings past the retention window are read from the fields it kept (DURABLE_FIELDS).
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at > now) continue;
    const p = e.payload;
    if (e.type === "product.updated") {
      const tags = Array.isArray(p.tags) ? (p.tags as unknown[]).flatMap((t) => str(t) ?? []) : [];
      const words = [str(p.title) ?? "", str(p.productType) ?? "", ...tags].join(" ");
      const status = (str(p.status) ?? "active").toLowerCase();
      for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
        if (!isObject(v)) continue;
        const sku = str(v.sku);
        if (!sku) continue;
        const l = line(sku, at);
        l.title = str(p.title) ?? l.title;
        l.priceCents = nonNegInt(v.priceCents) ?? l.priceCents;
        l.words = words;
        if (at >= l.listedAt) {
          l.status = status;
          l.listedAt = at;
        }
        reading(l, int(v.inventoryQuantity), at);
        l.eventIds.push(e.id);
      }
      continue;
    }
    const sku = str(p.sku);
    if (!sku) continue;
    const l = line(sku, at);
    l.title ??= str(p.title);
    l.eventIds.push(e.id);
    if (e.type === "inventory.counted") reading(l, nonNegInt(p.onHand), at);
    else {
      l.priceCents ??= nonNegInt(p.retailPriceCents);
      const category = str(p.category);
      if (category && (CATEGORIES as readonly string[]).includes(category)) l.category = category;
      const metal = str(p.metal);
      if (metal && (METALS as readonly string[]).includes(metal)) l.metal = metal;
    }
  }
  return skus;
}

interface SaleLine {
  eventId: string;
  system: string;
  at: number;
  day: string;
  online: boolean;
  sku: string;
  quantity: number;
  cents: number;
}

function readSaleLines(events: readonly StoredEvent[], timeZone: string, now: number): { lines: SaleLine[]; firstAt: number | null; systems: Set<string>; onlineSystems: Set<string> } {
  const lines: SaleLine[] = [];
  const seen = new Set<string>();
  const systems = new Set<string>();
  const onlineSystems = new Set<string>();
  let firstAt: number | null = null;
  for (const event of events) {
    // An old sale is read from the fields retention kept of it (DURABLE_FIELDS), the same as a new one.
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || e.type !== "sale.completed" || Number.isNaN(at) || at >= now) continue;
    const p = e.payload;
    // A sale is keyed by its order: the same order seen twice is counted once.
    const key = `${e.source}\u0000${str(p.saleId) ?? e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    firstAt = firstAt === null ? at : Math.min(firstAt, at);
    const online = str(p.channel) === "online";
    systems.add(e.source);
    if (online) onlineSystems.add(e.source);
    const day = localDay(at, timeZone);
    for (const raw of Array.isArray(p.lines) ? (p.lines as unknown[]) : []) {
      if (!isObject(raw)) continue;
      const sku = str(raw.sku);
      const quantity = nonNegInt(raw.quantity);
      if (!sku || quantity === null || quantity === 0) continue;
      const unit = nonNegInt(raw.unitPriceCents) ?? 0;
      const discount = nonNegInt(raw.discountCents) ?? 0;
      lines.push({ eventId: e.id, system: e.source, at, day, online, sku, quantity, cents: Math.max(0, unit * quantity - discount) });
    }
  }
  return { lines, firstAt, systems, onlineSystems };
}

interface AnalyticsRow {
  eventId: string;
  system: string;
  day: string;
  itemId: string;
  itemName: string | null;
  views: number;
  added: number;
  purchased: number;
  revenueCents: number;
  thresholded: boolean;
}

function readAnalytics(events: readonly StoredEvent[]): { rows: AnalyticsRow[]; unreadable: number } {
  const rows: AnalyticsRow[] = [];
  let unreadable = 0;
  for (const e of latestAnalyticsRows(events)) {
    const p = e.payload;
    const itemId = str(p.itemId);
    // A row is dated by its property's day, as GA4 reports it.
    if (!isDayText(p.day) || !itemId) {
      unreadable++;
      continue;
    }
    if (itemId === "(not set)") continue;
    rows.push({
      eventId: e.id,
      system: e.source,
      day: p.day,
      itemId,
      itemName: str(p.itemName),
      views: nonNegInt(p.views) ?? 0,
      added: nonNegInt(p.addedToCart) ?? 0,
      purchased: nonNegInt(p.purchased) ?? 0,
      revenueCents: nonNegInt(p.revenueCents) ?? 0,
      thresholded: p.thresholded === true,
    });
  }
  return { rows, unreadable };
}

// ---------------------------------------------------------------------------
// Figures

interface Tally {
  views: number;
  added: number;
  purchased: number;
  analyticsRevenue: number;
  units: number;
  onlineUnits: number;
  revenue: number;
  onlineRevenue: number;
}

const zero = (): Tally => ({ views: 0, added: 0, purchased: 0, analyticsRevenue: 0, units: 0, onlineUnits: 0, revenue: 0, onlineRevenue: 0 });

function figures(t: Tally): ProductFigures {
  return {
    views: t.views,
    addedToCart: t.added,
    purchased: t.purchased,
    analyticsRevenueCents: t.analyticsRevenue,
    units: t.units,
    onlineUnits: t.onlineUnits,
    revenueCents: t.revenue,
    onlineRevenueCents: t.onlineRevenue,
    addToCartRate: ratio(t.added, t.views),
    purchaseRate: ratio(t.purchased, t.views),
    tooFewToJudge: t.purchased < PRODUCT_MIN_PURCHASES || t.views < PRODUCT_MIN_VIEWS,
  };
}

type Window = "w7" | "p7" | "w28" | "p28";
const WINDOWS: readonly Window[] = ["w7", "p7", "w28", "p28"];

function periodsOf(tallies: Record<Window, Tally>): ProductPeriods {
  return { last7: { current: figures(tallies.w7), previous: figures(tallies.p7) }, last28: { current: figures(tallies.w28), previous: figures(tallies.p28) } };
}

function addTally(into: Tally, from: Tally): void {
  for (const k of Object.keys(into) as (keyof Tally)[]) into[k] += from[k];
}

// ---------------------------------------------------------------------------
// The report

/** The findings an inventory rule raised for a SKU are `rec_inventory_<key>_<sku>_<day>`; the SKU, or null for another rule's. */
export function skuOfFinding(id: string, key: "reorder" | "aged"): string | null {
  const prefix = `rec_inventory_${key}_`;
  if (!id.startsWith(prefix) || id.length < prefix.length + 12) return null;
  const day = id.slice(-10);
  if (id[id.length - 11] !== "_" || !isDayText(day)) return null;
  return id.slice(prefix.length, -11) || null;
}

/** The days a report reads: GA4 rows from a day before the lookback to a day after yesterday, as ad rows are read. */
export function productWindows(now: Date, timeZone: string): { analytics: { from: string; to: string }; sales: { from: string; to: string }; catalog: { from: string; to: string } } {
  const today = localDay(now.getTime(), timeZone);
  const start = Date.parse(dayBounds(addDays(today, -PRODUCT_LOOKBACK_DAYS), timeZone).from);
  const end = Date.parse(dayBounds(today, timeZone).to);
  const at = now.getTime();
  return {
    analytics: { from: new Date(start - DAY_MS).toISOString(), to: new Date(end + DAY_MS).toISOString() },
    sales: { from: new Date(at - PRODUCT_SALES_HISTORY_DAYS * DAY_MS).toISOString(), to: new Date(at + 1).toISOString() },
    catalog: { from: new Date(at - PRODUCT_CATALOG_DAYS * DAY_MS).toISOString(), to: new Date(at + 1).toISOString() },
  };
}

/** Builds the report as of `generatedAt`. Pure: the same events and settings give the same report. */
export function buildProductPerformance(input: ProductPerformanceInput): ProductPerformance {
  const now = Date.parse(input.generatedAt);
  if (Number.isNaN(now)) throw new RangeError("generatedAt must be a time");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const coverDays = input.settings?.coverDays ?? PRODUCT_COVER_DAYS;
  if (!Number.isInteger(coverDays) || coverDays < PRODUCT_COVER_DAYS_RANGE.min || coverDays > PRODUCT_COVER_DAYS_RANGE.max) {
    throw new RangeError(`coverDays must be a whole number from ${PRODUCT_COVER_DAYS_RANGE.min} to ${PRODUCT_COVER_DAYS_RANGE.max}`);
  }
  const tz = input.timeZone;
  const today = localDay(now, tz);
  const span = (back: number, days: number): DaySpan => ({ fromDay: addDays(today, -back), toDay: addDays(today, -back + days - 1) });
  const periods = { last7: { current: span(7, 7), previous: span(14, 7) }, last28: { current: span(28, 28), previous: span(56, 28) } };
  const windowsOf = (day: string): Window[] => {
    const out: Window[] = [];
    const inSpan = (s: DaySpan) => day >= s.fromDay && day <= s.toDay;
    if (inSpan(periods.last7.current)) out.push("w7");
    if (inSpan(periods.last7.previous)) out.push("p7");
    if (inSpan(periods.last28.current)) out.push("w28");
    if (inSpan(periods.last28.previous)) out.push("p28");
    return out;
  };

  const catalog = readCatalog(input.catalog.events, now);
  const index = analyticsItemIndex(input.catalog.events);
  const sales = readSaleLines(input.sales.events, tz, now);
  const analytics = readAnalytics(input.analytics.events);
  const rows = analytics.rows.filter((r) => windowsOf(r.day).length > 0);

  // Pieces: a product GA4 reports as a whole is one piece with all its SKUs; every other SKU is its own; an item the
  // catalog doesn't know is a piece of its own, with no stock or store sales.
  interface Draft {
    id: string;
    kind: ProductPiece["kind"];
    skus: Set<string>;
    itemIds: Set<string>;
    matchedBy: Set<NonNullable<ProductPiece["matchedBy"]>>;
    title: string | null;
    itemName: string | null;
    tallies: Record<Window, Tally>;
    eventIds: string[];
  }
  const drafts = new Map<string, Draft>();
  const draft = (id: string, kind: Draft["kind"]) => {
    let d = drafts.get(id);
    if (!d) drafts.set(id, (d = { id, kind, skus: new Set(), itemIds: new Set(), matchedBy: new Set(), title: null, itemName: null, tallies: { w7: zero(), p7: zero(), w28: zero(), p28: zero() }, eventIds: [] }));
    return d;
  };
  const matches = rows.map((r) => ({ row: r, match: index.match(r.itemId, r.itemName) }));
  const wholeProducts = new Map<string, string>();
  for (const { match } of matches) {
    if (match && (match.by === "product" || match.by === "title") && match.product && match.skus.length > 1) {
      for (const sku of match.skus) wholeProducts.set(sku, `product:${match.product.key}`);
    }
  }
  const pieceOfSku = (sku: string): Draft => {
    const whole = wholeProducts.get(sku);
    if (whole) {
      const d = draft(whole, "product");
      const product = index.productOf(sku);
      if (product) for (const s of product.skus) d.skus.add(s);
      d.title ??= product?.title ?? null;
      return d;
    }
    const d = draft(sku, "sku");
    d.skus.add(sku);
    return d;
  };
  for (const { row, match } of matches) {
    let d: Draft;
    if (match) {
      d = pieceOfSku(match.skus[0]!);
      d.matchedBy.add(match.by);
    } else {
      d = draft(`item:${row.itemId}`, "analytics_item");
      d.matchedBy.add("unmatched");
    }
    d.itemIds.add(row.itemId);
    d.itemName ??= row.itemName;
    d.eventIds.push(row.eventId);
    for (const w of windowsOf(row.day)) {
      const t = d.tallies[w];
      t.views += row.views;
      t.added += row.added;
      t.purchased += row.purchased;
      t.analyticsRevenue += row.revenueCents;
    }
  }
  const lastSale = new Map<string, number>();
  for (const l of sales.lines) {
    lastSale.set(l.sku, Math.max(lastSale.get(l.sku) ?? l.at, l.at));
    const w = windowsOf(l.day);
    if (!w.length) continue;
    const d = pieceOfSku(l.sku);
    if (d.eventIds.length < CITED * 4) d.eventIds.push(l.eventId);
    for (const k of w) {
      const t = d.tallies[k];
      t.units += l.quantity;
      t.revenue += l.cents;
      if (l.online) {
        t.onlineUnits += l.quantity;
        t.onlineRevenue += l.cents;
      }
    }
  }
  // Listed pieces with stock show even with no views or sales, so dead weight and slow stock have somewhere to be.
  for (const c of catalog.values()) if (c.status !== null && !UNLISTED.has(c.status) && (c.onHand ?? 0) > 0) pieceOfSku(c.sku);

  const historyReaches = sales.firstAt !== null && sales.firstAt <= now - PRODUCT_DEAD_DAYS * DAY_MS;
  const pieces: ProductPiece[] = [...drafts.values()].map((d) => {
    const skus = [...d.skus].sort();
    const known = skus.map((s) => catalog.get(s)).filter((c): c is CatalogSku => c !== undefined);
    const p = periodsOf(d.tallies);
    const onHandKnown = known.filter((c) => c.onHand !== null);
    const onHand = onHandKnown.length ? onHandKnown.reduce((n, c) => n + Math.max(0, c.onHand!), 0) : null;
    const t28 = p.last28.current;
    const daysOfCover = onHand !== null && t28.units > 0 ? Math.round((onHand / (t28.units / 28)) * 10) / 10 : null;
    const last = skus.reduce<number | null>((m, s) => (lastSale.has(s) ? Math.max(m ?? 0, lastSale.get(s)!) : m), null);
    const words = [d.title ?? "", ...known.map((c) => `${c.title ?? ""} ${c.words}`), d.itemName ?? ""].join(" ");
    const price = known.find((c) => c.priceCents !== null && c.priceCents > 0)?.priceCents ?? (t28.units > 0 && t28.revenueCents > 0 ? Math.round(t28.revenueCents / t28.units) : t28.purchased > 0 && t28.analyticsRevenueCents > 0 ? Math.round(t28.analyticsRevenueCents / t28.purchased) : null);
    const matchedBy = d.matchedBy.size ? ([...d.matchedBy].sort()[0] as ProductPiece["matchedBy"]) : null;
    return {
      id: d.id,
      kind: d.kind,
      skus,
      itemIds: [...d.itemIds].sort(),
      matchedBy,
      title: d.title ?? known.find((c) => c.title)?.title ?? d.itemName,
      category: known.find((c) => c.category)?.category ?? categoryOf(words),
      metal: known.find((c) => c.metal)?.metal ?? metalOf(words),
      priceCents: price,
      onHand,
      daysOfCover,
      lastSaleAt: last === null ? null : new Date(last).toISOString(),
      daysSinceLastSale: last === null ? null : Math.floor((now - last) / DAY_MS),
      listed: known.some((c) => c.status !== null && !UNLISTED.has(c.status)),
      periods: p,
      eventIds: [...new Set([...d.eventIds, ...known.flatMap((c) => c.eventIds.slice(-2))])].slice(0, CITED),
    };
  });
  pieces.sort(
    (a, b) =>
      b.periods.last28.current.revenueCents - a.periods.last28.current.revenueCents ||
      b.periods.last28.current.views - a.periods.last28.current.views ||
      (b.onHand ?? 0) - (a.onHand ?? 0) ||
      a.id.localeCompare(b.id),
  );
  const storeTallies: Record<Window, Tally> = { w7: zero(), p7: zero(), w28: zero(), p28: zero() };
  for (const d of drafts.values()) for (const w of WINDOWS) addTally(storeTallies[w], d.tallies[w]);
  const store = periodsOf(storeTallies);

  // Rollups by category and metal, over the last 28 days against the 28 before.
  const rollup = (keyOf: (p: ProductPiece) => string): ProductRollup[] => {
    const by = new Map<string, { pieces: number; onHand: number; current: Tally; previous: Tally }>();
    for (const piece of pieces) {
      const key = keyOf(piece);
      const r = by.get(key) ?? { pieces: 0, onHand: 0, current: zero(), previous: zero() };
      const d = drafts.get(piece.id)!;
      r.pieces++;
      r.onHand += piece.onHand ?? 0;
      addTally(r.current, d.tallies.w28);
      addTally(r.previous, d.tallies.p28);
      by.set(key, r);
    }
    return [...by.entries()]
      .map(([key, r]) => ({ key, pieces: r.pieces, onHand: r.onHand, last28: { current: figures(r.current), previous: figures(r.previous) } }))
      .sort((a, b) => b.last28.current.revenueCents - a.last28.current.revenueCents || b.last28.current.views - a.last28.current.views || a.key.localeCompare(b.key));
  };

  // Callouts, from the last 28 days.
  const s28 = store.last28.current;
  const storeJudged = !s28.tooFewToJudge;
  const viewed = pieces.map((p) => p.periods.last28.current.views).filter((v) => v > 0).sort((a, b) => a - b);
  const medianViews = viewed.length ? nearestRank(viewed, 0.5) : null;
  const reorder = new Set(input.raised?.reorder ?? []);
  const aged = new Set(input.raised?.agedStock ?? []);
  const nameOf = (p: ProductPiece) => (p.title ? (p.kind === "sku" ? `${p.title} (${p.id})` : p.title) : p.kind === "analytics_item" ? p.itemIds[0]! : p.id);
  const callouts: ProductCallout[] = [];
  const callout = (piece: ProductPiece, kind: ProductCalloutKind, rateName: ProductRateName, baseCents: number, baseLabel: string, why: string, nextStep: string, alsoRaisedBy: string[] = []) => {
    const r = PRODUCT_RATES[rateName];
    const valueCents = Math.round(baseCents * r.rate);
    if (!(baseCents > 0) || valueCents <= 0) return;
    callouts.push({
      id: `ppc_${stableDigest(`${kind}\u0000${piece.id}`)}`,
      kind,
      piece: piece.id,
      title: nameOf(piece),
      skus: piece.skus,
      why,
      nextStep: alsoRaisedBy.length ? `${nextStep} ${alsoRaisedBy.map((rule) => RAISED_WORDS[rule]).join(" ")}` : nextStep,
      baseCents,
      baseLabel,
      rate: r.rate,
      rateName,
      rateLabel: r.label,
      valueCents,
      formula: `${dollars(baseCents)} ${baseLabel} × ${pctText(r.rate)} (${r.label}) = ${dollars(valueCents)}`,
      daysOfCover: piece.daysOfCover,
      onHand: piece.onHand,
      units28: piece.periods.last28.current.units,
      priceCents: piece.priceCents,
      alsoRaisedBy,
      eventIds: piece.eventIds,
    });
  };
  for (const piece of pieces) {
    const f = piece.periods.last28.current;
    const name = nameOf(piece);
    const rate = f.purchaseRate;
    // Push: converts well, but few people see it.
    if (storeJudged && !f.tooFewToJudge && rate !== null && rate >= PRODUCT_PUSH_FACTOR * s28.purchaseRate! && medianViews !== null && f.views < medianViews && !(piece.onHand !== null && piece.onHand <= 0)) {
      const base = f.onlineRevenueCents > 0 ? f.onlineRevenueCents : f.analyticsRevenueCents;
      callout(
        piece,
        "push",
        "productPush",
        base,
        f.onlineRevenueCents > 0 ? "of online sales over the last 28 days" : "of item revenue Google Analytics reports over the last 28 days",
        `${name} turns ${pctText(rate)} of views into purchases, against ${pctText(s28.purchaseRate!)} for the store, but had only ${plural(f.views, "view")} in 28 days (the median piece had ${medianViews}).`,
        `Promote ${name}: feature it on the home page and its collection, put it in the next email, and put ad budget behind it.`,
      );
    }
    // Fix the page: many views and adds, few purchases.
    if (storeJudged && f.views >= Math.max(PRODUCT_MIN_VIEWS, medianViews ?? 0) && f.addedToCart >= PRODUCT_FIX_MIN_ADDS && f.addToCartRate !== null && f.addToCartRate >= s28.addToCartRate! && rate !== null && rate <= PRODUCT_FIX_FACTOR * s28.purchaseRate! && piece.priceCents !== null) {
      const left = Math.max(0, f.addedToCart - f.purchased);
      callout(
        piece,
        "fix_page",
        "productFixPage",
        left * piece.priceCents,
        `left in carts over the last 28 days (${left} adds not bought at ${dollars(piece.priceCents)})`,
        `${name} had ${plural(f.views, "view")} and ${plural(f.addedToCart, "add")} to cart in 28 days but only ${plural(f.purchased, "purchase")}: ${pctText(rate)} of views bought, against ${pctText(s28.purchaseRate!)} for the store.`,
        `Check ${name}'s page: its price against similar pieces, its photos, sizing and ring-size help, and the shipping cost and time shown at checkout.`,
      );
    }
    // Restock: a strong seller about to sell out.
    if (f.units >= PRODUCT_STRONG_UNITS && piece.daysOfCover !== null && piece.daysOfCover < coverDays && piece.priceCents !== null) {
      const also = piece.skus.some((s) => reorder.has(s)) ? ["inventory.reorder"] : [];
      callout(
        piece,
        "restock",
        "productRestock",
        f.units * piece.priceCents,
        `a month of sales at the last 28 days' pace (${f.units} at ${dollars(piece.priceCents)})`,
        piece.onHand === 0
          ? `${name} sold ${f.units} in 28 days and is sold out.`
          : `${name} sold ${f.units} in 28 days and has ${piece.onHand} on hand: about ${piece.daysOfCover} days of cover, under the ${coverDays}-day limit.`,
        `Reorder or remake ${name} now, before it sells out; until it is back, mark it made to order or show when it ships.`,
        also,
      );
    }
    // Dead weight online: listed, viewed, and no sale in PRODUCT_DEAD_DAYS days.
    const stale = piece.daysSinceLastSale !== null ? piece.daysSinceLastSale >= PRODUCT_DEAD_DAYS : historyReaches && piece.skus.every((s) => (catalog.get(s)?.firstSeen ?? now) <= now - PRODUCT_DEAD_DAYS * DAY_MS);
    if (piece.listed && f.views > 0 && piece.onHand !== null && piece.onHand > 0 && stale && piece.priceCents !== null) {
      const also = piece.skus.some((s) => aged.has(s)) ? ["inventory.aged-stock"] : [];
      callout(
        piece,
        "dead_weight",
        "productDeadWeight",
        piece.onHand * piece.priceCents,
        `of stock at its price (${piece.onHand} at ${dollars(piece.priceCents)})`,
        `${name} is listed and had ${plural(f.views, "view")} in 28 days, but ${piece.daysSinceLastSale === null ? "no sale on record" : `no sale in ${piece.daysSinceLastSale} days`}, with ${piece.onHand} on hand.`,
        `Refresh ${name}'s listing (new photos, a better title, a lower price), move it to the case or another channel, or mark it down.`,
        also,
      );
    }
  }
  const list = (kind: ProductCalloutKind): ProductCalloutList => {
    const of = callouts.filter((c) => c.kind === kind).sort((a, b) => b.valueCents - a.valueCents || a.id.localeCompare(b.id));
    return { items: of.slice(0, Math.max(1, input.calloutsShown ?? PRODUCT_CALLOUTS_SHOWN)), count: of.length, valueCents: of.reduce((n, c) => n + c.valueCents, 0) };
  };

  const sources = {
    analytics: [...new Set(rows.map((r) => r.system))].sort(),
    storefronts: [...sales.onlineSystems].sort(),
    catalog: [...new Set(input.catalog.events.filter((e) => e.type === "product.updated").map((e) => e.source))].sort(),
  };
  const missing: string[] = [];
  if (!sources.analytics.length) missing.push(`Google Analytics has reported no product views for the last ${PRODUCT_LOOKBACK_DAYS} days, so there are no views, adds to cart or purchase rates: connect Google Analytics with ecommerce events on the storefront.`);
  if (!sources.storefronts.length) missing.push(`No online sales in the last ${PRODUCT_SALES_HISTORY_DAYS} days, so units and revenue are the store's other channels only, or none.`);
  if (!sources.catalog.length) missing.push("No storefront catalog has synced, so which pieces are listed online isn't known and dead weight can't be called out.");
  const unmatched = pieces.filter((p) => p.kind === "analytics_item");
  if (unmatched.length && sources.catalog.length) missing.push(`${plural(unmatched.length, "item")} Google Analytics reports didn't match a SKU in the catalog, so ${unmatched.length === 1 ? "it has" : "they have"} no stock or store sales beside ${unmatched.length === 1 ? "it" : "them"}: ${unmatched.slice(0, 5).map((p) => p.itemIds[0]).join(", ")}${unmatched.length > 5 ? ", ..." : ""}.`);
  if (!storeJudged && sources.analytics.length) missing.push(`The store had ${plural(s28.purchased, "purchase")} and ${plural(s28.views, "view")} in Google Analytics over the last 28 days, too few to judge (${PRODUCT_MIN_PURCHASES} and ${PRODUCT_MIN_VIEWS} needed), so no piece is called out to push or fix yet.`);
  if (rows.some((r) => r.thresholded)) missing.push("Google Analytics withheld some rows to protect small groups of visitors, so its figures are a floor.");
  if (analytics.unreadable) missing.push(`${plural(analytics.unreadable, "Google Analytics row")} couldn't be read (no day, or raw data cleared) and ${analytics.unreadable === 1 ? "is" : "are"} left out.`);
  const truncated = input.analytics.truncated || input.sales.truncated || input.catalog.truncated;
  if (truncated) missing.push(`More than ${PRODUCT_MAX_EVENTS} records of one kind were read; only the first were, so the figures are a floor.`);

  const cited = [...new Set(pieces.flatMap((p) => p.eventIds))];
  const status: ProductPerformance["status"] = !sources.analytics.length && !sources.storefronts.length && !sources.catalog.length ? "no_data" : truncated ? "partial" : "ok";
  const report: Omit<ProductPerformance, "text"> = {
    organizationId: input.organizationId,
    generatedAt: new Date(now).toISOString(),
    timeZone: tz,
    status,
    periods,
    sources,
    settings: { coverDays, minPurchases: PRODUCT_MIN_PURCHASES, minViews: PRODUCT_MIN_VIEWS, strongUnits: PRODUCT_STRONG_UNITS, deadDays: PRODUCT_DEAD_DAYS, pushFactor: PRODUCT_PUSH_FACTOR, fixFactor: PRODUCT_FIX_FACTOR, fixMinAdds: PRODUCT_FIX_MIN_ADDS },
    store,
    medianViews,
    pieces: pieces.slice(0, input.piecesShown ?? PRODUCT_PIECES_SHOWN),
    count: pieces.length,
    rollups: { category: rollup((p) => p.category), metal: rollup((p) => p.metal) },
    callouts: { push: list("push"), fixPage: list("fix_page"), restock: list("restock"), deadWeight: list("dead_weight") },
    rates: { ...PRODUCT_RATES },
    missing,
    notes: [
      "Periods are whole days on the store's clock, ending yesterday. Google Analytics rows count on their property's own day, each at its latest version.",
      `Views, adds to cart, purchases and item revenue are Google Analytics' own; units and revenue are the store's own sales (every channel, and online apart). Rates resting on fewer than ${PRODUCT_MIN_PURCHASES} purchases or ${PRODUCT_MIN_VIEWS} views are marked too few to judge.`,
      `Days of cover are what is on hand over the last 28 days' pace in every channel. A strong seller sold ${PRODUCT_STRONG_UNITS} or more in those days.`,
      "Every estimate is a base amount times a named rate; the rates are planning figures until the store's own data can say. Every next step is a suggestion: KaratOS sends nothing and changes nothing at the storefront.",
    ],
    citation: { eventIds: cited.slice(0, 200), systems: [...new Set([...sources.analytics, ...sales.systems, ...sources.catalog])].sort() },
  };
  return { ...report, text: productText(report) };
}

/** What the next step says when an inventory rule has raised the same piece. */
const RAISED_WORDS: Readonly<Record<string, string>> = {
  "inventory.reorder": "The reorder rule has raised it too: one reorder covers both.",
  "inventory.aged-stock": "The aged-stock rule has raised it too: one decision covers both.",
};

// ---------------------------------------------------------------------------
// Text

const CALLOUT_HEADINGS: Readonly<Record<ProductCalloutKind, string>> = {
  push: "Push",
  fix_page: "Fix the page",
  restock: "Restock before it sells out",
  dead_weight: "Dead weight online",
};

const rateText = (r: number | null) => (r === null ? "no views" : pctText(r));

function figuresText(f: ProductFigures): string {
  const rates = f.views ? `, ${rateText(f.addToCartRate)} added to cart, ${rateText(f.purchaseRate)} bought${f.tooFewToJudge ? " (too few to judge)" : ""}` : "";
  return `${plural(f.views, "view")}${rates}; ${plural(f.units, "unit")} sold for ${dollars(f.revenueCents)} (${f.onlineUnits} online for ${dollars(f.onlineRevenueCents)}); Google Analytics reports ${plural(f.purchased, "purchase")} for ${dollars(f.analyticsRevenueCents)}`;
}

function calloutLines(r: Omit<ProductPerformance, "text">, shown = 3): string[] {
  const lines: string[] = [];
  for (const [kind, l] of [
    ["push", r.callouts.push],
    ["fix_page", r.callouts.fixPage],
    ["restock", r.callouts.restock],
    ["dead_weight", r.callouts.deadWeight],
  ] as const) {
    if (!l.count) continue;
    lines.push(`${CALLOUT_HEADINGS[kind]}: ${plural(l.count, "piece")}, about ${dollars(l.valueCents)}.`);
    for (const c of l.items.slice(0, shown)) lines.push(`- ${c.why} ${c.nextStep} (${c.formula})`);
  }
  return lines;
}

function productText(r: Omit<ProductPerformance, "text">): string {
  if (r.status === "no_data") return ["Product performance: nothing to go on yet.", ...r.missing].join("\n");
  const p = r.periods;
  const lines = [`Product performance, last 28 days (${p.last28.current.fromDay} to ${p.last28.current.toDay}, whole days to yesterday): ${plural(r.count, "piece")}.`];
  lines.push(`The store: ${figuresText(r.store.last28.current)}.`);
  lines.push(`The 28 days before: ${figuresText(r.store.last28.previous)}.`);
  lines.push(`Last 7 days: ${figuresText(r.store.last7.current)}.`);
  const top = r.pieces.filter((x) => x.periods.last28.current.revenueCents > 0 || x.periods.last28.current.views > 0).slice(0, 5);
  if (top.length) lines.push(`Top pieces: ${top.map((x) => `${x.title ?? x.id} ${dollars(x.periods.last28.current.revenueCents)}, ${plural(x.periods.last28.current.views, "view")}`).join("; ")}.`);
  const cats = r.rollups.category.filter((c) => c.last28.current.revenueCents > 0 || c.last28.current.views > 0).slice(0, 5);
  if (cats.length) lines.push(`By category: ${cats.map((c) => `${c.key.replace(/_/g, " ")} ${dollars(c.last28.current.revenueCents)}`).join(", ")}.`);
  const metals = r.rollups.metal.filter((c) => c.last28.current.revenueCents > 0 || c.last28.current.views > 0).slice(0, 5);
  if (metals.length) lines.push(`By metal: ${metals.map((c) => `${c.key} ${dollars(c.last28.current.revenueCents)}`).join(", ")}.`);
  const calls = calloutLines(r);
  lines.push(...(calls.length ? calls : ["No piece to push, fix, restock or clear right now."]));
  lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, ask and agents

/** The brief's product section: the last 28 days in a line and the top callouts. */
export interface BriefProductPerformance {
  text: string;
  last28: ProductFigures;
  counts: Record<ProductCalloutKind, number>;
  /** The callouts with the most at stake, up to five. */
  top: ProductCallout[];
}

/** The callouts of every kind, most at stake first. */
export function allCallouts(r: ProductPerformance): ProductCallout[] {
  return [...r.callouts.push.items, ...r.callouts.fixPage.items, ...r.callouts.restock.items, ...r.callouts.deadWeight.items].sort((a, b) => b.valueCents - a.valueCents || a.id.localeCompare(b.id));
}

/** The report as the brief shows it, or null when there is no GA4 or storefront data, so a store without them isn't told so daily. */
export function briefProductPerformance(r: ProductPerformance): BriefProductPerformance | null {
  if (r.status === "no_data" || (!r.sources.analytics.length && !r.sources.storefronts.length)) return null;
  const f = r.store.last28.current;
  const top = allCallouts(r).slice(0, 5);
  const counts = { push: r.callouts.push.count, fix_page: r.callouts.fixPage.count, restock: r.callouts.restock.count, dead_weight: r.callouts.deadWeight.count };
  const line = `Online products, last 28 days: ${figuresText(f)}. ${counts.push} to push, ${counts.fix_page} to fix, ${counts.restock} to restock, ${counts.dead_weight} dead weight.`;
  return { text: [line, ...top.map((c) => `- ${CALLOUT_HEADINGS[c.kind]}: ${c.why} ${c.nextStep} (about ${dollars(c.valueCents)})`)].join("\n"), last28: f, counts, top };
}

/** Phrases that make a question one about product performance, as whole words. */
const PRODUCT_PHRASES = ["selling online", "sells online", "sell online", "sold online", "selling best online", "product performance", "products performance", "best selling products", "best selling pieces", "product page", "product pages", "dead weight"];
/** Words that name a piece. */
const PRODUCT_NOUNS = new Set(["product", "products", "piece", "pieces", "item", "items", "sku", "skus", "listing", "listings", "style", "styles"]);
/** Words that, with a piece word, ask how pieces do online or which to act on. */
const PRODUCT_ASKS = new Set(["push", "promote", "promoting", "feature", "featuring", "performing", "performance", "perform", "convert", "converting", "conversion", "conversions", "views", "viewed", "online", "website", "best", "worst", "fix", "selling", "sells"]);

/** Text as plain words padded with spaces: letters and digits kept, every run of anything else one space. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/**
 * True when text asks which pieces to push, fix or restock, or how pieces sell online ("which products should we
 * push?", "what's selling online?", "which pieces convert best?"), as plain words, never a pattern.
 */
export function asksProductPerformance(text: string): boolean {
  const s = spaced(text);
  if (PRODUCT_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  const words = s.trim().split(" ");
  return words.some((w) => PRODUCT_NOUNS.has(w)) && words.some((w) => PRODUCT_ASKS.has(w));
}

/** The report's facts for an answer, each cited. */
export function productFacts(r: ProductPerformance): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  if (!r.citation.eventIds.length) return [];
  const f = r.store.last28.current;
  return [
    { label: "product views, last 28 days", value: f.views, unit: "count", citation: r.citation },
    { label: "purchases Google Analytics reports, last 28 days", value: f.purchased, unit: "count", citation: r.citation },
    { label: "units sold online, last 28 days", value: f.onlineUnits, unit: "count", citation: r.citation },
    { label: "online revenue the store recorded, last 28 days", value: f.onlineRevenueCents, unit: "cents", citation: r.citation },
  ];
}

/** The report's text with its citation, for an answer. */
export function productAnswerText(r: ProductPerformance): string {
  return r.citation.eventIds.length ? `${r.text}\nBased on ${cite(r.citation)}.` : r.text;
}

/** The report's one short line, for agents. */
export function productLine(r: ProductPerformance): string {
  const c = r.callouts;
  return `Products, last 28 days: ${figuresText(r.store.last28.current)}; ${c.push.count} to push, ${c.fixPage.count} to fix, ${c.restock.count} to restock, ${c.deadWeight.count} dead weight.`;
}

// ---------------------------------------------------------------------------
// Threshold calibration

/** One spell a piece was out of stock: from a reading at or under zero to the next reading above it, in whole days. */
export interface StockOutSpell {
  sku: string;
  days: number;
  /** False when the piece is still out at `to`. */
  ended: boolean;
}

/**
 * Each spell a piece spent out of stock that started in [from, to): from its first reading at or under zero after
 * one above it (or its first reading) to its next reading above zero, rounded up to whole days. How long a restock
 * takes, for PRODUCT_COVER_DAYS: a reorder placed with fewer days of cover than that arrives after the piece sells out.
 */
export function stockOutSpells(events: readonly StoredEvent[], from: string, to: string): StockOutSpell[] {
  const readings = new Map<string, { at: number; onHand: number }[]>();
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at >= toMs) continue;
    const add = (sku: string | null, q: number | null) => {
      if (sku && q !== null) readings.set(sku, [...(readings.get(sku) ?? []), { at, onHand: q }]);
    };
    if (e.type === "product.updated") {
      for (const v of Array.isArray(e.payload.variants) ? (e.payload.variants as unknown[]) : []) if (isObject(v)) add(str(v.sku), int(v.inventoryQuantity));
    } else if (e.type === "inventory.counted") add(str(e.payload.sku), int(e.payload.onHand));
  }
  const out: StockOutSpell[] = [];
  for (const sku of [...readings.keys()].sort()) {
    const list = readings.get(sku)!.sort((a, b) => a.at - b.at);
    let since: number | null = null;
    for (const r of list) {
      if (r.onHand <= 0 && since === null) since = r.at;
      else if (r.onHand > 0 && since !== null) {
        if (since >= fromMs) out.push({ sku, days: Math.max(1, Math.ceil((r.at - since) / DAY_MS)), ended: true });
        since = null;
      }
    }
    if (since !== null && since >= fromMs) out.push({ sku, days: Math.max(1, Math.ceil((toMs - since) / DAY_MS)), ended: false });
  }
  return out;
}
