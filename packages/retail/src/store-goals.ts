import { durableEvent, payloadGone, type CustomDeal, type Lead, type Signal } from "@karatos/core";
import { addDays, dayBounds, isDay, isTimeZone, localDay, type Citation } from "./brief.js";
import type { FeedCoverage, FeedId, SourceGroupId } from "./coverage.js";
import { SOURCE_GROUPS, lookbackText, notConnectedText } from "./coverage.js";
import { dollars, value } from "./department.js";
import type { LeadInquiry } from "./lead-desk.js";
import type { MarketingReturn } from "./marketing-return.js";
import type { MoneyList, MoneySource } from "./money-list.js";
import type { PaceRead } from "./sales-pace.js";
import { weekStartOf } from "./sales-pace.js";
import type { SiteFunnel } from "./site-funnel.js";

/**
 * Store goals: a few plain growth goals the owner sets (STORE_GOALS), such as
 * "1 to 5 website sales a day", "10 quality custom leads a week" or "online
 * revenue big enough to hire", and every day whether the store is on pace for
 * each, and what would close the gap.
 *
 * Each goal is a metric and a target (or a range) over its own period: a
 * store day, a week (Monday to Sunday) or a calendar month on the store's
 * clock. For each goal the report shows today, this week and this month so
 * far, the pace to the end of the goal's period with its formula, the four
 * periods before this one and the streak of periods met, the status (met, on
 * pace, behind, or not connected when nothing that feeds it is), the gap in
 * units and dollars, and the existing items that feed the metric: the top
 * money list entries and the website funnel's, lead desk's and marketing
 * return's items, each by its id with its value. Nothing new is advised.
 *
 * Every figure is worked out from data the instance already keeps: completed
 * sales (channel, total and customer, which retention keeps), the lead desk's
 * leads and their inquiries, and the custom deal funnel's deals. Pure: the
 * server reads them and `buildStoreGoals` turns them into the report.
 * Read-only: nothing is sent. See docs/store-goals.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** QUALITY_LEAD_MIN_CENTS's default: a custom lead with a budget, quote or prior spend of $3,000 or more is quality. */
export const QUALITY_LEAD_MIN_CENTS = 300_000;
/** QUALITY_LEAD_MIN_CENTS's bounds: $100 to $100,000. */
export const QUALITY_LEAD_MIN_CENTS_RANGE = { min: 10_000, max: 10_000_000 } as const;
/** The longest STORE_GOALS value read, in characters. */
export const STORE_GOALS_MAX_CHARS = 1_000;
/** Complete periods shown before the current one. */
export const GOAL_TRAILING_PERIODS = 4;
/** The most periods a streak is counted back over: about a quarter of days, a year of weeks, a year of months. */
export const GOAL_STREAK_MAX: Readonly<Record<GoalPeriod, number>> = { day: 90, week: 52, month: 12 };
/** Days of sales read for the figures, the trailing periods and the streaks. */
export const GOAL_SALES_DAYS = 400;
/** Days of sales read before an order to tell whether its customer had bought before: three years, as sales pace reads. */
export const GOAL_REPEAT_HISTORY_DAYS = 1096;
/** Days the dollar value of a unit (an order, a lead, a deal) is averaged over. */
export const GOAL_VALUE_DAYS = 90;
/** Days a lead or a deal's dollar value is averaged over: a custom deal takes months to win. */
export const GOAL_DEAL_VALUE_DAYS = 365;
/** Items of each kind "what would close the gap" takes, and in all. */
export const GOAL_GAP_PER_KIND = 3;
export const GOAL_GAP_SHOWN = 8;
/** Most events read for sales. Past it the figures are marked partial. */
export const GOAL_MAX_EVENTS = 200_000;
/** The event types the goals read. */
export const GOAL_SALE_TYPES = ["sale.completed"] as const;
/** The channel a website sale has: online. A sale at the counter has store. */
export const GOAL_WEB_CHANNEL = "online";
export const GOAL_STORE_CHANNEL = "store";
/** Words in a form's item type or a booking's name that make a custom lead a high-end piece. Plain text, never patterns. */
export const HIGH_END_PIECE_WORDS = ["engagement", "bridal", "custom design"] as const;
/** The lead desk's kind that is a custom lead. */
export const CUSTOM_LEAD_KIND = "custom_design";

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Metrics

export type GoalPeriod = "day" | "week" | "month";
export type GoalUnit = "orders" | "leads" | "deals" | "cents" | "share";

export const STORE_GOAL_METRIC_IDS = [
  "web_sales_per_day",
  "web_sales_per_week",
  "web_sales_per_month",
  "store_sales_per_day",
  "store_sales_per_week",
  "store_sales_per_month",
  "revenue_per_week",
  "revenue_per_month",
  "online_revenue_per_week",
  "online_revenue_per_month",
  "custom_leads_per_week",
  "quality_custom_leads_per_week",
  "custom_deals_won_per_month",
  "average_order_value",
  "repeat_customer_share",
] as const;
export type StoreGoalMetric = (typeof STORE_GOAL_METRIC_IDS)[number];
/** The most goals STORE_GOALS holds: one for each metric. */
export const STORE_GOALS_MAX = STORE_GOAL_METRIC_IDS.length;

/** What a metric counts, over which period, fed by what. */
export interface GoalMetricInfo {
  id: StoreGoalMetric;
  label: string;
  unit: GoalUnit;
  period: GoalPeriod;
  /** A flow adds up over its period, so it can be projected to the period's end; a ratio (an average, a share) can't. */
  kind: "flow" | "ratio";
  /** The coverage feed its figures stand on, and the kinds of system of which one must be connected. */
  feed: FeedId;
  groups: readonly SourceGroupId[];
  /** Exactly what is counted, in words. */
  definition: string;
  /** How a target is written in STORE_GOALS: a count, whole dollars, or a percent. */
  written: "count" | "dollars" | "percent";
}

const SALES_DEF = (channel: string, what: string) =>
  `Completed sales (sale.completed) on the ${channel} channel, counted once each, by when they completed on the store's clock: ${what}. Refunds are counted on their own and don't take a sale away.`;

export const STORE_GOAL_METRICS: Readonly<Record<StoreGoalMetric, GoalMetricInfo>> = {
  web_sales_per_day: { id: "web_sales_per_day", label: "Website sales a day", unit: "orders", period: "day", kind: "flow", feed: "sales", groups: ["store"], written: "count", definition: SALES_DEF("online", "website orders in the store day") },
  web_sales_per_week: { id: "web_sales_per_week", label: "Website sales a week", unit: "orders", period: "week", kind: "flow", feed: "sales", groups: ["store"], written: "count", definition: SALES_DEF("online", "website orders from Monday to Sunday") },
  web_sales_per_month: { id: "web_sales_per_month", label: "Website sales a month", unit: "orders", period: "month", kind: "flow", feed: "sales", groups: ["store"], written: "count", definition: SALES_DEF("online", "website orders in the calendar month") },
  store_sales_per_day: { id: "store_sales_per_day", label: "Store sales a day", unit: "orders", period: "day", kind: "flow", feed: "sales", groups: ["store", "pos"], written: "count", definition: SALES_DEF("store", "sales at the counter in the store day") },
  store_sales_per_week: { id: "store_sales_per_week", label: "Store sales a week", unit: "orders", period: "week", kind: "flow", feed: "sales", groups: ["store", "pos"], written: "count", definition: SALES_DEF("store", "sales at the counter from Monday to Sunday") },
  store_sales_per_month: { id: "store_sales_per_month", label: "Store sales a month", unit: "orders", period: "month", kind: "flow", feed: "sales", groups: ["store", "pos"], written: "count", definition: SALES_DEF("store", "sales at the counter in the calendar month") },
  revenue_per_week: { id: "revenue_per_week", label: "Revenue a week", unit: "cents", period: "week", kind: "flow", feed: "sales", groups: ["store", "pos"], written: "dollars", definition: "The total of completed sales (sale.completed totalCents) on every channel (online, store, phone, event), Monday to Sunday, before refunds." },
  revenue_per_month: { id: "revenue_per_month", label: "Revenue a month", unit: "cents", period: "month", kind: "flow", feed: "sales", groups: ["store", "pos"], written: "dollars", definition: "The total of completed sales (sale.completed totalCents) on every channel (online, store, phone, event), in the calendar month, before refunds." },
  online_revenue_per_week: { id: "online_revenue_per_week", label: "Online revenue a week", unit: "cents", period: "week", kind: "flow", feed: "sales", groups: ["store"], written: "dollars", definition: "The total of completed sales on the online channel, Monday to Sunday, before refunds." },
  online_revenue_per_month: { id: "online_revenue_per_month", label: "Online revenue a month", unit: "cents", period: "month", kind: "flow", feed: "sales", groups: ["store"], written: "dollars", definition: "The total of completed sales on the online channel, in the calendar month, before refunds." },
  custom_leads_per_week: {
    id: "custom_leads_per_week",
    label: "Custom leads a week",
    unit: "leads",
    period: "week",
    kind: "flow",
    feed: "leads",
    groups: ["forms", "phone", "booking", "messages"],
    written: "count",
    definition: "The lead desk's leads of kind custom_design, by when each was first seen, Monday to Sunday.",
  },
  quality_custom_leads_per_week: {
    id: "quality_custom_leads_per_week",
    label: "Quality custom leads a week",
    unit: "leads",
    period: "week",
    kind: "flow",
    feed: "leads",
    groups: ["forms", "phone", "booking", "messages"],
    written: "count",
    definition:
      "Custom leads (kind custom_design) first seen Monday to Sunday that meet a quality rule: a stated budget on the form, or a linked quote or custom order, at or above QUALITY_LEAD_MIN_CENTS; a known customer whose spend before the lead is at or above it; or a high-end piece (engagement, bridal or custom design) in the form's item type or the booking's name.",
  },
  custom_deals_won_per_month: {
    id: "custom_deals_won_per_month",
    label: "Custom deals won a month",
    unit: "deals",
    period: "month",
    kind: "flow",
    feed: "custom_deals",
    groups: ["forms", "phone", "booking", "messages", "custom_records"],
    written: "count",
    definition: "The custom deal funnel's deals whose deposit came in (won) in the calendar month, by the deposit's day; each worth its won value.",
  },
  average_order_value: {
    id: "average_order_value",
    label: "Average order value",
    unit: "cents",
    period: "month",
    kind: "ratio",
    feed: "sales",
    groups: ["store", "pos"],
    written: "dollars",
    definition: "The total of completed sales on every channel over their count, in the calendar month.",
  },
  repeat_customer_share: {
    id: "repeat_customer_share",
    label: "Repeat-customer share",
    unit: "share",
    period: "month",
    kind: "ratio",
    feed: "sales",
    groups: ["store", "pos"],
    written: "percent",
    definition:
      "Of the completed sales in the calendar month that name a customer, the share whose customer (matched across systems) had a completed sale before it, in the three years read. Guest sales are left out of both sides.",
  },
};

/** One goal as set: a metric and a target, or a range. Targets are in the metric's unit: cents, a share from 0 to 1, or a count. */
export interface StoreGoal {
  metric: StoreGoalMetric;
  low: number;
  /** The top of a range ("1..5"); null for a single target. */
  high: number | null;
  /** As written in STORE_GOALS. */
  written: string;
}

const COUNT_MAX = 100_000;
const DOLLARS_MAX = 100_000_000;

/** A target as written: digits with at most two decimals. Read as plain characters. */
function targetNumber(text: string): number | null {
  const t = text.trim();
  if (!t.length || t.length > 15) return null;
  let point = -1;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === ".") {
      if (point !== -1 || i === 0 || i === t.length - 1) return null;
      point = i;
    } else if (c < "0" || c > "9") return null;
  }
  if (point !== -1 && t.length - point - 1 > 2) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** A number written for a metric, in its unit: counts as written, dollars to cents, percent to a share. */
function inUnit(metric: GoalMetricInfo, n: number, written: string): number {
  if (metric.written === "dollars") {
    if (n > DOLLARS_MAX) throw new RangeError(`${metric.id}: ${written} is more than $${DOLLARS_MAX.toLocaleString("en-US")}`);
    return Math.round(n * 100);
  }
  if (metric.written === "percent") {
    if (n > 100) throw new RangeError(`${metric.id}: ${written} is a percent and can't be more than 100`);
    return Math.round(n * 100) / 10_000;
  }
  if (n > COUNT_MAX) throw new RangeError(`${metric.id}: ${written} is more than ${COUNT_MAX}`);
  return n;
}

/**
 * STORE_GOALS read into goals. The syntax: goals separated by semicolons, each `metric=target` or `metric=low..high`,
 * such as `web_sales_per_day=1..5; quality_custom_leads_per_week=10; online_revenue_per_month=25000`. Counts are
 * written as numbers, money in whole dollars (cents allowed), shares in percent. Empty is no goals. Anything else
 * (an unknown metric, a target that isn't a number above 0, a range whose top isn't above its bottom, a metric twice,
 * more than STORE_GOALS_MAX goals) throws a RangeError that names it.
 */
export function parseStoreGoals(text: string | undefined): StoreGoal[] {
  const raw = (text ?? "").trim();
  if (raw === "") return [];
  if (raw.length > STORE_GOALS_MAX_CHARS) throw new RangeError(`STORE_GOALS is longer than ${STORE_GOALS_MAX_CHARS} characters`);
  const goals: StoreGoal[] = [];
  for (const part of raw.split(";")) {
    const entry = part.trim();
    if (entry === "") continue;
    const eq = entry.indexOf("=");
    if (eq < 1) throw new RangeError(`STORE_GOALS: "${entry.slice(0, 60)}" isn't metric=target`);
    const name = entry.slice(0, eq).trim().toLowerCase();
    const target = entry.slice(eq + 1).trim();
    if (!(STORE_GOAL_METRIC_IDS as readonly string[]).includes(name)) throw new RangeError(`STORE_GOALS: "${name.slice(0, 60)}" isn't a goal metric; the metrics are ${STORE_GOAL_METRIC_IDS.join(", ")}`);
    const metric = STORE_GOAL_METRICS[name as StoreGoalMetric];
    if (goals.some((g) => g.metric === metric.id)) throw new RangeError(`STORE_GOALS: ${metric.id} is set twice`);
    const dots = target.indexOf("..");
    const lowText = dots === -1 ? target : target.slice(0, dots);
    const highText = dots === -1 ? null : target.slice(dots + 2);
    const low = targetNumber(lowText);
    const high = highText === null ? null : targetNumber(highText);
    if (low === null || (highText !== null && high === null)) throw new RangeError(`STORE_GOALS: ${metric.id}'s target "${target.slice(0, 40)}" isn't a number or a range such as 1..5`);
    if (!(low > 0)) throw new RangeError(`STORE_GOALS: ${metric.id}'s target must be more than 0`);
    if (high !== null && !(high > low)) throw new RangeError(`STORE_GOALS: ${metric.id}'s range must end above where it starts`);
    goals.push({ metric: metric.id, low: inUnit(metric, low, lowText.trim()), high: high === null ? null : inUnit(metric, high, highText!.trim()), written: `${metric.id}=${target}` });
    if (goals.length > STORE_GOALS_MAX) throw new RangeError(`STORE_GOALS holds at most ${STORE_GOALS_MAX} goals`);
  }
  return goals;
}

// ---------------------------------------------------------------------------
// Quality custom leads

export interface QualityLead {
  leadId: string;
  firstSeenAt: string;
  source: string;
  status: Lead["status"];
  quality: boolean;
  /** Each rule the lead met, in words; empty when it met none. */
  reasons: string[];
  /** Each rule checked and why it didn't count, in words; empty for a quality lead. */
  notMet: string[];
  /** The highest stated budget, quote or order value found for it, in cents; null with none. */
  valueCents: number | null;
}

const cents = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);

/** The lead desk's inquiry signals that went into a lead: those whose events it was worked out from. */
export function inquiriesOf(lead: Lead, inquiries: readonly Signal[]): LeadInquiry[] {
  const ids = new Set(lead.eventIds);
  return inquiries.filter((s) => s.kind === "lead.inquiry" && s.derivedFromEventIds.some((id) => ids.has(id))).map((s) => value<LeadInquiry>(s));
}

/** The first high-end piece word (HIGH_END_PIECE_WORDS) a text has, as plain lowercase text. */
function highEndWord(text: string | undefined): string | null {
  if (text === undefined) return null;
  // A form's coded answer ("engagement_ring", "custom-design") reads like its words.
  const lower = text.toLowerCase().replaceAll("_", " ").replaceAll("-", " ");
  return HIGH_END_PIECE_WORDS.find((w) => lower.includes(w)) ?? null;
}

/**
 * Whether a custom lead is quality, and why. A lead is quality when it is of kind custom_design and meets any of:
 * a budget its form stated, or a quote or custom order linked to it (by the custom deal funnel), at or above
 * `minCents`; a known customer (named by a record other than email) whose spend before the lead is at or above
 * `minCents`; or a high-end piece (HIGH_END_PIECE_WORDS) in its form's item type or booking's name, or a bridal
 * booking. A lead of another kind is never quality.
 */
export function qualityOfLead(lead: Lead, inquiries: readonly LeadInquiry[], deals: readonly CustomDeal[], minCents: number): QualityLead {
  const reasons: string[] = [];
  const notMet: string[] = [];
  const base = { leadId: lead.id, firstSeenAt: lead.firstSeenAt, source: lead.source, status: lead.status };
  if (lead.kind !== CUSTOM_LEAD_KIND) return { ...base, quality: false, reasons, notMet: [`it is a ${lead.kind.replaceAll("_", " ")} lead, not a custom one`], valueCents: null };
  const min = dollars(minCents);
  let best: number | null = null;
  const budget = Math.max(0, ...inquiries.map((i) => cents(i.budgetCents) ?? 0));
  if (budget > 0) best = budget;
  if (budget >= minCents) reasons.push(`its form stated a budget of ${dollars(budget)}, at or above ${min}`);
  else notMet.push(budget > 0 ? `its form's budget, ${dollars(budget)}, is under ${min}` : "no budget was stated on a form");
  const linked = deals.filter((d) => d.leadId === lead.id);
  let quoted = 0;
  let quotedWhat = "";
  for (const d of linked) {
    for (const q of d.quotes) {
      const c = cents(q.amountCents) ?? 0;
      if (c > quoted) {
        quoted = c;
        quotedWhat = `quote ${q.quoteId}`;
      }
    }
    for (const [c, what] of [
      [cents(d.orderCents) ?? 0, `custom order ${d.orderId ?? d.id}`],
      [cents(d.wonCents) ?? 0, `won deal ${d.id}`],
    ] as const) {
      if (c > quoted) {
        quoted = c;
        quotedWhat = what;
      }
    }
  }
  if (quoted > 0 && (best === null || quoted > best)) best = quoted;
  if (quoted >= minCents) reasons.push(`its ${quotedWhat} is ${dollars(quoted)}, at or above ${min}`);
  else notMet.push(quoted > 0 ? `its ${quotedWhat}, ${dollars(quoted)}, is under ${min}` : "no quote or custom order is linked to it");
  if (lead.knownCustomer && lead.priorSpendCents >= minCents) reasons.push(`a known customer who had spent ${dollars(lead.priorSpendCents)} before, at or above ${min}`);
  else notMet.push(lead.knownCustomer ? `the customer had spent ${dollars(lead.priorSpendCents)} before, under ${min}` : "nothing but a message says who the customer is, so their past spend isn't counted");
  let piece: string | null = null;
  for (const i of inquiries) {
    const word = highEndWord(i.itemType) ?? highEndWord(i.title);
    if (word) {
      piece = `the ${i.itemType !== undefined && highEndWord(i.itemType) ? `item type "${i.itemType}"` : `booking "${i.title}"`} is ${word === "custom design" ? "a custom design" : `${word === "engagement" ? "an" : "a"} ${word} piece`}`;
      break;
    }
    if (i.appointmentKind === "bridal") {
      piece = `the ${i.system} booking was a bridal appointment`;
      break;
    }
  }
  if (piece) reasons.push(`a high-end piece: ${piece}`);
  else notMet.push("no engagement, bridal or custom design piece is named in its form or booking");
  const quality = reasons.length > 0;
  return { ...base, quality, reasons, notMet: quality ? [] : notMet, valueCents: best };
}

// ---------------------------------------------------------------------------
// Input and output

export interface StoreGoalsSettings {
  /** QUALITY_LEAD_MIN_CENTS. */
  qualityLeadMinCents: number;
}

export const DEFAULT_STORE_GOALS_SETTINGS: StoreGoalsSettings = { qualityLeadMinCents: QUALITY_LEAD_MIN_CENTS };

export function storeGoalsSettings(settings: Partial<StoreGoalsSettings> = {}): StoreGoalsSettings {
  const s = { ...DEFAULT_STORE_GOALS_SETTINGS, ...settings };
  if (!Number.isSafeInteger(s.qualityLeadMinCents) || s.qualityLeadMinCents < QUALITY_LEAD_MIN_CENTS_RANGE.min || s.qualityLeadMinCents > QUALITY_LEAD_MIN_CENTS_RANGE.max) {
    throw new RangeError(`QUALITY_LEAD_MIN_CENTS must be whole cents from ${QUALITY_LEAD_MIN_CENTS_RANGE.min} to ${QUALITY_LEAD_MIN_CENTS_RANGE.max}`);
  }
  return s;
}

/** The items "what would close the gap" picks from: each absent when the instance has none or it couldn't be read. */
export interface GoalGapSources {
  moneyList?: MoneyList | null;
  siteFunnel?: SiteFunnel | null;
  marketing?: MarketingReturn | null;
}

export interface StoreGoalsInput {
  organizationId: string;
  timeZone: string;
  /** The instant the goals are judged at: now, or the end of the day a brief covers. */
  now: string;
  /** When the report is worked out. Absent: now. */
  generatedAt?: string;
  goals: readonly StoreGoal[];
  settings?: Partial<StoreGoalsSettings>;
  /** Completed sales from the start of the history read to now. */
  sales: PaceRead;
  /** When the sales read start: a streak isn't counted past it. */
  salesFrom: string;
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  /** The lead desk's leads, saved ones included. Null without a lead desk. */
  leads: readonly Lead[] | null;
  /** The lead desk's lead.inquiry signals, for the budgets, item types and booking names behind each lead. */
  inquiries: readonly Signal[];
  /** The custom deal funnel's deals. Null without a funnel. */
  deals: readonly CustomDeal[] | null;
  /** Each feed's coverage: a goal whose feed isn't shown, or none of whose kinds of system is connected, is not connected. */
  coverage?: Partial<Record<FeedId, FeedCoverage>>;
  /** What "what would close the gap" picks from. Absent: it isn't worked out (the brief). */
  gap?: GoalGapSources;
}

export type GoalStatus = "met" | "on_pace" | "behind" | "not_connected";

export interface GoalPeriodFigure {
  label: string;
  from: string;
  to: string;
  /** In the metric's unit; null when not connected, or for a ratio with nothing to divide by. */
  value: number | null;
}

export interface GoalTrailingPeriod extends GoalPeriodFigure {
  met: boolean | null;
}

export interface GoalGapItem {
  kind: "money_list" | "site_funnel" | "lead_desk" | "marketing_return";
  /** The item's own id in its report: a money list entry (ml_…), a funnel fix (ff_…), a lead (lead_…), a marketing channel. */
  id: string;
  /** For a money list entry, the opportunities on it that feed the metric (mop_…). */
  opportunityIds?: string[];
  title: string;
  /** What it is worth, in cents, as its own report values it; null when it isn't valued there. */
  valueCents: number | null;
  valueLabel: string;
  /** Where it is read in full. */
  route: string;
}

export interface StoreGoalView {
  metric: StoreGoalMetric;
  label: string;
  definition: string;
  unit: GoalUnit;
  period: GoalPeriod;
  target: { low: number; high: number | null; written: string; text: string };
  status: GoalStatus;
  /** True when the period so far is already above the top of the range. */
  aboveRange: boolean;
  today: GoalPeriodFigure;
  thisWeek: GoalPeriodFigure;
  thisMonth: GoalPeriodFigure;
  /** The goal's own period so far. */
  current: GoalPeriodFigure & { elapsedShare: number };
  pace: { projected: number | null; formula: string };
  trailing: GoalTrailingPeriod[];
  streak: { periods: number; atLeast: boolean; text: string };
  gap: { units: number | null; stillNeeded: number | null; cents: number | null; formula: string };
  closeTheGap: GoalGapItem[] | null;
  /** For a custom lead goal: this week's custom leads, each with whether it is quality and why. */
  leads?: QualityLead[];
  /** Set when not connected: the coverage words in place of figures. */
  notConnected?: string;
  citation: Citation;
  text: string;
}

export interface StoreGoalsReport {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  /** The instant judged at and its store day. */
  asOf: string;
  today: string;
  status: "ok" | "no_goals";
  settings: StoreGoalsSettings;
  goals: StoreGoalView[];
  partial: boolean;
  notes: string[];
  text: string;
}

// ---------------------------------------------------------------------------
// Reading the data

interface Sale {
  id: string;
  system: string;
  at: number;
  channel: string;
  cents: number;
  customer: string | null;
}

function readSale(event: Parameters<typeof durableEvent>[0]): Sale | null {
  const e = durableEvent(event);
  if (payloadGone(e) || e.type !== "sale.completed") return null;
  const p = e.payload;
  const total = typeof p.totalCents === "number" && Number.isSafeInteger(p.totalCents) && p.totalCents >= 0 ? p.totalCents : null;
  const at = Date.parse(e.occurredAt);
  if (total === null || Number.isNaN(at)) return null;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return { id: e.id, system: e.source, at, channel: str(p.channel) ?? "unknown", cents: total, customer: str(p.customerId) };
}

// ---------------------------------------------------------------------------
// Periods

interface Span {
  from: number;
  to: number;
  label: string;
}

function monthStart(day: string): string {
  return `${day.slice(0, 7)}-01`;
}

function addMonths(day: string, months: number): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7)) - 1 + months;
  const d = new Date(Date.UTC(y, m, 1));
  return d.toISOString().slice(0, 10);
}

/** The period of a kind that holds `day`, `back` periods before it (0 is the one holding it). */
function periodSpan(kind: GoalPeriod, day: string, back: number, tz: string): Span {
  let first: string;
  let next: string;
  let label: string;
  if (kind === "day") {
    first = addDays(day, -back);
    next = addDays(first, 1);
    label = first;
  } else if (kind === "week") {
    first = addDays(weekStartOf(day), -7 * back);
    next = addDays(first, 7);
    label = `week of ${first}`;
  } else {
    first = addMonths(monthStart(day), -back);
    next = addMonths(first, 1);
    label = first.slice(0, 7);
  }
  return { from: Date.parse(dayBounds(first, tz).from), to: Date.parse(dayBounds(next, tz).from), label };
}

const iso = (ms: number) => new Date(ms).toISOString();
const round1 = (n: number) => Math.round(n * 10) / 10;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (share: number) => `${round1(share * 100)}%`;

/** A figure in its unit, in words. */
export function goalValueText(unit: GoalUnit, n: number | null): string {
  if (n === null) return "unknown";
  if (unit === "cents") return dollars(Math.round(n));
  if (unit === "share") return pct(n);
  const one = unit === "orders" ? "order" : unit === "leads" ? "lead" : "deal";
  const shown = Number.isInteger(n) ? n : round1(n);
  return `${shown} ${shown === 1 ? one : `${one}s`}`;
}

function targetText(g: StoreGoal, unit: GoalUnit): string {
  if (g.high === null) return `${goalValueText(unit, g.low)}`;
  if (unit === "cents") return `${dollars(g.low)} to ${dollars(g.high)}`;
  if (unit === "share") return `${pct(g.low)} to ${pct(g.high)}`;
  return `${g.low} to ${goalValueText(unit, g.high)}`;
}

const PERIOD_WORD: Readonly<Record<GoalPeriod, string>> = { day: "day", week: "week", month: "month" };
const PERIOD_END: Readonly<Record<GoalPeriod, string>> = { day: "the end of the day", week: "Sunday night", month: "the end of the month" };

// ---------------------------------------------------------------------------
// Measuring

interface Measured {
  value: number | null;
  /** For a ratio: what it is the share or average of (orders, or named orders), for the gap's dollars. */
  base: number;
  eventIds: string[];
  systems: string[];
}

interface Context {
  sales: Sale[];
  /** When each customer first bought, from every sale read. */
  firstPurchase: Map<string, number>;
  customerOf: (ref: string) => string;
  leads: readonly Lead[];
  inquiries: readonly Signal[];
  deals: readonly CustomDeal[];
  minCents: number;
  qualityCache: Map<string, QualityLead>;
}

function quality(ctx: Context, lead: Lead): QualityLead {
  let q = ctx.qualityCache.get(lead.id);
  if (!q) {
    q = qualityOfLead(lead, inquiriesOf(lead, ctx.inquiries), ctx.deals, ctx.minCents);
    ctx.qualityCache.set(lead.id, q);
  }
  return q;
}

const inSpan = (at: number, s: { from: number; to: number }) => at >= s.from && at < s.to;

function salesIn(ctx: Context, s: { from: number; to: number }, channel: string | null): Sale[] {
  return ctx.sales.filter((x) => inSpan(x.at, s) && (channel === null || x.channel === channel));
}

function cite(list: readonly { id: string; system: string }[]): { eventIds: string[]; systems: string[] } {
  return { eventIds: list.slice(0, 50).map((x) => x.id), systems: [...new Set(list.map((x) => x.system))].sort() };
}

function customLeadsIn(ctx: Context, s: { from: number; to: number }): Lead[] {
  return ctx.leads.filter((l) => l.kind === CUSTOM_LEAD_KIND && inSpan(Date.parse(l.firstSeenAt), s)).sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.id.localeCompare(b.id));
}

function measure(metric: StoreGoalMetric, ctx: Context, s: { from: number; to: number }): Measured {
  const fromSales = (list: Sale[], v: number | null, base = list.length): Measured => ({ value: v, base, ...cite(list) });
  switch (metric) {
    case "web_sales_per_day":
    case "web_sales_per_week":
    case "web_sales_per_month": {
      const list = salesIn(ctx, s, GOAL_WEB_CHANNEL);
      return fromSales(list, list.length);
    }
    case "store_sales_per_day":
    case "store_sales_per_week":
    case "store_sales_per_month": {
      const list = salesIn(ctx, s, GOAL_STORE_CHANNEL);
      return fromSales(list, list.length);
    }
    case "revenue_per_week":
    case "revenue_per_month": {
      const list = salesIn(ctx, s, null);
      return fromSales(list, list.reduce((n, x) => n + x.cents, 0));
    }
    case "online_revenue_per_week":
    case "online_revenue_per_month": {
      const list = salesIn(ctx, s, GOAL_WEB_CHANNEL);
      return fromSales(list, list.reduce((n, x) => n + x.cents, 0));
    }
    case "average_order_value": {
      const list = salesIn(ctx, s, null);
      return fromSales(list, list.length ? Math.round(list.reduce((n, x) => n + x.cents, 0) / list.length) : null);
    }
    case "repeat_customer_share": {
      const named = salesIn(ctx, s, null).filter((x) => x.customer !== null);
      const repeat = named.filter((x) => (ctx.firstPurchase.get(ctx.customerOf(x.customer!)) ?? x.at) < x.at);
      return fromSales(named, named.length ? round4(repeat.length / named.length) : null, named.length);
    }
    case "custom_leads_per_week":
    case "quality_custom_leads_per_week": {
      const leads = customLeadsIn(ctx, s).filter((l) => metric === "custom_leads_per_week" || quality(ctx, l).quality);
      return { value: leads.length, base: leads.length, eventIds: [...new Set(leads.flatMap((l) => l.eventIds))].slice(0, 50), systems: [...new Set(leads.map((l) => l.source))].sort() };
    }
    case "custom_deals_won_per_month": {
      const won = ctx.deals.filter((d) => d.depositAt !== null && inSpan(Date.parse(d.depositAt), s));
      return { value: won.length, base: won.length, eventIds: [...new Set(won.flatMap((d) => d.eventIds))].slice(0, 50), systems: [...new Set(won.map((d) => d.source))].sort() };
    }
  }
}

/** What one unit of a count goal is worth, in cents, with how it was worked out; null when the store's data can't say. */
function unitValue(metric: GoalMetricInfo, ctx: Context, nowMs: number): { cents: number; formula: string } | null {
  const since = { from: nowMs - GOAL_VALUE_DAYS * DAY_MS, to: nowMs };
  const sinceDeal = { from: nowMs - GOAL_DEAL_VALUE_DAYS * DAY_MS, to: nowMs };
  const average = (list: Sale[], what: string) => {
    if (!list.length) return null;
    const total = list.reduce((n, x) => n + x.cents, 0);
    return { cents: Math.round(total / list.length), formula: `the average ${what} over the last ${GOAL_VALUE_DAYS} days, ${dollars(total)} over ${plural(list.length, "order")} = ${dollars(Math.round(total / list.length))}` };
  };
  if (metric.unit === "orders") return metric.id.startsWith("web_") ? average(salesIn(ctx, since, GOAL_WEB_CHANNEL), "website order") : average(salesIn(ctx, since, GOAL_STORE_CHANNEL), "store sale");
  if (metric.unit === "deals") {
    const won = ctx.deals.filter((d) => d.depositAt !== null && inSpan(Date.parse(d.depositAt), sinceDeal) && (d.wonCents ?? 0) > 0);
    if (!won.length) return null;
    const total = won.reduce((n, d) => n + d.wonCents!, 0);
    return { cents: Math.round(total / won.length), formula: `the average won custom deal over the last ${GOAL_DEAL_VALUE_DAYS} days, ${dollars(total)} over ${plural(won.length, "deal")} = ${dollars(Math.round(total / won.length))}` };
  }
  if (metric.unit === "leads") {
    const leads = customLeadsIn(ctx, sinceDeal).filter((l) => metric.id === "custom_leads_per_week" || quality(ctx, l).quality);
    if (!leads.length) return null;
    const ids = new Set(leads.map((l) => l.id));
    const won = ctx.deals.filter((d) => d.leadId !== null && ids.has(d.leadId) && (d.wonCents ?? 0) > 0);
    // No won deal from those leads: nothing to value one by, so no dollars rather than $0.
    if (!won.length) return null;
    const total = won.reduce((n, d) => n + d.wonCents!, 0);
    const what = metric.id === "custom_leads_per_week" ? "custom lead" : "quality custom lead";
    return {
      cents: Math.round(total / leads.length),
      formula: `what a ${what} brought in over the last ${GOAL_DEAL_VALUE_DAYS} days: ${dollars(total)} won from ${plural(won.length, "deal")} over ${plural(leads.length, what)} = ${dollars(Math.round(total / leads.length))} a lead`,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// What would close the gap

/** The money list sources that feed each metric: the existing entries whose next step would add to it. */
export const GOAL_MONEY_SOURCES: Readonly<Record<StoreGoalMetric, readonly MoneySource[] | "all">> = (() => {
  const web: readonly MoneySource[] = ["abandoned_checkout", "unpaid_order", "product_push", "product_restock", "catalog_unlisted", "catalog_sold_out_online", "back_in_stock", "price_fix"];
  const store: readonly MoneySource[] = ["lapsed_customer", "repair_ready", "custom_order_ready", "occasion", "purchase_anniversary", "consult_rebook", "consult_follow_up", "audience_campaign", "season_prep", "pairing", "gift_card_nudge", "return_save", "review_ask"];
  const leads: readonly MoneySource[] = ["lead_reply", "lead_follow_up", "custom_lead_no_quote"];
  const deals: readonly MoneySource[] = ["quote_follow_up", "quote_expiring", "deposit_due", "custom_lead_no_quote", "consult_follow_up"];
  const repeat: readonly MoneySource[] = ["lapsed_customer", "occasion", "purchase_anniversary", "audience_campaign", "pairing", "back_in_stock", "gift_card_nudge"];
  const order: readonly MoneySource[] = ["pairing", "product_push", "price_fix", "season_prep"];
  return {
    web_sales_per_day: web,
    web_sales_per_week: web,
    web_sales_per_month: web,
    store_sales_per_day: store,
    store_sales_per_week: store,
    store_sales_per_month: store,
    revenue_per_week: "all",
    revenue_per_month: "all",
    online_revenue_per_week: web,
    online_revenue_per_month: web,
    custom_leads_per_week: leads,
    quality_custom_leads_per_week: ["custom_lead_no_quote", "lead_reply", "lead_follow_up"],
    custom_deals_won_per_month: deals,
    average_order_value: order,
    repeat_customer_share: repeat,
  };
})();

/** Metrics the website funnel's fixes feed: more website orders. */
const FUNNEL_FEEDS: ReadonlySet<StoreGoalMetric> = new Set(["web_sales_per_day", "web_sales_per_week", "web_sales_per_month", "online_revenue_per_week", "online_revenue_per_month", "revenue_per_week", "revenue_per_month"]);
/** Metrics marketing return's channels feed: online orders and revenue. */
const MARKETING_SALE_FEEDS = FUNNEL_FEEDS;
/** Metrics marketing return's lead sources and the lead desk's leads feed. */
const LEAD_FEEDS: ReadonlySet<StoreGoalMetric> = new Set(["custom_leads_per_week", "quality_custom_leads_per_week", "custom_deals_won_per_month"]);

const byValue = (a: GoalGapItem, b: GoalGapItem) => (b.valueCents ?? -1) - (a.valueCents ?? -1) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id);

/**
 * The existing items that feed a metric, best first: the money list's entries from the sources that feed it
 * (GOAL_MONEY_SOURCES), the website funnel's fixes, the lead desk's custom leads still open, and marketing return's
 * channels and lead sources, GOAL_GAP_PER_KIND of each, GOAL_GAP_SHOWN in all. A selection, never new advice.
 */
export function goalGapItems(metric: StoreGoalMetric, sources: GoalGapSources, ctx: Pick<Context, "leads" | "deals"> & { quality: (lead: Lead) => QualityLead }, nowMs: number): GoalGapItem[] {
  const out: GoalGapItem[] = [];
  const list = sources.moneyList;
  const wanted = GOAL_MONEY_SOURCES[metric];
  const leadValue = new Map<string, number>();
  if (list && list.status === "ok") {
    const picked: GoalGapItem[] = [];
    for (const item of list.items) {
      const ops = item.opportunities.filter((o) => (wanted === "all" ? o.source !== "funnel_fix" : wanted.includes(o.source)));
      for (const o of ops) if (o.record.kind === "lead") leadValue.set(o.record.id, (leadValue.get(o.record.id) ?? 0) + o.valueCents);
      if (!ops.length) continue;
      const sourcesOn = [...new Set(ops.map((o) => o.source))];
      picked.push({
        kind: "money_list",
        id: item.id,
        opportunityIds: ops.map((o) => o.id),
        title: `Money list #${item.rank}: ${sourcesOn.map((s) => s.replaceAll("_", " ")).join(", ")}`,
        valueCents: ops.reduce((n, o) => n + o.valueCents, 0),
        valueLabel: "expected value on the money list",
        route: "/v1/money-list",
      });
    }
    out.push(...picked.sort(byValue).slice(0, GOAL_GAP_PER_KIND));
  }
  if (FUNNEL_FEEDS.has(metric) && sources.siteFunnel && sources.siteFunnel.status === "ok") {
    const fixes = sources.siteFunnel.fixes.map((f): GoalGapItem => ({ kind: "site_funnel", id: f.id, title: f.title, valueCents: f.valueCents, valueLabel: "what the fix is worth over the funnel's period", route: "/v1/funnel" }));
    out.push(...fixes.sort(byValue).slice(0, GOAL_GAP_PER_KIND));
  }
  if (LEAD_FEEDS.has(metric)) {
    const quoted = new Set(ctx.deals.filter((d) => d.leadId !== null && d.quotes.length > 0).map((d) => d.leadId!));
    const open = ctx.leads.filter((l) => l.kind === CUSTOM_LEAD_KIND && (l.status === "waiting" || l.status === "replied" || l.status === "gone_quiet") && !quoted.has(l.id) && Date.parse(l.firstSeenAt) >= nowMs - 60 * DAY_MS);
    const items = open.map((l): GoalGapItem => {
      const q = ctx.quality(l);
      const v = leadValue.get(l.id);
      return {
        kind: "lead_desk",
        id: l.id,
        title: `Open custom lead from ${l.source}, first seen ${l.firstSeenAt.slice(0, 10)}, ${l.status.replaceAll("_", " ")}${l.pastDue ? " and past due" : ""}, no quote yet${q.quality ? " (quality)" : ""}`,
        valueCents: v ?? null,
        valueLabel: v === undefined ? "not on the money list, so not valued" : "its expected value on the money list",
        route: `/v1/leads/${l.id}`,
      };
    });
    out.push(...items.sort((a, b) => byValue(a, b)).slice(0, GOAL_GAP_PER_KIND));
  }
  const m = sources.marketing;
  if (m && m.status !== "no_data") {
    const now28 = m.last28.current;
    const picked: GoalGapItem[] = [];
    if (MARKETING_SALE_FEEDS.has(metric)) {
      const best = m.callouts.best;
      if (best) {
        const ch = now28.channels.find((c) => c.channel === best.channel);
        picked.push({ kind: "marketing_return", id: `best:${best.channel}`, title: `Best return: ${best.label}, ${best.orders} orders on ${dollars(best.spendCents)} of spend`, valueCents: ch?.store.revenueCents ?? null, valueLabel: "online revenue the store traced to it over the last 28 days", route: "/v1/marketing" });
      }
      for (const s of m.callouts.spendWithoutSales) {
        picked.push({ kind: "marketing_return", id: `spend_without_sales:${s.channel}${s.campaign ? `:${s.campaign}` : ""}`, title: `Spend with no sales: ${s.label}${s.campaign ? ` campaign "${s.campaign}"` : ""}`, valueCents: s.spendCents, valueLabel: "spend over the last 28 days with no order traced to it", route: "/v1/marketing" });
      }
    }
    if (LEAD_FEEDS.has(metric) && now28.leadSources) {
      for (const s of now28.leadSources.filter((x) => x.leads > 0)) {
        picked.push({ kind: "marketing_return", id: `lead_source:${s.source}`, title: `Lead source ${s.source}: ${plural(s.leads, "lead")}, ${s.won} won`, valueCents: s.wonCents, valueLabel: "won from its leads over the last 28 days", route: "/v1/marketing" });
      }
    }
    out.push(...picked.sort(byValue).slice(0, GOAL_GAP_PER_KIND));
  }
  return out.sort(byValue).slice(0, GOAL_GAP_SHOWN);
}

// ---------------------------------------------------------------------------
// Building

function coverageOf(metric: GoalMetricInfo, coverage: StoreGoalsInput["coverage"]): string | null {
  const c = coverage?.[metric.feed];
  if (!c) return null;
  if (!c.shown) return c.text;
  // Records from a system no source group names (sent with POST /v1/events, say) could be any kind: they count.
  const unnamed = c.connected.some((s) => !Object.values(SOURCE_GROUPS).some((group) => (group.integrations as readonly string[]).includes(s.id)));
  if (unnamed) return null;
  const missing = metric.groups.filter((g) => c.notConnected.some((n) => n.group === g));
  if (missing.length === metric.groups.length) {
    // A system of the goal's kinds that sent records once and none within the lookback is named; else the rule is said.
    const silent = (c.silent ?? []).filter((s) => metric.groups.some((g) => (SOURCE_GROUPS[g].integrations as readonly string[]).includes(s.id)));
    return `${metric.label}: ${notConnectedText(missing.map((g) => ({ group: g, label: SOURCE_GROUPS[g].label, integrations: [...SOURCE_GROUPS[g].integrations] })))}. No figure is shown, not 0: nothing that would count it is connected. ${lookbackText({ silent, lookbackDays: c.lookbackDays })}`;
  }
  return null;
}

function judge(g: StoreGoal, metric: GoalMetricInfo, v: number | null): boolean | null {
  if (v === null) return metric.kind === "ratio" ? false : null;
  return v >= g.low;
}

function goalView(g: StoreGoal, ctx: Context, input: StoreGoalsInput, nowMs: number, today: string, salesFromMs: number): StoreGoalView {
  const metric = STORE_GOAL_METRICS[g.metric];
  const tz = input.timeZone;
  const fig = (kind: GoalPeriod, label: string): GoalPeriodFigure & { m: Measured; span: Span } => {
    const span = periodSpan(kind, today, 0, tz);
    const to = Math.min(nowMs, span.to);
    const m = measure(g.metric, ctx, { from: span.from, to });
    return { label, from: iso(span.from), to: iso(to), value: m.value, m, span };
  };
  const strip = ({ label, from, to, value: v }: GoalPeriodFigure): GoalPeriodFigure => ({ label, from, to, value: v });
  const day = fig("day", "today");
  const week = fig("week", "this week");
  const month = fig("month", "this month");
  const own = metric.period === "day" ? day : metric.period === "week" ? week : month;
  const elapsed = Math.min(1, Math.max(0, (nowMs - own.span.from) / (own.span.to - own.span.from)));
  const target = { low: g.low, high: g.high, written: g.written, text: targetText(g, metric.unit) };
  const notConnected = coverageOf(metric, input.coverage);
  const base = { metric: g.metric, label: metric.label, definition: metric.definition, unit: metric.unit, period: metric.period, target };

  const trailing: GoalTrailingPeriod[] = [];
  for (let back = 1; back <= GOAL_TRAILING_PERIODS; back++) {
    const span = periodSpan(metric.period, today, back, tz);
    const v = measure(g.metric, ctx, span).value;
    trailing.push({ label: span.label, from: iso(span.from), to: iso(span.to), value: v, met: judge(g, metric, v) });
  }
  // The streak: complete periods met in a row, back from the last one, no further than the sales read for a sales goal.
  let streak = 0;
  let atLeast = false;
  const salesBound = metric.feed === "sales" ? salesFromMs : -Infinity;
  for (let back = 1; back <= GOAL_STREAK_MAX[metric.period]; back++) {
    const span = periodSpan(metric.period, today, back, tz);
    if (span.from < salesBound) {
      atLeast = true;
      break;
    }
    if (judge(g, metric, measure(g.metric, ctx, span).value) !== true) break;
    streak++;
    if (back === GOAL_STREAK_MAX[metric.period]) atLeast = true;
  }
  const word = PERIOD_WORD[metric.period];
  const streakText = streak === 0 ? `Not met the ${word} before.` : `Met ${atLeast ? "at least " : ""}${plural(streak, word)} in a row before this one.`;

  if (notConnected !== null) {
    const nulled = (f: GoalPeriodFigure) => ({ ...strip(f), value: null });
    return {
      ...base,
      status: "not_connected",
      aboveRange: false,
      today: nulled(day),
      thisWeek: nulled(week),
      thisMonth: nulled(month),
      current: { ...nulled(own), elapsedShare: round4(elapsed) },
      pace: { projected: null, formula: "not worked out: nothing that feeds it is connected" },
      trailing: trailing.map((t) => ({ ...t, value: null, met: null })),
      streak: { periods: 0, atLeast: false, text: "Unknown: nothing that feeds it is connected." },
      gap: { units: null, stillNeeded: null, cents: null, formula: "not worked out: nothing that feeds it is connected" },
      closeTheGap: null,
      notConnected,
      citation: { eventIds: [], systems: [] },
      text: `${metric.label} (goal ${target.text} a ${word}): ${notConnected}`,
    };
  }

  const soFar = own.value;
  let projected: number | null;
  let formula: string;
  if (metric.kind === "flow") {
    const n = soFar ?? 0;
    if (elapsed >= 1) {
      projected = n;
      formula = `the ${word} is over: ${goalValueText(metric.unit, n)}`;
    } else if (elapsed <= 0) {
      projected = null;
      formula = `the ${word} has only just started`;
    } else {
      projected = metric.unit === "cents" ? Math.round(n / elapsed) : round1(n / elapsed);
      formula = `${goalValueText(metric.unit, n)} so far ÷ ${pct(elapsed)} of the ${word} gone = ${goalValueText(metric.unit, projected)} by ${PERIOD_END[metric.period]}`;
    }
  } else {
    projected = soFar;
    formula = `${metric.unit === "share" ? "a share" : "an average"} isn't projected: the ${word} so far stands as its pace (${goalValueText(metric.unit, soFar)}${soFar === null ? ", nothing to work it out from yet" : ""})`;
  }
  const n = soFar ?? 0;
  let status: GoalStatus;
  if (metric.kind === "flow") status = n >= g.low ? "met" : projected !== null && projected >= g.low ? "on_pace" : "behind";
  else status = soFar !== null && soFar >= g.low ? (elapsed >= 1 ? "met" : "on_pace") : "behind";
  const aboveRange = g.high !== null && soFar !== null && soFar > g.high;

  // The gap: what the pace falls short of the target by, and what is still needed by the period's end.
  let units: number | null = null;
  let stillNeeded: number | null = null;
  let gapCents: number | null = null;
  let gapFormula: string;
  const roundUnit = (x: number) => (metric.unit === "cents" ? Math.round(x) : metric.unit === "share" ? round4(x) : round1(x));
  if (metric.kind === "flow") {
    units = projected === null ? roundUnit(g.low) : roundUnit(Math.max(0, g.low - projected));
    stillNeeded = roundUnit(Math.max(0, g.low - n));
    if (metric.unit === "cents") {
      gapCents = units;
      gapFormula = `${goalValueText(metric.unit, g.low)} target − ${projected === null ? "nothing yet" : `${goalValueText(metric.unit, projected)} at this pace`} = ${dollars(units)} short`;
    } else {
      const v = unitValue(metric, ctx, nowMs);
      gapCents = v ? Math.round(units * v.cents) : null;
      gapFormula = v
        ? `${goalValueText(metric.unit, units)} short at this pace × ${dollars(v.cents)} each (${v.formula}) = ${dollars(gapCents!)}`
        : `${goalValueText(metric.unit, units)} short at this pace; no dollar value: nothing in the store's own ${metric.unit === "orders" ? "orders" : "won deals"} to value one by`;
    }
  } else {
    units = soFar === null ? roundUnit(g.low) : roundUnit(Math.max(0, g.low - soFar));
    stillNeeded = units;
    const orders = own.m.base;
    const projectedOrders = elapsed > 0 && elapsed < 1 ? round1(orders / elapsed) : orders;
    if (metric.unit === "cents") {
      gapCents = Math.round(units * projectedOrders);
      gapFormula = `${dollars(units)} more an order × ${projectedOrders} orders by ${PERIOD_END[metric.period]} at this pace = ${dollars(gapCents)}`;
    } else {
      const all = salesIn(ctx, { from: nowMs - GOAL_VALUE_DAYS * DAY_MS, to: nowMs }, null);
      const avg = all.length ? Math.round(all.reduce((s, x) => s + x.cents, 0) / all.length) : null;
      const extra = round1(units * projectedOrders);
      gapCents = avg === null ? null : Math.round(extra * avg);
      gapFormula =
        avg === null
          ? `${pct(units)} short × ${projectedOrders} named orders = ${extra} more repeat orders; no dollar value: no orders in the last ${GOAL_VALUE_DAYS} days to value one by`
          : `${pct(units)} short × ${projectedOrders} named orders by ${PERIOD_END[metric.period]} = ${extra} more repeat orders × ${dollars(avg)} (the average order over the last ${GOAL_VALUE_DAYS} days) = ${dollars(gapCents!)}`;
    }
  }
  if (status === "met") {
    units = 0;
    stillNeeded = 0;
    gapCents = 0;
    gapFormula = "met: no gap";
  } else if (units === 0) {
    // On pace: the pace reaches the target, so nothing is short at it, whatever is still to come in.
    gapCents = 0;
    gapFormula = metric.kind === "flow" ? `on pace: no gap at this pace (${goalValueText(metric.unit, stillNeeded ?? 0)} still to come by ${PERIOD_END[metric.period]})` : "on pace: no gap";
  }

  const closeTheGap = input.gap && status !== "met" ? goalGapItems(g.metric, input.gap, { leads: ctx.leads, deals: ctx.deals, quality: (l) => quality(ctx, l) }, nowMs) : null;
  const leads = g.metric === "custom_leads_per_week" || g.metric === "quality_custom_leads_per_week" ? customLeadsIn(ctx, { from: week.span.from, to: Math.min(nowMs, week.span.to) }).map((l) => quality(ctx, l)) : undefined;
  const statusWords = status === "met" ? (aboveRange ? "met, above the range" : "met") : status === "on_pace" ? "on pace" : "behind";
  const lines = [
    `${metric.label} (goal ${target.text} a ${word}): ${statusWords}. Today ${goalValueText(metric.unit, day.value)}, this week ${goalValueText(metric.unit, week.value)}, this month ${goalValueText(metric.unit, month.value)}.`,
    `Pace: ${formula}.`,
    `The ${GOAL_TRAILING_PERIODS} ${word}s before: ${trailing.map((t) => `${t.label} ${goalValueText(metric.unit, t.value)}${t.met ? " (met)" : ""}`).join("; ")}. ${streakText}`,
  ];
  if (status !== "met") lines.push(`Gap: ${gapFormula}.${stillNeeded !== null && metric.kind === "flow" ? ` Still needed this ${word}: ${goalValueText(metric.unit, stillNeeded)}.` : ""}`);
  if (leads?.length) lines.push(`This week's custom leads: ${leads.map((l) => `${l.leadId} ${l.quality ? `quality (${l.reasons.join("; ")})` : "not quality"}`).join(", ")}.`);
  if (closeTheGap?.length) lines.push(`What would close the gap: ${closeTheGap.map((i) => `${i.title} {${i.id}}${i.valueCents !== null ? ` ${dollars(i.valueCents)}` : ""}`).join("; ")}.`);
  return {
    ...base,
    status,
    aboveRange,
    today: strip(day),
    thisWeek: strip(week),
    thisMonth: strip(month),
    current: { ...strip(own), label: `this ${word}`, elapsedShare: round4(elapsed) },
    pace: { projected, formula },
    trailing,
    streak: { periods: streak, atLeast, text: streakText },
    gap: { units, stillNeeded, cents: gapCents, formula: gapFormula },
    closeTheGap,
    ...(leads ? { leads } : {}),
    citation: { eventIds: own.m.eventIds, systems: own.m.systems },
    text: lines.join("\n"),
  };
}

/** The goals as of `now`. Pure: the same input always gives the same report. */
export function buildStoreGoals(input: StoreGoalsInput): StoreGoalsReport {
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const settings = storeGoalsSettings(input.settings ?? {});
  const today = localDay(nowMs, input.timeZone);
  if (!isDay(today)) throw new RangeError("now must fall on a day");
  const generatedAt = input.generatedAt ?? input.now;
  const base = { organizationId: input.organizationId, generatedAt, timeZone: input.timeZone, asOf: iso(nowMs), today, settings };
  if (!input.goals.length) {
    return { ...base, status: "no_goals", goals: [], partial: false, notes: [], text: "No store goals are set: STORE_GOALS is empty. Set it to see each goal's pace here and in the brief." };
  }
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const seen = new Set<string>();
  const sales = input.sales.events
    .flatMap((e) => readSale(e) ?? [])
    .filter((s) => s.at <= nowMs && !seen.has(s.id) && seen.add(s.id))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const firstPurchase = new Map<string, number>();
  for (const s of sales) if (s.customer !== null && !firstPurchase.has(customerOf(s.customer))) firstPurchase.set(customerOf(s.customer), s.at);
  const ctx: Context = {
    sales,
    firstPurchase,
    customerOf,
    leads: (input.leads ?? []).filter((l) => Date.parse(l.firstSeenAt) <= nowMs),
    inquiries: input.inquiries,
    deals: input.deals ?? [],
    minCents: settings.qualityLeadMinCents,
    qualityCache: new Map(),
  };
  const salesFromMs = Date.parse(input.salesFrom);
  const goals = input.goals.map((g) => goalView(g, ctx, input, nowMs, today, Number.isNaN(salesFromMs) ? -Infinity : salesFromMs));
  const notes: string[] = [];
  if (input.sales.truncated) notes.push(`More than ${GOAL_MAX_EVENTS} sales were in the history read; the earliest weren't read, so a streak or a repeat customer may be undercounted.`);
  if (input.leads === null && goals.some((g) => g.unit === "leads")) notes.push("The lead desk isn't set up on this instance, so custom leads are counted as none.");
  if (input.deals === null && goals.some((g) => g.unit === "deals" || g.unit === "leads")) notes.push("The custom deal funnel isn't set up on this instance, so no deal is linked or won.");
  const counts = { met: 0, on_pace: 0, behind: 0, not_connected: 0 };
  for (const g of goals) counts[g.status]++;
  const head = `Store goals as of ${iso(nowMs)} (${input.timeZone}): ${counts.met} met, ${counts.on_pace} on pace, ${counts.behind} behind${counts.not_connected ? `, ${counts.not_connected} not connected` : ""}. Read-only: nothing is sent.`;
  return { ...base, status: "ok", goals, partial: input.sales.truncated, notes, text: [head, ...goals.map((g) => g.text), ...notes].join("\n\n") };
}

/** One goal over a longer period (a year, a quarter or a month): its whole periods inside it, how many were met, and the longest run met. */
export interface GoalOverPeriod {
  metric: StoreGoalMetric;
  label: string;
  unit: GoalUnit;
  period: GoalPeriod;
  target: { low: number; high: number | null; text: string };
  status: "ok" | "not_connected";
  /** Whole periods of the goal's kind inside the span, over, and on record (a sales goal isn't judged before the sales read start); null when not connected. */
  periods: number | null;
  met: number | null;
  /** met / periods, to four places; null with no period judged. */
  metShare: number | null;
  /** The most periods met in a row inside the span, and the last of them; null when not connected. */
  longestStreak: number | null;
  longestStreakEnds: string | null;
  /** The first period judged, when the record starts after the span does. */
  since: string | null;
  notConnected?: string;
  text: string;
}

/**
 * Every goal over the store days fromDay through toDay: each whole period of its kind (day, week or month) that starts
 * on or after fromDay, ends by toDay and is over by `now`, judged met as the goals judge one (at least the low end of
 * its target), with the count met and the longest run met. A goal nothing feeds is not connected, its figures null,
 * never 0. Pure.
 */
export function storeGoalsOverPeriod(input: StoreGoalsInput, fromDay: string, toDay: string): GoalOverPeriod[] {
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  if (!isDay(fromDay) || !isDay(toDay) || fromDay > toDay) throw new RangeError("fromDay and toDay must be days, the first not after the second");
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const settings = storeGoalsSettings(input.settings ?? {});
  const tz = input.timeZone;
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const seen = new Set<string>();
  const sales = input.sales.events
    .flatMap((e) => readSale(e) ?? [])
    .filter((s) => s.at <= nowMs && !seen.has(s.id) && seen.add(s.id))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const firstPurchase = new Map<string, number>();
  for (const s of sales) if (s.customer !== null && !firstPurchase.has(customerOf(s.customer))) firstPurchase.set(customerOf(s.customer), s.at);
  const ctx: Context = { sales, firstPurchase, customerOf, leads: (input.leads ?? []).filter((l) => Date.parse(l.firstSeenAt) <= nowMs), inquiries: input.inquiries, deals: input.deals ?? [], minCents: settings.qualityLeadMinCents, qualityCache: new Map() };
  const salesFromMs = Date.parse(input.salesFrom);
  const spanEnd = Date.parse(dayBounds(toDay, tz).to);
  return input.goals.map((g) => {
    const metric = STORE_GOAL_METRICS[g.metric];
    const target = { low: g.low, high: g.high, text: targetText(g, metric.unit) };
    const base = { metric: g.metric, label: metric.label, unit: metric.unit, period: metric.period, target };
    const word = PERIOD_WORD[metric.period];
    const notConnected = coverageOf(metric, input.coverage);
    if (notConnected !== null) {
      return { ...base, status: "not_connected" as const, periods: null, met: null, metShare: null, longestStreak: null, longestStreakEnds: null, since: null, notConnected, text: `${metric.label} (goal ${target.text} a ${word}): ${notConnected}` };
    }
    const bound = metric.feed === "sales" && !Number.isNaN(salesFromMs) ? salesFromMs : -Infinity;
    let periods = 0;
    let met = 0;
    let run = 0;
    let longest = 0;
    let longestEnds: string | null = null;
    let since: string | null = null;
    let first = periodSpan(metric.period, fromDay, 0, tz);
    // The first whole period starting on or after fromDay.
    if (first.from < Date.parse(dayBounds(fromDay, tz).from)) first = nextSpan(metric.period, first, tz);
    let skipped = false;
    for (let span = first; span.to <= spanEnd && span.to <= nowMs + 1; span = nextSpan(metric.period, span, tz)) {
      if (span.from < bound) {
        skipped = true;
        continue;
      }
      if (skipped && since === null) since = span.label;
      periods++;
      if (judge(g, metric, measure(g.metric, ctx, span).value) === true) {
        met++;
        run++;
        if (run > longest) {
          longest = run;
          longestEnds = span.label;
        }
      } else run = 0;
    }
    const metShare = periods ? round4(met / periods) : null;
    const text = periods
      ? `${metric.label} (goal ${target.text} a ${word}): met ${met} of ${plural(periods, word)}${since ? ` from the ${since}, when the sales on record start` : ""}; the longest run met was ${plural(longest, word)}${longestEnds ? ` (to ${longestEnds})` : ""}.`
      : `${metric.label} (goal ${target.text} a ${word}): no whole ${word} in the period has passed with records behind it yet.`;
    return { ...base, status: "ok" as const, periods, met, metShare, longestStreak: longest, longestStreakEnds: longestEnds, since, text };
  });
}

/** The period of a kind right after `span`. */
function nextSpan(kind: GoalPeriod, span: Span, tz: string): Span {
  // A span's last instant is on its last day: the period holding the day after it is the next one.
  const after = addDays(localDay(span.to - 1, tz), 1);
  return periodSpan(kind, after, 0, tz);
}

// ---------------------------------------------------------------------------
// The brief, ask and the agents

export interface BriefStoreGoals {
  /** One line per goal: today and the period so far, and on pace or not. */
  lines: string[];
  counts: Record<GoalStatus, number>;
  text: string;
}

/** The brief's Goals section: each goal with the day and its period so far, and whether it is on pace. Null with no goals. */
export function briefStoreGoals(r: StoreGoalsReport): BriefStoreGoals | null {
  if (r.status === "no_goals") return null;
  const counts: Record<GoalStatus, number> = { met: 0, on_pace: 0, behind: 0, not_connected: 0 };
  const lines = r.goals.map((g) => {
    counts[g.status]++;
    const word = PERIOD_WORD[g.period];
    if (g.status === "not_connected") return `- ${g.label} (${g.target.text} a ${word}): ${g.notConnected}`;
    const status = g.status === "met" ? (g.aboveRange ? "met, above the range" : "met") : g.status === "on_pace" ? "on pace" : "not on pace";
    const period = g.period === "day" ? "" : `, this ${word} so far ${goalValueText(g.unit, g.current.value)}`;
    const gap = g.status === "behind" && g.gap.units !== null ? ` (${goalValueText(g.unit, g.gap.units)} short at this pace${g.gap.cents !== null && g.unit !== "cents" ? `, about ${dollars(g.gap.cents)}` : ""})` : "";
    return `- ${g.label} (${g.target.text} a ${word}): ${goalValueText(g.unit, g.today.value)} on ${r.today}${period}; ${status}${gap}.`;
  });
  return { lines, counts, text: lines.join("\n") };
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

/** Phrases that ask about the store's goals on their own. */
const GOAL_PHRASES = [" goal ", " goals ", " quality lead", " quality custom lead", " high end lead", " high end custom lead", " targets ", " our target ", " the target ", " sales target", " revenue target", " lead target", " hitting our ", " hit our ", " on target "];
/** "On track" with no period named: "are we on track?". A question naming today or this week stays with sales pace. */
const ON_TRACK = [" on track "];
const PERIOD_WORDS = [" today ", " tonight ", " this morning ", " this week ", " yesterday ", " last week ", " this month ", " last month "];

/** True when a question asks about the store's goals: "are we on track?", "how many quality leads this week?". */
export function asksStoreGoals(text: string): boolean {
  const t = spaced(text);
  if (t.includes(" margin ")) return false;
  if (GOAL_PHRASES.some((p) => t.includes(p))) return true;
  return ON_TRACK.some((p) => t.includes(p)) && !PERIOD_WORDS.some((p) => t.includes(p));
}

/** The goals' figures as ask facts: each goal's period so far and its gap in dollars, with its citation. */
export function storeGoalsFacts(r: StoreGoalsReport): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  for (const g of r.goals) {
    if (g.current.value !== null && g.unit !== "share") out.push({ label: `${g.label}: this ${g.period} so far`, value: g.current.value, unit: g.unit === "cents" ? "cents" : "count", citation: g.citation });
    if (g.gap.cents !== null && g.status !== "not_connected") out.push({ label: `${g.label}: gap`, value: g.gap.cents, unit: "cents", citation: g.citation });
  }
  return out;
}

/** The goals in a few lines, for the agents: counts and dollars, never a customer. */
export function storeGoalsSummary(r: StoreGoalsReport): string {
  if (r.status === "no_goals") return r.text;
  const brief = briefStoreGoals(r)!;
  return [`Store goals as of ${r.asOf} (counts and dollars from the store's own data; nothing is sent):`, ...brief.lines].join("\n");
}
