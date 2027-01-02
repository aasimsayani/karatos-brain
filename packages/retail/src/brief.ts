import { durableEvent, payloadGone, type Feedback, type Impact, type Recommendation, type StoredEvent } from "@karatos/core";
import { dollars } from "./department.js";
import type { SalesPaceReport } from "./sales-pace.js";
import type { LeadCallouts, LeadScore } from "./lead-scorecard.js";
import type { BriefMarketingReturn } from "./marketing-return.js";
import type { BriefProductPerformance } from "./product-performance.js";
import type { BriefCatalogGaps } from "./catalog-gaps.js";
import type { BriefReturns } from "./returns-desk.js";
import type { BriefRepairDesk } from "./repair-desk.js";
import type { BriefGoldBuying } from "./gold-buying-desk.js";
import type { BriefGiftCards } from "./gift-cards.js";
import type { BriefAudiences } from "./audiences.js";
import type { BriefSeasonPlan } from "./season-plan.js";
import type { BriefPairings } from "./pairings.js";
import type { BriefSiteFunnel } from "./site-funnel.js";
import type { BriefStoreGoals } from "./store-goals.js";
import type { BriefPriceCheck } from "./price-check.js";
import type { BriefOpenToBuy } from "./open-to-buy.js";
import type { BriefMemoDesk } from "./memo-desk.js";
import type { BriefVendorDesk } from "./vendor-desk.js";
import type { BriefYearReview } from "./year-review.js";
import type { BriefCustomerValue } from "./customer-value.js";
import type { BriefMoneyResults } from "./money-results.js";
import type { LeadDeskSummary } from "./lead-desk.js";
import type { BriefMoneyList } from "./money-list.js";
import type { BriefCustomFunnel } from "./custom-funnel.js";
import { withheldStatus, type FeedCoverage, type FeedId, type InstanceCoverage } from "./coverage.js";
import type { BriefReviewDesk } from "./review-desk.js";
import type { BriefAppointments } from "./appointment-desk.js";

/**
 * The daily brief: a short morning summary of one store day, worked out only
 * from what the instance has synced. Every number names the events (and the
 * systems they came from) it was counted from, and an instance with nothing
 * synced says so instead of showing zeros as if they were facts.
 *
 * This module is pure: the server reads the events, recommendations,
 * feedback and sync results, and `buildDailyBrief` turns them into the brief.
 */

/** The event types the sales figures count. */
export const BRIEF_SALE_TYPES = ["sale.completed", "sale.returned"] as const;

/** The store's time zone when an instance doesn't set one. */
export const DEFAULT_BRIEF_TIME_ZONE = "America/New_York";

/** How many days back an open recommendation still counts as waiting. */
export const BRIEF_OPEN_LOOKBACK_DAYS = 14;

/** How many waiting recommendations the brief lists; the rest are counted. */
export const BRIEF_WAITING_SHOWN = 10;

/** A connector whose last finished run is older than this is called stale. */
export const BRIEF_STALE_SYNC_HOURS = 24;

/** Most sale events read for one day. Past it the day's figures are marked partial, never guessed. */
export const BRIEF_MAX_EVENTS_PER_DAY = 10_000;

/** Event ids written out in the plain-text brief for one figure; the JSON always carries all of them. */
const TEXT_IDS_SHOWN = 3;

/**
 * Department rules whose open findings the brief calls out as unusual. A
 * recommendation id is `rec_<department>_<key>_<day>`, so each rule is known
 * by the prefix of the ids it raises.
 */
export const BRIEF_UNUSUAL_RULES: readonly { rule: string; idPrefix: string }[] = [
  { rule: "finance.payout-match", idPrefix: "rec_finance_payout_" },
  { rule: "inventory.stock-agreement", idPrefix: "rec_inventory_stock_" },
  { rule: "clienteling.awaiting-reply", idPrefix: "rec_clienteling_awaiting_reply_" },
  { rule: "sales.high-return-rate", idPrefix: "rec_sales_returns_" },
  { rule: "sales.online-pace", idPrefix: "rec_sales_pace_" },
  { rule: "marketing.spend-without-sales", idPrefix: "rec_marketing_spend_without_sales_" },
];

// ---------------------------------------------------------------------------
// Days and time zones

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** True when the name is an IANA time zone this runtime knows, such as America/New_York. */
export function isTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** True for a real calendar day written YYYY-MM-DD. */
export function isDay(value: string): boolean {
  if (!DAY.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** The calendar day `days` after (or before, when negative) a YYYY-MM-DD day. */
export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** The wall clock in a time zone at an instant: "YYYY-MM-DDTHH:MM:SS". */
export function wallClock(instant: number, timeZone: string): string {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** The store's calendar day at an instant. */
export function localDay(instant: number, timeZone: string): string {
  return wallClock(instant, timeZone).slice(0, 10);
}

/** How far the zone's wall clock is ahead of UTC at a whole-second instant, in ms. */
function offsetAt(instant: number, timeZone: string): number {
  return Date.parse(`${wallClock(instant, timeZone)}Z`) - instant;
}

/**
 * The first instant at which the store's wall clock reads `hour`:00 on `day`
 * or later. On a day the clocks go back it is the first of the two; on a day
 * they go forward past that hour it is the moment the clocks jump.
 */
export function zonedInstant(day: string, hour: number, timeZone: string): number {
  const target = `${day}T${String(hour).padStart(2, "0")}:00:00`;
  const naive = Date.parse(`${target}Z`);
  const candidates = [offsetAt(naive - 86_400_000, timeZone), offsetAt(naive + 86_400_000, timeZone)].map((offset) => naive - offset);
  // The offset a day before (or after) is the one in force just before (or after) any change that day,
  // so one of the two always lands at or past the target: the earliest that does is the answer.
  return Math.min(...candidates.filter((c) => wallClock(c, timeZone) >= target));
}

/** A store day as the instants [from, to) it covers. 23 or 25 hours long on the days the clocks change. */
export function dayBounds(day: string, timeZone: string): { from: string; to: string } {
  return { from: new Date(zonedInstant(day, 0, timeZone)).toISOString(), to: new Date(zonedInstant(addDays(day, 1), 0, timeZone)).toISOString() };
}

// ---------------------------------------------------------------------------
// Input and output

/** One connector's last finished sync, as the server's sync runner reports it. */
export interface BriefSyncStatus {
  id: string;
  outcome: "succeeded" | "failed";
  finishedAt: string;
  error?: string;
}

/** The reasoning runner's last finished run, scheduled or a POST /v1/reason call, as the server reports it. */
export interface BriefReasoningRun {
  outcome: "succeeded" | "failed";
  finishedAt: string;
}

/** What the server knows about scheduled reasoning: the department rules that raise findings. */
export interface BriefReasoningInput {
  /** False when scheduled reasoning is off, so findings refresh only when POST /v1/reason is called. */
  scheduled: boolean;
  /** The last finished run, scheduled or manual; after a restart, the last one in the database. Null when there is none. */
  last: BriefReasoningRun | null;
  /** When the latest successful run finished, or null when none is on record. */
  refreshedAt: string | null;
}

export interface BriefSyncInput {
  /** Connector ids the instance syncs on a schedule. */
  scheduled: readonly string[];
  /** Each scheduled connector's last finished run since the instance started. */
  statuses: readonly BriefSyncStatus[];
  /** Connectors turned on but not syncing, with why. */
  skipped: readonly { id: string; reason: string }[];
  /** Scheduled reasoning; absent when the caller doesn't know it. */
  reasoning?: BriefReasoningInput;
}

export interface BriefEvents {
  /** Sale events that occurred on the day, oldest first. */
  events: readonly StoredEvent[];
  /** True when there were more events than were read. */
  truncated: boolean;
}

export interface DailyBriefInput {
  organizationId: string;
  /** The store day the brief covers, YYYY-MM-DD in `timeZone`. */
  date: string;
  timeZone: string;
  /** When the brief is built, ISO 8601. */
  generatedAt: string;
  day: BriefEvents;
  /** The same weekday a week earlier. */
  lastWeek: BriefEvents;
  /** The latest sale event before the day, so a quiet day can be told from an instance with no sales at all. */
  lastSaleBefore: StoredEvent | null;
  /** Recommendations raised in the lookback window, any order. */
  recommendations: readonly Recommendation[];
  /** Every piece of feedback recorded on those recommendations. */
  feedback: readonly Feedback[];
  /** Sync results; absent when the caller doesn't know them. */
  sync?: BriefSyncInput;
  /** The lead desk as of the brief's build; absent when the instance has no lead desk. */
  leads?: LeadDeskSummary;
  /** The day's sales pace (see sales-pace.ts) and its short summary; absent when the caller didn't work it out. */
  pace?: BriefPace;
  /** The lead scorecard as of the brief's build (see lead-scorecard.ts); absent when the instance has no lead desk. */
  leadScorecard?: BriefLeadScorecard;
  /** The money list's top entries as of the brief's build (see money-list.ts); absent when it has nothing on it. */
  moneyList?: BriefMoneyList;
  /** The custom deal funnel's line and top follow-ups as of the brief's build (see custom-funnel.ts); absent when it has no deals. */
  customFunnel?: BriefCustomFunnel;
  /** The review desk's line and the top of its lists as of the brief's build (see review-desk.ts); absent when no review source has sent anything. */
  reviewDesk?: BriefReviewDesk;
  /** Marketing return as of the brief's build (see marketing-return.ts); absent when there is nothing to go on. */
  marketing?: BriefMarketingReturn;
  /** Product performance as of the brief's build (see product-performance.ts); absent without GA4 or storefront data. */
  products?: BriefProductPerformance;
  /** Catalog gaps as of the brief's build (see catalog-gaps.ts); absent without a website catalog and a stock system to compare. */
  catalog?: BriefCatalogGaps;
  /**
   * The appointment desk's Today's appointments section (see appointment-desk.ts). Shown when a booking system is
   * connected: left out when coverage says none is, and, without coverage, when no booking has ever come in.
   */
  appointments?: BriefAppointments;
  /** On Mondays, the two biggest audiences by value (see audiences.ts); absent on other days and without audiences. */
  audiences?: BriefAudiences;
  /** The season plan, daily from SEASON_LEAD_DAYS before the next peak to the peak (see season-plan.ts); absent otherwise. */
  season?: BriefSeasonPlan;
  /** On Mondays, the top pair, the top cross-sell and the customers ready for the next piece (see pairings.ts); absent otherwise. */
  pairings?: BriefPairings;
  /** The store's goals, daily at the top: each goal with the day and its period so far, and on pace or not (see store-goals.ts); absent with no goals set. */
  goals?: BriefStoreGoals;
  /** The website funnel: weekly on Mondays, and on other days when a step's 7-day conversion fell past FUNNEL_DROP_ALERT_PERCENT (see site-funnel.ts); absent otherwise. */
  siteFunnel?: BriefSiteFunnel;
  /** The price check's section, when a metal moved on its latest reading in the day or a piece is newly flagged (see price-check.ts); absent otherwise. */
  priceCheck?: BriefPriceCheck;
  /** Open to buy: monthly on the first open day of the month, and on other days when a category went overbought this month (see open-to-buy.ts); absent otherwise. */
  openToBuy?: BriefOpenToBuy;
  /** The memo desk: memo pieces due back within MEMO_BRIEF_DAYS or overdue (see memo-desk.ts); absent with none. */
  memo?: BriefMemoDesk;
  /** The vendor desk: late purchase orders, over-billed invoice lines and warranty gaps (see vendor-desk.ts); absent with none. */
  vendors?: BriefVendorDesk;
  /** On the first open day of January and of each quarter, "Your 2026 review is ready" with its top three lines (see year-review.ts); absent otherwise. */
  yearReview?: BriefYearReview;
  /** Customer value: monthly on the first open day of the month, last month's new customers and their projected year (see customer-value.ts); absent otherwise. */
  customerValue?: BriefCustomerValue;
  /** Money list results' weekly "What the money list brought in" (see money-results.ts); absent when it isn't the week's first open day or nothing came of the week. */
  moneyResults?: BriefMoneyResults;
  /** The returns desk's Returns section (see returns-desk.ts); absent when there is no open return and no hotspot. */
  returns?: BriefReturns;
  /** The repair desk's Repairs section (see repair-desk.ts); absent when no job is late and no pickup is waiting. */
  repairs?: BriefRepairDesk;
  /** The gold buying desk's Gold buying section (see gold-buying-desk.ts); absent when there is nothing to do. */
  goldBuying?: BriefGoldBuying;
  /** The gift card desk's Gift cards section (see gift-cards.ts); absent unless holiday cards are unredeemed past GIFT_CARD_NUDGE_DAYS. */
  giftCards?: BriefGiftCards;
  /**
   * Which systems feed each section and how their syncs stand (see coverage.ts). Absent: every section is shown as
   * worked out. Given: a section nothing connected feeds is null and says "not connected: …" instead of 0.
   */
  coverage?: InstanceCoverage;
}

/**
 * The brief's lead scorecard: on the store's first open day of the week, last week against the week before with
 * the trailing 28 days and its callouts (`weekly`); on other days, one line on the trailing 28 days.
 */
export interface BriefLeadScorecard {
  weekly: boolean;
  text: string;
  /** Last week, Monday to Sunday. */
  lastWeek: LeadScore;
  /** The last 28 days, today included. */
  trailing: LeadScore;
  callouts: LeadCallouts;
}

/** The brief's sales pace section: the day against a normal one, what can be recovered and what is moving. */
export interface BriefPace {
  /** A few lines, each figure cited, as ask answers "how are online sales?". */
  summary: string;
  report: SalesPaceReport;
}

/** Where a figure came from: the events it was counted from and the systems that sent them. */
export interface Citation {
  eventIds: string[];
  systems: string[];
}

export interface SalesFigures {
  sales: number;
  grossCents: number;
  refunds: number;
  refundCents: number;
  /** Gross less refunds. */
  netCents: number;
  /** The sale.completed events behind `sales` and `grossCents`. */
  saleEvents: Citation;
  /** The sale.returned events behind `refunds` and `refundCents`. */
  refundEvents: Citation;
}

export interface SalesBreakdown extends SalesFigures {
  /** The channel (store, online, phone, event) or the system id. */
  key: string;
}

export interface SalesDay {
  date: string;
  from: string;
  to: string;
  totals: SalesFigures;
  byChannel: SalesBreakdown[];
  bySystem: SalesBreakdown[];
  /** Events that occurred that day but could not be counted, such as ones whose payload retention has cleared. */
  uncounted: Citation;
  /** True when the day had more events than were read, so the figures are a floor. */
  truncated: boolean;
}

export type SalesSection =
  | { status: "no_data"; note: string }
  /** Nothing that sells is connected, or what is connected hasn't synced: no figures, not 0. */
  | { status: "not_connected" | "not_synced"; note: string }
  | {
      status: "ok" | "partial";
      day: SalesDay;
      lastWeek: SalesDay;
      /** Day less last week, for each figure; cites both days' events. */
      change: { sales: number; grossCents: number; refunds: number; refundCents: number; netCents: number };
      /** The latest sale before the day, cited when a day had none. */
      lastSaleBefore?: { eventId: string; system: string; occurredAt: string };
      notes: string[];
    };

export interface BriefFinding {
  recommendationId: string;
  /** The department rule that raised it, when it is one the brief knows. */
  rule?: string;
  summary: string;
  confidence: number;
  impact?: Impact;
  createdAt: string;
  /** The recommendation's provenance: the events and signals it was reasoned from. */
  eventIds: string[];
  signalIds: string[];
  degraded: boolean;
}

export interface SyncProblem {
  system: string;
  problem: "failed" | "stale" | "not_run" | "not_syncing";
  detail: string;
  at?: string;
}

/** How fresh the findings are: when the department rules last ran over what has synced. */
export interface ReasoningNote {
  status: "fresh" | "stale" | "failed" | "not_run" | "off";
  /** One sentence saying so, with the times. */
  detail: string;
  /** When the findings were last refreshed by a run, scheduled or manual, or null when none is on record. */
  refreshedAt: string | null;
}

export type SyncSection =
  | { known: false; note: string }
  | { known: true; checkedAt: string; problems: SyncProblem[]; healthy: string[]; reasoning?: ReasoningNote };

export interface DailyBrief {
  organizationId: string;
  date: string;
  timeZone: string;
  generatedAt: string;
  /** False when the instance has nothing synced to report on. */
  hasData: boolean;
  sales: SalesSection;
  /** Open findings of the rules in BRIEF_UNUSUAL_RULES, highest impact first. */
  unusual: BriefFinding[];
  sync: SyncSection;
  /** Other open recommendations, highest impact first, at most BRIEF_WAITING_SHOWN. */
  waiting: BriefFinding[];
  /** Open recommendations beyond those listed. */
  moreWaiting: number;
  /** The day's sales pace, when the instance worked it out and has sales. */
  pace?: BriefPace;
  /**
   * New inquiries: leads past their reply time, waiting, and gone quiet, as of when the brief was built. Absent without
   * a lead desk; null when nothing that brings leads in is connected or synced (see coverage).
   */
  leads?: LeadDeskSummary | null;
  /** How the store is turning inquiries into sales, when it has had leads in the last 56 days. Absent without a lead desk; null when not connected. */
  leadScorecard?: BriefLeadScorecard | null;
  /** Today's money list: the top entries most likely to bring in revenue and the value at stake on the whole list, as of when the brief was built. Null when not connected. */
  moneyList?: BriefMoneyList | null;
  /** Custom deals: the last 30 days in a line and the top follow-ups, when the store has had custom deals in the last 180 days or has one to follow up. Null when not connected. */
  customFunnel?: BriefCustomFunnel | null;
  /** Reviews: the last 30 days in a line, the reviews to reply to and the customers to ask, when any review source has sent reviews in the last year. Null when not connected. */
  reviewDesk?: BriefReviewDesk | null;
  /** Which marketing brings in sales, when there is ad spend, online orders or email in the last 56 days. Null when not connected. */
  marketing?: BriefMarketingReturn | null;
  /** Which pieces to push, fix and restock online, when there are GA4 product views or online sales. Null when not connected. */
  products?: BriefProductPerformance | null;
  /** Today's appointments: who is coming in on the morning the brief is read, and the consults to rebook or follow up. Only when a booking system is connected; null when it hasn't synced. */
  appointments?: BriefAppointments | null;
  /** On Mondays, the two biggest audiences by value, to send from the store's own email or text tool. Null when not connected. */
  audiences?: BriefAudiences | null;
  /** The next peak, daily from SEASON_LEAD_DAYS before it to the day: the days to go, the plan, the gaps and what is due. Null when sales aren't connected. */
  season?: BriefSeasonPlan | null;
  /** On Mondays, what sells together: the top pair, the top cross-sell and the follow-on segment. Null when sales aren't connected. */
  pairings?: BriefPairings | null;
  /** The store's goals: each with the day and its period so far, and on pace or not. Each goal nothing feeds says so itself. Absent with no goals set. */
  goals?: BriefStoreGoals;
  /** Where website shoppers drop off: weekly on Mondays, daily while a step is down past the alert. Null when neither Google Analytics nor a website store is connected. */
  siteFunnel?: BriefSiteFunnel | null;
  /** A metal move or a newly flagged piece: the pieces to reprice and what it is worth. Null when no product data is connected. */
  priceCheck?: BriefPriceCheck | null;
  /** The month's open to buy by category on its first open day, or a category newly overbought. Null when sales aren't connected. */
  openToBuy?: BriefOpenToBuy | null;
  /** Memo pieces due back within a week or overdue, each with what to do. Null when nothing marks memo stock. */
  memo?: BriefMemoDesk | null;
  /** Late purchase orders, over-billed invoice lines and warranty gaps, each with what to do. Null when nothing that feeds vendors is connected. */
  vendors?: BriefVendorDesk | null;
  /** On the first open day of January and of each quarter: the review of the year or quarter just ended is ready, with its top three lines. Each line says itself when nothing feeds it. */
  yearReview?: BriefYearReview;
  /** Last month's new customers by channel and their projected 365-day value, on the month's first open day. Null when sales aren't connected. */
  customerValue?: BriefCustomerValue | null;
  /**
   * What is in the case but not on the website, and what the website lists wrongly. Shown only when both a website store
   * and a point of sale or inventory system are connected and synced: it is a comparison of the two, so with one
   * missing it is left out (the "What is connected" block says which).
   */
  catalog?: BriefCatalogGaps;
  /**
   * What the money list brought in: weekly, for entries marked done in the last 7 days and outcomes credited in them,
   * measured from the store's own records against entries never marked done. Shown only when there is a result and the
   * money list's systems are connected and synced.
   */
  moneyResults?: BriefMoneyResults;
  /**
   * Returns: the open returns to save, each with its best save and value, and the piece coming back most. Shown only
   * when there is an open return or a hotspot and the store or point of sale that feeds it is connected and synced.
   */
  returns?: BriefReturns;
  /**
   * Repairs: the late jobs with their value and the pickups waiting with their balance due. Shown only when a job is late
   * or a pickup is waiting, and only when a system that sends repair tickets is connected and synced.
   */
  repairs?: BriefRepairDesk;
  /**
   * Gold buying: the desk's actions (metal past the hold to send while spot is up, a low refiner payable, thin buy
   * margins, a seller ID to record), with metal on hand at spot. Shown only when there is one, and only when something
   * that feeds the desk is connected and synced. Names no seller.
   */
  goldBuying?: BriefGoldBuying;
  /**
   * Gift cards: holiday gift cards still unredeemed past GIFT_CARD_NUDGE_DAYS, what nudging them is worth and the biggest
   * ones. Shown only then, and only when a system that reports gift cards is connected and synced.
   */
  giftCards?: BriefGiftCards;
  /**
   * Which systems feed each section and how their syncs stand: not connected, connected but not synced (or failed,
   * or stale), or connected and synced. Absent when the server didn't give it. See docs/coverage.md.
   */
  coverage?: Record<FeedId, FeedCoverage>;
  /** The brief as plain text, for a log line or a webhook. */
  text: string;
}

// ---------------------------------------------------------------------------
// Sales

const intCents = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** What one sale event adds, or null when it can't be read. */
function readSale(stored: StoredEvent): { channel: string; sale: boolean; cents: number } | null {
  // A sale past the retention window is read from the fields it kept (DURABLE_FIELDS).
  const event = durableEvent(stored);
  if (payloadGone(event)) return null;
  const p = event.payload;
  if (event.type === "sale.completed") {
    const cents = intCents(p.totalCents);
    return cents === null ? null : { channel: typeof p.channel === "string" && p.channel ? p.channel : "unknown", sale: true, cents };
  }
  if (!Array.isArray(p.lines)) return null;
  let cents = 0;
  for (const line of p.lines as unknown[]) {
    const c = intCents(typeof line === "object" && line !== null ? (line as Record<string, unknown>).refundCents : undefined);
    if (c === null) return null;
    cents += c;
  }
  // A return names no channel of its own; it is listed under "returns".
  return { channel: "returns", sale: false, cents };
}

interface Tally {
  sales: number;
  grossCents: number;
  refunds: number;
  refundCents: number;
  saleIds: string[];
  saleSystems: Set<string>;
  refundIds: string[];
  refundSystems: Set<string>;
}

const emptyTally = (): Tally => ({ sales: 0, grossCents: 0, refunds: 0, refundCents: 0, saleIds: [], saleSystems: new Set(), refundIds: [], refundSystems: new Set() });

function add(t: Tally, event: StoredEvent, read: { sale: boolean; cents: number }): void {
  if (read.sale) {
    t.sales++;
    t.grossCents += read.cents;
    t.saleIds.push(event.id);
    t.saleSystems.add(event.source);
  } else {
    t.refunds++;
    t.refundCents += read.cents;
    t.refundIds.push(event.id);
    t.refundSystems.add(event.source);
  }
}

const sorted = (s: Set<string>) => [...s].sort();

function figures(t: Tally): SalesFigures {
  return {
    sales: t.sales,
    grossCents: t.grossCents,
    refunds: t.refunds,
    refundCents: t.refundCents,
    netCents: t.grossCents - t.refundCents,
    saleEvents: { eventIds: t.saleIds, systems: sorted(t.saleSystems) },
    refundEvents: { eventIds: t.refundIds, systems: sorted(t.refundSystems) },
  };
}

function breakdown(map: Map<string, Tally>): SalesBreakdown[] {
  return [...map.entries()]
    .map(([key, t]) => ({ key, ...figures(t) }))
    .sort((a, b) => b.grossCents - a.grossCents || b.refundCents - a.refundCents || (a.key < b.key ? -1 : 1));
}

export function salesDay(date: string, timeZone: string, input: BriefEvents): SalesDay {
  const total = emptyTally();
  const byChannel = new Map<string, Tally>();
  const bySystem = new Map<string, Tally>();
  const uncountedIds: string[] = [];
  const uncountedSystems = new Set<string>();
  for (const event of input.events) {
    if (!(BRIEF_SALE_TYPES as readonly string[]).includes(event.type)) continue;
    const read = readSale(event);
    if (!read) {
      uncountedIds.push(event.id);
      uncountedSystems.add(event.source);
      continue;
    }
    add(total, event, read);
    for (const [map, key] of [
      [byChannel, read.channel],
      [bySystem, event.source],
    ] as const) {
      const t = map.get(key) ?? emptyTally();
      add(t, event, read);
      map.set(key, t);
    }
  }
  return {
    date,
    ...dayBounds(date, timeZone),
    totals: figures(total),
    byChannel: breakdown(byChannel),
    bySystem: breakdown(bySystem),
    uncounted: { eventIds: uncountedIds, systems: sorted(uncountedSystems) },
    truncated: input.truncated,
  };
}

function salesSection(input: DailyBriefInput): SalesSection {
  const coverage = input.coverage?.feeds.sales;
  // Nothing that sells is connected, or nothing connected has synced: no figures, and never 0.
  if (coverage && !coverage.shown) return { status: withheldStatus(coverage), note: coverage.text };
  const day = salesDay(input.date, input.timeZone, input.day);
  const lastWeek = salesDay(addDays(input.date, -7), input.timeZone, input.lastWeek);
  const seen = (d: SalesDay) => d.totals.sales + d.totals.refunds + d.uncounted.eventIds.length > 0;
  // Connected and synced with no sales yet is a real 0, so the figures stand.
  if (!seen(day) && !seen(lastWeek) && !input.lastSaleBefore && !coverage) {
    return {
      status: "no_data",
      note: "No sales have synced into this instance yet, so there are no sales figures to report. Connect a point of sale or online store to see them here.",
    };
  }
  const notes: string[] = [];
  for (const d of [day, lastWeek]) {
    if (d.uncounted.eventIds.length) {
      notes.push(
        `${d.uncounted.eventIds.length} sale ${d.uncounted.eventIds.length === 1 ? "event" : "events"} on ${d.date} could not be counted (raw data cleared or unreadable), so that day's figures are a floor: ${cite(d.uncounted)}.`,
      );
    }
    if (d.truncated) notes.push(`${d.date} had more than ${BRIEF_MAX_EVENTS_PER_DAY} sale events; only the first ${BRIEF_MAX_EVENTS_PER_DAY} were counted.`);
  }
  const last = input.lastSaleBefore;
  const lastSaleBefore = last && (!seen(day) || !seen(lastWeek)) ? { eventId: last.id, system: last.source, occurredAt: last.occurredAt } : undefined;
  for (const d of [day, lastWeek]) {
    if (!seen(d)) notes.push(`No sales or refunds dated ${d.date} have synced.${lastSaleBefore ? ` The latest sale before ${day.date} is event ${lastSaleBefore.eventId} from ${lastSaleBefore.system} at ${lastSaleBefore.occurredAt}.` : ""}`);
  }
  const partial = notes.length > 0 && [day, lastWeek].some((d) => d.truncated || d.uncounted.eventIds.length > 0);
  const t = day.totals;
  const w = lastWeek.totals;
  return {
    status: partial ? "partial" : "ok",
    day,
    lastWeek,
    change: { sales: t.sales - w.sales, grossCents: t.grossCents - w.grossCents, refunds: t.refunds - w.refunds, refundCents: t.refundCents - w.refundCents, netCents: t.netCents - w.netCents },
    ...(lastSaleBefore ? { lastSaleBefore } : {}),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Recommendations

/** A recommendation's id without its day, so the same finding raised on several days is listed once. */
export function findingKey(id: string): string {
  return id.replace(/_\d{4}-\d{2}-\d{2}$/, "");
}

export function ruleOf(id: string): string | undefined {
  return BRIEF_UNUSUAL_RULES.find((r) => id.startsWith(r.idPrefix))?.rule;
}

/** Highest dollar impact first; those without one after, by confidence, then newest. */
export function byImpact(a: BriefFinding, b: BriefFinding): number {
  return (
    (b.impact?.cents ?? -1) - (a.impact?.cents ?? -1) ||
    b.confidence - a.confidence ||
    Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    (a.recommendationId < b.recommendationId ? -1 : a.recommendationId > b.recommendationId ? 1 : 0)
  );
}

/** The latest raising of each finding that nobody has answered yet. */
export function openFindings(recommendations: readonly Recommendation[], feedback: readonly Feedback[]): BriefFinding[] {
  const answered = new Set(feedback.map((f) => f.recommendationId));
  const latest = new Map<string, Recommendation>();
  for (const r of recommendations) {
    const key = findingKey(r.id);
    const current = latest.get(key);
    if (!current || Date.parse(r.createdAt) > Date.parse(current.createdAt) || (r.createdAt === current.createdAt && r.id > current.id)) latest.set(key, r);
  }
  return [...latest.values()]
    .filter((r) => !answered.has(r.id))
    .map((r) => {
      const rule = ruleOf(r.id);
      return {
        recommendationId: r.id,
        ...(rule ? { rule } : {}),
        summary: r.summary,
        confidence: r.confidence,
        ...(r.impact ? { impact: r.impact } : {}),
        createdAt: r.createdAt,
        eventIds: [...r.provenance.eventIds],
        signalIds: [...r.provenance.signalIds],
        degraded: r.degraded,
      };
    })
    .sort(byImpact);
}

// ---------------------------------------------------------------------------
// Sync

/** What the sync results say: each scheduled connector that failed, went stale or hasn't run, and those turned on but not syncing. */
export function syncSection(sync: BriefSyncInput | undefined, generatedAt: string): SyncSection {
  if (!sync) return { known: false, note: "Sync results aren't available to this brief." };
  const now = Date.parse(generatedAt);
  const problems: SyncProblem[] = [];
  const healthy: string[] = [];
  for (const id of [...new Set(sync.scheduled)]) {
    const status = sync.statuses.find((s) => s.id === id);
    if (!status) {
      problems.push({ system: id, problem: "not_run", detail: "has not finished a sync since the instance started" });
    } else if (status.outcome === "failed") {
      problems.push({ system: id, problem: "failed", detail: `last sync failed${status.error ? `: ${status.error}` : ""}`, at: status.finishedAt });
    } else if (now - Date.parse(status.finishedAt) > BRIEF_STALE_SYNC_HOURS * 3_600_000) {
      const hours = Math.floor((now - Date.parse(status.finishedAt)) / 3_600_000);
      problems.push({ system: id, problem: "stale", detail: `last synced ${hours} hours ago`, at: status.finishedAt });
    } else {
      healthy.push(id);
    }
  }
  for (const s of sync.skipped) problems.push({ system: s.id, problem: "not_syncing", detail: `turned on but not syncing: ${s.reason}` });
  return { known: true, checkedAt: generatedAt, problems, healthy: healthy.sort(), ...(sync.reasoning ? { reasoning: reasoningNote(sync.reasoning, generatedAt) } : {}) };
}

/**
 * When the findings were last refreshed. A failed last run comes first, then
 * a refresh older than BRIEF_STALE_SYNC_HOURS. Scheduled runs and POST
 * /v1/reason calls both count, and after a restart the last run in the
 * database does.
 */
export function reasoningNote(reasoning: BriefReasoningInput, generatedAt: string): ReasoningNote {
  const { refreshedAt } = reasoning;
  if (!reasoning.scheduled) {
    const lastCall = refreshedAt ? `; reasoning last succeeded at ${refreshedAt}` : "";
    return { status: "off", detail: `Scheduled reasoning is off on this instance, so findings are only as fresh as the last POST /v1/reason call${lastCall}.`, refreshedAt };
  }
  const last = reasoning.last;
  if (!last) return { status: "not_run", detail: "Reasoning hasn't finished a run on this instance yet, so findings may be out of date.", refreshedAt };
  if (last.outcome === "failed") {
    const since = refreshedAt ? `findings were last refreshed at ${refreshedAt}` : "no reasoning run has succeeded on this instance yet, so findings may be out of date";
    return { status: "failed", detail: `The last reasoning run failed (${last.finishedAt}); ${since}.`, refreshedAt };
  }
  // A run that succeeded is the latest refresh.
  const age = Date.parse(generatedAt) - Date.parse(last.finishedAt);
  if (age > BRIEF_STALE_SYNC_HOURS * 3_600_000) {
    return { status: "stale", detail: `Findings were last refreshed ${Math.floor(age / 3_600_000)} hours ago (${last.finishedAt}), so they may be out of date.`, refreshedAt: last.finishedAt };
  }
  return { status: "fresh", detail: `Findings were last refreshed at ${last.finishedAt}.`, refreshedAt: last.finishedAt };
}

// ---------------------------------------------------------------------------
// Text

function ids(eventIds: readonly string[]): string {
  const more = eventIds.length - TEXT_IDS_SHOWN;
  return `${eventIds.length === 1 ? "event" : "events"} ${eventIds.slice(0, TEXT_IDS_SHOWN).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** A citation in brackets for the plain text: the first few event ids, a count of the rest, and the systems. */
export function cite(c: Citation): string {
  return `[${ids(c.eventIds)}; ${c.systems.join(", ")}]`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const signed = (n: number) => (n > 0 ? `+${n}` : String(n));
const signedDollars = (cents: number) => (cents > 0 ? `+${dollars(cents)}` : cents < 0 ? `-${dollars(-cents)}` : dollars(0));

function figuresText(f: SalesFigures): string {
  const sales = f.sales ? `${plural(f.sales, "sale")}, ${dollars(f.grossCents)} gross ${cite(f.saleEvents)}` : "no sales";
  const refunds = f.refunds ? `${plural(f.refunds, "refund")} of ${dollars(f.refundCents)} ${cite(f.refundEvents)}` : "no refunds";
  return `${sales}; ${refunds}`;
}

function findingText(f: BriefFinding): string {
  const worth = f.impact ? ` (${f.impact.kind} about ${dollars(f.impact.cents)})` : "";
  const from = f.eventIds.length ? ` [${ids(f.eventIds)}]` : "";
  return `- ${f.summary}${worth}${f.rule ? ` <${f.rule}>` : ""}${from} {${f.recommendationId}}`;
}

function render(brief: Omit<DailyBrief, "text">): string {
  const lines = [`Daily brief for ${brief.date} (${brief.timeZone})`];
  const sync = brief.sync.known ? brief.sync.problems : [];
  const syncLine = (p: SyncProblem) => `- ${p.system} ${p.detail}${p.at ? ` (${p.at})` : ""}.`;
  const coverage = brief.coverage;
  const connectedBlock = () => (coverage ? ["", "What is connected", ...Object.values(coverage).map((c) => `- ${c.text}`)] : []);
  if (!brief.hasData) {
    lines.push("", "This instance has no synced data yet: no sales, no open recommendations and no successful sync. There is nothing to report, so no figures are shown.");
    lines.push(...connectedBlock());
    if (sync.length) lines.push("", "Sync", ...sync.map(syncLine));
    return lines.join("\n");
  }
  // The review of the year or quarter just ended, on the first open day after it, before anything else.
  if (brief.yearReview) lines.push("", "Your review", brief.yearReview.text);
  // The goals come first: what the owner set out to reach, every morning.
  if (brief.goals) lines.push("", "Goals", brief.goals.text);
  /** A section whose figures are withheld: its heading and the coverage line, in place of a 0. */
  const withheld = (heading: string, feed: FeedId, value: unknown) => {
    if (value === null && coverage) lines.push("", heading, coverage[feed].text);
  };
  lines.push("", "Sales");
  const s = brief.sales;
  if ("note" in s) lines.push(s.note);
  else {
    lines.push(`${s.day.date}: ${figuresText(s.day.totals)}.`);
    lines.push(`${s.lastWeek.date}, same day last week: ${figuresText(s.lastWeek.totals)}.`);
    lines.push(`Change: ${signed(s.change.sales)} sales, ${signedDollars(s.change.grossCents)} gross, ${signed(s.change.refunds)} refunds, ${signedDollars(s.change.netCents)} net.`);
    for (const [label, rows] of [
      ["By channel", s.day.byChannel],
      ["By system", s.day.bySystem],
    ] as const) {
      if (rows.length) lines.push(`${label}: ${rows.map((r) => `${r.key} ${plural(r.sales, "sale")} ${dollars(r.grossCents)}${r.refunds ? `, ${plural(r.refunds, "refund")} ${dollars(r.refundCents)}` : ""}`).join("; ")}.`);
    }
    lines.push(...s.notes);
  }
  if (brief.pace) lines.push("", "Sales pace", brief.pace.summary);
  if (brief.moneyList) lines.push("", `Money list for ${brief.moneyList.date}: about ${dollars(brief.moneyList.totalValueCents)} at stake`, brief.moneyList.text);
  withheld("Money list", "money_list", brief.moneyList);
  if (brief.moneyResults) lines.push("", "What the money list brought in", brief.moneyResults.text);
  if (brief.audiences) lines.push("", "Audiences this week", brief.audiences.text);
  withheld("Audiences this week", "audiences", brief.audiences);
  if (brief.season) lines.push("", "Season plan", brief.season.text);
  withheld("Season plan", "sales", brief.season);
  if (brief.pairings) lines.push("", "Pairings this week", brief.pairings.text);
  withheld("Pairings this week", "sales", brief.pairings);
  if (brief.siteFunnel) lines.push("", brief.siteFunnel.kind === "weekly" ? "Website funnel this week" : "Website funnel alert", brief.siteFunnel.text);
  withheld("Website funnel", "funnel", brief.siteFunnel);
  if (brief.priceCheck) lines.push("", "Price check", brief.priceCheck.text);
  withheld("Price check", "prices", brief.priceCheck);
  if (brief.openToBuy) lines.push("", brief.openToBuy.kind === "monthly" ? `Open to buy for ${brief.openToBuy.month}` : "Open to buy alert", brief.openToBuy.text);
  withheld("Open to buy", "open_to_buy", brief.openToBuy);
  if (brief.memo) lines.push("", "Memo due back", brief.memo.text);
  withheld("Memo due back", "memo", brief.memo);
  if (brief.vendors) lines.push("", "Vendors", brief.vendors.text);
  withheld("Vendors", "vendors", brief.vendors);
  if (brief.customerValue) lines.push("", `Customer value for ${brief.customerValue.month}`, brief.customerValue.text);
  withheld("Customer value", "customer_value", brief.customerValue);
  lines.push("", "Unusual");
  if (!brief.unusual.length && !sync.length) lines.push(brief.sync.known ? "Nothing unusual." : `Nothing unusual from the department rules. ${brief.sync.note}`);
  lines.push(...brief.unusual.map(findingText));
  lines.push(...sync.map(syncLine));
  if (brief.leads) lines.push("", "Leads", brief.leads.text);
  withheld("Leads", "leads", brief.leads);
  if (brief.leadScorecard) lines.push("", brief.leadScorecard.weekly ? "Lead scorecard, weekly" : "Lead scorecard", brief.leadScorecard.text);
  if (brief.customFunnel) lines.push("", "Custom deals", brief.customFunnel.text);
  withheld("Custom deals", "custom_deals", brief.customFunnel);
  if (brief.reviewDesk) lines.push("", "Reviews", brief.reviewDesk.text);
  withheld("Reviews", "reviews", brief.reviewDesk);
  if (brief.marketing) lines.push("", brief.marketing.weekly ? "Marketing return, weekly" : "Marketing return", brief.marketing.text);
  withheld("Marketing return", "marketing", brief.marketing);
  if (brief.products) lines.push("", "Online products", brief.products.text);
  withheld("Online products", "products", brief.products);
  if (brief.catalog) lines.push("", "Catalog gaps", brief.catalog.text);
  if (brief.returns) lines.push("", "Returns", brief.returns.text);
  if (brief.repairs) lines.push("", "Repairs", brief.repairs.text);
  if (brief.goldBuying) lines.push("", "Gold buying", brief.goldBuying.text);
  if (brief.giftCards) lines.push("", "Gift cards", brief.giftCards.text);
  if (brief.appointments) lines.push("", "Today's appointments", brief.appointments.text);
  withheld("Today's appointments", "appointments", brief.appointments);
  lines.push("", "Waiting on you");
  if (!brief.waiting.length) lines.push("No open recommendations.");
  lines.push(...brief.waiting.map(findingText));
  if (brief.moreWaiting) lines.push(`and ${brief.moreWaiting} more.`);
  if (brief.sync.known && brief.sync.reasoning) lines.push("", brief.sync.reasoning.detail);
  lines.push(...connectedBlock());
  return lines.join("\n");
}

// ---------------------------------------------------------------------------

/** A section as the brief carries it: present, null when withheld, left out when absent. */
function withSection<K extends string, T>(key: K, value: T | null | undefined): Partial<Record<K, T | null>> {
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, T | null>>);
}

/** Builds the brief for one store day. Pure: the same input always gives the same brief. */
export function buildDailyBrief(input: DailyBriefInput): DailyBrief {
  if (!isDay(input.date)) throw new RangeError("date must be a day written YYYY-MM-DD");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const sales = salesSection(input);
  const open = openFindings(input.recommendations, input.feedback);
  const unusual = open.filter((f) => f.rule !== undefined);
  const others = open.filter((f) => f.rule === undefined);
  const sync = syncSection(input.sync, input.generatedAt);
  // A failed, skipped or not-yet-run connector has brought nothing in; a healthy or merely stale one has.
  const synced = sync.known && (sync.healthy.length > 0 || sync.problems.some((p) => p.problem === "stale"));
  const cov = input.coverage?.feeds;
  /** A section nothing connected feeds is null, never a 0; one with coverage shown stands as it was worked out. */
  const gate = <T>(feed: FeedId, value: T | undefined): T | null | undefined => (cov && !cov[feed].shown ? null : value);
  const leadsIn = gate("leads", input.leads);
  // Today's appointments only when a booking system is connected: none connected leaves the section out altogether,
  // and without coverage, a desk no booking has ever reached is left out too.
  const appointments =
    input.appointments === undefined || (cov?.appointments ? cov.appointments.state === "not_connected" : input.appointments.status === "no_data") ? undefined : cov?.appointments && !cov.appointments.shown ? null : input.appointments;
  const leadCount = leadsIn ? Object.values(leadsIn.counts).reduce((n, c) => n + c, 0) : 0;
  // A scorecard is only handed in when the store had leads in its 56 days, so it means there is data.
  const hasData = sales.status !== "no_data" || open.length > 0 || synced || leadCount > 0 || input.leadScorecard !== undefined || input.moneyList !== undefined || input.customFunnel !== undefined || input.reviewDesk !== undefined || input.marketing !== undefined || input.products !== undefined || input.catalog !== undefined || input.moneyResults !== undefined || (input.season !== undefined && input.season !== null) || (input.openToBuy !== undefined && input.openToBuy !== null) || (input.customerValue !== undefined && input.customerValue !== null) || input.returns !== undefined || input.repairs !== undefined || input.goldBuying !== undefined || input.giftCards !== undefined || input.yearReview !== undefined || input.memo !== undefined || input.vendors !== undefined;
  const brief = {
    organizationId: input.organizationId,
    date: input.date,
    timeZone: input.timeZone,
    generatedAt: input.generatedAt,
    hasData,
    sales,
    unusual,
    sync,
    waiting: others.slice(0, BRIEF_WAITING_SHOWN),
    moreWaiting: Math.max(0, others.length - BRIEF_WAITING_SHOWN),
    // Pace is shown only beside sales figures: with no sales there is no normal to compare with.
    ...(input.pace && !("note" in sales) && input.pace.report.status !== "no_data" ? { pace: input.pace } : {}),
    ...(input.goals ? { goals: input.goals } : {}),
    // Each of its lines says itself when nothing feeds it, so it isn't withheld as a whole.
    ...(input.yearReview ? { yearReview: input.yearReview } : {}),
    ...(leadsIn !== undefined ? { leads: leadsIn } : {}),
    ...withSection("leadScorecard", gate("leads", input.leadScorecard)),
    ...withSection("moneyList", gate("money_list", input.moneyList)),
    ...withSection("customFunnel", gate("custom_deals", input.customFunnel)),
    ...withSection("reviewDesk", gate("reviews", input.reviewDesk)),
    ...withSection("marketing", gate("marketing", input.marketing)),
    ...withSection("products", gate("products", input.products)),
    // A comparison of the website with the store's stock: left out, not withheld, unless both are connected.
    ...(input.catalog && (!cov || cov.catalog.shown) ? { catalog: input.catalog } : {}),
    // Only with a result to show, and only when what the money list reads is connected and synced.
    ...(input.moneyResults && (!cov || cov.money_list.shown) ? { moneyResults: input.moneyResults } : {}),
    // Only with an open return or a hotspot to show, and only when the systems that feed returns are connected and synced.
    ...(input.returns && (!cov || cov.returns.shown) ? { returns: input.returns } : {}),
    // Only with a late job or a pickup waiting, and only when a system that sends repair tickets is connected and synced.
    ...(input.repairs && (!cov || cov.repairs.shown) ? { repairs: input.repairs } : {}),
    // Only with something to do, and only when something that feeds the gold buying desk is connected and synced.
    ...(input.goldBuying && (!cov || cov.gold_buying.shown) ? { goldBuying: input.goldBuying } : {}),
    // Only with holiday cards unredeemed past the nudge age, and only when a system that reports gift cards is connected and synced.
    ...(input.giftCards && (!cov || cov.gift_cards.shown) ? { giftCards: input.giftCards } : {}),
    ...withSection("appointments", appointments),
    ...withSection("audiences", gate("audiences", input.audiences)),
    ...withSection("season", gate("sales", input.season)),
    // Only on the days it has a section (Mondays): not a "not connected" line every morning.
    ...withSection("pairings", input.pairings === undefined ? undefined : gate("sales", input.pairings)),
    // Only on the days it has a section (Mondays, or a drop past the alert): not a "not connected" line every morning.
    ...withSection("siteFunnel", input.siteFunnel === undefined ? undefined : gate("funnel", input.siteFunnel)),
    // Only on a day with a move or a newly flagged piece: not a "not connected" line every morning.
    ...withSection("priceCheck", input.priceCheck === undefined ? undefined : gate("prices", input.priceCheck)),
    // Only on the days it has a section (the month's first open day, or a category newly overbought).
    ...withSection("openToBuy", input.openToBuy === undefined ? undefined : gate("open_to_buy", input.openToBuy)),
    ...withSection("memo", input.memo === undefined ? undefined : gate("memo", input.memo)),
    ...withSection("vendors", input.vendors === undefined ? undefined : gate("vendors", input.vendors)),
    // Only on the month's first open day.
    ...withSection("customerValue", input.customerValue === undefined ? undefined : gate("customer_value", input.customerValue)),
    ...(cov ? { coverage: cov } : {}),
  };
  return { ...brief, text: render(brief) };
}
