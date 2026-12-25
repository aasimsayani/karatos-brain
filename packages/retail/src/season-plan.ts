import type { StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, cite, dayBounds, isDay, isTimeZone, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { stockSkuKey } from "./departments/stock-agreement.js";
import { stableDigest } from "./lead-desk.js";
import { storeOpensOn } from "./lead-scorecard.js";
import { catalogStanding, CATALOG_SALES_DAYS, CATALOG_TYPES, type CatalogStanding } from "./catalog-gaps.js";
import { buildMarketingPeriod, MARKETING_AD_TYPES, MARKETING_EMAIL_TYPES, type MarketingPeriod } from "./marketing-return.js";
import { PACE_YOY_DAYS, yearOverYearPace, type PaceRead, type YearOverYearPace } from "./sales-pace.js";
import { AUDIENCE_SEGMENTS, type AudienceSegmentId } from "./audiences.js";
import type { StoreHours } from "./store-hours.js";

/**
 * The season plan: how ready the store is for the next retail jewelry peak
 * (Valentine's Day, Mother's Day, graduation, Black Friday to Cyber Monday,
 * the holidays and the engagement season), so it isn't under-stocked,
 * unlisted, late on ads or past the shipping cutoff when the wave comes.
 *
 * Each peak has a date (fixed, such as February 14, or computed, such as the
 * second Sunday of May and the day after the fourth Thursday of November) and
 * a window around it. The plan covers the next peak, inside SEASON_LEAD_DAYS
 * or the first one after, and reads, from what the instance already keeps:
 *
 * - last year's same window from the store's own sales: revenue, orders and
 *   units, their lift against the SEASON_BASELINE_DAYS before the window, by
 *   category and SKU, and the top movers;
 * - whether each top mover is in stock now, with its days of cover at last
 *   season's pace, and whether it is live on the website, read the way
 *   catalog gaps reads them;
 * - ad spend and what it brought in over last season's window against the
 *   last 28 days, read the way marketing return reads them;
 * - the planned revenue: last season's actual times the store's
 *   year-over-year pace (sales pace's last 28 days against the same days a
 *   year back), with the formula. Without a pace there is no plan: never a
 *   made-up forecast.
 *
 * And a dated checklist worked out from the dates: reorder by, list by, start
 * ads by, send an audience campaign by (with the audiences that fit) and the
 * last day to ship, each with a stable id and its dollar value. With no
 * history it says so in plain words; nothing is ever shown as 0 that wasn't
 * counted. Pure and read-only: nothing is ordered, listed, bought or sent.
 * See docs/season-plan.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Days before a peak its plan is shown daily, in the brief and the money list: SEASON_LEAD_DAYS's default. */
export const SEASON_LEAD_DAYS = 45;
export const SEASON_LEAD_DAYS_RANGE = { min: 14, max: 120 } as const;
/** Days before a gift peak an online order must ship to arrive in time: SEASON_SHIP_DAYS's default. */
export const SEASON_SHIP_DAYS = 5;
export const SEASON_SHIP_DAYS_RANGE = { min: 1, max: 21 } as const;
/** Days before last season's window its normal is read from. */
export const SEASON_BASELINE_DAYS = 56;
/** Days before the window opens that stock should be reordered by, listings live by, ads started by. */
export const SEASON_REORDER_DAYS = 14;
export const SEASON_LIST_DAYS = 7;
/** Days before the last ship-by date (or the window, for a peak that isn't a delivery date) an audience campaign goes out by. */
export const SEASON_CAMPAIGN_DAYS = 7;
/** Top movers of last season the plan checks. */
export const SEASON_TOP_MOVERS = 10;
/** Categories shown, most revenue first. */
export const SEASON_CATEGORIES_SHOWN = 10;
/** Next peaks listed beside the one planned. */
export const SEASON_UPCOMING_SHOWN = 6;
/** Most store-specific events SEASON_EVENTS takes. */
export const SEASON_EVENTS_MAX = 20;
/** Days before its peak a store-specific event's window opens, unless the entry says. */
export const SEASON_CUSTOM_DAYS_BEFORE = 21;
export const SEASON_CUSTOM_DAYS_RANGE = { min: 1, max: 60 } as const;
/** Most events read for one plan. Past it the plan says it is partial. */
export const SEASON_MAX_EVENTS = 50_000;
/** Events cited per figure. */
const CITED = 20;

/** What the plan reads: sales, the catalog and stock, ad rows and email campaigns. */
export const SEASON_SALE_TYPES = ["sale.completed"] as const;
export const SEASON_CATALOG_TYPES = CATALOG_TYPES;
export const SEASON_AD_TYPES = MARKETING_AD_TYPES;
export const SEASON_EMAIL_TYPES = MARKETING_EMAIL_TYPES;

export interface SeasonSettings {
  /** SEASON_LEAD_DAYS. */
  leadDays: number;
  /** SEASON_SHIP_DAYS. */
  shipDays: number;
}

export const DEFAULT_SEASON_SETTINGS: SeasonSettings = { leadDays: SEASON_LEAD_DAYS, shipDays: SEASON_SHIP_DAYS };

// ---------------------------------------------------------------------------
// The calendar

export type SeasonDateRule =
  | { kind: "fixed"; month: number; day: number }
  /** The nth (1 to 4) weekday (0 Sunday to 6 Saturday) of a month, moved by offsetDays: Thanksgiving's Friday is the 4th Thursday + 1. */
  | { kind: "nth_weekday"; month: number; weekday: number; n: number; offsetDays: number }
  /** A one-time event: one day only, so it has no last season. */
  | { kind: "once"; date: string };

export interface SeasonEvent {
  id: string;
  name: string;
  rule: SeasonDateRule;
  /** The window: from this many days before the peak to this many after it. */
  daysBefore: number;
  daysAfter: number;
  /** A gift that has to arrive by the peak, so there is a last day to ship. */
  deliverBy: boolean;
  /** The categories the peak is about (engagement rings for the engagement season), or null for everything. */
  categories: readonly string[] | null;
  /** The audiences whose campaigns fit the peak. */
  audiences: readonly AudienceSegmentId[];
  builtIn: boolean;
  /** What the date is, in words. */
  dateWords: string;
}

const GIFT_AUDIENCES: readonly AudienceSegmentId[] = ["occasions_next_30_days", "lapsed_best_customers", "second_purchase", "viewed_not_bought"];

/** The built-in retail jewelry peaks, in the order they come in a year. */
export const SEASON_EVENTS: readonly SeasonEvent[] = [
  { id: "valentines", name: "Valentine's Day", rule: { kind: "fixed", month: 2, day: 14 }, daysBefore: 27, daysAfter: 0, deliverBy: true, categories: null, audiences: GIFT_AUDIENCES, builtIn: true, dateWords: "February 14" },
  { id: "mothers_day", name: "Mother's Day", rule: { kind: "nth_weekday", month: 5, weekday: 0, n: 2, offsetDays: 0 }, daysBefore: 20, daysAfter: 0, deliverBy: true, categories: null, audiences: GIFT_AUDIENCES, builtIn: true, dateWords: "the second Sunday of May" },
  { id: "graduation", name: "Graduation", rule: { kind: "fixed", month: 6, day: 1 }, daysBefore: 20, daysAfter: 14, deliverBy: true, categories: null, audiences: ["occasions_next_30_days", "second_purchase", "viewed_not_bought"], builtIn: true, dateWords: "June 1, with the window running two weeks after" },
  {
    id: "thanksgiving_weekend",
    name: "Black Friday to Cyber Monday",
    rule: { kind: "nth_weekday", month: 11, weekday: 4, n: 4, offsetDays: 1 },
    daysBefore: 1,
    daysAfter: 3,
    deliverBy: false,
    categories: null,
    audiences: ["lapsed_best_customers", "viewed_not_bought", "back_in_stock_wish_lists"],
    builtIn: true,
    dateWords: "the Friday after the fourth Thursday of November, from Thanksgiving to Cyber Monday",
  },
  { id: "holidays", name: "The holidays", rule: { kind: "fixed", month: 12, day: 24 }, daysBefore: 27, daysAfter: 0, deliverBy: true, categories: null, audiences: ["lapsed_best_customers", "occasions_next_30_days", "viewed_not_bought", "back_in_stock_wish_lists"], builtIn: true, dateWords: "December 24" },
  {
    id: "engagement_season",
    name: "Engagement season",
    rule: { kind: "fixed", month: 12, day: 25 },
    daysBefore: 41,
    daysAfter: 0,
    deliverBy: true,
    categories: ["engagement_ring"],
    audiences: ["bridal_follow_on", "viewed_not_bought", "lapsed_best_customers"],
    builtIn: true,
    dateWords: "December 25, the busiest proposal day, for engagement rings bought in the six weeks before",
  },
];

export const isSeasonEventId = (id: string, calendar: readonly SeasonEvent[] = SEASON_EVENTS) => calendar.some((e) => e.id === id);

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();
const dayOf = (year: number, month: number, day: number) => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

/** An event's peak in a year, YYYY-MM-DD, or null when it has none that year (a one-time event in another year). */
export function seasonPeak(event: Pick<SeasonEvent, "rule">, year: number): string | null {
  const r = event.rule;
  if (r.kind === "once") return r.date.startsWith(`${year}-`) ? r.date : null;
  if (r.kind === "fixed") return dayOf(year, r.month, Math.min(r.day, daysInMonth(year, r.month)));
  const first = new Date(Date.UTC(year, r.month - 1, 1)).getUTCDay();
  const day = 1 + ((r.weekday - first + 7) % 7) + 7 * (r.n - 1);
  return addDays(dayOf(year, r.month, day), r.offsetDays);
}

/** One year's occurrence of an event: its peak and its window. */
export interface SeasonOccurrence {
  eventId: string;
  name: string;
  peak: string;
  windowFrom: string;
  windowTo: string;
  /** Days in the window, both ends counted. */
  windowDays: number;
}

export function seasonOccurrence(event: SeasonEvent, year: number): SeasonOccurrence | null {
  const peak = seasonPeak(event, year);
  if (peak === null) return null;
  return { eventId: event.id, name: event.name, peak, windowFrom: addDays(peak, -event.daysBefore), windowTo: addDays(peak, event.daysAfter), windowDays: event.daysBefore + event.daysAfter + 1 };
}

/** Whole days from one YYYY-MM-DD day to another. */
export const daysBetweenDays = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Each event's next peak on or after `today`, soonest first (calendar order breaks a tie). */
export function nextPeaks(calendar: readonly SeasonEvent[], today: string): (SeasonOccurrence & { daysToGo: number })[] {
  const year = Number(today.slice(0, 4));
  const out: (SeasonOccurrence & { daysToGo: number; order: number })[] = [];
  calendar.forEach((event, order) => {
    for (const y of [year, year + 1]) {
      const o = seasonOccurrence(event, y);
      if (o && o.peak >= today) {
        out.push({ ...o, daysToGo: daysBetweenDays(today, o.peak), order });
        return;
      }
    }
  });
  return out.sort((a, b) => a.peak.localeCompare(b.peak) || a.order - b.order).map(({ order: _order, ...o }) => o);
}

// ---------------------------------------------------------------------------
// SEASON_EVENTS: the store's own events

/** A SEASON_EVENTS value that can't be read. The message names the part that is wrong. */
export class SeasonEventsError extends Error {
  override name = "SeasonEventsError";
}

const EVENT_ID = /^[a-z][a-z0-9_]{1,39}$/;
const MONTH_DAY = /^(\d{2})-(\d{2})$/;
const FULL_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const WINDOW = /^\d{1,2}$/;

/** "anniversary_sale" as "Anniversary sale". */
const nameOfId = (id: string) => {
  const words = id.split("_").filter(Boolean).join(" ");
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
};

/** What SEASON_EVENTS changes: built-in events left out, and events added or moved. */
export interface SeasonEventChanges {
  removed: string[];
  added: SeasonEvent[];
}

/**
 * Reads SEASON_EVENTS: entries separated by semicolons. `-graduation` leaves a built-in event out. `id=MM-DD` adds an
 * event every year on that day, `id=YYYY-MM-DD` a one-time event; either can end in `/days`, the days before the peak
 * its window opens (1 to 60, 21 unless given). An id that is a built-in event's moves it: `graduation=05-20` keeps its
 * name, categories and audiences on May 20. Ids are lowercase letters, digits and underscores. Throws a
 * SeasonEventsError naming the part that is wrong.
 */
export function parseSeasonEvents(text: string): SeasonEventChanges {
  const entries = text
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (entries.length > SEASON_EVENTS_MAX) throw new SeasonEventsError(`give at most ${SEASON_EVENTS_MAX} entries`);
  const removed: string[] = [];
  const added: SeasonEvent[] = [];
  const named = new Set<string>();
  for (const entry of entries) {
    if (entry.startsWith("-")) {
      const id = entry.slice(1).trim();
      if (!SEASON_EVENTS.some((e) => e.id === id)) throw new SeasonEventsError(`"${entry}" leaves out an event that isn't built in; built-in events are ${SEASON_EVENTS.map((e) => e.id).join(", ")}`);
      if (named.has(id)) throw new SeasonEventsError(`${id} is given more than once`);
      named.add(id);
      removed.push(id);
      continue;
    }
    const eq = entry.indexOf("=");
    if (eq < 0) throw new SeasonEventsError(`"${entry}" isn't an event; use id=MM-DD, id=YYYY-MM-DD, either with /days, or -id to leave a built-in event out`);
    const id = entry.slice(0, eq).trim();
    if (!EVENT_ID.test(id)) throw new SeasonEventsError(`"${id}" in "${entry}" isn't an id; use 2 to 40 lowercase letters, digits and underscores, starting with a letter`);
    if (named.has(id)) throw new SeasonEventsError(`${id} is given more than once`);
    named.add(id);
    const rest = entry.slice(eq + 1).trim();
    const slash = rest.indexOf("/");
    const date = (slash < 0 ? rest : rest.slice(0, slash)).trim();
    const windowText = slash < 0 ? null : rest.slice(slash + 1).trim();
    const builtIn = SEASON_EVENTS.find((e) => e.id === id);
    // A built-in peak moved to another day keeps its own window unless /days says otherwise.
    let daysBefore = builtIn?.daysBefore ?? SEASON_CUSTOM_DAYS_BEFORE;
    if (windowText !== null) {
      const n = Number(windowText);
      if (!WINDOW.test(windowText) || n < SEASON_CUSTOM_DAYS_RANGE.min || n > SEASON_CUSTOM_DAYS_RANGE.max) throw new SeasonEventsError(`"${windowText}" in "${entry}" isn't a number of days from ${SEASON_CUSTOM_DAYS_RANGE.min} to ${SEASON_CUSTOM_DAYS_RANGE.max}`);
      daysBefore = n;
    }
    let rule: SeasonDateRule;
    let dateWords: string;
    const md = MONTH_DAY.exec(date);
    const full = FULL_DAY.exec(date);
    if (md) {
      const month = Number(md[1]);
      const day = Number(md[2]);
      // February 29 is taken as a real day: in a year without it, the event falls on February 28.
      if (month < 1 || month > 12 || day < 1 || day > daysInMonth(2024, month)) throw new SeasonEventsError(`"${date}" in "${entry}" isn't a day of the year; use MM-DD, e.g. 03-15`);
      rule = { kind: "fixed", month, day };
      dateWords = `every year on ${date}`;
    } else if (full) {
      if (!isDay(date)) throw new SeasonEventsError(`"${date}" in "${entry}" isn't a date; use YYYY-MM-DD, e.g. 2027-03-15`);
      rule = { kind: "once", date };
      dateWords = `once, on ${date}`;
    } else {
      throw new SeasonEventsError(`"${date}" in "${entry}" isn't a date; use MM-DD for every year or YYYY-MM-DD for once`);
    }
    added.push(
      builtIn
        ? { ...builtIn, rule, daysBefore, dateWords: `${dateWords}, moved from ${builtIn.dateWords}`, builtIn: true }
        : { id, name: nameOfId(id), rule, daysBefore, daysAfter: 0, deliverBy: true, categories: null, audiences: ["lapsed_best_customers", "occasions_next_30_days", "second_purchase"], builtIn: false, dateWords },
    );
  }
  return { removed, added };
}

/** The store's calendar: the built-in peaks less those left out, with its own added and the moved ones in their place. */
export function seasonCalendar(changes: SeasonEventChanges = { removed: [], added: [] }): SeasonEvent[] {
  const moved = new Map(changes.added.map((e) => [e.id, e]));
  const out = SEASON_EVENTS.filter((e) => !changes.removed.includes(e.id)).map((e) => moved.get(e.id) ?? e);
  for (const e of changes.added) if (!SEASON_EVENTS.some((b) => b.id === e.id)) out.push(e);
  return out;
}

// ---------------------------------------------------------------------------
// Input and output

export interface SeasonPlanInput {
  organizationId: string;
  timeZone: string;
  /** When the plan is worked out, ISO 8601. */
  now: string;
  calendar: readonly SeasonEvent[];
  /** Plan this event's next peak, not the soonest. */
  eventId?: string;
  settings?: Partial<SeasonSettings>;
  /** The store's hours: a date that falls on a day it is closed moves to the open day before. Absent: every day is open. */
  storeHours?: StoreHours;
  /** Completed sales over last season's baseline and window, the last PACE_YOY_DAYS days and the same days a year back, and the last two weeks. */
  sales: PaceRead;
  /** The earliest sale the instance has, so a season before it is "no history", not "no sales". */
  firstSale: StoredEvent | null;
  /** Catalog and stock readings (catalog gaps' CATALOG_TYPES) up to now. */
  catalog: PaceRead;
  /** Ad rows and email campaigns over last season's window and the last 28 days; null when not read. */
  marketing?: { ads: PaceRead; email: PaceRead } | null;
}

export type SeasonActionKind = "reorder_by" | "list_by" | "ads_by" | "campaign_by" | "last_ship_by";

export interface SeasonAction {
  /** `season_<event>_<peak year>_<kind>`: the same every time it is worked out. */
  id: string;
  kind: SeasonActionKind;
  title: string;
  /** The day it is due by, moved to the open day before when the store is closed. */
  dueDay: string;
  daysLeft: number;
  status: "overdue" | "today" | "upcoming";
  /** What it is worth, from the plan's formula; null when what it rests on isn't known. */
  valueCents: number | null;
  formula: string;
  nextStep: string;
  skus: string[];
  /** For campaign_by: the audiences whose campaigns fit, with where to export each. */
  audiences: { id: AudienceSegmentId; name: string; exportPath: string }[];
}

export type SeasonGapKind = "out_of_stock" | "short_cover" | "unlisted";

export interface SeasonGap {
  /** `sg_` and a digest of the event, the peak and the SKU and kind. */
  id: string;
  kind: SeasonGapKind;
  sku: string;
  title: string | null;
  category: string;
  why: string;
  nextStep: string;
  /** What the value rests on: the units short times last season's price, or the piece's online sales. */
  baseCents: number;
  valueCents: number;
  formula: string;
  /** The checklist date it is due by: reorder by or list by. */
  dueDay: string;
  eventIds: string[];
}

export interface SeasonMover {
  sku: string;
  title: string | null;
  category: string;
  metal: string;
  units: number;
  onlineUnits: number;
  revenueCents: number;
  /** Last season's revenue over its window against the baseline's, per day; null when the baseline sold none. */
  lift: number | null;
  /** Last season's average price per unit. */
  unitPriceCents: number;
  /** Units needed this season: last season's times the year-over-year pace, rounded up, or last season's without one. */
  neededUnits: number;
  onHand: number | null;
  /** Days the stock lasts at last season's pace (units over the window's days); null when stock isn't known. */
  daysOfCover: number | null;
  stock: "enough" | "short" | "out" | "unknown";
  /** Live on the website; null when no website catalog has synced. */
  live: boolean | null;
  listingStatus: string | null;
  gaps: SeasonGapKind[];
}

export interface SeasonCategory {
  category: string;
  units: number;
  revenueCents: number;
  baselineRevenueCents: number;
  lift: number | null;
}

export interface SeasonFigures {
  revenueCents: number;
  orders: number;
  units: number;
  onlineRevenueCents: number;
  onlineOrders: number;
}

export interface SeasonLastSeason extends SeasonFigures {
  peak: string;
  fromDay: string;
  toDay: string;
  days: number;
  baseline: SeasonFigures & { fromDay: string; toDay: string; days: number; complete: boolean };
  /** Revenue per day in the window over the baseline's; null when the baseline had none or the history doesn't reach it. */
  lift: number | null;
  byCategory: SeasonCategory[];
  citation: Citation;
}

export interface SeasonMarketingPeriod {
  fromDay: string;
  toDay: string;
  spendCents: number;
  paidOrders: number;
  paidRevenueCents: number;
  /** Paid revenue over spend; null without spend. */
  paidRoas: number | null;
  onlineRevenueCents: number;
  /** Orders traced to email and text. */
  emailRevenueCents: number;
  platformClaims: { source: string; valueCents: number }[];
}

export interface SeasonPlan {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  today: string;
  /** no_data: no sale has synced; no_history: the history doesn't reach last season; partial: a read hit its cap. */
  status: "ok" | "partial" | "no_history" | "no_data";
  settings: SeasonSettings & { baselineDays: number; reorderDays: number; listDays: number; campaignDays: number; yoyDays: number };
  /** The peak planned for, or null when the calendar has none. */
  event: {
    id: string;
    name: string;
    peak: string;
    windowFrom: string;
    windowTo: string;
    windowDays: number;
    daysToGo: number;
    /** Within SEASON_LEAD_DAYS of the peak: shown daily in the brief and on the money list. */
    inLeadWindow: boolean;
    leadWindowFrom: string;
    /** The last day to ship an online order so it arrives by the peak; null for a peak that isn't a delivery date. */
    lastShipBy: string | null;
    deliverBy: boolean;
    categories: string[] | null;
    dateWords: string;
    builtIn: boolean;
  } | null;
  upcoming: { id: string; name: string; peak: string; daysToGo: number }[];
  lastSeason: SeasonLastSeason | null;
  pace: YearOverYearPace;
  /** Last season's actual times the year-over-year pace. Null with no last season or no pace, with why in `formula`. */
  plan: { revenueCents: number | null; onlineRevenueCents: number | null; formula: string };
  topMovers: SeasonMover[];
  /** Whether the store's stock and the website's catalog have synced. */
  stockKnown: boolean;
  listingKnown: boolean;
  marketing: { lastSeason: SeasonMarketingPeriod; now: SeasonMarketingPeriod; paidShare: number | null; emailShare: number | null } | null;
  actions: SeasonAction[];
  gaps: SeasonGap[];
  missing: string[];
  notes: string[];
  text: string;
}

// ---------------------------------------------------------------------------
// Reading sales

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const round1 = (n: number) => Math.round(n * 10) / 10;

interface Line {
  sku: string;
  key: string;
  quantity: number;
  cents: number;
}

interface Sale {
  id: string;
  system: string;
  day: string;
  online: boolean;
  cents: number;
  lines: Line[];
}

function readSales(events: readonly StoredEvent[], timeZone: string): Sale[] {
  const out: Sale[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    // An old sale is read from the fields retention kept of it (DURABLE_FIELDS), the same as a new one.
    const e = durableEvent(event);
    if (payloadGone(e) || e.type !== "sale.completed") continue;
    const at = Date.parse(e.occurredAt);
    const cents = nonNegInt(e.payload.totalCents);
    // The same order seen twice (read in two spans, or sent twice) is counted once.
    const key = `${e.source}\u0000${str(e.payload.saleId) ?? e.id}`;
    if (cents === null || Number.isNaN(at) || seen.has(key)) continue;
    seen.add(key);
    const lines: Line[] = [];
    for (const raw of Array.isArray(e.payload.lines) ? (e.payload.lines as unknown[]) : []) {
      if (!isObject(raw)) continue;
      const sku = str(raw.sku);
      const quantity = nonNegInt(raw.quantity);
      if (!sku || !quantity) continue;
      const unit = nonNegInt(raw.unitPriceCents) ?? 0;
      const discount = nonNegInt(raw.discountCents) ?? 0;
      lines.push({ sku, key: stockSkuKey(sku), quantity, cents: Math.max(0, unit * quantity - discount) });
    }
    out.push({ id: e.id, system: e.source, day: localDay(at, timeZone), online: str(e.payload.channel) === "online", cents, lines });
  }
  return out;
}

interface SkuTally {
  sku: string;
  units: number;
  onlineUnits: number;
  cents: number;
}

interface Tally {
  figures: SeasonFigures;
  skus: Map<string, SkuTally>;
  categories: Map<string, { units: number; cents: number }>;
  ids: string[];
  systems: Set<string>;
}

/** Sales in [from, to] days, counted over the event's categories (every line, and the order total, when it has none). */
function tally(sales: readonly Sale[], from: string, to: string, categoryOf: (key: string) => string, focus: ReadonlySet<string> | null): Tally {
  const t: Tally = { figures: { revenueCents: 0, orders: 0, units: 0, onlineRevenueCents: 0, onlineOrders: 0 }, skus: new Map(), categories: new Map(), ids: [], systems: new Set() };
  for (const s of sales) {
    if (s.day < from || s.day > to) continue;
    const lines = focus ? s.lines.filter((l) => focus.has(categoryOf(l.key))) : s.lines;
    if (focus && !lines.length) continue;
    const cents = focus ? lines.reduce((n, l) => n + l.cents, 0) : s.cents;
    t.figures.revenueCents += cents;
    t.figures.orders++;
    if (s.online) {
      t.figures.onlineRevenueCents += cents;
      t.figures.onlineOrders++;
    }
    for (const l of lines) {
      t.figures.units += l.quantity;
      const k = t.skus.get(l.key) ?? { sku: l.sku, units: 0, onlineUnits: 0, cents: 0 };
      k.units += l.quantity;
      k.cents += l.cents;
      if (s.online) k.onlineUnits += l.quantity;
      t.skus.set(l.key, k);
      const c = categoryOf(l.key);
      const row = t.categories.get(c) ?? { units: 0, cents: 0 };
      row.units += l.quantity;
      row.cents += l.cents;
      t.categories.set(c, row);
    }
    if (t.ids.length < CITED) t.ids.push(s.id);
    t.systems.add(s.system);
  }
  return t;
}

/** Revenue per day over a period against the baseline's, to two places; null without baseline revenue. */
const liftOf = (cents: number, days: number, baseCents: number, baseDays: number) => (baseCents > 0 && baseDays > 0 ? Math.round(((cents / days) / (baseCents / baseDays)) * 100) / 100 : null);

/** The open day on or before `day`, up to two weeks back; `day` itself when the store opens on none of them. */
function openOnOrBefore(day: string, hours: StoreHours | undefined): string {
  if (!hours) return day;
  for (let d = day, i = 0; i < 14; d = addDays(d, -1), i++) if (storeOpensOn(d, hours)) return d;
  return day;
}

function marketingFigures(p: MarketingPeriod): SeasonMarketingPeriod {
  const email = p.channels.filter((c) => c.channel === "email" || c.channel === "sms").reduce((n, c) => n + c.store.revenueCents, 0);
  return {
    fromDay: p.fromDay,
    toDay: p.toDay,
    spendCents: p.totals.spendCents,
    paidOrders: p.totals.paidOrders,
    paidRevenueCents: p.totals.paidRevenueCents,
    paidRoas: p.totals.paidRoas,
    onlineRevenueCents: p.totals.onlineRevenueCents,
    emailRevenueCents: email,
    platformClaims: p.platformClaims.map((c) => ({ source: c.source, valueCents: c.valueCents })),
  };
}

/** The audiences named for a peak, with where to export each. */
export function seasonAudiences(event: Pick<SeasonEvent, "audiences">): SeasonAction["audiences"] {
  return event.audiences.map((id) => ({ id, name: AUDIENCE_SEGMENTS[id].name, exportPath: `/v1/audiences/${id}/export.csv` }));
}

/** Settings checked: whole days within their bounds. */
export function seasonSettings(settings: Partial<SeasonSettings> = {}): SeasonSettings {
  const out = { ...DEFAULT_SEASON_SETTINGS, ...settings };
  if (!Number.isInteger(out.leadDays) || out.leadDays < SEASON_LEAD_DAYS_RANGE.min || out.leadDays > SEASON_LEAD_DAYS_RANGE.max) throw new RangeError(`leadDays must be a whole number from ${SEASON_LEAD_DAYS_RANGE.min} to ${SEASON_LEAD_DAYS_RANGE.max}`);
  if (!Number.isInteger(out.shipDays) || out.shipDays < SEASON_SHIP_DAYS_RANGE.min || out.shipDays > SEASON_SHIP_DAYS_RANGE.max) throw new RangeError(`shipDays must be a whole number from ${SEASON_SHIP_DAYS_RANGE.min} to ${SEASON_SHIP_DAYS_RANGE.max}`);
  return out;
}

/** The days the server reads for a plan: last season's baseline and window, the year-over-year spans and the last two weeks. */
export function seasonWindows(input: { now: Date; timeZone: string; calendar: readonly SeasonEvent[]; eventId?: string }): { sales: { from: string; to: string }[]; marketing: { from: string; to: string }[]; catalog: { from: string; to: string } } {
  const today = localDay(input.now.getTime(), input.timeZone);
  const end = new Date(input.now.getTime() + 1).toISOString();
  const span = (fromDay: string, toDay: string) => ({ from: dayBounds(fromDay, input.timeZone).from, to: dayBounds(toDay, input.timeZone).to });
  const recent = span(addDays(today, -(PACE_YOY_DAYS + 364 + 1)), today);
  const sales = [{ from: recent.from, to: end }];
  const marketing = [{ from: new Date(Date.parse(span(addDays(today, -PACE_YOY_DAYS), today).from) - 86_400_000).toISOString(), to: end }];
  const o = pickOccurrence(input.calendar, today, input.eventId);
  const last = o ? lastSeasonOf(input.calendar.find((e) => e.id === o.eventId)!, o.peak) : null;
  let catalogFrom = Date.parse(recent.from);
  if (last) {
    const lastSpan = span(addDays(last.windowFrom, -SEASON_BASELINE_DAYS), last.windowTo);
    sales.push(lastSpan);
    marketing.push({ from: new Date(Date.parse(span(last.windowFrom, last.windowTo).from) - 86_400_000).toISOString(), to: new Date(Date.parse(lastSpan.to) + 86_400_000).toISOString() });
    // The catalog from last season on, so a piece that sold then and isn't listed now is still named and placed.
    catalogFrom = Math.min(catalogFrom, Date.parse(lastSpan.from));
  }
  return { sales, marketing, catalog: { from: new Date(catalogFrom).toISOString(), to: end } };
}

/** The occurrence planned for: the event asked for's next peak, else the soonest next peak. */
function pickOccurrence(calendar: readonly SeasonEvent[], today: string, eventId?: string): (SeasonOccurrence & { daysToGo: number }) | null {
  const next = nextPeaks(calendar, today);
  if (eventId !== undefined) return next.find((o) => o.eventId === eventId) ?? null;
  return next[0] ?? null;
}

/** The same event's occurrence the year before a peak, or null for a one-time event. */
function lastSeasonOf(event: SeasonEvent, peak: string): SeasonOccurrence | null {
  return seasonOccurrence(event, Number(peak.slice(0, 4)) - 1);
}

// ---------------------------------------------------------------------------
// The plan

/** Builds the plan as of `now`. Pure: the same events, calendar and settings give the same plan. */
export function buildSeasonPlan(input: SeasonPlanInput): SeasonPlan {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  if (input.eventId !== undefined && !isSeasonEventId(input.eventId, input.calendar)) throw new RangeError(`eventId must be one of ${input.calendar.map((e) => e.id).join(", ")}`);
  const settings = seasonSettings(input.settings);
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const firstDay = input.firstSale ? localDay(Date.parse(input.firstSale.occurredAt), tz) : null;
  const sales = readSales(input.sales.events, tz);
  const pace = yearOverYearPace(input.sales.events, tz, today, firstDay);
  const missing: string[] = [];
  const notes: string[] = [];
  const upcomingAll = nextPeaks(input.calendar, today);
  const occurrence = pickOccurrence(input.calendar, today, input.eventId);
  const event = occurrence ? input.calendar.find((e) => e.id === occurrence.eventId)! : null;

  // The catalog and stock, the way catalog gaps reads them; only the last two weeks of sales tell a count not caught up yet.
  const recentFrom = nowMs - CATALOG_SALES_DAYS * 86_400_000;
  const standing = catalogStanding({ generatedAt: input.now, catalog: input.catalog, sales: { events: input.sales.events.filter((e) => Date.parse(e.occurredAt) >= recentFrom), truncated: false } });
  const stockKnown = standing.stockSystems.length > 0;
  const listingKnown = standing.websites.length > 0;
  const pieceOf = (key: string): CatalogStanding | undefined => standing.pieces.get(key);
  const categoryOf = (key: string) => pieceOf(key)?.category ?? "other";

  const base = {
    organizationId: input.organizationId,
    timeZone: tz,
    generatedAt: new Date(nowMs).toISOString(),
    today,
    settings: { ...settings, baselineDays: SEASON_BASELINE_DAYS, reorderDays: SEASON_REORDER_DAYS, listDays: SEASON_LIST_DAYS, campaignDays: SEASON_CAMPAIGN_DAYS, yoyDays: PACE_YOY_DAYS },
    upcoming: upcomingAll.filter((o) => o.eventId !== occurrence?.eventId).slice(0, SEASON_UPCOMING_SHOWN).map((o) => ({ id: o.eventId, name: o.name, peak: o.peak, daysToGo: o.daysToGo })),
    pace,
    stockKnown,
    listingKnown,
  };
  if (!occurrence || !event) {
    const plan: Omit<SeasonPlan, "text"> = { ...base, status: input.firstSale ? "ok" : "no_data", event: null, lastSeason: null, plan: { revenueCents: null, onlineRevenueCents: null, formula: "No peak is on the store's calendar." }, topMovers: [], marketing: null, actions: [], gaps: [], missing, notes };
    return { ...plan, text: planText(plan) };
  }

  const lastShipBy = event.deliverBy ? openOnOrBefore(addDays(occurrence.peak, -settings.shipDays), input.storeHours) : null;
  const leadWindowFrom = addDays(occurrence.peak, -settings.leadDays);
  const eventOut: NonNullable<SeasonPlan["event"]> = {
    id: event.id,
    name: event.name,
    peak: occurrence.peak,
    windowFrom: occurrence.windowFrom,
    windowTo: occurrence.windowTo,
    windowDays: occurrence.windowDays,
    daysToGo: occurrence.daysToGo,
    inLeadWindow: occurrence.daysToGo <= settings.leadDays,
    leadWindowFrom,
    lastShipBy,
    deliverBy: event.deliverBy,
    categories: event.categories ? [...event.categories] : null,
    dateWords: event.dateWords,
    builtIn: event.builtIn,
  };

  // Last season: the same window a year back, against the SEASON_BASELINE_DAYS before it.
  const last = lastSeasonOf(event, occurrence.peak);
  const focus = event.categories ? new Set(event.categories) : null;
  let lastSeason: SeasonLastSeason | null = null;
  let status: SeasonPlan["status"] = !input.firstSale && sales.length === 0 ? "no_data" : "ok";
  let window: Tally | null = null;
  if (!last) {
    if (status === "ok") status = "no_history";
    notes.push(`${event.name} is a one-time event (${event.dateWords}), so there is no last season to plan from.`);
  } else if (firstDay === null || firstDay > last.windowFrom) {
    if (status === "ok") status = "no_history";
  } else {
    window = tally(sales, last.windowFrom, last.windowTo, categoryOf, focus);
    const baseFrom = addDays(last.windowFrom, -SEASON_BASELINE_DAYS);
    const baseTo = addDays(last.windowFrom, -1);
    const complete = firstDay <= baseFrom;
    const baseline = tally(sales, complete ? baseFrom : firstDay, baseTo, categoryOf, focus);
    const baseDays = Math.max(0, daysBetweenDays(complete ? baseFrom : firstDay, baseTo) + 1);
    if (!complete) notes.push(`The store's sales history starts on ${firstDay}, inside last season's ${SEASON_BASELINE_DAYS}-day baseline, so the baseline is the ${plural(baseDays, "day")} it has${baseDays ? "" : " (none), and there is no lift"}.`);
    const byCategory = [...new Set([...window.categories.keys(), ...baseline.categories.keys()])]
      .map((category) => {
        const w = window!.categories.get(category) ?? { units: 0, cents: 0 };
        const b = baseline.categories.get(category) ?? { units: 0, cents: 0 };
        return { category, units: w.units, revenueCents: w.cents, baselineRevenueCents: b.cents, lift: liftOf(w.cents, last.windowDays, b.cents, baseDays) };
      })
      .filter((c) => c.revenueCents > 0 || c.units > 0)
      .sort((a, b) => b.revenueCents - a.revenueCents || a.category.localeCompare(b.category))
      .slice(0, SEASON_CATEGORIES_SHOWN);
    lastSeason = {
      ...window.figures,
      peak: last.peak,
      fromDay: last.windowFrom,
      toDay: last.windowTo,
      days: last.windowDays,
      baseline: { ...baseline.figures, fromDay: complete ? baseFrom : firstDay, toDay: baseTo, days: baseDays, complete },
      lift: liftOf(window.figures.revenueCents, last.windowDays, baseline.figures.revenueCents, baseDays),
      byCategory,
      citation: { eventIds: window.ids, systems: [...window.systems].sort() },
    };
    if (input.sales.truncated) status = "partial";
  }

  // The plan: last season's actual times the store's year-over-year pace. Without either, no plan.
  const factor = pace.share ?? 1;
  const paceWords = pace.share !== null ? `${pace.share} year-over-year pace (${dollars(pace.currentCents)} from ${pace.fromDay} to ${pace.toDay} against ${dollars(pace.lastYearCents)} from ${pace.lastYearFromDay} to ${pace.lastYearToDay})` : null;
  const basisWords = pace.share !== null ? `× ${pace.share} year-over-year pace` : "at last season's level (no year-over-year pace yet)";
  let planOut: SeasonPlan["plan"];
  if (!lastSeason) {
    planOut = { revenueCents: null, onlineRevenueCents: null, formula: last ? `No plan: the store's sales history doesn't reach last season (${last.windowFrom} to ${last.windowTo}), and KaratOS doesn't make up a forecast.` : `No plan: ${event.name} has no last season to plan from.` };
  } else if (pace.share === null) {
    planOut = { revenueCents: null, onlineRevenueCents: null, formula: `No plan: ${pace.reason}. Last season brought in ${dollars(lastSeason.revenueCents)}; KaratOS doesn't make up a forecast, so nothing is multiplied.` };
  } else {
    const revenue = Math.round(lastSeason.revenueCents * pace.share);
    const online = Math.round(lastSeason.onlineRevenueCents * pace.share);
    planOut = { revenueCents: revenue, onlineRevenueCents: online, formula: `${dollars(lastSeason.revenueCents)} last season (${lastSeason.fromDay} to ${lastSeason.toDay}) × ${paceWords} = ${dollars(revenue)}` };
  }

  // The top movers last time, against what the store has now and whether the website shows them.
  const topMovers: SeasonMover[] = [];
  const gaps: SeasonGap[] = [];
  const reorderBy = openOnOrBefore(addDays(occurrence.windowFrom, -SEASON_REORDER_DAYS), input.storeHours);
  const listBy = openOnOrBefore(addDays(occurrence.windowFrom, -SEASON_LIST_DAYS), input.storeHours);
  const onlineShare = lastSeason && lastSeason.revenueCents > 0 ? lastSeason.onlineRevenueCents / lastSeason.revenueCents : null;
  if (window && lastSeason) {
    const ranked = [...window.skus.entries()].filter(([, k]) => k.units > 0).sort(([ka, a], [kb, b]) => b.units - a.units || b.cents - a.cents || ka.localeCompare(kb)).slice(0, SEASON_TOP_MOVERS);
    const baseline = tally(sales, lastSeason.baseline.fromDay, lastSeason.baseline.toDay, categoryOf, focus);
    for (const [key, k] of ranked) {
      const p = pieceOf(key);
      const unitPrice = Math.round(k.cents / k.units) || (p?.priceCents ?? 0);
      const needed = Math.ceil(k.units * factor - 1e-9);
      const onHand = stockKnown ? (p?.storeOnHand ?? null) : null;
      const daily = k.units / lastSeason.days;
      const daysOfCover = onHand === null ? null : round1(onHand / daily);
      const stock: SeasonMover["stock"] = onHand === null ? "unknown" : onHand === 0 ? "out" : onHand < needed ? "short" : "enough";
      const live = listingKnown ? (p?.live ?? false) : null;
      const b = baseline.skus.get(key);
      const mover: SeasonMover = {
        sku: k.sku,
        title: p?.title ?? null,
        category: p?.category ?? "other",
        metal: p?.metal ?? "unknown",
        units: k.units,
        onlineUnits: k.onlineUnits,
        revenueCents: k.cents,
        lift: liftOf(k.cents, lastSeason.days, b?.cents ?? 0, lastSeason.baseline.days),
        unitPriceCents: unitPrice,
        neededUnits: needed,
        onHand,
        daysOfCover,
        stock,
        live,
        listingStatus: p?.listingStatus ?? null,
        gaps: [],
      };
      const name = mover.title ? `${mover.title} (${mover.sku})` : mover.sku;
      const neededWords = pace.share !== null ? `${needed} needed (${k.units} last season × ${pace.share} pace, rounded up)` : `${needed} needed (last season's ${k.units}, with no year-over-year pace yet)`;
      const eventIds = p?.eventIds ?? [];
      // Out of stock, or not enough to cover the season at last season's pace: the units short at last season's price.
      if (stock === "out" || stock === "short") {
        const short = needed - onHand!;
        const kind: SeasonGapKind = stock === "out" ? "out_of_stock" : "short_cover";
        const baseCents = short * unitPrice;
        mover.gaps.push(kind);
        gaps.push({
          id: `sg_${stableDigest(`${event.id}\u0000${occurrence.peak}\u0000${kind}\u0000${key}`)}`,
          kind,
          sku: mover.sku,
          title: mover.title,
          category: mover.category,
          why: stock === "out" ? `${name} sold ${plural(k.units, "unit")} last ${event.name} and is out of stock (${neededWords}).` : `${name} sold ${plural(k.units, "unit")} last ${event.name}; ${onHand} on hand is ${daysOfCover} days of cover at that pace, short of the ${plural(lastSeason.days, "day")} window (${neededWords}).`,
          nextStep: `Reorder ${plural(short, "unit")} of ${name} by ${reorderBy}, so it is in the case and online before ${occurrence.windowFrom}.`,
          baseCents,
          valueCents: baseCents,
          formula: `${short} short × ${dollars(unitPrice)} last season's price = ${dollars(baseCents)}`,
          dueDay: reorderBy,
          eventIds,
        });
      }
      // In stock (or not known) but not live on the website: the share of its season sales that came online.
      if (live === false && onlineShare !== null && onlineShare > 0 && stock !== "out") {
        const planned = Math.round(k.cents * factor);
        const baseCents = Math.round(planned * onlineShare);
        mover.gaps.push("unlisted");
        if (baseCents > 0) {
          gaps.push({
            id: `sg_${stableDigest(`${event.id}\u0000${occurrence.peak}\u0000unlisted\u0000${key}`)}`,
            kind: "unlisted",
            sku: mover.sku,
            title: mover.title,
            category: mover.category,
            why: `${name} sold ${plural(k.units, "unit")} (${dollars(k.cents)}) last ${event.name} and isn't live on the website${mover.listingStatus ? ` (its listing is ${mover.listingStatus})` : " (no listing)"}.`,
            nextStep: `List ${name} on the website by ${listBy}: photos, price, metal and stones, and a description.`,
            baseCents,
            valueCents: baseCents,
            formula: `${dollars(k.cents)} last season ${basisWords} × ${pctText(onlineShare)} of last season's sales online = ${dollars(baseCents)}`,
            dueDay: listBy,
            eventIds,
          });
        }
      }
      topMovers.push(mover);
    }
  }
  gaps.sort((a, b) => b.valueCents - a.valueCents || a.sku.localeCompare(b.sku) || a.kind.localeCompare(b.kind));
  if (lastSeason && !stockKnown) missing.push("No point of sale or inventory system has sent stock counts, so whether the top movers are in stock isn't known: connect one to see it, not 0.");
  if (lastSeason && !listingKnown) missing.push("No website catalog (Shopify, WooCommerce, BigCommerce, Wix or Squarespace) has synced, so whether the top movers are online isn't known.");

  // Ads and email: last season's window against the last 28 days, read the way marketing return reads them.
  let marketing: SeasonPlan["marketing"] = null;
  if (input.marketing && lastSeason) {
    const read = { ads: input.marketing.ads, sales: input.sales, analytics: { events: [], truncated: false }, email: input.marketing.email, timeZone: tz };
    const then = marketingFigures(buildMarketingPeriod(read, lastSeason.fromDay, lastSeason.toDay, "last season"));
    const now = marketingFigures(buildMarketingPeriod(read, addDays(today, -PACE_YOY_DAYS), addDays(today, -1), "last 28 days"));
    marketing = {
      lastSeason: then,
      now,
      paidShare: then.onlineRevenueCents > 0 ? Math.round((then.paidRevenueCents / then.onlineRevenueCents) * 1000) / 1000 : null,
      emailShare: then.onlineRevenueCents > 0 ? Math.round((then.emailRevenueCents / then.onlineRevenueCents) * 1000) / 1000 : null,
    };
  } else if (lastSeason && !input.marketing) missing.push("Ad spend and email campaigns weren't read, so the ads and campaign dates carry no value.");

  // The checklist, worked out from the dates.
  const actions: SeasonAction[] = [];
  const action = (kind: SeasonActionKind, title: string, dueDay: string, valueCents: number | null, formula: string, nextStep: string, skus: string[] = [], audiences: SeasonAction["audiences"] = []) => {
    const daysLeft = daysBetweenDays(today, dueDay);
    actions.push({ id: `season_${event.id}_${occurrence.peak.slice(0, 4)}_${kind}`, kind, title, dueDay, daysLeft, status: daysLeft < 0 ? "overdue" : daysLeft === 0 ? "today" : "upcoming", valueCents, formula, nextStep, skus, audiences });
  };
  const sum = (list: readonly SeasonGap[]) => list.reduce((n, g) => n + g.valueCents, 0);
  const listed = (list: readonly SeasonGap[]) => (list.length ? `${list.slice(0, 5).map((g) => `${dollars(g.valueCents)} (${g.sku})`).join(" + ")}${list.length > 5 ? ` + ${list.length - 5} more` : ""} = ${dollars(sum(list))}` : "no top mover is short: $0.00");
  const noHistory = "no last season to work it out from";
  const stockGaps = gaps.filter((g) => g.kind !== "unlisted");
  const listGaps = gaps.filter((g) => g.kind === "unlisted");
  action(
    "reorder_by",
    "Reorder the top movers that are out or short",
    reorderBy,
    lastSeason && stockKnown ? sum(stockGaps) : null,
    !lastSeason ? noHistory : !stockKnown ? "stock isn't known: no point of sale or inventory system has sent counts" : `the units short × last season's price: ${listed(stockGaps)}`,
    stockGaps.length ? `Reorder ${stockGaps.map((g) => g.sku).join(", ")} by ${reorderBy}, ${SEASON_REORDER_DAYS} days before the window opens on ${occurrence.windowFrom}.` : `Check the top movers' stock by ${reorderBy}, ${SEASON_REORDER_DAYS} days before the window opens on ${occurrence.windowFrom}.`,
    stockGaps.map((g) => g.sku),
  );
  action(
    "list_by",
    "Put the top movers live on the website",
    listBy,
    lastSeason && listingKnown ? sum(listGaps) : null,
    !lastSeason ? noHistory : !listingKnown ? "listings aren't known: no website catalog has synced" : `each piece's season sales ${basisWords} × last season's online share: ${listed(listGaps)}`,
    listGaps.length ? `List ${listGaps.map((g) => g.sku).join(", ")} by ${listBy}, so search engines and shoppers find them before ${occurrence.windowFrom}.` : `Check every top mover is live with photos and prices by ${listBy}.`,
    listGaps.map((g) => g.sku),
  );
  const plannedOnline = lastSeason ? Math.round(lastSeason.onlineRevenueCents * factor) : null;
  const plannedOnlineWords = lastSeason ? `${dollars(lastSeason.onlineRevenueCents)} online last season ${basisWords} = ${dollars(plannedOnline!)}` : "";
  const adsBy = openOnOrBefore(occurrence.windowFrom, input.storeHours);
  action(
    "ads_by",
    "Start the season's ads",
    adsBy,
    plannedOnline !== null && marketing?.paidShare != null ? Math.round(plannedOnline * marketing.paidShare) : null,
    plannedOnline === null ? noHistory : !marketing ? "ad spend wasn't read" : marketing.paidShare === null ? "no online sales last season to trace to ads" : `${plannedOnlineWords} × ${pctText(marketing.paidShare)} of last season's online sales traced to paid ads (${dollars(marketing.lastSeason.paidRevenueCents)} on ${dollars(marketing.lastSeason.spendCents)} of spend) = ${dollars(Math.round(plannedOnline * marketing.paidShare))}`,
    `Have the season's campaigns running by ${adsBy}, when the window opens; last season spent ${marketing ? dollars(marketing.lastSeason.spendCents) : "an unknown amount"} over it. Change budgets in the ad platforms: KaratOS changes nothing there.`,
  );
  const campaignBy = openOnOrBefore(lastShipBy ? addDays(lastShipBy, -SEASON_CAMPAIGN_DAYS) : occurrence.windowFrom, input.storeHours);
  const fit = seasonAudiences(event);
  action(
    "campaign_by",
    "Send the season's audience campaign",
    campaignBy,
    plannedOnline !== null && marketing?.emailShare != null ? Math.round(plannedOnline * marketing.emailShare) : null,
    plannedOnline === null ? noHistory : !marketing ? "email campaigns weren't read" : marketing.emailShare === null ? "no online sales last season to trace to email or text" : `${plannedOnlineWords} × ${pctText(marketing.emailShare)} of last season's online sales traced to email and text = ${dollars(Math.round(plannedOnline * marketing.emailShare))}`,
    `Send a ${event.name} campaign by ${campaignBy}${lastShipBy ? `, a week before the last day to ship (${lastShipBy})` : ", when the window opens"}, to ${fit.map((a) => a.name).join(", ")}. Export each list from GET ${fit[0]?.exportPath ?? "/v1/audiences"} and send it from your own email or text tool: KaratOS sends nothing.`,
    [],
    fit,
  );
  if (lastShipBy) {
    action(
      "last_ship_by",
      "Last day to ship an online order so it arrives in time",
      lastShipBy,
      plannedOnline,
      plannedOnline === null ? noHistory : `the season's online sales, which must ship by then: ${plannedOnlineWords}`,
      `Ship every ${event.name} online order by ${lastShipBy} (${plural(settings.shipDays, "day")} before ${occurrence.peak}, SEASON_SHIP_DAYS), and say the date on the website and in the campaign.`,
    );
  }
  actions.sort((a, b) => a.dueDay.localeCompare(b.dueDay) || a.kind.localeCompare(b.kind));

  if (status === "no_history") {
    missing.push(last ? `No history: the store's sales history ${firstDay ? `starts on ${firstDay}, after` : "doesn't reach"} last ${event.name}'s window (${last.windowFrom} to ${last.windowTo}), so there is no plan. KaratOS doesn't make up a forecast.` : `No history: ${event.name} is a one-time event, so there is no last season and no plan.`);
  }
  if (pace.share === null && lastSeason) missing.push(`No year-over-year pace: ${pace.reason}. Values rest on last season's figures as they were.`);
  notes.push(
    `Last season is the same window a year back: ${event.name}'s peak then, ${event.daysBefore} days before it${event.daysAfter ? ` to ${event.daysAfter} after` : ""}, against the ${SEASON_BASELINE_DAYS} days before the window as its normal. Lift is revenue a day in the window over revenue a day in the normal.`,
    `The pace is sales pace's year over year: the last ${PACE_YOY_DAYS} whole days against the same weekdays 52 weeks back, every channel.`,
    "Stock and listings are read the way catalog gaps reads them: the store's own count less sales it hasn't counted, and a live, published listing on the website.",
    "Dates that fall on a day the store is closed move to the open day before. KaratOS orders, lists, advertises and sends nothing; every step is a suggestion.",
  );
  if (event.categories) notes.push(`${event.name} counts only ${event.categories.join(", ")} lines, by the category the store's systems (or the piece's words) give.`);
  const plan: Omit<SeasonPlan, "text"> = { ...base, status, event: eventOut, lastSeason, plan: planOut, topMovers, marketing, actions, gaps, missing, notes };
  return { ...plan, text: planText(plan) };
}

// ---------------------------------------------------------------------------
// Words

/** The plan's headline: the peak, the days to go, the plan and the gaps. */
export function seasonLine(plan: Pick<SeasonPlan, "event" | "plan" | "gaps" | "lastSeason" | "status">): string {
  const e = plan.event;
  if (!e) return "Season plan: no peak is on the store's calendar.";
  // "The holidays are", "Valentine's Day is".
  const verb = /s$/i.test(e.name) && !/'s$/i.test(e.name) ? "are" : "is";
  const when = e.daysToGo === 0 ? `${verb} today (${e.peak})` : `${verb} in ${plural(e.daysToGo, "day")} (${e.peak})`;
  if (plan.status === "no_history" || !plan.lastSeason) return `${e.name} ${when}. ${plan.plan.formula}`;
  const planned = plan.plan.revenueCents !== null ? `Plan: ${dollars(plan.plan.revenueCents)} (${plan.plan.formula}).` : `${plan.plan.formula}`;
  const gaps = plan.gaps.length ? ` ${plural(plan.gaps.length, "gap")} among last season's top movers, worth about ${dollars(plan.gaps.reduce((n, g) => n + g.valueCents, 0))}.` : " No gaps among last season's top movers.";
  return `${e.name} ${when}. ${planned}${gaps}`;
}

function planText(plan: Omit<SeasonPlan, "text">): string {
  const lines = [seasonLine(plan)];
  const e = plan.event;
  if (!e) return lines.join("\n");
  lines.push(`Window: ${e.windowFrom} to ${e.windowTo}${e.lastShipBy ? `; last day to ship: ${e.lastShipBy}` : ""}. ${e.inLeadWindow ? "In the lead window" : `The lead window opens on ${e.leadWindowFrom}`}.`);
  const l = plan.lastSeason;
  if (l) {
    lines.push(`Last season (${l.fromDay} to ${l.toDay}): ${dollars(l.revenueCents)} from ${plural(l.orders, "order")}, ${dollars(l.onlineRevenueCents)} online${l.lift !== null ? `, ${l.lift}x a normal day` : ""}.`);
    if (l.byCategory.length) lines.push(`By category: ${l.byCategory.slice(0, 5).map((c) => `${c.category} ${dollars(c.revenueCents)}${c.lift !== null ? ` (${c.lift}x)` : ""}`).join(", ")}.`);
    if (l.citation.eventIds.length) lines.push(`Based on ${cite(l.citation)}.`);
  }
  for (const g of plan.gaps.slice(0, 5)) lines.push(`- ${g.why} Next: ${g.nextStep} About ${dollars(g.valueCents)} (${g.formula}). {${g.id}}`);
  if (plan.gaps.length > 5) lines.push(`and ${plural(plan.gaps.length - 5, "more gap")}.`);
  if (plan.marketing) {
    const m = plan.marketing;
    lines.push(`Ads: last season ${dollars(m.lastSeason.spendCents)} spent, ${dollars(m.lastSeason.paidRevenueCents)} traced to them${m.lastSeason.paidRoas !== null ? ` (${m.lastSeason.paidRoas}x)` : ""}; the last 28 days ${dollars(m.now.spendCents)} spent, ${dollars(m.now.paidRevenueCents)} traced${m.now.paidRoas !== null ? ` (${m.now.paidRoas}x)` : ""}.`);
  }
  if (plan.actions.length) {
    lines.push("Checklist:");
    for (const a of plan.actions) lines.push(`- ${a.dueDay} ${a.title}${a.status === "overdue" ? ` (overdue by ${plural(-a.daysLeft, "day")})` : a.status === "today" ? " (today)" : ` (in ${plural(a.daysLeft, "day")})`}: ${a.valueCents === null ? "value not known" : `about ${dollars(a.valueCents)}`}. {${a.id}}`);
  }
  lines.push(...plan.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, the money list, ask and calibration

export interface BriefSeasonPlan {
  date: string;
  eventId: string;
  daysToGo: number;
  planCents: number | null;
  gaps: number;
  text: string;
}

/**
 * The brief's season section for the morning `readOn`: from the day the lead window opens to the peak itself, the days
 * to go, the plan, the gaps and what is due next. Null outside the lead window, or when the plan isn't of that morning.
 */
export function briefSeasonPlan(plan: SeasonPlan, readOn: string): BriefSeasonPlan | null {
  const e = plan.event;
  if (!e || !e.inLeadWindow || e.daysToGo < 0) return null;
  // The plan is worked out as of now: only a brief read today or tomorrow names it, an older one has none.
  const ahead = daysBetweenDays(plan.today, readOn);
  if (ahead < 0 || ahead > 1) return null;
  // A step worth nothing ($0: no gap to close) isn't a step to take.
  const next = plan.actions.filter((a) => a.valueCents !== 0 && (a.status !== "upcoming" || a.daysLeft <= 7)).slice(0, 4);
  const text = [
    seasonLine(plan),
    ...plan.gaps.slice(0, 3).map((g) => `- ${g.why} About ${dollars(g.valueCents)}. {${g.id}}`),
    ...next.map((a) => `- ${a.status === "overdue" ? "Overdue" : a.status === "today" ? "Due today" : `Due ${a.dueDay}`}: ${a.title}${a.valueCents !== null ? `, about ${dollars(a.valueCents)}` : ""}. {${a.id}}`),
    "See GET /v1/season for the whole plan. KaratOS orders, lists and sends nothing.",
  ];
  return { date: readOn, eventId: e.id, daysToGo: e.daysToGo, planCents: plan.plan.revenueCents, gaps: plan.gaps.length, text: text.join("\n") };
}

/** What the money list takes: the top gaps, while the plan is in its lead window. */
export interface SeasonForMoneyList {
  event: { id: string; name: string; peak: string };
  gaps: SeasonGap[];
}

/** The plan's gaps for the money list, worth the most first, or null outside the lead window or with none. */
export function seasonForMoneyList(plan: SeasonPlan, top: number): SeasonForMoneyList | null {
  const e = plan.event;
  if (!e || !e.inLeadWindow || e.daysToGo < 0 || !plan.gaps.length) return null;
  return { event: { id: e.id, name: e.name, peak: e.peak }, gaps: plan.gaps.slice(0, top) };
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

/** Phrases that name each built-in peak, matched as whole words. */
const PEAK_PHRASES: readonly [string, readonly string[]][] = [
  ["valentines", ["valentine", "valentines", "valentine s", "valentine is", "vday", "v day"]],
  ["mothers_day", ["mother s day", "mother is day", "mothers day", "mother day", "moms day", "mom s day", "mom is day", "mum s day", "mothering sunday"]],
  ["graduation", ["graduation", "graduations", "grad season", "grads", "graduates"]],
  ["thanksgiving_weekend", ["black friday", "cyber monday", "thanksgiving", "bfcm", "cyber week"]],
  ["engagement_season", ["engagement season", "proposal season", "proposal", "proposals", "engagement rush"]],
  ["holidays", ["holiday", "holidays", "christmas", "xmas", "hanukkah", "chanukah", "festive season"]],
];
/** Words that say a question is about getting ready for a peak, not about how one went. */
const READY_WORDS = ["ready", "readiness", "prepare", "prepared", "preparing", "prep", "plan", "planning", "stock", "stocked", "stock up", "restock", "reorder", "order more", "list", "listed", "listing", "ads", "advertise", "advertising", "campaign", "campaigns", "ship", "shipping", "cutoff", "cut off", "deadline", "need", "needs", "enough", "gaps", "coming", "upcoming", "ahead", "next", "how long until", "how many days", "countdown"];
/** Words that ask how a past peak went: those belong to sales or marketing return. */
const PAST_WORDS = ["did", "was", "were", "went", "sold", "happened"];
/** Phrases that ask for the plan without naming a peak. */
const SEASON_PHRASES = ["season plan", "seasonal plan", "season planning", "seasonal", "next peak", "peak season", "busy season", "next season", "season prep", "upcoming season", "next holiday"];

const hasPhrase = (text: string, phrases: readonly string[]) => phrases.some((p) => text.includes(` ${p} `));

/** The event a question names, by the built-in peaks' words or a store event's id or name; null when it names none. */
export function seasonEventOf(text: string, calendar: readonly SeasonEvent[] = SEASON_EVENTS): string | null {
  const t = spaced(text);
  for (const e of calendar) {
    if (e.builtIn) continue;
    if (t.includes(` ${spaced(e.id.split("_").join(" ")).trim()} `) || t.includes(` ${spaced(e.name).trim()} `)) return e.id;
  }
  for (const [id, phrases] of PEAK_PHRASES) if (calendar.some((e) => e.id === id) && hasPhrase(t, phrases)) return id;
  return null;
}

/**
 * True when a request asks whether the store is ready for a peak, or what to stock, list or advertise for one: "are we
 * ready for Valentine's?", "what should we stock for Mother's Day?", "what's the season plan?". A question that names a
 * peak but asks how it went ("what sold on Black Friday?") has none of the getting-ready words and isn't one.
 */
export function asksSeasonPlan(text: string, calendar: readonly SeasonEvent[] = SEASON_EVENTS): boolean {
  const t = spaced(text);
  if (hasPhrase(t, SEASON_PHRASES)) return true;
  // "How did the holiday campaign do?" asks how something went, not what to get ready.
  if (hasPhrase(t, PAST_WORDS)) return false;
  return seasonEventOf(text, calendar) !== null && hasPhrase(t, READY_WORDS);
}

/** The plan's figures for ask, each cited. */
export function seasonFacts(plan: SeasonPlan): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const l = plan.lastSeason;
  if (!l || !l.citation.eventIds.length) return [];
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [
    { label: `last season's revenue (${l.fromDay} to ${l.toDay})`, value: l.revenueCents, unit: "cents", citation: l.citation },
    { label: `last season's orders (${l.fromDay} to ${l.toDay})`, value: l.orders, unit: "count", citation: l.citation },
  ];
  if (plan.plan.revenueCents !== null) out.push({ label: "planned revenue", value: plan.plan.revenueCents, unit: "cents", citation: { eventIds: [...l.citation.eventIds, ...plan.pace.citation.eventIds].slice(0, CITED * 2), systems: [...new Set([...l.citation.systems, ...plan.pace.citation.systems])].sort() } });
  return out;
}

/**
 * Days before each peak a season order came in, for SEASON_LEAD_DAYS's calibration: every sale in the window (from its
 * start to the peak) of each occurrence whose peak falls from `fromDay` through `toDay`.
 */
export function seasonOrderLeads(events: readonly StoredEvent[], calendar: readonly SeasonEvent[], timeZone: string, fromDay: string, toDay: string): number[] {
  const sales = readSales(events, timeZone);
  const out: number[] = [];
  for (const event of calendar) {
    for (let y = Number(fromDay.slice(0, 4)); y <= Number(toDay.slice(0, 4)); y++) {
      const o = seasonOccurrence(event, y);
      if (!o || o.peak < fromDay || o.peak > toDay) continue;
      for (const s of sales) if (s.day >= o.windowFrom && s.day <= o.peak) out.push(daysBetweenDays(s.day, o.peak));
    }
  }
  return out;
}
