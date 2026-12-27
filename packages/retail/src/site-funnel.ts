import type { StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { catalogListingFlags, CATALOG_TYPES, CATALOG_WEBSITES, type CatalogListingFlags } from "./catalog-gaps.js";
import { analyticsItemIndex, latestAnalyticsRows, type PaceRead } from "./sales-pace.js";

/**
 * The website funnel: where online shoppers drop off, so the store can win
 * more of the visitors it already has. A store like this one aims at one to
 * five web sales a day; the funnel shows which step loses the most of them
 * and what fixing it is worth.
 *
 * Steps: sessions → product views → add to cart → checkout started →
 * purchase. Sessions, product views and adds to cart come from Google
 * Analytics 4 (the funnel report: the sessions that had session_start,
 * view_item and add_to_cart). Checkouts started and purchases come from the
 * website store where it reports them (an abandoned checkout not completed,
 * plus each online order: a completed checkout is an order), else from GA4's
 * begin_checkout and purchase sessions. Each step is shown with its count and
 * its step conversion (its count over the step before's) over the last 7, 28
 * and 90 whole store days, against the same number of days before.
 *
 * Splits by device, channel group, source / medium and landing page are
 * GA4's (the website store doesn't say a visitor's device or landing page),
 * every step from GA4 so a split's rates read the same way; and by product,
 * views to adds to cart to purchases, from GA4's item rows.
 *
 * The diagnosis is a short list of named rules over the last 28 days, each
 * with its evidence: the biggest drop against the store's own past
 * (FUNNEL_DROP_ALERT_PERCENT), a step below a planning benchmark (labelled
 * as such, never a measured statistic), pieces with many views and few adds
 * to cart (with catalog gaps' listing flags), mobile far below desktop at
 * checkout, a channel that brings sessions but no carts, and a landing page
 * shoppers leave without engaging. Each fix is valued as sessions × (the
 * better rate − the current rate) × the average order, where both rates are
 * purchases per session and the better one is the store's own (its own past,
 * desktop, the store as a whole) or, for the benchmark rule, the benchmark's
 * low end. Pure and read-only: nothing is changed on the website, in GA4 or
 * anywhere else. See docs/website-funnel.md.
 */

// ---------------------------------------------------------------------------
// Settings and constants

/** The funnel's steps, in order. */
export const FUNNEL_STEPS = ["sessions", "product_view", "add_to_cart", "checkout", "purchase"] as const;
export type SiteFunnelStep = (typeof FUNNEL_STEPS)[number];
/** The steps after sessions: each has a step conversion, its count over the step before's. */
export type FunnelRateStep = Exclude<SiteFunnelStep, "sessions">;
export const FUNNEL_RATE_STEPS: readonly FunnelRateStep[] = ["product_view", "add_to_cart", "checkout", "purchase"];

export const FUNNEL_STEP_LABELS: Readonly<Record<SiteFunnelStep, string>> = {
  sessions: "sessions",
  product_view: "product views",
  add_to_cart: "add to cart",
  checkout: "checkout started",
  purchase: "purchase",
};

/** The periods each step is shown over, in whole store days, each against the same number of days before. */
export const SITE_FUNNEL_PERIODS = [7, 28, 90] as const;
export type SiteFunnelPeriodDays = (typeof SITE_FUNNEL_PERIODS)[number];
/** The period the diagnosis and every fix's value are read over. */
export const FUNNEL_DIAGNOSIS_DAYS = 28;
/** The period the daily alert reads. */
export const FUNNEL_ALERT_DAYS = 7;

/** A step's conversion this much lower than the period before, in percent, is a drop worth raising: FUNNEL_DROP_ALERT_PERCENT's default. */
export const FUNNEL_DROP_ALERT_PERCENT = 25;
export const FUNNEL_DROP_ALERT_PERCENT_RANGE = { min: 5, max: 90 } as const;

/** Entries into a step (the step before's count) in each period before its conversion is judged. */
export const FUNNEL_MIN_ENTRIES = 30;
/** Sessions a channel or landing page needs in the period before it is judged. */
export const FUNNEL_MIN_SESSIONS = 100;
/** Views a piece needs in the period before it is judged. */
export const FUNNEL_MIN_PRODUCT_VIEWS = 50;
/** Mobile's step conversion below this share of desktop's is "far below". */
export const FUNNEL_MOBILE_GAP_SHARE = 0.6;
/** A channel whose sessions reach a cart at no more than this share of the store's rate brings sessions but no carts. */
export const FUNNEL_CHANNEL_CART_SHARE = 0.25;
/** A piece whose views turn into carts at less than this share of the store's rate gets many views and few carts. */
export const FUNNEL_PRODUCT_CART_SHARE = 0.5;
/** A landing page whose exit rate is this many points above the store's has a high exit rate. */
export const FUNNEL_EXIT_POINTS = 0.2;
/** Entries into a step, before and after, a money list result needs to be judged. */
export const FUNNEL_RESULT_MIN_ENTRIES = 20;
/** Rows of each split shown, the most sessions (or views) first. */
export const FUNNEL_SPLIT_SHOWN = 20;
export const FUNNEL_PRODUCTS_SHOWN = 25;
/** Fixes of each per-segment rule kept, worth the most first. */
export const FUNNEL_FIXES_PER_RULE = 3;
export const FUNNEL_PRODUCT_FIXES = 5;
/** Days read: two of the longest period, and a day for GA4's days in another time zone. */
export const FUNNEL_READ_DAYS = 2 * 90 + 2;
/** Days of online orders the average order is read over. */
export const FUNNEL_AOV_DAYS = 90;
/** Most events read of each kind. Past it the report says it is partial. */
export const FUNNEL_MAX_EVENTS = 200_000;
const CITED = 20;

/** What the funnel reads. Each keeps what is read past retention (DURABLE_FIELDS). */
export const FUNNEL_ANALYTICS_TYPES = ["analytics.funnel_reported"] as const;
export const FUNNEL_PRODUCT_TYPES = ["analytics.product_views_reported"] as const;
export const FUNNEL_CHECKOUT_TYPES = ["checkout.abandoned"] as const;
export const FUNNEL_SALE_TYPES = ["sale.completed"] as const;
export const FUNNEL_CATALOG_TYPES = CATALOG_TYPES;

/** The website stores whose online orders and abandoned checkouts are the funnel's last two steps. */
const WEBSITES: ReadonlySet<string> = new Set(CATALOG_WEBSITES);

/**
 * The planning benchmark: a range for each step's conversion that a small online jewelry store can plan against, set
 * by KaratOS as a planning figure. It is not a measured industry statistic and cites no study: jewelry is bought
 * rarely and considered long, so its rates run below general retail's. A step below the low end is worth a look; the
 * store's own past is the better measure, and the report leads with it.
 */
export const FUNNEL_BENCHMARK = {
  name: "KaratOS planning range for a small online jewelry store",
  label: "planning benchmark (a planning figure set by KaratOS, not a measured statistic)",
  ranges: {
    product_view: { low: 0.35, high: 0.55 },
    add_to_cart: { low: 0.05, high: 0.12 },
    checkout: { low: 0.35, high: 0.6 },
    purchase: { low: 0.35, high: 0.6 },
  } as Readonly<Record<FunnelRateStep, { low: number; high: number }>>,
} as const;

export interface SiteFunnelSettings {
  /** FUNNEL_DROP_ALERT_PERCENT. */
  dropAlertPercent: number;
}

export const DEFAULT_SITE_FUNNEL_SETTINGS: SiteFunnelSettings = { dropAlertPercent: FUNNEL_DROP_ALERT_PERCENT };

/** Settings checked: a whole number within its bounds. */
export function siteFunnelSettings(settings: Partial<SiteFunnelSettings> = {}): SiteFunnelSettings {
  const out = { ...DEFAULT_SITE_FUNNEL_SETTINGS, ...settings };
  const r = FUNNEL_DROP_ALERT_PERCENT_RANGE;
  if (!Number.isInteger(out.dropAlertPercent) || out.dropAlertPercent < r.min || out.dropAlertPercent > r.max) throw new RangeError(`dropAlertPercent must be a whole number from ${r.min} to ${r.max}`);
  return out;
}

// ---------------------------------------------------------------------------
// Helpers

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** A rate as a percent, to two places: 0.012345 is 1.23%. */
export const pctText = (r: number) => `${(Math.round(r * 10_000) / 100).toFixed(2)}%`;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day as YYYY-MM-DD. */
const isDay = (day: string) => {
  const ms = DAY_RE.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
};
const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);

/** The funnel's counts for one segment over one stretch of days. */
export interface FunnelCounts {
  sessions: number;
  product_view: number;
  add_to_cart: number;
  checkout: number;
  purchase: number;
  /** Engaged sessions (GA4: longer than 10 seconds, a key event, or 2 or more page views); 0 without GA4. */
  engaged: number;
}

const zero = (): FunnelCounts => ({ sessions: 0, product_view: 0, add_to_cart: 0, checkout: 0, purchase: 0, engaged: 0 });
const COUNT_WORDS: Readonly<Record<SiteFunnelStep, [string, string]>> = {
  sessions: ["session", "sessions"],
  product_view: ["product view", "product views"],
  add_to_cart: ["add to cart", "adds to cart"],
  checkout: ["checkout started", "checkouts started"],
  purchase: ["purchase", "purchases"],
};
/** "28 checkouts started": a step's count in words. */
const countOf = (step: SiteFunnelStep, n: number) => plural(n, COUNT_WORDS[step][0], COUNT_WORDS[step][1]);
const previousStep = (step: FunnelRateStep): SiteFunnelStep => FUNNEL_STEPS[FUNNEL_STEPS.indexOf(step) - 1]!;

/** Each step's conversion: its count over the step before's; null when nothing reached the step before. */
export type FunnelRates = Record<FunnelRateStep, number | null>;

export function funnelRates(c: FunnelCounts): FunnelRates {
  return {
    product_view: ratio(c.product_view, c.sessions),
    add_to_cart: ratio(c.add_to_cart, c.product_view),
    checkout: ratio(c.checkout, c.add_to_cart),
    purchase: ratio(c.purchase, c.checkout),
  };
}

// ---------------------------------------------------------------------------
// Reading

/** One GA4 funnel row, at its latest version. */
export interface FunnelRow {
  day: string;
  step: SiteFunnelStep;
  device: string;
  channel: string;
  /** "source / medium", as GA4 writes it; "(not set)" when it gave neither. */
  sourceMedium: string;
  landingPage: string;
  sessions: number;
  engaged: number;
  /** GA4 withheld some of the day's rows to protect small groups, so its counts may be low. */
  thresholded: boolean;
  eventId: string;
  system: string;
}

const STEP_SET: ReadonlySet<string> = new Set(FUNNEL_STEPS);

/**
 * A GA4 funnel row's own key: its property, day, step and dimensions, so a revised row replaces the version before it.
 * A row with no day or step is keyed too, and left out when it is read.
 */
function funnelRowKey(e: StoredEvent): string {
  const p = e.payload;
  return [e.source, str(p.propertyId) ?? "", str(p.day) ?? "", str(p.step) ?? "", str(p.device) ?? "", str(p.channel) ?? "", str(p.source) ?? "", str(p.medium) ?? "", str(p.landingPage) ?? ""].join("\u0000");
}

/** Every GA4 funnel row at its latest version: the one received last, then the higher id. */
export function latestFunnelRows(events: readonly StoredEvent[]): FunnelRow[] {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const e = durableEvent(event);
    if (payloadGone(e) || e.type !== FUNNEL_ANALYTICS_TYPES[0]) continue;
    const key = funnelRowKey(e);
    const known = latest.get(key);
    if (!known || e.receivedAt > known.receivedAt || (e.receivedAt === known.receivedAt && e.id > known.id)) latest.set(key, e);
  }
  const out: FunnelRow[] = [];
  for (const e of latest.values()) {
    const p = e.payload;
    const day = str(p.day) ?? "";
    const step = str(p.step) ?? "";
    const sessions = nonNegInt(p.sessions);
    if (!isDay(day) || !STEP_SET.has(step) || sessions === null) continue;
    const source = str(p.source);
    const medium = str(p.medium);
    out.push({
      day,
      step: step as SiteFunnelStep,
      device: str(p.device) ?? "(not set)",
      channel: str(p.channel) ?? "(not set)",
      sourceMedium: source || medium ? `${source ?? "(not set)"} / ${medium ?? "(not set)"}` : "(not set)",
      landingPage: str(p.landingPage) ?? "(not set)",
      sessions,
      engaged: step === "sessions" ? Math.min(sessions, nonNegInt(p.engagedSessions) ?? 0) : 0,
      thresholded: p.thresholded === true,
      eventId: e.id,
      system: e.source,
    });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.eventId.localeCompare(b.eventId));
}

/** A checkout started or an order, on the website store, on its store day. */
interface StoreMark {
  day: string;
  eventId: string;
  system: string;
}

/** An online order: a StoreMark with its total. */
interface OrderMark extends StoreMark {
  cents: number;
}

/** Abandoned checkouts not completed, at their latest version, by the store day they were started. */
function abandonedCheckouts(events: readonly StoredEvent[], timeZone: string): StoreMark[] {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const e = durableEvent(event);
    if (payloadGone(e) || e.type !== "checkout.abandoned" || !WEBSITES.has(e.source)) continue;
    const id = str(e.payload.checkoutId);
    if (!id) continue;
    const key = `${e.source}\u0000${id}`;
    const known = latest.get(key);
    if (!known || e.occurredAt > known.occurredAt || (e.occurredAt === known.occurredAt && e.id > known.id)) latest.set(key, e);
  }
  const out: StoreMark[] = [];
  for (const e of latest.values()) {
    // A completed checkout is an order, counted as one.
    if (str(e.payload.completedAt)) continue;
    const at = Date.parse(str(e.payload.createdAt) ?? e.occurredAt);
    if (Number.isNaN(at)) continue;
    out.push({ day: localDay(at, timeZone), eventId: e.id, system: e.source });
  }
  return out;
}

/** Online orders from the website store, each once, by the store day they were placed. */
function onlineOrders(events: readonly StoredEvent[], timeZone: string): OrderMark[] {
  const seen = new Set<string>();
  const out: OrderMark[] = [];
  for (const event of events) {
    const e = durableEvent(event);
    if (payloadGone(e) || e.type !== "sale.completed" || !WEBSITES.has(e.source) || str(e.payload.channel) !== "online") continue;
    const key = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const at = Date.parse(e.occurredAt);
    const cents = nonNegInt(e.payload.totalCents);
    if (Number.isNaN(at) || cents === null) continue;
    out.push({ day: localDay(at, timeZone), cents, eventId: e.id, system: e.source });
  }
  return out;
}

/** One GA4 item row, at its latest version. */
interface ItemRow {
  day: string;
  itemId: string;
  itemName: string | null;
  views: number;
  carts: number;
  purchases: number;
  revenueCents: number;
  eventId: string;
}

function itemRows(events: readonly StoredEvent[]): ItemRow[] {
  const out: ItemRow[] = [];
  for (const e of latestAnalyticsRows(events)) {
    if (e.type !== FUNNEL_PRODUCT_TYPES[0]) continue;
    const p = e.payload;
    const day = str(p.day) ?? e.occurredAt.slice(0, 10);
    const itemId = str(p.itemId);
    if (!itemId || !isDay(day)) continue;
    out.push({ day, itemId, itemName: str(p.itemName), views: nonNegInt(p.views) ?? 0, carts: nonNegInt(p.addedToCart) ?? 0, purchases: nonNegInt(p.purchased) ?? 0, revenueCents: typeof p.revenueCents === "number" && Number.isSafeInteger(p.revenueCents) ? p.revenueCents : 0, eventId: e.id });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Where each step comes from

export type FunnelStepSource = "google_analytics" | "website_store";

/** The data a funnel is counted from, read once. */
export interface FunnelData {
  rows: FunnelRow[];
  checkouts: StoreMark[];
  orders: OrderMark[];
  items: ItemRow[];
  /** Where each step's total comes from; null when nothing feeds it. */
  sources: Record<SiteFunnelStep, FunnelStepSource | null>;
}

export interface FunnelDataInput {
  /** analytics.funnel_reported events. */
  funnel: PaceRead;
  /** sale.completed events. */
  sales: PaceRead;
  /** checkout.abandoned events. */
  checkouts: PaceRead;
  /** analytics.product_views_reported events; absent for a reading that doesn't split by product. */
  products?: PaceRead;
  timeZone: string;
}

/** Reads what the funnel counts from, and decides where each step's total comes from. */
export function funnelData(input: FunnelDataInput): FunnelData {
  const rows = latestFunnelRows(input.funnel.events);
  const checkouts = abandonedCheckouts(input.checkouts.events, input.timeZone);
  const orders = onlineOrders(input.sales.events, input.timeZone);
  const items = input.products ? itemRows(input.products.events) : [];
  const ga4 = rows.length > 0;
  // The website store's checkouts, when it reports abandoned ones: a store that reports none (no permission, or none
  // yet) counts checkouts from GA4, where GA4 is connected.
  const storeCheckouts = input.checkouts.events.some((e) => WEBSITES.has(e.source));
  const storeOrders = orders.length > 0;
  const sources: Record<SiteFunnelStep, FunnelStepSource | null> = {
    sessions: ga4 ? "google_analytics" : null,
    product_view: ga4 ? "google_analytics" : null,
    add_to_cart: ga4 ? "google_analytics" : null,
    checkout: storeCheckouts ? "website_store" : ga4 ? "google_analytics" : null,
    purchase: storeOrders ? "website_store" : ga4 ? "google_analytics" : null,
  };
  return { rows, checkouts, orders, items, sources };
}

const inDays = (day: string, from: string, to: string) => day >= from && day <= to;

/** GA4's counts for the rows a filter keeps, over [from, to]. Every step from GA4. */
function ga4Counts(rows: readonly FunnelRow[], from: string, to: string, keep: (r: FunnelRow) => boolean = () => true): FunnelCounts {
  const c = zero();
  for (const r of rows) {
    if (!inDays(r.day, from, to) || !keep(r)) continue;
    c[r.step] += r.sessions;
    c.engaged += r.engaged;
  }
  return c;
}

/** The store's totals over [from, to]: each step from its source (the website store's checkouts and orders where it has them). */
export function funnelTotals(data: FunnelData, from: string, to: string): FunnelCounts {
  const c = ga4Counts(data.rows, from, to);
  if (data.sources.checkout === "website_store") {
    const orders = data.orders.filter((o) => inDays(o.day, from, to)).length;
    c.checkout = data.checkouts.filter((x) => inDays(x.day, from, to)).length + orders;
  }
  if (data.sources.purchase === "website_store") c.purchase = data.orders.filter((o) => inDays(o.day, from, to)).length;
  return c;
}

// ---------------------------------------------------------------------------
// Output

export interface FunnelStepView {
  step: SiteFunnelStep;
  label: string;
  /** Where its count comes from; null when nothing feeds it. */
  source: FunnelStepSource | null;
  count: number | null;
  previousCount: number | null;
  /** Its count over the step before's; null for sessions and when nothing reached the step before. */
  rate: number | null;
  previousRate: number | null;
  /** The rate's change against the period before, as a share of the earlier rate (-0.25 is a quarter lower); null when either is. */
  change: number | null;
  /** Whether both periods had FUNNEL_MIN_ENTRIES or more entries into the step, so its change is judged. */
  judged: boolean;
  /** When nothing feeds it: what is missing. */
  missing?: string;
}

export interface SiteFunnelPeriod {
  days: SiteFunnelPeriodDays;
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
  steps: FunnelStepView[];
  /** Purchases per session: the whole funnel. */
  conversion: number | null;
  previousConversion: number | null;
  /** Online orders a day, from the step's source. */
  ordersPerDay: number | null;
}

export interface FunnelSegment {
  sessions: number;
  product_view: number;
  add_to_cart: number;
  checkout: number;
  purchase: number;
  engaged: number;
  rates: FunnelRates;
  conversion: number | null;
  /** Sessions that left without engaging, over sessions: GA4's bounce rate, the funnel's exit rate for a landing page. */
  exitRate: number | null;
}

export interface FunnelSplitRow {
  key: string;
  current: FunnelSegment;
  previous: FunnelSegment;
}

export interface FunnelProductRow {
  itemId: string;
  name: string | null;
  /** The SKU the catalog matches it to, when one does. */
  sku: string | null;
  views: number;
  carts: number;
  purchases: number;
  viewToCart: number | null;
  cartToPurchase: number | null;
  previous: { views: number; carts: number; purchases: number; viewToCart: number | null; cartToPurchase: number | null };
  /** Catalog gaps' listing flags for its listing (no_image, no_price, no_description); null when no website listing is known. */
  listingFlags: CatalogListingFlags["reasons"] | null;
}

export interface FunnelSplits {
  /** The period the splits are over. */
  days: SiteFunnelPeriodDays;
  device: FunnelSplitRow[];
  channel: FunnelSplitRow[];
  source: FunnelSplitRow[];
  landingPage: FunnelSplitRow[];
  product: FunnelProductRow[];
}

export type FunnelRuleId = "biggest_drop" | "below_benchmark" | "views_no_carts" | "mobile_checkout_gap" | "channel_no_carts" | "landing_page_exits";

export const FUNNEL_RULES: Readonly<Record<FunnelRuleId, string>> = {
  biggest_drop: `The step whose conversion fell the most against the ${FUNNEL_DIAGNOSIS_DAYS} days before, when it fell by FUNNEL_DROP_ALERT_PERCENT or more (${FUNNEL_MIN_ENTRIES} or more entries in each period)`,
  below_benchmark: `The step furthest below the low end of the ${FUNNEL_BENCHMARK.label}, unless it is the biggest drop already`,
  views_no_carts: `Pieces with ${FUNNEL_MIN_PRODUCT_VIEWS} or more views whose views turn into carts at less than ${FUNNEL_PRODUCT_CART_SHARE * 100}% of the store's rate: likely the price, the photos or the description (catalog gaps' listing flags say which are missing)`,
  mobile_checkout_gap: `Mobile's add-to-cart-to-checkout or checkout-to-purchase rate below ${FUNNEL_MOBILE_GAP_SHARE * 100}% of desktop's (${FUNNEL_MIN_ENTRIES} or more entries on each)`,
  channel_no_carts: `A channel with ${FUNNEL_MIN_SESSIONS} or more sessions whose sessions reach a cart at no more than ${FUNNEL_CHANNEL_CART_SHARE * 100}% of the store's rate`,
  landing_page_exits: `A landing page with ${FUNNEL_MIN_SESSIONS} or more sessions whose exit rate (sessions that left without engaging) is ${FUNNEL_EXIT_POINTS * 100} points or more above the store's`,
};

/** One fix the diagnosis found, with its evidence and what it is worth. */
export interface FunnelFix {
  /** `ff_` and a digest of its rule and segment: the same every time it is worked out. */
  id: string;
  rule: FunnelRuleId;
  title: string;
  /** What a money list result measures: `<step>|<kind>:<key>`, such as `checkout|device:mobile` or `engaged|landing:/rings`. */
  measure: string;
  step: FunnelRateStep | "engaged";
  segment: { kind: "all" | "device" | "channel" | "landing" | "item"; key: string };
  evidence: string[];
  /** The sessions the value rests on (for a piece: its views). */
  sessions: number;
  /** Purchases per session now, and with the fix: both over the period. */
  currentRate: number;
  betterRate: number;
  /** Where the better rate comes from. */
  betterFrom: "own_past" | "desktop" | "store" | "benchmark";
  averageOrderCents: number | null;
  /** sessions × (betterRate − currentRate), to two places. */
  extraOrders: number;
  /** extraOrders × the average order, in cents; null without an average order. */
  valueCents: number | null;
  formula: string;
  nextStep: string;
  citation: Citation;
}

export interface FunnelRuleResult {
  rule: FunnelRuleId;
  name: string;
  fired: boolean;
  why: string;
}

export interface FunnelAlert {
  step: FunnelRateStep;
  rate: number;
  previousRate: number;
  change: number;
  text: string;
}

export interface SiteFunnel {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  /** The store day it was worked out on; every period ends the day before. */
  today: string;
  /** no_data: no GA4 funnel rows and no online orders or checkouts from the website store. */
  status: "ok" | "no_data";
  settings: SiteFunnelSettings;
  sources: Record<SiteFunnelStep, FunnelStepSource | null>;
  periods: SiteFunnelPeriod[];
  splits: FunnelSplits | null;
  benchmark: { name: string; label: string; ranges: Record<FunnelRateStep, { low: number; high: number }> };
  /** The average online order the values use, its source and the days it is read over. */
  averageOrder: { cents: number; orders: number; days: number; source: FunnelStepSource } | null;
  /** Online orders a day over the last 28 days, beside the goal of 1 to 5 a day. */
  goal: { ordersPerDay: number | null; low: number; high: number; text: string };
  rules: FunnelRuleResult[];
  fixes: FunnelFix[];
  /** Steps whose 7-day conversion fell FUNNEL_DROP_ALERT_PERCENT or more against the 7 days before. */
  alerts: FunnelAlert[];
  missing: string[];
  partial: boolean;
  text: string;
}

export interface SiteFunnelInput extends FunnelDataInput {
  organizationId: string;
  now: string;
  products: PaceRead;
  /** The catalog (product.updated, inventory.counted and inventory.received), for matching items and listing flags. */
  catalog: PaceRead;
  settings?: Partial<SiteFunnelSettings>;
}

// ---------------------------------------------------------------------------
// Building

/** The days a report reads: FUNNEL_READ_DAYS before today, to now. */
export function siteFunnelWindow(now: Date, timeZone: string): { from: string; to: string; today: string } {
  const today = localDay(now.getTime(), timeZone);
  return { from: new Date(now.getTime() - FUNNEL_READ_DAYS * 86_400_000).toISOString(), to: new Date(now.getTime() + 1).toISOString(), today };
}

/** The days of a period ending yesterday, and the same number before. */
export function funnelPeriodDays(today: string, days: number): { from: string; to: string; previousFrom: string; previousTo: string } {
  return { from: addDays(today, -days), to: addDays(today, -1), previousFrom: addDays(today, -2 * days), previousTo: addDays(today, -days - 1) };
}

const NOT_FED: Readonly<Record<SiteFunnelStep, string>> = {
  sessions: "no Google Analytics funnel rows have come in: sessions come only from Google Analytics",
  product_view: "no Google Analytics funnel rows have come in: product views come only from Google Analytics",
  add_to_cart: "no Google Analytics funnel rows have come in: adds to cart come only from Google Analytics",
  checkout: "no abandoned checkouts from the website store and no Google Analytics funnel rows have come in",
  purchase: "no online orders from the website store and no Google Analytics funnel rows have come in",
};

function stepViews(cur: FunnelCounts, prev: FunnelCounts, sources: FunnelData["sources"]): FunnelStepView[] {
  const rc = funnelRates(cur);
  const rp = funnelRates(prev);
  return FUNNEL_STEPS.map((step) => {
    const source = sources[step];
    if (step === "sessions") {
      return { step, label: FUNNEL_STEP_LABELS[step], source, count: source ? cur.sessions : null, previousCount: source ? prev.sessions : null, rate: null, previousRate: null, change: null, judged: false, ...(source ? {} : { missing: NOT_FED[step] }) };
    }
    const before = previousStep(step);
    const fed = source !== null && sources[before] !== null;
    const rate = fed ? rc[step] : null;
    const previousRate = fed ? rp[step] : null;
    const judged = fed && cur[before] >= FUNNEL_MIN_ENTRIES && prev[before] >= FUNNEL_MIN_ENTRIES;
    const change = rate !== null && previousRate !== null && previousRate > 0 ? round4((rate - previousRate) / previousRate) : null;
    return {
      step,
      label: FUNNEL_STEP_LABELS[step],
      source,
      count: source ? cur[step] : null,
      previousCount: source ? prev[step] : null,
      rate: rate === null ? null : round4(rate),
      previousRate: previousRate === null ? null : round4(previousRate),
      change,
      judged,
      ...(source ? {} : { missing: NOT_FED[step] }),
    };
  });
}

function segmentOf(c: FunnelCounts): FunnelSegment {
  const rates = funnelRates(c);
  const r = (x: number | null) => (x === null ? null : round4(x));
  return {
    ...c,
    rates: { product_view: r(rates.product_view), add_to_cart: r(rates.add_to_cart), checkout: r(rates.checkout), purchase: r(rates.purchase) },
    conversion: r(ratio(c.purchase, c.sessions)),
    exitRate: r(ratio(c.sessions - c.engaged, c.sessions)),
  };
}

/** GA4's counts by one dimension over a period and the one before, the most sessions first. */
function splitBy(rows: readonly FunnelRow[], key: (r: FunnelRow) => string, p: { from: string; to: string; previousFrom: string; previousTo: string }): Map<string, { current: FunnelCounts; previous: FunnelCounts }> {
  const out = new Map<string, { current: FunnelCounts; previous: FunnelCounts }>();
  for (const r of rows) {
    const cur = inDays(r.day, p.from, p.to);
    const prev = !cur && inDays(r.day, p.previousFrom, p.previousTo);
    if (!cur && !prev) continue;
    const k = key(r);
    let e = out.get(k);
    if (!e) out.set(k, (e = { current: zero(), previous: zero() }));
    const c = cur ? e.current : e.previous;
    c[r.step] += r.sessions;
    c.engaged += r.engaged;
  }
  return out;
}

const splitRows = (m: Map<string, { current: FunnelCounts; previous: FunnelCounts }>): FunnelSplitRow[] =>
  [...m.entries()]
    .sort((a, b) => b[1].current.sessions - a[1].current.sessions || b[1].previous.sessions - a[1].previous.sessions || a[0].localeCompare(b[0]))
    .slice(0, FUNNEL_SPLIT_SHOWN)
    .map(([key, v]) => ({ key, current: segmentOf(v.current), previous: segmentOf(v.previous) }));

/**
 * Purchases per session with one step at a better rate and the rest as they are: the product of the step rates, a
 * step nothing reached falling back to the store's own rate for it. With no step changed it is the segment's own
 * conversion, since the rates multiply back to purchases over sessions.
 */
export function conversionWith(segment: FunnelRates, store: FunnelRates, step: FunnelRateStep | null, better: number): number {
  let p = 1;
  for (const s of FUNNEL_RATE_STEPS) p *= s === step ? better : (segment[s] ?? store[s] ?? 0);
  return p;
}

/** A fix's value and formula: sessions × (better − current) × the average order. */
function valued(sessions: number, current: number, better: number, aov: number | null, days: number, unit = "session"): { extraOrders: number; valueCents: number | null; formula: string } {
  const extra = sessions * (better - current);
  const valueCents = aov === null ? null : Math.round(extra * aov);
  const base = `${plural(sessions, unit)} × (${pctText(better)} − ${pctText(current)}) purchases per ${unit}`;
  const formula = aov === null ? `${base} = ${round2(extra)} more orders over ${days} days; no average online order yet, so no dollar value` : `${base} × ${dollars(aov)} average order = ${dollars(valueCents!)} over ${days} days (${round2(extra)} more orders)`;
  return { extraOrders: round2(extra), valueCents, formula };
}

const cite = (ids: readonly string[], systems: readonly string[]): Citation => ({ eventIds: [...new Set(ids)].slice(-CITED), systems: [...new Set(systems)].sort() });

const fixId = (rule: FunnelRuleId, measure: string) => `ff_${stableDigest(`${rule}\u0000${measure}`).slice(0, 16)}`;

const NEXT_STEPS: Readonly<Record<FunnelRateStep, string>> = {
  product_view: "Make the products easier to reach from where shoppers land: put best sellers and categories on the home page and in the menu, and check the search works.",
  add_to_cart: "Look at the product pages: price, photos (on a hand, to scale), the metal, the stone and the size, shipping and returns near the button, and that the button works on every variant.",
  checkout: "Look at the cart: unexpected shipping or tax, a required account, a coupon box that sends shoppers looking for a code, and that the checkout button works.",
  purchase: "Look at checkout itself: payment options (cards, Shop Pay, PayPal, buy now pay later), shipping costs and dates, and errors on the payment step. Place a test order.",
};

/** Builds the funnel. Pure: the server gathers the events. */
export function buildSiteFunnel(input: SiteFunnelInput): SiteFunnel {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be an ISO 8601 instant");
  const tz = input.timeZone;
  const settings = siteFunnelSettings(input.settings ?? {});
  const today = localDay(nowMs, tz);
  const data = funnelData(input);
  const partial = input.funnel.truncated || input.sales.truncated || input.checkouts.truncated || input.products.truncated || input.catalog.truncated;
  const status: SiteFunnel["status"] = data.rows.length || data.orders.length || data.checkouts.length ? "ok" : "no_data";

  const periods: SiteFunnelPeriod[] = SITE_FUNNEL_PERIODS.map((days) => {
    const p = funnelPeriodDays(today, days);
    const cur = funnelTotals(data, p.from, p.to);
    const prev = funnelTotals(data, p.previousFrom, p.previousTo);
    const fedEnds = data.sources.sessions !== null && data.sources.purchase !== null;
    return {
      days,
      ...p,
      steps: stepViews(cur, prev, data.sources),
      conversion: fedEnds ? (ratio(cur.purchase, cur.sessions) === null ? null : round4(cur.purchase / cur.sessions)) : null,
      previousConversion: fedEnds ? (ratio(prev.purchase, prev.sessions) === null ? null : round4(prev.purchase / prev.sessions)) : null,
      ordersPerDay: data.sources.purchase ? round2(cur.purchase / days) : null,
    };
  });

  // The average online order: the website store's orders over the last 90 days, else GA4's item revenue over its purchases.
  const aovFrom = addDays(today, -FUNNEL_AOV_DAYS);
  const aovTo = addDays(today, -1);
  const aovOrders = data.orders.filter((o) => inDays(o.day, aovFrom, aovTo));
  let averageOrder: SiteFunnel["averageOrder"] = null;
  if (aovOrders.length) {
    averageOrder = { cents: Math.round(aovOrders.reduce((n, o) => n + o.cents, 0) / aovOrders.length), orders: aovOrders.length, days: FUNNEL_AOV_DAYS, source: "website_store" };
  } else {
    // With no website store orders: GA4's item revenue over the items purchased, an average piece (an average order for
    // a store that sells one piece an order, as most jewelry orders are).
    const sold = data.items.filter((i) => inDays(i.day, aovFrom, aovTo));
    const purchases = sold.reduce((n, i) => n + i.purchases, 0);
    const revenue = sold.reduce((n, i) => n + i.revenueCents, 0);
    if (purchases > 0 && revenue > 0) averageOrder = { cents: Math.round(revenue / purchases), orders: purchases, days: FUNNEL_AOV_DAYS, source: "google_analytics" };
  }
  const aov = averageOrder?.cents ?? null;

  // Splits over the diagnosis period.
  const dp = funnelPeriodDays(today, FUNNEL_DIAGNOSIS_DAYS);
  const ga4 = data.rows.length > 0;
  const byDevice = splitBy(data.rows, (r) => r.device, dp);
  const byChannel = splitBy(data.rows, (r) => r.channel, dp);
  const bySource = splitBy(data.rows, (r) => r.sourceMedium, dp);
  const byLanding = splitBy(data.rows, (r) => r.landingPage, dp);

  // Products: GA4's item rows over the period and the one before, matched to the catalog's SKUs for listing flags.
  const index = analyticsItemIndex(input.catalog.events);
  const flags = catalogListingFlags({ generatedAt: input.now, catalog: input.catalog });
  const items = new Map<string, { name: string | null; cur: { views: number; carts: number; purchases: number }; prev: { views: number; carts: number; purchases: number }; ids: string[] }>();
  for (const i of data.items) {
    const cur = inDays(i.day, dp.from, dp.to);
    const prev = !cur && inDays(i.day, dp.previousFrom, dp.previousTo);
    if (!cur && !prev) continue;
    let e = items.get(i.itemId);
    if (!e) items.set(i.itemId, (e = { name: null, cur: { views: 0, carts: 0, purchases: 0 }, prev: { views: 0, carts: 0, purchases: 0 }, ids: [] }));
    e.name = i.itemName ?? e.name;
    const t = cur ? e.cur : e.prev;
    t.views += i.views;
    t.carts += i.carts;
    t.purchases += i.purchases;
    if (cur) e.ids.push(i.eventId);
  }
  const productRows: (FunnelProductRow & { eventIds: string[]; flagIds: string[] })[] = [...items.entries()].map(([itemId, e]) => {
    const match = index.match(itemId, e.name);
    const sku = match?.skus[0] ?? null;
    const listing = match ? (match.skus.map((s) => flags.get(stockSkuKey(s))).find((f) => f !== undefined) ?? null) : null;
    return {
      itemId,
      name: e.name,
      sku,
      views: e.cur.views,
      carts: e.cur.carts,
      purchases: e.cur.purchases,
      viewToCart: ratio(e.cur.carts, e.cur.views) === null ? null : round4(e.cur.carts / e.cur.views),
      cartToPurchase: ratio(e.cur.purchases, e.cur.carts) === null ? null : round4(e.cur.purchases / e.cur.carts),
      previous: { ...e.prev, viewToCart: ratio(e.prev.carts, e.prev.views) === null ? null : round4(e.prev.carts / e.prev.views), cartToPurchase: ratio(e.prev.purchases, e.prev.carts) === null ? null : round4(e.prev.purchases / e.prev.carts) },
      listingFlags: listing ? listing.reasons : null,
      eventIds: e.ids,
      flagIds: listing?.eventIds ?? [],
    };
  });
  productRows.sort((a, b) => b.views - a.views || b.previous.views - a.previous.views || a.itemId.localeCompare(b.itemId));

  const splits: FunnelSplits | null =
    ga4 || productRows.length
      ? {
          days: FUNNEL_DIAGNOSIS_DAYS,
          device: splitRows(byDevice),
          channel: splitRows(byChannel),
          source: splitRows(bySource),
          landingPage: splitRows(byLanding),
          product: productRows.slice(0, FUNNEL_PRODUCTS_SHOWN).map(({ eventIds: _e, flagIds: _f, ...row }) => row),
        }
      : null;

  // ---------------------------------------------------------------------------
  // Diagnosis, over the last 28 days

  const rules: FunnelRuleResult[] = [];
  const fixes: FunnelFix[] = [];
  const rule = (id: FunnelRuleId, fired: boolean, why: string) => rules.push({ rule: id, name: FUNNEL_RULES[id], fired, why });
  const D = FUNNEL_DIAGNOSIS_DAYS;
  const cur = funnelTotals(data, dp.from, dp.to);
  const prev = funnelTotals(data, dp.previousFrom, dp.previousTo);
  const storeRates = funnelRates(cur);
  const prevRates = funnelRates(prev);
  const storeConversion = ratio(cur.purchase, cur.sessions);
  const steps28 = periods.find((p) => p.days === D)!.steps;
  const ga4Ids = (keep: (r: FunnelRow) => boolean) => data.rows.filter((r) => inDays(r.day, dp.from, dp.to) && keep(r)).map((r) => r.eventId);
  const storeIds = () => [...data.orders, ...data.checkouts].filter((m) => inDays(m.day, dp.from, dp.to)).map((m) => m.eventId);
  const systemsOf = (): string[] => [...new Set([...data.rows.map((r) => r.system), ...data.orders.map((o) => o.system), ...data.checkouts.map((c) => c.system)])];
  const allFed = FUNNEL_STEPS.every((s) => data.sources[s] !== null);

  // biggest_drop: the step that fell the most against the store's own 28 days before.
  let dropStep: FunnelRateStep | null = null;
  if (!allFed) rule("biggest_drop", false, "Not every step is counted, so the drops can't be compared.");
  else {
    const judged = steps28.filter((s): s is FunnelStepView & { step: FunnelRateStep; change: number } => s.step !== "sessions" && s.judged && s.change !== null);
    // The sort is stable and the steps come in funnel order, so between equal falls the earlier step is taken.
    const worst = [...judged].sort((a, b) => a.change - b.change)[0];
    if (!worst) rule("biggest_drop", false, `No step had ${FUNNEL_MIN_ENTRIES} or more entries in both periods to judge.`);
    else if (-worst.change * 100 < settings.dropAlertPercent) rule("biggest_drop", false, `The biggest change was ${FUNNEL_STEP_LABELS[worst.step]} at ${pctText(worst.rate!)} against ${pctText(worst.previousRate!)} (${Math.round(worst.change * 1000) / 10}%), less than the ${settings.dropAlertPercent}% drop that raises it.`);
    else {
      dropStep = worst.step;
      const before = previousStep(worst.step);
      const better = conversionWith(storeRates, storeRates, worst.step, prevRates[worst.step]!);
      const current = storeConversion ?? 0;
      const v = valued(cur.sessions, current, better, aov, D);
      rule("biggest_drop", true, `${capital(FUNNEL_STEP_LABELS[worst.step])} fell to ${pctText(worst.rate!)} from ${pctText(worst.previousRate!)} (${Math.round(worst.change * 1000) / 10}%), past the ${settings.dropAlertPercent}% alert.`);
      fixes.push({
        id: fixId("biggest_drop", `${worst.step}|all:all`),
        rule: "biggest_drop",
        title: `Win back the ${FUNNEL_STEP_LABELS[worst.step]} step`,
        measure: `${worst.step}|all:all`,
        step: worst.step,
        segment: { kind: "all", key: "all" },
        evidence: [
          `Last ${D} days: ${countOf(worst.step, cur[worst.step])} from ${countOf(before, cur[before])}, ${pctText(worst.rate!)}.`,
          `The ${D} days before: ${countOf(worst.step, prev[worst.step])} from ${countOf(before, prev[before])}, ${pctText(worst.previousRate!)}.`,
          benchmarkWords(worst.step, worst.rate!),
        ],
        sessions: cur.sessions,
        currentRate: round4(current),
        betterRate: round4(better),
        betterFrom: "own_past",
        averageOrderCents: aov,
        ...v,
        nextStep: `${NEXT_STEPS[worst.step]} Check what changed around ${dp.from}: a theme or app update, a price change, shipping rates, a payment method.`,
        citation: cite(worst.step === "checkout" || worst.step === "purchase" ? [...ga4Ids(() => true), ...storeIds()] : ga4Ids(() => true), systemsOf()),
      });
    }
  }

  // below_benchmark: the step furthest below the planning benchmark's low end.
  if (!allFed) rule("below_benchmark", false, "Not every step is counted, so none is compared with the planning benchmark.");
  else {
    const below = FUNNEL_RATE_STEPS.flatMap((step) => {
      const r = storeRates[step];
      const low = FUNNEL_BENCHMARK.ranges[step].low;
      return r !== null && cur[previousStep(step)] >= FUNNEL_MIN_ENTRIES && r < low ? [{ step, rate: r, low, short: (low - r) / low }] : [];
      // Stable, in funnel order: between equal shortfalls the earlier step.
    }).sort((a, b) => b.short - a.short);
    const top = below[0];
    if (!top) rule("below_benchmark", false, `No step with ${FUNNEL_MIN_ENTRIES} or more entries is below the planning benchmark's low end.`);
    else if (top.step === dropStep) rule("below_benchmark", false, `${capital(FUNNEL_STEP_LABELS[top.step])} is the furthest below the planning benchmark (${pctText(top.rate)} against ${pctText(top.low)}), and is the biggest drop already.`);
    else {
      const current = storeConversion ?? 0;
      const better = conversionWith(storeRates, storeRates, top.step, top.low);
      const v = valued(cur.sessions, current, better, aov, D);
      rule("below_benchmark", true, `${capital(FUNNEL_STEP_LABELS[top.step])} is at ${pctText(top.rate)}, below the planning benchmark's ${pctText(top.low)} low end.`);
      fixes.push({
        id: fixId("below_benchmark", `${top.step}|all:all`),
        rule: "below_benchmark",
        title: `Bring ${FUNNEL_STEP_LABELS[top.step]} up to the planning benchmark`,
        measure: `${top.step}|all:all`,
        step: top.step,
        segment: { kind: "all", key: "all" },
        evidence: [`Last ${D} days: ${countOf(top.step, cur[top.step])} from ${countOf(previousStep(top.step), cur[previousStep(top.step)])}, ${pctText(top.rate)}.`, benchmarkWords(top.step, top.rate)],
        sessions: cur.sessions,
        currentRate: round4(current),
        betterRate: round4(better),
        betterFrom: "benchmark",
        averageOrderCents: aov,
        ...v,
        formula: `${v.formula}; the better rate is the ${FUNNEL_BENCHMARK.label}'s low end, not the store's own`,
        nextStep: NEXT_STEPS[top.step],
        citation: cite(ga4Ids(() => true), systemsOf()),
      });
    }
  }

  // views_no_carts: pieces with many views and few carts.
  const itemTotals = productRows.reduce((t, p) => ({ views: t.views + p.views, carts: t.carts + p.carts, purchases: t.purchases + p.purchases }), { views: 0, carts: 0, purchases: 0 });
  const storeViewToCart = ratio(itemTotals.carts, itemTotals.views);
  const storeCartToPurchase = ratio(itemTotals.purchases, itemTotals.carts);
  if (storeViewToCart === null || storeCartToPurchase === null) rule("views_no_carts", false, productRows.length ? "Google Analytics' item rows have no adds to cart or no purchases in the period, so there is no store rate to compare pieces with." : "No Google Analytics item rows in the period.");
  else {
    const better = storeViewToCart * storeCartToPurchase;
    const found = productRows
      .filter((p) => p.views >= FUNNEL_MIN_PRODUCT_VIEWS && p.carts / p.views < storeViewToCart * FUNNEL_PRODUCT_CART_SHARE)
      .map((p) => {
        const current = p.purchases / p.views;
        const v = valued(p.views, current, Math.max(better, current), aov, D, "view");
        return { p, current, v };
      })
      .filter((x) => x.v.extraOrders > 0)
      .sort((a, b) => b.v.extraOrders - a.v.extraOrders || a.p.itemId.localeCompare(b.p.itemId))
      .slice(0, FUNNEL_PRODUCT_FIXES);
    rule("views_no_carts", found.length > 0, found.length ? `${plural(found.length, "piece")} with ${FUNNEL_MIN_PRODUCT_VIEWS} or more views turn${found.length === 1 ? "s" : ""} views into carts at under half the store's ${pctText(storeViewToCart)}.` : `No piece with ${FUNNEL_MIN_PRODUCT_VIEWS} or more views turns views into carts at under half the store's ${pctText(storeViewToCart)}.`);
    for (const { p, current, v } of found) {
      const name = p.name ?? p.itemId;
      const flagged = p.listingFlags === null ? "No website listing matched to it, so its photos, price and description aren't checked." : p.listingFlags.length ? `Its listing has ${p.listingFlags.map((f) => FLAG_WORDS[f]).join(", ")} (catalog gaps' listing flags).` : "Its listing has photos, a price and a description, so look at the price against similar pieces and at the photos' quality.";
      fixes.push({
        id: fixId("views_no_carts", `add_to_cart|item:${p.itemId}`),
        rule: "views_no_carts",
        title: `Fix the page for ${name}`,
        measure: `add_to_cart|item:${p.itemId}`,
        step: "add_to_cart",
        segment: { kind: "item", key: p.itemId },
        evidence: [`Last ${D} days: ${plural(p.views, "view")}, ${plural(p.carts, "add to cart", "adds to cart")} (${pctText(p.viewToCart ?? 0)}), ${plural(p.purchases, "purchase")}; the store's pieces turn ${pctText(storeViewToCart)} of views into carts.`, flagged],
        sessions: p.views,
        currentRate: round4(current),
        betterRate: round4(better),
        betterFrom: "store",
        averageOrderCents: aov,
        ...v,
        nextStep: `${p.listingFlags?.length ? `Add ${p.listingFlags.map((f) => FLAG_FIX[f]).join(" and ")} to ${name}'s listing. ` : ""}Check ${name}'s price against similar pieces, its photos (on a hand, to scale) and its description (metal, stone, size).`,
        citation: cite([...p.eventIds, ...p.flagIds], ["google_analytics"]),
      });
    }
  }

  // mobile_checkout_gap: mobile far below desktop at checkout.
  const mobile = byDevice.get("mobile")?.current;
  const desktop = byDevice.get("desktop")?.current;
  if (!mobile || !desktop) rule("mobile_checkout_gap", false, ga4 ? "Google Analytics has no mobile or no desktop sessions in the period." : "No Google Analytics funnel rows in the period, so devices aren't known.");
  else {
    const mr = funnelRates(mobile);
    const dr = funnelRates(desktop);
    const gaps = (["checkout", "purchase"] as const).flatMap((step) => {
      const before = previousStep(step);
      if (mobile[before] < FUNNEL_MIN_ENTRIES || desktop[before] < FUNNEL_MIN_ENTRIES || !dr[step]) return [];
      const share = mobile[step] / mobile[before] / dr[step]!;
      return share < FUNNEL_MOBILE_GAP_SHARE ? [{ step, share }] : [];
    }).sort((a, b) => a.share - b.share);
    const g = gaps[0];
    if (!g) rule("mobile_checkout_gap", false, `Mobile's checkout rates are at ${FUNNEL_MOBILE_GAP_SHARE * 100}% of desktop's or more, or too few reached checkout (${FUNNEL_MIN_ENTRIES} needed on each).`);
    else {
      const current = ratio(mobile.purchase, mobile.sessions) ?? 0;
      const better = conversionWith(mr, storeRates, g.step, dr[g.step]!);
      const v = valued(mobile.sessions, current, better, aov, D);
      const before = previousStep(g.step);
      rule("mobile_checkout_gap", true, `Mobile's ${FUNNEL_STEP_LABELS[g.step]} rate is ${pctText(mr[g.step] ?? 0)} against desktop's ${pctText(dr[g.step]!)}, ${Math.round(g.share * 100)}% of it.`);
      fixes.push({
        id: fixId("mobile_checkout_gap", `${g.step}|device:mobile`),
        rule: "mobile_checkout_gap",
        title: "Fix checkout on phones",
        measure: `${g.step}|device:mobile`,
        step: g.step,
        segment: { kind: "device", key: "mobile" },
        evidence: [
          `Mobile, last ${D} days: ${countOf(g.step, mobile[g.step])} from ${countOf(before, mobile[before])}, ${pctText(mr[g.step] ?? 0)}.`,
          `Desktop: ${countOf(g.step, desktop[g.step])} from ${countOf(before, desktop[before])}, ${pctText(dr[g.step]!)}.`,
        ],
        sessions: mobile.sessions,
        currentRate: round4(current),
        betterRate: round4(better),
        betterFrom: "desktop",
        averageOrderCents: aov,
        ...v,
        nextStep: "On a phone, add a piece to the cart and check out: look for a slow page, a hidden button, a keyboard covering the form, and whether Apple Pay, Google Pay or Shop Pay are offered.",
        citation: cite(ga4Ids((r) => r.device === "mobile" || r.device === "desktop"), ["google_analytics"]),
      });
    }
  }

  // channel_no_carts: a channel that brings sessions but no carts.
  const storeCartRate = ratio(cur.add_to_cart, cur.sessions);
  if (!ga4 || storeCartRate === null || storeCartRate === 0) rule("channel_no_carts", false, ga4 ? "No session reached a cart in the period, so channels can't be compared." : "No Google Analytics funnel rows in the period, so channels aren't known.");
  else {
    const found = [...byChannel.entries()]
      .filter(([, v]) => v.current.sessions >= FUNNEL_MIN_SESSIONS && v.current.add_to_cart / v.current.sessions <= storeCartRate * FUNNEL_CHANNEL_CART_SHARE)
      .map(([key, v]) => {
        const c = v.current;
        const cr = funnelRates(c);
        const current = c.purchase / c.sessions;
        // The channel's sessions reaching a cart at the store's rate: its product views at the store's rate, then its
        // views to carts at the store's, the later steps as the channel has them (the store's where it has none).
        const better = storeCartRate * (cr.checkout && c.add_to_cart >= FUNNEL_MIN_ENTRIES ? cr.checkout : storeRates.checkout!) * (cr.purchase && c.checkout >= FUNNEL_MIN_ENTRIES ? cr.purchase : (storeRates.purchase ?? 0));
        return { key, c, current, better, v: valued(c.sessions, current, Math.max(better, current), aov, D) };
      })
      .filter((x) => x.v.extraOrders > 0)
      .sort((a, b) => b.v.extraOrders - a.v.extraOrders || a.key.localeCompare(b.key))
      .slice(0, FUNNEL_FIXES_PER_RULE);
    rule("channel_no_carts", found.length > 0, found.length ? `${found.map((f) => `${f.key} (${plural(f.c.sessions, "session")}, ${plural(f.c.add_to_cart, "cart")})`).join("; ")} against the store's ${pctText(storeCartRate)} of sessions reaching a cart.` : `No channel with ${FUNNEL_MIN_SESSIONS} or more sessions reaches a cart at ${FUNNEL_CHANNEL_CART_SHARE * 100}% of the store's ${pctText(storeCartRate)} or less.`);
    for (const f of found) {
      const top = [...bySource.entries()].filter(([k]) => data.rows.some((r) => r.channel === f.key && r.sourceMedium === k)).sort((a, b) => b[1].current.sessions - a[1].current.sessions)[0];
      fixes.push({
        id: fixId("channel_no_carts", `add_to_cart|channel:${f.key}`),
        rule: "channel_no_carts",
        title: `Make ${f.key} visits count`,
        measure: `add_to_cart|channel:${f.key}`,
        step: "add_to_cart",
        segment: { kind: "channel", key: f.key },
        evidence: [
          `${f.key}, last ${D} days: ${plural(f.c.sessions, "session")}, ${plural(f.c.add_to_cart, "add to cart", "adds to cart")} (${pctText(f.c.add_to_cart / f.c.sessions)} of sessions); the store's sessions reach a cart ${pctText(storeCartRate)} of the time.`,
          ...(top ? [`Its biggest source is ${top[0]} with ${plural(top[1].current.sessions, "session")}.`] : []),
        ],
        sessions: f.c.sessions,
        currentRate: round4(f.current),
        betterRate: round4(Math.max(f.better, f.current)),
        betterFrom: "store",
        averageOrderCents: aov,
        ...f.v,
        nextStep: `Check where ${f.key} sends shoppers: send ads and posts to the product or collection they show (not the home page), match the piece and price in the ad to the page, and pause what brings only visits.`,
        citation: cite(ga4Ids((r) => r.channel === f.key), ["google_analytics"]),
      });
    }
  }

  // landing_page_exits: a landing page shoppers leave without engaging.
  const storeExit = ratio(cur.sessions - cur.engaged, cur.sessions);
  if (!ga4 || storeExit === null) rule("landing_page_exits", false, ga4 ? "No sessions in the period." : "No Google Analytics funnel rows in the period, so landing pages aren't known.");
  else {
    const perEngaged = ratio(cur.purchase, cur.engaged) ?? 0;
    const found = [...byLanding.entries()]
      .filter(([key, v]) => key !== "(not set)" && v.current.sessions >= FUNNEL_MIN_SESSIONS && (v.current.sessions - v.current.engaged) / v.current.sessions >= storeExit + FUNNEL_EXIT_POINTS)
      .map(([key, v]) => {
        const c = v.current;
        const exit = (c.sessions - c.engaged) / c.sessions;
        const current = c.purchase / c.sessions;
        const own = c.purchase > 0 && c.engaged > 0 ? c.purchase / c.engaged : perEngaged;
        // Its sessions engaging at the store's rate, each engaged one buying as the page's own do (the store's when none has).
        const better = (1 - storeExit) * own;
        return { key, c, exit, current, better, v: valued(c.sessions, current, Math.max(better, current), aov, D) };
      })
      .filter((x) => x.v.extraOrders > 0)
      .sort((a, b) => b.v.extraOrders - a.v.extraOrders || a.key.localeCompare(b.key))
      .slice(0, FUNNEL_FIXES_PER_RULE);
    rule("landing_page_exits", found.length > 0, found.length ? `${found.map((f) => `${f.key} (${pctText(f.exit)} exit)`).join("; ")} against the store's ${pctText(storeExit)}.` : `No landing page with ${FUNNEL_MIN_SESSIONS} or more sessions has an exit rate ${FUNNEL_EXIT_POINTS * 100} points or more above the store's ${pctText(storeExit)}.`);
    for (const f of found) {
      fixes.push({
        id: fixId("landing_page_exits", `engaged|landing:${f.key}`),
        rule: "landing_page_exits",
        title: `Keep shoppers on ${f.key}`,
        measure: `engaged|landing:${f.key}`,
        step: "engaged",
        segment: { kind: "landing", key: f.key },
        evidence: [`${f.key}, last ${D} days: ${plural(f.c.sessions, "session")} landed there, ${plural(f.c.sessions - f.c.engaged, "session")} left without engaging (${pctText(f.exit)}); the store's exit rate is ${pctText(storeExit)}. GA4's exit rate here is its bounce rate: sessions that were not engaged.`],
        sessions: f.c.sessions,
        currentRate: round4(f.current),
        betterRate: round4(Math.max(f.better, f.current)),
        betterFrom: "store",
        averageOrderCents: aov,
        ...f.v,
        nextStep: `Open ${f.key} on a phone as a shopper would: check it loads fast, shows what the ad or post promised above the fold, and has a clear way on to the pieces.`,
        citation: cite(ga4Ids((r) => r.landingPage === f.key), ["google_analytics"]),
      });
    }
  }

  // Worth the most first; between equals, in the rules' own order, then by id.
  const order = Object.keys(FUNNEL_RULES);
  fixes.sort((a, b) => (b.valueCents ?? 0) - (a.valueCents ?? 0) || b.extraOrders - a.extraOrders || order.indexOf(a.rule) - order.indexOf(b.rule) || a.id.localeCompare(b.id));

  // The daily alert: a step whose 7-day conversion fell past the alert.
  const p7 = periods.find((p) => p.days === FUNNEL_ALERT_DAYS)!;
  const alerts: FunnelAlert[] = p7.steps.flatMap((s) => {
    if (s.step === "sessions" || !s.judged || s.change === null || -s.change * 100 < settings.dropAlertPercent) return [];
    const step = s.step as FunnelRateStep;
    return [{ step, rate: s.rate!, previousRate: s.previousRate!, change: s.change, text: `${capital(FUNNEL_STEP_LABELS[step])} fell to ${pctText(s.rate!)} over the last 7 days from ${pctText(s.previousRate!)} the 7 days before (${Math.round(s.change * 1000) / 10}%), past the ${settings.dropAlertPercent}% alert.` }];
  });

  const p28 = periods.find((p) => p.days === D)!;
  const goal = {
    ordersPerDay: p28.ordersPerDay,
    low: 1,
    high: 5,
    text:
      p28.ordersPerDay === null
        ? "Web orders a day: not counted, so the goal of 1 to 5 a day can't be compared."
        : `Web orders: ${p28.ordersPerDay} a day over the last ${D} days, against a goal of 1 to 5 a day.${fixes.length ? ` Every fix below together would add about ${round2(fixes.reduce((n, f) => n + f.extraOrders, 0) / D)} a day.` : ""}`,
  };

  const missing: string[] = [];
  for (const s of FUNNEL_STEPS) if (!data.sources[s]) missing.push(`${capital(FUNNEL_STEP_LABELS[s])}: ${NOT_FED[s]}.`);
  if (aov === null && fixes.length) missing.push("No online orders in the last 90 days and no GA4 item revenue, so fixes are counted in orders, not dollars.");
  if (partial) missing.push("More events were found than were read, so some figures may be low.");
  const withheld = new Set(data.rows.filter((r) => r.thresholded && inDays(r.day, p28.from, p28.to)).map((r) => r.day)).size;
  if (withheld) missing.push(`Google Analytics withheld some rows on ${plural(withheld, "day")} of the last ${D} to protect small groups (thresholding), so its counts for those days may be low.`);

  const report: Omit<SiteFunnel, "text"> = {
    organizationId: input.organizationId,
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: tz,
    today,
    status,
    settings,
    sources: data.sources,
    periods,
    splits,
    benchmark: { name: FUNNEL_BENCHMARK.name, label: FUNNEL_BENCHMARK.label, ranges: { ...FUNNEL_BENCHMARK.ranges } },
    averageOrder,
    goal,
    rules,
    fixes,
    alerts,
    missing,
    partial,
  };
  return { ...report, text: siteFunnelText(report) };
}

const capital = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

const FLAG_WORDS: Readonly<Record<CatalogListingFlags["reasons"][number], string>> = { no_image: "no photos", no_price: "no price (or $0)", no_description: "no description" };
const FLAG_FIX: Readonly<Record<CatalogListingFlags["reasons"][number], string>> = { no_image: "photos", no_price: "its price", no_description: "a description" };

function benchmarkWords(step: FunnelRateStep, rate: number): string {
  const r = FUNNEL_BENCHMARK.ranges[step];
  const where = rate < r.low ? "below" : rate > r.high ? "above" : "within";
  return `Against the ${FUNNEL_BENCHMARK.label}: ${pctText(r.low)} to ${pctText(r.high)}; ${pctText(rate)} is ${where} it.`;
}

function stepLine(s: FunnelStepView): string {
  if (s.count === null) return `- ${capital(s.label)}: not counted (${s.missing ?? "not connected"}).`;
  const count = `${s.count.toLocaleString("en-US")} (was ${s.previousCount!.toLocaleString("en-US")})`;
  if (s.step === "sessions") return `- ${capital(s.label)}: ${count}.`;
  const rate = s.rate === null ? "no rate" : `${pctText(s.rate)}${s.previousRate === null ? "" : ` (was ${pctText(s.previousRate)}${s.change === null ? "" : `, ${s.change > 0 ? "+" : ""}${Math.round(s.change * 1000) / 10}%`})`}`;
  return `- ${capital(s.label)}: ${count}, ${rate}${s.judged ? "" : `; under ${FUNNEL_MIN_ENTRIES} entries, so not judged`}.`;
}

function siteFunnelText(r: Omit<SiteFunnel, "text">): string {
  if (r.status === "no_data") return "Website funnel: no Google Analytics funnel rows and no online orders or checkouts from the website store have come in, so there is no funnel yet. Connect Google Analytics and the website store to see where shoppers drop off.";
  const p = r.periods.find((x) => x.days === FUNNEL_DIAGNOSIS_DAYS)!;
  const lines = [`Website funnel as of ${r.today}, last ${p.days} days (${p.from} to ${p.to}) against the ${p.days} before; each step's count, then its conversion from the step before:`, ...p.steps.map(stepLine)];
  if (p.conversion !== null) lines.push(`Sessions to purchase: ${pctText(p.conversion)}${p.previousConversion === null ? "" : ` (was ${pctText(p.previousConversion)})`}.`);
  lines.push(r.goal.text);
  if (r.alerts.length) lines.push(...r.alerts.map((a) => `Alert: ${a.text}`));
  if (r.fixes.length) {
    lines.push("", "Fixes, worth the most first:");
    r.fixes.forEach((f, i) => lines.push(`${i + 1}. ${f.title} (${f.rule}): ${f.valueCents === null ? `${f.extraOrders} more orders` : `about ${dollars(f.valueCents)}`} over ${FUNNEL_DIAGNOSIS_DAYS} days. ${f.evidence.join(" ")} Formula: ${f.formula}. Next: ${f.nextStep} {${f.id}}`));
  } else lines.push("", "No rule found a fix to make this period.");
  lines.push(`Benchmarks are the ${FUNNEL_BENCHMARK.label}; the store's own past comes first. KaratOS changes nothing on the website, in Google Analytics or anywhere else.`);
  if (r.missing.length) lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, the money list, ask and the agents

export interface BriefSiteFunnel {
  date: string;
  /** "weekly" on Mondays; "alert" on other days a step fell past the alert. */
  kind: "weekly" | "alert";
  alerts: FunnelAlert[];
  topFix: { id: string; title: string; valueCents: number | null } | null;
  text: string;
}

const isMonday = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay() === 1;

/** The brief's section for the morning `readOn`: weekly on Mondays, daily when a step's 7-day conversion fell past the alert; else null. */
export function briefSiteFunnel(r: SiteFunnel, readOn: string): BriefSiteFunnel | null {
  if (r.status === "no_data") return null;
  const monday = isMonday(readOn);
  if (!monday && !r.alerts.length) return null;
  const p = r.periods.find((x) => x.days === FUNNEL_DIAGNOSIS_DAYS)!;
  const top = r.fixes[0] ?? null;
  const text = [
    ...r.alerts.map((a) => `Alert: ${a.text}`),
    ...(monday
      ? [
          `Last ${p.days} days: ${p.steps.map((s) => (s.count === null ? `${s.label} not counted` : s.step === "sessions" ? `${s.count.toLocaleString("en-US")} ${s.label}` : `${s.label} ${s.rate === null ? "no rate" : pctText(s.rate)}`)).join(" → ")}.`,
          r.goal.text,
        ]
      : []),
    ...(top ? [`Top fix: ${top.title}, ${top.valueCents === null ? `${top.extraOrders} more orders` : `about ${dollars(top.valueCents)}`} over ${FUNNEL_DIAGNOSIS_DAYS} days (${top.formula}). {${top.id}}`] : []),
    "See GET /v1/funnel for every step, split and fix.",
  ];
  return { date: readOn, kind: monday ? "weekly" : "alert", alerts: r.alerts, topFix: top ? { id: top.id, title: top.title, valueCents: top.valueCents } : null, text: text.join("\n") };
}

/** The fixes the money list takes: those with a dollar value, worth the most first. */
export interface SiteFunnelForMoneyList {
  fixes: FunnelFix[];
}

export function siteFunnelForMoneyList(r: SiteFunnel): SiteFunnelForMoneyList | null {
  if (r.status === "no_data") return null;
  const fixes = r.fixes.filter((f) => f.valueCents !== null && f.valueCents > 0);
  return fixes.length ? { fixes } : null;
}

/** Letters and digits kept, every run of anything else one space, padded: phrases match across punctuation, never by pattern. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/** Phrases that ask about the website funnel on their own. */
const FUNNEL_PHRASES = [
  "website funnel",
  "web funnel",
  "site funnel",
  "online funnel",
  "checkout funnel",
  "shopping funnel",
  "ecommerce funnel",
  "e commerce funnel",
  "drop off",
  "drop offs",
  "dropoff",
  "dropoffs",
  "dropping off",
  "drops off",
  "drop out",
  "dropping out",
  "where are we losing",
  "where do we lose",
  "where are shoppers",
  "where do shoppers",
  "where do visitors",
  "bounce rate",
  "exit rate",
  "exit rates",
  "landing page",
  "landing pages",
];
/** Words that name the website's shoppers. */
const WEB_WORDS = ["website", "site", "web", "online", "shoppers", "shopper", "visitors", "visitor", "traffic", "sessions", "storefront"];
/** Words that ask why they don't buy. */
const LOSS_WORDS = [
  "losing",
  "lose",
  "lost",
  "not buying",
  "aren t buying",
  "arent buying",
  "don t buy",
  "dont buy",
  "didn t buy",
  "not converting",
  "aren t converting",
  "arent converting",
  "conversion rate",
  "conversion rates",
  "funnel",
  "leave without",
  "leaving without",
  "leave before",
];
/** A "not" beside a word for buying: "why aren't website visitors buying?", "visitors who never check out". */
const NOT_WORDS = ["not", "aren t", "arent", "don t", "dont", "doesn t", "doesnt", "didn t", "didnt", "isn t", "isnt", "won t", "wont", "never", "no one", "nobody"];
const BUY_WORDS = ["buy", "buying", "buys", "purchase", "purchasing", "convert", "converting", "check out", "checking out", "checkout"];
/** Words that make it a custom deal question: quotes are the custom funnel's. */
const CUSTOM_WORDS = ["quote", "quotes", "quoted", "proposal", "proposals", "custom"];

/**
 * True when text asks where website shoppers drop off or why visitors don't buy: "where are we losing online
 * shoppers?", "why aren't website visitors buying?", "what's our checkout drop-off?". Not a custom deal funnel question.
 */
export function asksSiteFunnel(text: string): boolean {
  const s = spaced(text);
  const has = (words: readonly string[]) => words.some((w) => s.includes(` ${w} `));
  if (has(CUSTOM_WORDS)) return false;
  return has(FUNNEL_PHRASES) || (has(WEB_WORDS) && (has(LOSS_WORDS) || (has(NOT_WORDS) && has(BUY_WORDS))));
}

/** The report's figures for ask, each cited. */
export function siteFunnelFacts(r: SiteFunnel): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  const p = r.periods.find((x) => x.days === FUNNEL_DIAGNOSIS_DAYS)!;
  const ids = r.fixes.flatMap((f) => f.citation.eventIds);
  const citation = cite(ids, r.fixes.flatMap((f) => f.citation.systems));
  for (const s of p.steps) if (s.count !== null && citation.eventIds.length) out.push({ label: `${s.label}, last ${p.days} days`, value: s.count, unit: "count", citation });
  for (const f of r.fixes.slice(0, 3)) if (f.valueCents !== null && f.citation.eventIds.length) out.push({ label: `${f.title}: expected value over ${FUNNEL_DIAGNOSIS_DAYS} days`, value: f.valueCents, unit: "cents", citation: f.citation });
  return out;
}

/** Steps, rates and fixes only, for the Slack agents: never a shopper. */
export function siteFunnelSummary(r: Pick<SiteFunnel, "generatedAt" | "text">): string {
  return `Website funnel as of ${r.generatedAt} (where online shoppers drop off: sessions, product views, adds to cart, checkouts started and purchases from Google Analytics and the website store; KaratOS changes nothing).\n${r.text}`;
}

// ---------------------------------------------------------------------------
// Money list results and calibration

/** A step's entries and how many of them reached it, for one segment over a stretch of days. */
export interface FunnelMeasureResult {
  entries: number;
  reached: number;
  /**
   * Whether what feeds the measure has come in through toDay: GA4's rows, or the website store's orders and checkouts,
   * have a day at or after it. A window read before its last day has synced is not complete, so it isn't judged yet.
   */
  complete: boolean;
}

/**
 * What a money list result reads: for a fix's measure (`<step>|<kind>:<key>`), the segment's entries into the step and
 * how many reached it over [fromDay, toDay]; null for a measure it doesn't know. "engaged" is sessions to engaged
 * sessions; an item's add_to_cart is its views to its adds to cart.
 */
export type FunnelMeasurer = (measure: string, fromDay: string, toDay: string) => FunnelMeasureResult | null;

export function funnelMeasurer(data: FunnelData): FunnelMeasurer {
  const last = (days: readonly { day: string }[]) => days.reduce((m, x) => (x.day > m ? x.day : m), "");
  const ga4Last = last(data.rows);
  const storeLast = last([...data.orders, ...data.checkouts]);
  const itemLast = last(data.items);
  // The last day the step and the one before it are fed through, from where each comes from.
  const fedThrough = (steps: readonly SiteFunnelStep[]) =>
    steps.map((s) => (data.sources[s] === "website_store" ? storeLast : data.sources[s] === "google_analytics" ? ga4Last : "")).reduce((m, d) => (d < m ? d : m));
  return (measure, fromDay, toDay) => {
    const bar = measure.indexOf("|");
    const colon = measure.indexOf(":", bar + 1);
    if (bar <= 0 || colon <= bar) return null;
    const step = measure.slice(0, bar);
    const kind = measure.slice(bar + 1, colon);
    const key = measure.slice(colon + 1);
    if (kind === "item") {
      if (step !== "add_to_cart") return null;
      const rows = data.items.filter((i) => i.itemId === key && inDays(i.day, fromDay, toDay));
      // Item rows come only on days a piece was viewed: GA4's funnel rows say how far GA4 has come in.
      return { entries: rows.reduce((n, i) => n + i.views, 0), reached: rows.reduce((n, i) => n + i.carts, 0), complete: (ga4Last > itemLast ? ga4Last : itemLast) >= toDay };
    }
    // The whole funnel counts each step from its source; a segment only from GA4, which knows the segments.
    const keep: ((r: FunnelRow) => boolean) | null = kind === "device" ? (r) => r.device === key : kind === "channel" ? (r) => r.channel === key : kind === "landing" ? (r) => r.landingPage === key : null;
    if (kind !== "all" && !keep) return null;
    const c = keep ? ga4Counts(data.rows, fromDay, toDay, keep) : funnelTotals(data, fromDay, toDay);
    if (step === "engaged") return { entries: c.sessions, reached: c.engaged, complete: ga4Last >= toDay };
    if (!(FUNNEL_RATE_STEPS as readonly string[]).includes(step)) return null;
    const rate = step as FunnelRateStep;
    const through = kind === "all" ? fedThrough([previousStep(rate), rate]) : ga4Last;
    return { entries: c[previousStep(rate)], reached: c[rate], complete: through >= toDay };
  };
}

/**
 * For FUNNEL_DROP_ALERT_PERCENT's calibration: each step's week-over-week change in conversion, as a percent drop
 * (positive when it fell), for each whole week in [fromDay, toDay] with FUNNEL_MIN_ENTRIES or more entries in it and
 * the week before. The alert should catch only the worst tenth of ordinary weeks.
 */
export function funnelWeeklyDrops(data: FunnelData, fromDay: string, toDay: string): number[] {
  const out: number[] = [];
  for (let end = toDay; addDays(end, -6) >= fromDay; end = addDays(end, -7)) {
    const start = addDays(end, -6);
    const cur = funnelTotals(data, start, end);
    const prev = funnelTotals(data, addDays(start, -7), addDays(start, -1));
    // A step nothing feeds counts 0 in both weeks, so it is left out by its entries.
    for (const step of FUNNEL_RATE_STEPS) {
      const before = previousStep(step);
      if (cur[before] < FUNNEL_MIN_ENTRIES || prev[before] < FUNNEL_MIN_ENTRIES || prev[step] === 0) continue;
      const rc = cur[step] / cur[before];
      const rp = prev[step] / prev[before];
      out.push(round2(((rp - rc) / rp) * 100));
    }
  }
  return out;
}
