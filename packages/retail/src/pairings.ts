import type { Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, cite, isTimeZone, localDay, type Citation } from "./brief.js";
import { dollars, value } from "./department.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { catalogStanding, CATALOG_TYPES, type CatalogStanding } from "./catalog-gaps.js";
import type { PaceRead } from "./sales-pace.js";

/**
 * Pairings: what sells together in this store, so it can raise the value of
 * an order and bring customers back for the next piece. Worked out from the
 * store's own completed sales over PAIRING_WINDOW_DAYS, with nothing made up:
 *
 * - Basket pairs: pieces, and categories, bought in the same visit (one order,
 *   or a known customer's orders on one day), with their support, confidence
 *   and lift. A pair shows only with PAIRING_MIN_ORDERS or more visits
 *   together and a lift of PAIRING_MIN_LIFT or more, so a coincidence never
 *   shows; the rest are counted, not listed.
 * - Follow-on pairs: what the same customer (as identity matching knows them)
 *   buys next, by category, how many days later (the median and the middle
 *   half), and how many of the customers who bought the first went on to buy
 *   the second within that time: the measured follow-on rate.
 *
 * Three actions come of them: show the partner on a piece's (or a category's)
 * page, valued at its online orders × the attach rate × the partner's average
 * price, with whether the listing already links them where a connector reads
 * that (none does yet, so it says "not read"); the customers ready for the next
 * piece (an audiences segment, ready_for_next_piece, with audiences' consent and
 * export rules), valued at members × the follow-on rate × the next piece's
 * average price; and a top pair's partner out of stock, read the way catalog
 * gaps reads stock. Pure and read-only: nothing is listed, linked or sent.
 * See docs/pairings.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Visits together (and customers following on) a pair needs before it shows: PAIRING_MIN_ORDERS's default. */
export const PAIRING_MIN_ORDERS = 5;
export const PAIRING_MIN_ORDERS_RANGE = { min: 2, max: 100 } as const;
/** Days of sales the pairs are measured over: PAIRING_WINDOW_DAYS's default. */
export const PAIRING_WINDOW_DAYS = 365;
export const PAIRING_WINDOW_DAYS_RANGE = { min: 30, max: 1096 } as const;
/** Lift a pair needs to show: half again as likely together as chance alone would put them. */
export const PAIRING_MIN_LIFT = 1.5;
/** Pairs listed of each kind, the most visits together first. */
export const PAIRING_SHOWN = 20;
/** Cross-sells listed, worth the most first, and given to the money list. */
export const PAIRING_CROSS_SELLS_SHOWN = 10;
export const PAIRING_MONEY_CROSS_SELLS = 5;
/** Customers ready for the next piece given to the money list, worth the most first. */
export const PAIRING_MONEY_FOLLOW_ONS = 10;
/** Most distinct pieces one visit is paired over, so a bulk order can't make thousands of pairs. */
export const PAIRING_VISIT_ITEMS_MAX = 25;
/** Most events read for one report. Past it the report says it is partial. */
export const PAIRING_MAX_EVENTS = 50_000;
/** The audiences segment the follow-on customers make. */
export const PAIRING_SEGMENT_ID = "ready_for_next_piece";
/** Events cited per figure. */
const CITED = 20;
const DAY_MS = 86_400_000;

/** What pairings read: completed sales (lines, channel, customer reference), and the catalog and stock. */
export const PAIRING_SALE_TYPES = ["sale.completed"] as const;
export const PAIRING_CATALOG_TYPES = CATALOG_TYPES;
/** The signals the audiences segment reads the same sales from: each purchase's customer and its lines. */
export const PAIRING_SALE_SIGNAL_KINDS = ["sale.customer_purchase", "sale.line"] as const;

export interface PairingSettings {
  /** PAIRING_MIN_ORDERS. */
  minOrders: number;
  /** PAIRING_WINDOW_DAYS. */
  windowDays: number;
}

export const DEFAULT_PAIRING_SETTINGS: PairingSettings = { minOrders: PAIRING_MIN_ORDERS, windowDays: PAIRING_WINDOW_DAYS };

/** Settings checked: whole numbers within their bounds. */
export function pairingSettings(settings: Partial<PairingSettings> = {}): PairingSettings {
  const out = { ...DEFAULT_PAIRING_SETTINGS, ...settings };
  if (!Number.isInteger(out.minOrders) || out.minOrders < PAIRING_MIN_ORDERS_RANGE.min || out.minOrders > PAIRING_MIN_ORDERS_RANGE.max) throw new RangeError(`minOrders must be a whole number from ${PAIRING_MIN_ORDERS_RANGE.min} to ${PAIRING_MIN_ORDERS_RANGE.max}`);
  if (!Number.isInteger(out.windowDays) || out.windowDays < PAIRING_WINDOW_DAYS_RANGE.min || out.windowDays > PAIRING_WINDOW_DAYS_RANGE.max) throw new RangeError(`windowDays must be a whole number from ${PAIRING_WINDOW_DAYS_RANGE.min} to ${PAIRING_WINDOW_DAYS_RANGE.max}`);
  return out;
}

// ---------------------------------------------------------------------------
// Visits

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const daysFrom = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
/** "engagement_ring" as "engagement ring". */
export const categoryWords = (category: string) => category.split("_").join(" ");

export interface PairingLine {
  sku: string;
  /** The SKU's matching key (stockSkuKey). */
  key: string;
  category: string;
  units: number;
  cents: number;
}

/** One visit: an order, or a known customer's orders on one day. */
export interface PairingVisit {
  id: string;
  customer: string | null;
  day: string;
  at: number;
  online: boolean;
  lines: PairingLine[];
  eventIds: string[];
  systems: string[];
}

interface Order {
  key: string;
  id: string;
  system: string;
  at: number;
  customer: string | null;
  online: boolean;
  lines: { sku: string; units: number; cents: number }[];
}

/** Orders as visits: a known customer's orders on one local day are one visit, an order without a customer its own. */
function toVisits(orders: readonly Order[], timeZone: string, categoryOf: (key: string) => string): PairingVisit[] {
  const visits = new Map<string, PairingVisit & { byKey: Map<string, PairingLine> }>();
  for (const o of [...orders].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))) {
    if (!o.lines.length) continue;
    const day = localDay(o.at, timeZone);
    const vk = o.customer !== null ? `c\u0000${o.customer}\u0000${day}` : `o\u0000${o.key}`;
    let v = visits.get(vk);
    if (!v) visits.set(vk, (v = { id: o.id, customer: o.customer, day, at: o.at, online: false, lines: [], eventIds: [], systems: [], byKey: new Map() }));
    v.online ||= o.online;
    if (!v.eventIds.includes(o.id)) v.eventIds.push(o.id);
    if (!v.systems.includes(o.system)) v.systems.push(o.system);
    for (const l of o.lines) {
      const key = stockSkuKey(l.sku);
      if (!key) continue;
      const line = v.byKey.get(key) ?? { sku: l.sku, key, category: categoryOf(key), units: 0, cents: 0 };
      line.units += l.units;
      line.cents += l.cents;
      v.byKey.set(key, line);
    }
  }
  return [...visits.values()]
    .map(({ byKey, ...v }) => ({ ...v, lines: [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)), systems: v.systems.sort() }))
    .filter((v) => v.lines.length > 0)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/**
 * Completed sales as visits: each order once (by its system and order id), its lines' units and revenue, its channel,
 * and its customer as identity matching knows them. Old sales are read from what retention kept (DURABLE_FIELDS).
 */
export function visitsFromSales(events: readonly StoredEvent[], timeZone: string, categoryOf: (key: string) => string, customerOf: (ref: string) => string = (r) => r): PairingVisit[] {
  const orders = new Map<string, Order>();
  // Oldest first, so the later version of an order sent again is the one that stands, whatever order the read gave.
  for (const event of [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id))) {
    const e = durableEvent(event);
    if (payloadGone(e) || e.type !== "sale.completed") continue;
    const at = Date.parse(e.occurredAt);
    if (Number.isNaN(at)) continue;
    const p = e.payload;
    const key = `${e.source}\u0000${str(p.saleId) ?? e.id}`;
    // The same order seen twice (sent again, or read in two spans) is counted once: the later version stands.
    const seen = orders.get(key);
    const lines: Order["lines"] = [];
    for (const raw of Array.isArray(p.lines) ? (p.lines as unknown[]) : []) {
      // A gift card sold isn't a piece: it pairs with nothing (the gift card desk reads it).
      if (!isObject(raw) || raw.giftCard === true) continue;
      const sku = str(raw.sku);
      const units = nonNegInt(raw.quantity);
      if (!sku || !units) continue;
      const unit = nonNegInt(raw.unitPriceCents) ?? 0;
      const discount = nonNegInt(raw.discountCents) ?? 0;
      lines.push({ sku, units, cents: Math.max(0, unit * units - discount) });
    }
    const ref = str(p.customerId);
    orders.set(key, { key, id: seen?.id ?? e.id, system: e.source, at: seen ? Math.min(seen.at, at) : at, customer: ref ? customerOf(ref) : null, online: str(p.channel) === "online", lines });
  }
  return toVisits([...orders.values()], timeZone, categoryOf);
}

/**
 * The same visits from the purchase signals that outlast retention (sale.customer_purchase and sale.line), for the
 * audiences segment: only purchases with a customer. A sale sent again under its own id is the same sale.
 */
export function visitsFromSignals(signals: readonly Signal[], timeZone: string, categoryOf: (key: string) => string, customerOf: (ref: string) => string = (r) => r): PairingVisit[] {
  const lines = new Map<string, Order["lines"]>();
  for (const s of signals) {
    if (s.kind !== "sale.line") continue;
    const event = s.derivedFromEventIds[0];
    const v = value<{ sku?: unknown; quantity?: unknown; revenueCents?: unknown; giftCard?: unknown }>(s);
    const sku = str(v.sku);
    const units = nonNegInt(v.quantity);
    if (!event || !sku || !units || v.giftCard === true) continue;
    lines.set(event, [...(lines.get(event) ?? []), { sku, units, cents: nonNegInt(v.revenueCents) ?? 0 }]);
  }
  const orders = new Map<string, Order>();
  for (const s of [...signals].sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id))) {
    if (s.kind !== "sale.customer_purchase") continue;
    const event = s.derivedFromEventIds[0] ?? s.id;
    const at = Date.parse(s.observedAt);
    if (Number.isNaN(at)) continue;
    const key = str(value<{ saleId?: unknown }>(s).saleId) ?? event;
    const seen = orders.get(key);
    orders.set(key, { key, id: seen?.id ?? event, system: "signals", at: seen ? Math.min(seen.at, at) : at, customer: customerOf(s.subject.id), online: false, lines: lines.get(event) ?? [] });
  }
  return toVisits([...orders.values()], timeZone, categoryOf);
}

/** Each piece's category, by its matching key, the way catalog gaps places it: the POS's category, else its words. */
export function pairingCategories(catalog: PaceRead, generatedAt: string): { categoryOf: (key: string) => string; standing: Map<string, CatalogStanding>; websites: string[]; stockSystems: string[] } {
  const s = catalogStanding({ generatedAt, catalog });
  return { categoryOf: (key: string) => s.pieces.get(key)?.category ?? "other", standing: s.pieces, websites: s.websites, stockSystems: s.stockSystems };
}

// ---------------------------------------------------------------------------
// Basket pairs

export type PairLevel = "product" | "category";

export interface PairSide {
  /** The SKU's matching key, or the category. */
  key: string;
  /** The SKU as the store's systems write it; null for a category. */
  sku: string | null;
  category: string;
  /** The piece's title, or the category in words. */
  name: string;
  /** Visits in the window with it. */
  visits: number;
  /** Of those, the ones that came online. */
  onlineVisits: number;
  /** Its average price a unit over the window. */
  averagePriceCents: number;
}

export interface BasketPair {
  /** `pp_` and a digest of the level and the two keys: the same every time it is worked out. */
  id: string;
  level: PairLevel;
  a: PairSide;
  b: PairSide;
  /** Visits with both. */
  together: number;
  /** Every visit in the window with a piece in it. */
  visits: number;
  /** together / visits. */
  support: number;
  /** together / visits with a, and together / visits with b. */
  confidence: { aToB: number; bToA: number };
  /** together × visits / (visits with a × visits with b): how much more often they are bought together than chance alone. */
  lift: number;
  formula: string;
  citation: Citation;
}

interface Side {
  key: string;
  sku: string | null;
  category: string;
  visits: number;
  onlineVisits: number;
  units: number;
  cents: number;
}

/** Whole visits as items: distinct pieces, or distinct categories (pieces whose category isn't known are left out). */
function itemsOf(v: PairingVisit, level: PairLevel): string[] {
  const keys = level === "product" ? v.lines.map((l) => l.key) : v.lines.map((l) => l.category).filter((c) => c !== "other");
  return [...new Set(keys)].sort().slice(0, PAIRING_VISIT_ITEMS_MAX);
}

export interface BasketStats {
  level: PairLevel;
  visits: number;
  sides: Map<string, Side>;
  together: Map<string, { a: string; b: string; count: number; eventIds: string[]; systems: Set<string> }>;
}

/** Every visit's items counted, alone and two at a time. Pure. */
export function basketStats(visits: readonly PairingVisit[], level: PairLevel): BasketStats {
  const sides = new Map<string, Side>();
  const together = new Map<string, { a: string; b: string; count: number; eventIds: string[]; systems: Set<string> }>();
  let n = 0;
  for (const v of visits) {
    const items = itemsOf(v, level);
    if (!items.length) continue;
    n++;
    for (const key of items) {
      const lines = v.lines.filter((l) => (level === "product" ? l.key === key : l.category === key));
      const side = sides.get(key) ?? { key, sku: level === "product" ? lines[0]!.sku : null, category: level === "product" ? lines[0]!.category : key, visits: 0, onlineVisits: 0, units: 0, cents: 0 };
      side.visits++;
      if (v.online) side.onlineVisits++;
      for (const l of lines) {
        side.units += l.units;
        side.cents += l.cents;
      }
      sides.set(key, side);
    }
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const id = `${items[i]}\u0000${items[j]}`;
        const t = together.get(id) ?? { a: items[i]!, b: items[j]!, count: 0, eventIds: [], systems: new Set<string>() };
        t.count++;
        if (t.eventIds.length < CITED) t.eventIds.push(...v.eventIds.slice(0, CITED - t.eventIds.length));
        for (const s of v.systems) t.systems.add(s);
        together.set(id, t);
      }
    }
  }
  return { level, visits: n, sides, together };
}

/** One pair's lift: together × visits / (visits with a × visits with b). */
export const pairLift = (together: number, visits: number, aVisits: number, bVisits: number) => (aVisits > 0 && bVisits > 0 ? (together * visits) / (aVisits * bVisits) : 0);

function sideOut(s: Side, name: (s: Side) => string): PairSide {
  return { key: s.key, sku: s.sku, category: s.category, name: name(s), visits: s.visits, onlineVisits: s.onlineVisits, averagePriceCents: s.units > 0 ? Math.round(s.cents / s.units) : 0 };
}

/** The pairs that show (minOrders or more visits together, lift PAIRING_MIN_LIFT or more), and how many didn't. */
export function basketPairs(stats: BasketStats, minOrders: number, name: (s: { key: string; sku: string | null; category: string }) => string): { pairs: BasketPair[]; belowMinimum: number; belowLift: number } {
  const pairs: BasketPair[] = [];
  let belowMinimum = 0;
  let belowLift = 0;
  const N = stats.visits;
  for (const t of stats.together.values()) {
    if (t.count < minOrders) {
      belowMinimum++;
      continue;
    }
    const sa = stats.sides.get(t.a)!;
    const sb = stats.sides.get(t.b)!;
    const lift = pairLift(t.count, N, sa.visits, sb.visits);
    if (lift < PAIRING_MIN_LIFT) {
      belowLift++;
      continue;
    }
    const a = sideOut(sa, name);
    const b = sideOut(sb, name);
    const aToB = t.count / sa.visits;
    const bToA = t.count / sb.visits;
    pairs.push({
      id: `pp_${stableDigest(`${stats.level}\u0000${t.a}\u0000${t.b}`)}`,
      level: stats.level,
      a,
      b,
      together: t.count,
      visits: N,
      support: round3(t.count / N),
      confidence: { aToB: round3(aToB), bToA: round3(bToA) },
      lift: round2(lift),
      formula: `support ${t.count} visits with both / ${N} visits = ${pctText(t.count / N)}; confidence ${a.name} → ${b.name} ${t.count} / ${sa.visits} = ${pctText(aToB)}, ${b.name} → ${a.name} ${t.count} / ${sb.visits} = ${pctText(bToA)}; lift ${t.count} × ${N} / (${sa.visits} × ${sb.visits}) = ${round2(lift)}`,
      citation: { eventIds: t.eventIds.slice(0, CITED), systems: [...t.systems].sort() },
    });
  }
  pairs.sort((x, y) => y.together - x.together || y.lift - x.lift || x.id.localeCompare(y.id));
  return { pairs, belowMinimum, belowLift };
}

// ---------------------------------------------------------------------------
// Follow-on pairs

export interface FollowOnPair {
  /** `pf_` and a digest of the two categories. */
  id: string;
  from: string;
  to: string;
  /** Customers who bought the first in the window. */
  buyers: number;
  /** Of them, the ones who bought the second on a later day. */
  followers: number;
  /** Days from the first to the second: the median, and the middle half (25th to 75th percentile, nearest rank). */
  medianDays: number;
  fromDays: number;
  toDays: number;
  /** Buyers whose first purchase was toDays or more ago, so the whole typical time has passed for them. */
  eligible: number;
  /** Of them, the ones who bought the second within toDays. */
  converted: number;
  /** converted / eligible: the measured follow-on rate; null when no buyer has had the time yet. */
  rate: number | null;
  /** The share of every customer (their first purchase toDays or more ago) who bought the second within toDays. */
  baseRate: number | null;
  /** rate / baseRate; null without a base. */
  lift: number | null;
  /** The second piece's average price a unit over the window. */
  averagePriceCents: number;
  formula: string;
  citation: Citation;
}

/** The nearest-rank percentile of a sorted list. */
function rank(sorted: readonly number[], p: number): number {
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/** Each known customer's visits in the window, oldest first. */
function customerVisits(visits: readonly PairingVisit[], fromDay: string, today: string): Map<string, PairingVisit[]> {
  const out = new Map<string, PairingVisit[]>();
  for (const v of visits) {
    if (v.customer === null || v.day < fromDay || v.day > today) continue;
    out.set(v.customer, [...(out.get(v.customer) ?? []), v]);
  }
  return out;
}

const categoriesOf = (v: PairingVisit) => new Set(v.lines.map((l) => l.category).filter((c) => c !== "other"));

/**
 * Follow-on pairs as of `today`, by category: for each customer's first purchase of a category in the window, the first
 * later day they bought each category (the same one too: a second stack ring). A pair shows with minOrders or more
 * customers following on and, where there is a base, a lift of PAIRING_MIN_LIFT or more. Pure.
 */
export function followOnPairs(visits: readonly PairingVisit[], today: string, settings: PairingSettings): { pairs: FollowOnPair[]; customers: number; belowMinimum: number; belowLift: number } {
  const fromDay = addDays(today, -settings.windowDays);
  const byCustomer = customerVisits(visits, fromDay, today);
  const prices = new Map<string, { units: number; cents: number }>();
  for (const v of visits) {
    if (v.day < fromDay || v.day > today) continue;
    for (const l of v.lines) {
      const p = prices.get(l.category) ?? { units: 0, cents: 0 };
      p.units += l.units;
      p.cents += l.cents;
      prices.set(l.category, p);
    }
  }
  const buyers = new Map<string, { customer: string; day: string }[]>();
  const lags = new Map<string, { from: string; to: string; byCustomer: Map<string, number>; eventIds: string[]; systems: Set<string> }>();
  const firsts: { customer: string; day: string; later: PairingVisit[] }[] = [];
  for (const [customer, list] of byCustomer) {
    firsts.push({ customer, day: list[0]!.day, later: list.filter((v) => v.day > list[0]!.day) });
    const firstOf = new Map<string, string>();
    for (const v of list) for (const c of categoriesOf(v)) if (!firstOf.has(c)) firstOf.set(c, v.day);
    for (const [x, xDay] of firstOf) {
      buyers.set(x, [...(buyers.get(x) ?? []), { customer, day: xDay }]);
      const seen = new Set<string>();
      for (const v of list) {
        if (v.day <= xDay) continue;
        for (const y of categoriesOf(v)) {
          if (seen.has(y)) continue;
          seen.add(y);
          const id = `${x}\u0000${y}`;
          const row = lags.get(id) ?? { from: x, to: y, byCustomer: new Map<string, number>(), eventIds: [], systems: new Set<string>() };
          row.byCustomer.set(customer, daysFrom(xDay, v.day));
          if (row.eventIds.length < CITED) row.eventIds.push(...v.eventIds.slice(0, CITED - row.eventIds.length));
          for (const s of v.systems) row.systems.add(s);
          lags.set(id, row);
        }
      }
    }
  }
  const pairs: FollowOnPair[] = [];
  let belowMinimum = 0;
  let belowLift = 0;
  for (const row of lags.values()) {
    const sorted = [...row.byCustomer.values()].sort((a, b) => a - b);
    if (sorted.length < settings.minOrders) {
      belowMinimum++;
      continue;
    }
    const median = rank(sorted, 0.5);
    const low = rank(sorted, 0.25);
    const high = rank(sorted, 0.75);
    const eligible = (buyers.get(row.from) ?? []).filter((b) => daysFrom(b.day, today) >= high);
    const converted = eligible.filter((b) => {
      const lag = row.byCustomer.get(b.customer);
      return lag !== undefined && lag <= high;
    }).length;
    const rate = eligible.length ? converted / eligible.length : null;
    const base = firsts.filter((f) => daysFrom(f.day, today) >= high);
    const baseHits = base.filter((f) => f.later.some((v) => daysFrom(f.day, v.day) <= high && categoriesOf(v).has(row.to))).length;
    const baseRate = base.length ? baseHits / base.length : null;
    const lift = rate !== null && baseRate !== null && baseRate > 0 ? rate / baseRate : null;
    if (lift !== null && lift < PAIRING_MIN_LIFT) {
      belowLift++;
      continue;
    }
    const price = prices.get(row.to);
    const fromWords = categoryWords(row.from);
    const toWords = categoryWords(row.to);
    const nextWords = row.from === row.to ? anotherPiece(toWords) : toWords;
    pairs.push({
      id: `pf_${stableDigest(`${row.from}\u0000${row.to}`)}`,
      from: row.from,
      to: row.to,
      buyers: buyers.get(row.from)?.length ?? 0,
      followers: sorted.length,
      medianDays: median,
      fromDays: low,
      toDays: high,
      eligible: eligible.length,
      converted,
      rate: rate === null ? null : round3(rate),
      baseRate: baseRate === null ? null : round3(baseRate),
      lift: lift === null ? null : round2(lift),
      averagePriceCents: price && price.units > 0 ? Math.round(price.cents / price.units) : 0,
      formula:
        rate === null
          ? `${plural(sorted.length, "customer")} bought ${nextWords} after a ${fromWords}, a median ${plural(median, "day")} later (middle half ${low} to ${high}); no ${fromWords} buyer has had ${plural(high, "day")} yet, so there is no rate`
          : `${converted} of the ${plural(eligible.length, `${fromWords} buyer`)} whose first ${fromWords} was ${high} or more days ago bought ${nextWords} within ${plural(high, "day")} = ${pctText(rate)}; a median ${plural(median, "day")} later (middle half ${low} to ${high})${lift !== null ? `; ${round2(lift)}× the ${pctText(baseRate!)} of all customers who did` : ""}`,
      citation: { eventIds: row.eventIds.slice(0, CITED), systems: [...row.systems].sort() },
    });
  }
  pairs.sort((x, y) => y.followers - x.followers || (y.rate ?? 0) - (x.rate ?? 0) || x.id.localeCompare(y.id));
  return { pairs, customers: byCustomer.size, belowMinimum, belowLift };
}

/** One customer ready for the next piece: inside a pair's typical days after buying the first, and not yet the second. */
export interface FollowOnDue {
  customer: string;
  pairId: string;
  from: string;
  to: string;
  /** The day of their latest purchase of the first. */
  boughtOn: string;
  daysSince: number;
  /** The typical window, as days: boughtOn + fromDays to boughtOn + toDays. */
  dueFrom: string;
  dueTo: string;
  baseCents: number;
  rate: number;
  why: string;
  eventIds: string[];
}

/** A piece of a category in words: "a pendant", "an engagement ring", "earrings". */
export function onePiece(words: string): string {
  if (words.endsWith("s")) return words;
  return `${/^[aeiou]/.test(words) ? "an" : "a"} ${words}`;
}

/** One more of a category in words: "another ring", "more earrings". */
export function anotherPiece(words: string): string {
  return words.endsWith("s") ? `more ${words}` : `another ${words}`;
}

/** Customers inside a follow-on pair's typical window (fromDays to toDays after their latest first piece) with no second since. Pure. */
export function followOnDue(visits: readonly PairingVisit[], pairs: readonly FollowOnPair[], today: string, windowDays: number): FollowOnDue[] {
  const byCustomer = customerVisits(visits, addDays(today, -windowDays), today);
  const out: FollowOnDue[] = [];
  for (const [customer, list] of byCustomer) {
    for (const p of pairs) {
      if (p.rate === null || p.rate <= 0 || p.averagePriceCents <= 0) continue;
      const last = [...list].reverse().find((v) => categoriesOf(v).has(p.from));
      if (!last) continue;
      const since = daysFrom(last.day, today);
      if (since < p.fromDays || since > p.toDays) continue;
      // Not yet the second: for a different piece, none in that visit or since; for another of the same, none since.
      const bought = list.some((v) => (p.from === p.to ? v.day > last.day : v.day >= last.day) && categoriesOf(v).has(p.to));
      if (bought) continue;
      const fromWords = categoryWords(p.from);
      const toWords = categoryWords(p.to);
      out.push({
        customer,
        pairId: p.id,
        from: p.from,
        to: p.to,
        boughtOn: last.day,
        daysSince: since,
        dueFrom: addDays(last.day, p.fromDays),
        dueTo: addDays(last.day, p.toDays),
        baseCents: p.averagePriceCents,
        rate: p.rate,
        why: `Bought ${onePiece(fromWords)} on ${last.day}, ${plural(since, "day")} ago, and no ${p.from === p.to ? `other ${toWords}` : toWords} since; the store's ${fromWords} buyers buy ${p.from === p.to ? anotherPiece(toWords) : toWords} a median ${plural(p.medianDays, "day")} later (${p.fromDays} to ${p.toDays}), ${pctText(p.rate)} of them.`,
        eventIds: last.eventIds.slice(0, CITED),
      });
    }
  }
  return out.sort((a, b) => b.baseCents * b.rate - a.baseCents * a.rate || a.customer.localeCompare(b.customer) || a.pairId.localeCompare(b.pairId));
}

// ---------------------------------------------------------------------------
// Actions

/** Whether X's page already shows Y: "not_shown" where it was read and doesn't; "not_read" where nothing reads it. */
export type ListingLink = "not_shown" | "not_read";

export interface CrossSell {
  /** `pc_` and a digest of the level and the two keys, in order: the same every time it is worked out. */
  id: string;
  pairId: string;
  level: PairLevel;
  /** Show `to` on `from`'s page. */
  from: PairSide;
  to: PairSide;
  /** Visits with both / visits with `from`. */
  attachRate: number;
  together: number;
  /**
   * Whether `from`'s page already shows `to`, from its Shopify complementary and related products metafields: false
   * where they were read and don't name it, "not_read" where nothing reads them (another website, a category, a
   * piece not on Shopify, or a record read before they were). A pair whose page already shows it (true) isn't listed:
   * it is counted under crossSellsAlreadyShown.
   */
  pageShowsPartner: false | "not_read";
  /** The same, as before: "not_shown" for false. */
  listing: ListingLink;
  listingWhy: string;
  /** Whether `from` is live on the website; null when no website catalog has synced (or for a category). */
  fromLive: boolean | null;
  baseCents: number;
  valueCents: number;
  formula: string;
  nextStep: string;
  citation: Citation;
}

export interface PartnerOut {
  id: string;
  pairId: string;
  level: PairLevel;
  /** The piece (or category) bought, and its partner, which is out. */
  piece: PairSide;
  partner: PairSide;
  attachRate: number;
  onHand: number;
  why: string;
  nextStep: string;
  /** The partner's sales the window's visits with the piece would bring: visits with it × the attach rate × its price. */
  valueCents: number;
  formula: string;
  eventIds: string[];
}

export interface PairingSegment {
  id: typeof PAIRING_SEGMENT_ID;
  name: string;
  size: number;
  baseCents: number;
  valueCents: number;
  formula: string;
  exportPath: string;
}

export interface Pairings {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  today: string;
  /** no_data: no sale has synced; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  settings: PairingSettings & { minLift: number; fromDay: string; toDay: string };
  /** Orders and visits read in the window. */
  orders: number;
  visits: number;
  formula: string;
  basket: {
    products: BasketPair[];
    categories: BasketPair[];
    /** Pairs bought together fewer than minOrders times, and pairs at or under PAIRING_MIN_LIFT: counted, not shown. */
    hidden: { belowMinimum: number; belowLift: number };
  };
  followOn: { pairs: FollowOnPair[]; customers: number; hidden: { belowMinimum: number; belowLift: number } };
  crossSells: CrossSell[];
  stock: PartnerOut[];
  /** The audiences segment of customers ready for the next piece; null when audiences aren't set up here. */
  segment: PairingSegment | null;
  stockKnown: boolean;
  listingKnown: boolean;
  /**
   * Cross-sells left out because the piece's page already shows its partner (its Shopify complementary or related
   * products metafield names it). Null when no Shopify store is connected and synced (the server's coverage), never 0.
   */
  crossSellsAlreadyShown: number | null;
  /** The piece or category a question named, and only its pairs, when one did. */
  focus: { level: PairLevel; key: string; name: string } | null;
  missing: string[];
  notes: string[];
  text: string;
}

export interface PairingInput {
  organizationId: string;
  timeZone: string;
  /** When the report is worked out, ISO 8601. */
  now: string;
  /** Completed sales over the window. */
  sales: PaceRead;
  /** The catalog and stock (CATALOG_TYPES) over the window. */
  catalog: PaceRead;
  customerOf?: (ref: string) => string;
  settings?: Partial<PairingSettings>;
  /** The ready_for_next_piece audience, as audiences work it out; null or absent when audiences aren't set up. */
  segment?: PairingSegment | null;
  /** A question to narrow the report to one piece or category ("what sells with this pendant?"). */
  question?: string;
}

/** The days the server reads: the window, to now. */
export function pairingWindow(now: Date, timeZone: string, windowDays: number): { from: string; to: string; fromDay: string; today: string } {
  const today = localDay(now.getTime(), timeZone);
  const fromDay = addDays(today, -windowDays);
  return { from: new Date(now.getTime() - (windowDays + 1) * DAY_MS).toISOString(), to: new Date(now.getTime() + 1).toISOString(), fromDay, today };
}

const NOT_READ = "Whether the page already shows it is read only from a Shopify piece's complementary and related products metafields; for this pair they weren't read (another website, a category, a piece not on Shopify, or a product not synced since they were), so it is not read.";
const NOT_SHOWN = "Its Shopify page's complementary and related products metafields were read and don't name it, so the page doesn't show it yet.";
const PAGE_NOTE = "Whether a page already shows a partner is read from Shopify's standard complementary and related products metafields (shopify--discovery--product_recommendation); a cross-sell whose page already shows its partner isn't listed. Another website's cross-sells, and category pages, are not read.";

/**
 * What the catalog says of each piece's Shopify page: the product each SKU is listed under (its latest Shopify
 * record), and each product's complementary and related products, from its latest record read with its details. A
 * webhook's copy carries none and leaves them.
 */
export function shopifyPages(catalog: PaceRead): { productOf: Map<string, string>; partners: Map<string, Set<string>> } {
  const productOf = new Map<string, string>();
  const partners = new Map<string, Set<string>>();
  const events = catalog.events
    .filter((e) => e.type === "product.updated" && e.source === "shopify")
    .map((e) => durableEvent(e))
    .filter((e) => !payloadGone(e))
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id));
  for (const e of events) {
    const product = str(e.payload.productId);
    if (!product) continue;
    for (const v of Array.isArray(e.payload.variants) ? (e.payload.variants as unknown[]) : []) {
      const sku = isObject(v) ? str(v.sku) : null;
      if (sku) productOf.set(stockSkuKey(sku), product);
    }
    if (e.payload.detailsRead === true && Array.isArray(e.payload.relatedProductIds)) {
      partners.set(product, new Set((e.payload.relatedProductIds as unknown[]).flatMap((x) => str(x) ?? [])));
    }
  }
  return { productOf, partners };
}

/** The piece or category a question names: a SKU written in it, else a category's words. */
export function pairingFocusOf(question: string, known: ReadonlyMap<string, { sku: string; category: string; name: string }>): Pairings["focus"] {
  const words: string[] = [];
  let word = "";
  for (const ch of `${question.slice(0, 500)} `) {
    const keep = ch !== " " && ch !== "?" && ch !== "," && ch !== "!" && ch !== "'" && ch !== '"';
    if (keep) word += ch;
    else {
      if (word) words.push(word.endsWith(".") ? word.slice(0, -1) : word);
      word = "";
    }
  }
  for (const w of words) {
    const key = stockSkuKey(w);
    const piece = key.length >= 3 ? known.get(key) : undefined;
    if (piece && /\d/.test(key)) return { level: "product", key, name: piece.name };
  }
  const text = ` ${words.join(" ").toLowerCase()} `;
  for (const [category, phrases] of FOCUS_WORDS) if (phrases.some((p) => text.includes(` ${p} `))) return { level: "category", key: category, name: categoryWords(category) };
  return null;
}

/** Words that name each category in a question, tried in order: "engagement ring" before "ring". */
const FOCUS_WORDS: readonly [string, readonly string[]][] = [
  ["engagement_ring", ["engagement ring", "engagement rings", "solitaire", "solitaires"]],
  ["wedding_band", ["wedding band", "wedding bands", "band", "bands", "eternity band"]],
  ["earrings", ["earring", "earrings", "studs", "hoops", "huggies"]],
  ["pendant", ["pendant", "pendants", "charm", "charms", "locket"]],
  ["necklace", ["necklace", "necklaces", "chain", "chains"]],
  ["bracelet", ["bracelet", "bracelets", "bangle", "bangles"]],
  ["watch", ["watch", "watches"]],
  ["ring", ["ring", "rings", "stack ring", "stacking ring"]],
];

/** Builds the report as of `now`. Pure: the same events and settings give the same report. */
export function buildPairings(input: PairingInput): Pairings {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const settings = pairingSettings(input.settings);
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const fromDay = addDays(today, -settings.windowDays);
  const generatedAt = new Date(nowMs).toISOString();
  const { categoryOf, standing, websites, stockSystems } = pairingCategories(input.catalog, generatedAt);
  const stockKnown = stockSystems.length > 0;
  const listingKnown = websites.length > 0;
  const pages = shopifyPages(input.catalog);
  /** Whether `from`'s Shopify page shows `to`: true, false, or "not_read" where its metafields weren't read. */
  const pageShows = (level: PairLevel, from: PairSide, to: PairSide): boolean | "not_read" => {
    if (level !== "product") return "not_read";
    const product = pages.productOf.get(from.key);
    const shown = product ? pages.partners.get(product) : undefined;
    if (!shown) return "not_read";
    const partner = pages.productOf.get(to.key);
    return partner !== undefined && shown.has(partner);
  };
  let alreadyShown = 0;
  const all = visitsFromSales(input.sales.events, tz, categoryOf, input.customerOf);
  const visits = all.filter((v) => v.day >= fromDay && v.day <= today);
  const orders = new Set(visits.flatMap((v) => v.eventIds)).size;
  const missing: string[] = [];
  const notes: string[] = [];

  const name = (s: { key: string; sku: string | null; category: string }) => (s.sku === null ? categoryWords(s.category) : (standing.get(s.key)?.title ?? s.sku));
  const productStats = basketStats(visits, "product");
  const categoryStats = basketStats(visits, "category");
  const products = basketPairs(productStats, settings.minOrders, name);
  const categories = basketPairs(categoryStats, settings.minOrders, name);
  const follow = followOnPairs(all, today, settings);

  // Cross-sells: each strong pair, both ways round.
  const crossSells: CrossSell[] = [];
  const stock: PartnerOut[] = [];
  const directions = (p: BasketPair): [PairSide, PairSide, number][] => [
    [p.a, p.b, p.together / p.a.visits],
    [p.b, p.a, p.together / p.b.visits],
  ];
  for (const p of [...products.pairs, ...categories.pairs]) {
    for (const [from, to, attach] of directions(p)) {
      const fromLive = p.level === "product" && listingKnown ? (standing.get(from.key)?.live ?? false) : null;
      // A piece that isn't on the website has no page to show its partner on.
      if (fromLive === false) continue;
      const shows = pageShows(p.level, from, to);
      // Its page already shows the partner: nothing to add, so it isn't listed or valued.
      if (shows === true) {
        alreadyShown++;
        continue;
      }
      const baseCents = from.onlineVisits * to.averagePriceCents;
      const valueCents = Math.round(from.onlineVisits * attach * to.averagePriceCents);
      const page = p.level === "product" ? `${from.name}'s page` : `${from.name} pages`;
      crossSells.push({
        id: `pc_${stableDigest(`${p.level}\u0000${from.key}\u0000${to.key}`)}`,
        pairId: p.id,
        level: p.level,
        from,
        to,
        attachRate: round3(attach),
        together: p.together,
        pageShowsPartner: shows,
        listing: shows === false ? "not_shown" : "not_read",
        listingWhy: shows === false ? NOT_SHOWN : NOT_READ,
        fromLive,
        baseCents,
        valueCents,
        formula: `${plural(from.onlineVisits, "online order")} with ${from.name} × ${pctText(attach)} attach rate (${p.together} of ${from.visits} visits with ${from.name} also had ${to.name}) × ${dollars(to.averagePriceCents)} ${to.name}'s average price = ${dollars(valueCents)}`,
        nextStep: `Show ${to.name} on ${page} (a "pairs well with" block, a related product or a bundle) in the website's own admin. KaratOS changes no listing.`,
        citation: p.citation,
      });
      // The partner out of stock: read the way catalog gaps reads stock (the store's own count less sales it hasn't counted).
      if (!stockKnown) continue;
      const onHand = p.level === "product" ? (standing.get(to.key)?.storeOnHand ?? null) : categoryOnHand(standing, to.key);
      if (onHand !== 0) continue;
      const lost = Math.round(from.visits * attach * to.averagePriceCents);
      stock.push({
        id: `po_${stableDigest(`${p.level}\u0000${from.key}\u0000${to.key}`)}`,
        pairId: p.id,
        level: p.level,
        piece: from,
        partner: to,
        attachRate: round3(attach),
        onHand,
        why: `${to.name} sells with ${from.name} (${pctText(attach)} of visits with ${from.name}) and is out of stock${p.level === "category" ? ": none of its pieces is on hand" : ""}.`,
        nextStep: `Restock ${to.name}${p.level === "product" && to.sku ? ` (${to.sku})` : ""}, or show an in-stock alternative beside ${from.name}.`,
        valueCents: lost,
        formula: `${plural(from.visits, "visit")} with ${from.name} in the window × ${pctText(attach)} attach rate × ${dollars(to.averagePriceCents)} = ${dollars(lost)}`,
        eventIds: p.level === "product" ? (standing.get(to.key)?.eventIds ?? []).slice(0, CITED) : [],
      });
    }
  }
  crossSells.sort((a, b) => b.valueCents - a.valueCents || b.together - a.together || a.id.localeCompare(b.id));
  stock.sort((a, b) => b.valueCents - a.valueCents || a.id.localeCompare(b.id));

  const status: Pairings["status"] = all.length === 0 ? "no_data" : input.sales.truncated || input.catalog.truncated ? "partial" : "ok";
  if (!stockKnown) missing.push("No point of sale or inventory system has sent stock counts, so whether a pair's partner is in stock isn't known: connect one to see it, not 0.");
  if (!listingKnown) missing.push("No website catalog (Shopify, WooCommerce, BigCommerce, Wix or Squarespace) has synced, so whether each piece is live online isn't known.");
  if (input.segment === undefined || input.segment === null) missing.push("Audiences aren't set up here, so the customers ready for the next piece aren't counted.");
  notes.push(
    `A visit is one order, or a known customer's orders on one day. Pairs are read from the last ${settings.windowDays} days (PAIRING_WINDOW_DAYS); a pair shows with ${settings.minOrders} or more visits together (PAIRING_MIN_ORDERS) and a lift of ${PAIRING_MIN_LIFT} or more, so a coincidence never shows.`,
    "Follow-on pairs are by category and by customer, as identity matching links their references; the rate counts only customers whose first piece was long enough ago for the whole typical time to have passed.",
    PAGE_NOTE,
    "KaratOS lists, links and sends nothing; every next step is a suggestion.",
  );
  const known = new Map<string, { sku: string; category: string; name: string }>();
  for (const s of productStats.sides.values()) known.set(s.key, { sku: s.sku ?? s.key, category: s.category, name: name(s) });
  const focus = input.question ? pairingFocusOf(input.question, known) : null;
  // A question about one piece is about its category too; one about a category, about its pieces.
  const focusCategory = focus === null ? null : focus.level === "product" ? (known.get(focus.key)?.category ?? null) : focus.key;
  const aboutSide = (s: PairSide) => focus === null || s.key === focus.key || (focus.level === "category" && s.category === focus.key);
  const aboutCategory = (c: string) => focus === null || c === focusCategory;
  const report: Omit<Pairings, "text"> = {
    organizationId: input.organizationId,
    timeZone: tz,
    generatedAt,
    today,
    status,
    settings: { ...settings, minLift: PAIRING_MIN_LIFT, fromDay, toDay: today },
    orders,
    visits: productStats.visits,
    formula: "support = visits with both ÷ all visits; confidence X → Y = visits with both ÷ visits with X; lift = confidence X → Y ÷ (visits with Y ÷ all visits) = visits with both × all visits ÷ (visits with X × visits with Y). Cross-sell value = X's online orders × the attach rate (confidence X → Y) × Y's average price. Follow-on value = members × the follow-on rate × the next piece's average price.",
    basket: {
      products: products.pairs.filter((p) => aboutSide(p.a) || aboutSide(p.b)).slice(0, PAIRING_SHOWN),
      categories: categories.pairs.filter((p) => aboutCategory(p.a.key) || aboutCategory(p.b.key)).slice(0, PAIRING_SHOWN),
      hidden: { belowMinimum: products.belowMinimum + categories.belowMinimum, belowLift: products.belowLift + categories.belowLift },
    },
    followOn: { pairs: follow.pairs.filter((p) => aboutCategory(p.from) || aboutCategory(p.to)).slice(0, PAIRING_SHOWN), customers: follow.customers, hidden: { belowMinimum: follow.belowMinimum, belowLift: follow.belowLift } },
    crossSells: crossSells.filter((c) => (c.level === "product" ? aboutSide(c.from) : aboutCategory(c.from.key))).slice(0, PAIRING_CROSS_SELLS_SHOWN),
    stock: stock.filter((x) => (x.level === "product" ? aboutSide(x.piece) || aboutSide(x.partner) : aboutCategory(x.piece.key) || aboutCategory(x.partner.key))),
    segment: input.segment ?? null,
    stockKnown,
    listingKnown,
    crossSellsAlreadyShown: alreadyShown,
    focus,
    missing,
    notes,
  };
  return { ...report, text: pairingsText(report) };
}

/** The stock of a category: the sum of its pieces' counts, or null when no piece of it has a count. */
function categoryOnHand(standing: ReadonlyMap<string, CatalogStanding>, category: string): number | null {
  let known = false;
  let n = 0;
  for (const p of standing.values()) {
    if (p.category !== category || p.storeOnHand === null) continue;
    known = true;
    n += Math.max(0, p.storeOnHand);
  }
  return known ? n : null;
}

// ---------------------------------------------------------------------------
// Words

const pairWords = (p: BasketPair) => `${p.a.name} + ${p.b.name}: ${p.together} of ${p.visits} visits together, lift ${p.lift}`;
const followWords = (p: FollowOnPair) => `${categoryWords(p.from)} → ${p.from === p.to ? anotherPiece(categoryWords(p.to)) : categoryWords(p.to)}: ${plural(p.followers, "customer")}, a median ${plural(p.medianDays, "day")} later (${p.fromDays} to ${p.toDays})${p.rate !== null ? `, ${pctText(p.rate)} of buyers` : ""}`;

/** The report's headline: the top pair, the top cross-sell and the follow-on segment. */
export function pairingsLine(r: Pick<Pairings, "status" | "basket" | "followOn" | "crossSells" | "segment" | "settings" | "visits" | "focus">): string {
  if (r.status === "no_data") return "Pairings: no sales have synced, so nothing is known to sell together yet.";
  const top = r.basket.categories[0] ?? r.basket.products[0];
  const about = r.focus ? ` with ${r.focus.name}` : "";
  const head = top ? `Sells together${about}: ${pairWords(top)}.` : `Nothing sells together${about} often enough to show: no pair has ${r.settings.minOrders} or more of the ${plural(r.visits, "visit")} in the last ${r.settings.windowDays} days with a lift of ${PAIRING_MIN_LIFT} or more.`;
  const follow = r.followOn.pairs[0] ? ` Next piece: ${followWords(r.followOn.pairs[0])}.` : "";
  const cross = r.crossSells[0] ? ` Top cross-sell: show ${r.crossSells[0].to.name} on ${r.crossSells[0].from.name}${r.crossSells[0].level === "product" ? "'s page" : " pages"}, about ${dollars(r.crossSells[0].valueCents)}.` : "";
  const seg = r.segment && r.segment.size > 0 ? ` Ready for the next piece: ${plural(r.segment.size, "customer")}, about ${dollars(r.segment.valueCents)}.` : "";
  return `${head}${follow}${cross}${seg}`;
}

function pairingsText(r: Omit<Pairings, "text">): string {
  const lines = [pairingsLine(r)];
  if (r.status === "no_data") return lines.join("\n");
  lines.push(`Read from ${plural(r.orders, "order")} in ${plural(r.visits, "visit")}, ${r.settings.fromDay} to ${r.settings.toDay}. ${r.basket.hidden.belowMinimum} pairs bought together fewer than ${r.settings.minOrders} times and ${r.basket.hidden.belowLift} no likelier together than ${PAIRING_MIN_LIFT}× chance aren't shown.`);
  for (const p of r.basket.categories.slice(0, 5)) lines.push(`- ${pairWords(p)} (${p.formula}). [${cite(p.citation)}]`);
  for (const p of r.basket.products.slice(0, 5)) lines.push(`- ${pairWords(p)} (${p.formula}). [${cite(p.citation)}]`);
  for (const p of r.followOn.pairs.slice(0, 5)) lines.push(`- ${followWords(p)} (${p.formula}).`);
  if (r.crossSellsAlreadyShown) lines.push(`${plural(r.crossSellsAlreadyShown, "cross-sell")} left out: the piece's Shopify page already shows its partner.`);
  for (const c of r.crossSells.slice(0, 5)) lines.push(`- Show ${c.to.name} on ${c.from.name}${c.level === "product" ? "'s page" : " pages"}: about ${dollars(c.valueCents)} (${c.formula}). ${c.pageShowsPartner === false ? "Its page doesn't show it yet." : "Whether its page shows it: not read."} {${c.id}}`);
  for (const x of r.stock.slice(0, 3)) lines.push(`- ${x.why} About ${dollars(x.valueCents)} (${x.formula}). {${x.id}}`);
  if (r.segment) lines.push(`Ready for the next piece: ${plural(r.segment.size, "customer")}, about ${dollars(r.segment.valueCents)} (${r.segment.formula}). Export at GET ${r.segment.exportPath}; KaratOS sends nothing.`);
  lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, the money list and ask

export interface BriefPairings {
  /** The morning the brief is read: a Monday. */
  date: string;
  topPair: { id: string; level: PairLevel; a: string; b: string; together: number; lift: number } | null;
  topCrossSell: { id: string; valueCents: number } | null;
  segment: { size: number; valueCents: number } | null;
  text: string;
}

const isMondayDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay() === 1;

/** The brief's weekly pairings section for the morning `readOn`: Mondays only, and only with a pair or a segment to name. */
export function briefPairings(r: Pairings, readOn: string): BriefPairings | null {
  if (!isMondayDay(readOn) || r.status === "no_data") return null;
  // The report is worked out as of now: only a brief read this week or next names it.
  const ahead = daysFrom(r.today, readOn);
  if (ahead < -6 || ahead > 7) return null;
  const top = r.basket.categories[0] ?? r.basket.products[0] ?? null;
  const cross = r.crossSells[0] ?? null;
  const seg = r.segment && r.segment.size > 0 ? r.segment : null;
  if (!top && !seg && !r.followOn.pairs.length) return null;
  const text = [
    top ? `Top pair: ${pairWords(top)}.` : "No pair sells together often enough to show yet.",
    ...(cross ? [`Show ${cross.to.name} on ${cross.from.name}${cross.level === "product" ? "'s page" : " pages"}: about ${dollars(cross.valueCents)} (${cross.formula}). {${cross.id}}`] : []),
    ...(r.followOn.pairs[0] ? [`Next piece: ${followWords(r.followOn.pairs[0])}.`] : []),
    ...(seg ? [`Ready for the next piece: ${plural(seg.size, "customer")}, about ${dollars(seg.valueCents)}. Export at GET ${seg.exportPath} and send it from your own email or text tool; KaratOS sends nothing.`] : []),
    "See GET /v1/pairings for every pair and its formula.",
  ];
  return {
    date: readOn,
    topPair: top ? { id: top.id, level: top.level, a: top.a.name, b: top.b.name, together: top.together, lift: top.lift } : null,
    topCrossSell: cross ? { id: cross.id, valueCents: cross.valueCents } : null,
    segment: seg ? { size: seg.size, valueCents: seg.valueCents } : null,
    text: text.join("\n"),
  };
}

/** A customer ready for the next piece, as the money list takes one: from the audiences segment, after its exclusions. */
export interface PairingFollowOnEntry {
  customer: string;
  from: string;
  to: string;
  boughtOn: string;
  dueTo: string;
  baseCents: number;
  rate: number;
  why: string;
  eventIds: string[];
}

export interface PairingsForMoneyList {
  crossSells: CrossSell[];
  followOns: PairingFollowOnEntry[];
  segment: { id: string; name: string; exportPath: string } | null;
}

/** The top cross-sell gaps (worth something, the listing link not confirmed) and the follow-on customers, for the money list. */
export function pairingsForMoneyList(r: Pairings, followOns: readonly PairingFollowOnEntry[]): PairingsForMoneyList | null {
  // Every one listed is a gap: a cross-sell whose page already shows its partner is never listed.
  const crossSells = r.crossSells.filter((c) => c.valueCents > 0).slice(0, PAIRING_MONEY_CROSS_SELLS);
  const top = [...followOns].sort((a, b) => b.baseCents * b.rate - a.baseCents * a.rate || a.customer.localeCompare(b.customer)).slice(0, PAIRING_MONEY_FOLLOW_ONS);
  if (!crossSells.length && !top.length) return null;
  return { crossSells, followOns: top, segment: r.segment ? { id: r.segment.id, name: r.segment.name, exportPath: r.segment.exportPath } : null };
}

/** The money list record id of a pair: both sides, `sku:` or `category:` each, joined by ">". */
export const pairRecordId = (level: PairLevel, from: { key: string; sku: string | null }, to: { key: string; sku: string | null }) => (level === "product" ? `sku:${from.sku ?? from.key}>sku:${to.sku ?? to.key}` : `category:${from.key}>category:${to.key}`);

/** A pair record id's two sides as outcome keys ("sku:RING-1", "category:earrings"), or null when it isn't one. */
export function pairRecordSides(id: string): [string, string] | null {
  for (const marker of [">sku:", ">category:"]) {
    const at = id.lastIndexOf(marker);
    if (at <= 0) continue;
    const a = id.slice(0, at);
    const b = id.slice(at + 1);
    if ((a.startsWith("sku:") || a.startsWith("category:")) && a.length > a.indexOf(":") + 1 && b.length > b.indexOf(":") + 1) return [a, b];
  }
  return null;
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

/** Phrases that ask what sells together, or what to cross-sell. */
const PAIRING_PHRASES = [
  "sells with",
  "sell with",
  "sold with",
  "selling with",
  "goes with",
  "go with this",
  "go with it",
  "goes well with",
  "pairs with",
  "pair with",
  "pairs well",
  "pairing",
  "pairings",
  "bought together",
  "buy together",
  "sell together",
  "sells together",
  "sold together",
  "frequently bought",
  "cross sell",
  "cross sells",
  "cross selling",
  "crosssell",
  "upsell",
  "upsells",
  "add on",
  "add ons",
  "next piece",
  "buy next",
  "buys next",
  "bought next",
  "what else do people buy",
  "what else do customers buy",
  "what else did they buy",
  "also buy",
  "also bought",
];

/** True when text asks what sells together or what to cross-sell: "what sells with this pendant?", "what should we cross-sell?". */
export function asksPairings(text: string): boolean {
  const s = spaced(text);
  return PAIRING_PHRASES.some((p) => s.includes(` ${p} `));
}

/** The report's figures for ask, each cited. */
export function pairingFacts(r: Pairings): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  const top = r.basket.categories[0] ?? r.basket.products[0];
  if (top && top.citation.eventIds.length) out.push({ label: `visits with ${top.a.name} and ${top.b.name} (of ${top.visits})`, value: top.together, unit: "count", citation: top.citation });
  const cross = r.crossSells[0];
  if (cross && cross.citation.eventIds.length) out.push({ label: `show ${cross.to.name} on ${cross.from.name}: expected value`, value: cross.valueCents, unit: "cents", citation: cross.citation });
  const follow = r.followOn.pairs[0];
  if (follow && follow.citation.eventIds.length) out.push({ label: `customers who bought ${categoryWords(follow.to)} after ${categoryWords(follow.from)}`, value: follow.followers, unit: "count", citation: follow.citation });
  return out;
}

/** Sizes, pairs and values only, for the Slack agents: never a customer. */
export function pairingsSummary(r: Pick<Pairings, "generatedAt" | "text">): string {
  return `Pairings as of ${r.generatedAt} (what sells together in the store's own sales, with support, confidence and lift; follow-on pairs by category; KaratOS lists, links and sends nothing).\n${r.text}`;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * For PAIRING_MIN_ORDERS: the pairs above PAIRING_MIN_LIFT in the first half of a period that weren't in the second (a
 * coincidence), with how many visits together they had in the first, and every such pair's count with whether it held.
 */
export function pairingCoincidences(visits: readonly PairingVisit[], fromDay: string, toDay: string): { coincidences: number[]; judged: { count: number; held: boolean }[] } {
  const span = daysFrom(fromDay, toDay);
  const mid = addDays(fromDay, Math.floor(span / 2));
  const first = visits.filter((v) => v.day >= fromDay && v.day < mid);
  const second = visits.filter((v) => v.day >= mid && v.day <= toDay);
  const coincidences: number[] = [];
  const judged: { count: number; held: boolean }[] = [];
  for (const level of ["product", "category"] as const) {
    const a = basketStats(first, level);
    const b = basketStats(second, level);
    for (const [id, t] of a.together) {
      if (t.count < 2) continue;
      if (pairLift(t.count, a.visits, a.sides.get(t.a)!.visits, a.sides.get(t.b)!.visits) < PAIRING_MIN_LIFT) continue;
      const later = b.together.get(id);
      const held = !!later && pairLift(later.count, b.visits, b.sides.get(t.a)!.visits, b.sides.get(t.b)!.visits) >= PAIRING_MIN_LIFT;
      judged.push({ count: t.count, held });
      if (!held) coincidences.push(t.count);
    }
  }
  return { coincidences, judged };
}

/** For PAIRING_WINDOW_DAYS: days from each known customer's first purchase in a period to their next one. */
export function pairingReturnLags(visits: readonly PairingVisit[], fromDay: string, toDay: string): number[] {
  const byCustomer = customerVisits(visits, fromDay, toDay);
  const out: number[] = [];
  for (const list of byCustomer.values()) {
    const next = list.find((v) => v.day > list[0]!.day);
    if (next) out.push(daysFrom(list[0]!.day, next.day));
  }
  return out;
}
