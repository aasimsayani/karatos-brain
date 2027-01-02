import type { MemoryStore, Signal, StoredEvent } from "@karatos/core";
import { BENCH_METAL_LOSS_SHARE, BENCH_STAGE_LIMIT_DAYS, benchJobs, LIMIT_STAGES, STAGE_NAMES, type BenchSettings, type LimitStage } from "@karatos/manufacturing";
import {
  addDays,
  businessHoursBetween,
  calendarDaysSince,
  CASH_DEPOSIT_LAG_DAYS,
  CUSTOM_DONE_STAGES,
  CUSTOM_LATE_STAGES,
  CUSTOM_ORDER_AT_RISK_DAYS,
  CUSTOM_ORDER_STALLED_DAYS,
  CUSTOM_QUOTE_FOLLOWUP_DAYS,
  CUSTOM_QUOTE_SIGNAL_KINDS,
  customerLinks,
  dailyPaceShares,
  daysBetween,
  dayBounds,
  detectLeads,
  INVENTORY_AGED_DAYS,
  INVOICE_OVERDUE_DAYS,
  latestBySubject,
  LEAD_REPLY_TARGET_HOURS,
  LEAD_SIGNAL_KINDS,
  localDay,
  MARKETING_AD_TYPES,
  MARKETING_NO_SALES_DAYS,
  noSalesRunLengths,
  PACE_ALERT_SHARE,
  PACE_BASELINE_WEEKS,
  PACE_FOCUS_CHANNEL,
  PACE_SALE_TYPES,
  PRODUCT_CATALOG_DAYS,
  PRODUCT_COVER_DAYS,
  PRODUCT_COVER_DAYS_RANGE,
  CATALOG_GAP_MIN_CENTS,
  CATALOG_GAP_MIN_CENTS_RANGE,
  onlineSaleValues,
  APPOINTMENT_CALIBRATION_LINK_DAYS,
  APPOINTMENT_CONVERSION_DAYS,
  APPOINTMENT_CONVERSION_DAYS_RANGE,
  MONEY_RESULT_CALIBRATION_DAYS,
  MONEY_RESULT_DAYS,
  MONEY_RESULT_DAYS_RANGE,
  APPOINTMENT_EVENT_TYPES,
  APPOINTMENT_HISTORY_DAYS,
  appointmentConversionLags,
  AUDIENCE_COOLDOWN_DAYS,
  AUDIENCE_COOLDOWN_DAYS_RANGE,
  SEASON_EVENTS,
  SEASON_LEAD_DAYS,
  SEASON_LEAD_DAYS_RANGE,
  SEASON_REORDER_DAYS,
  PAIRING_MIN_ORDERS,
  PAIRING_MIN_ORDERS_RANGE,
  PAIRING_WINDOW_DAYS,
  PAIRING_WINDOW_DAYS_RANGE,
  FUNNEL_DROP_ALERT_PERCENT,
  FUNNEL_DROP_ALERT_PERCENT_RANGE,
  FUNNEL_MIN_ENTRIES,
  QUALITY_LEAD_MIN_CENTS,
  QUALITY_LEAD_MIN_CENTS_RANGE,
  PRICE_CATALOG_TYPES,
  PRICE_SALES_DAYS,
  PRICE_SUPPLIER_TYPES,
  PRICE_TARGET_MARGIN_PERCENT,
  PRICE_TARGET_MARGIN_PERCENT_RANGE,
  soldMargins,
  pairingCategories,
  pairingCoincidences,
  pairingReturnLags,
  visitsFromSales,
  seasonOrderLeads,
  type SeasonEvent,
  RETURN_EVENT_TYPES,
  RETURN_MIN_VOLUME,
  RETURN_RATE_ALERT_PERCENT,
  RETURN_RATE_ALERT_PERCENT_RANGE,
  RETURN_SALE_TYPES,
  returnRateExcessSample,
  daysToFirstRedemption,
  GIFT_CARD_NUDGE_DAYS,
  REPAIR_LATE_GRACE_DAYS,
  REPAIR_LATE_GRACE_DAYS_RANGE,
  GOLD_HOLD_DAYS,
  GOLD_HOLD_DAYS_RANGE,

  PO_LATE_GRACE_DAYS,
  PO_LATE_GRACE_DAYS_RANGE,

  GIFT_CARD_NUDGE_DAYS_RANGE,
  OTB_MONTHS,
  OTB_MONTHS_RANGE,
  OTB_STOCK_TO_SALES,
  OTB_STOCK_TO_SALES_RANGE,
  MEMO_TERM_DAYS,
  MEMO_TERM_DAYS_RANGE,
  CUSTOMER_VALUE_MIN_COHORT,
  CUSTOMER_VALUE_MIN_COHORT_RANGE,
  GIFT_CARD_ORDER_TYPES,
  GIFT_CARD_SALE_TYPES,
  GIFT_CARD_SIGNAL_KINDS,
  AUDIENCE_HISTORY_DAYS,
  AUDIENCE_SEND_TYPES,
  campaignGaps,
  REPAIR_PICKUP_REMINDER_DAYS,
  REPAIR_UNCLAIMED_DAYS,
  REPLY_BUSINESS_HOURS,
  REPLY_LOOKBACK_DAYS,
  readQuotes,
  REVIEW_ASK_DAYS,
  REVIEW_LINK_DAYS,
  REVIEW_ORDER_TYPES,
  REVIEW_TYPES,
  reviewAskGaps,
  stockOutSpells,
  value,
  VIP_LAPSED_DAYS,
  VIP_LIFETIME_CENTS,
  type CustomerTouch,
  type RetailDayLimits,
  type StoreHours,
} from "@karatos/retail";

/**
 * Threshold calibration: what the store's own history says each rule's
 * threshold setting could be. Read-only. Nothing here changes a setting; an
 * operator reads the suggestion and its evidence and decides. See
 * docs/thresholds.md.
 */

/** The settings calibrated, as they are named in the instance's environment. */
export const CALIBRATED_SETTINGS = [
  "AWAITING_REPLY_HOURS",
  "BENCH_STAGE_LIMIT_DAYS",
  "BENCH_METAL_LOSS_PERCENT",
  "INVENTORY_AGED_DAYS",
  "REPAIR_PICKUP_REMINDER_DAYS",
  "CUSTOM_ORDER_STALLED_DAYS",
  "CUSTOM_ORDER_AT_RISK_DAYS",
  "VIP_LAPSED_DAYS",
  "INVOICE_OVERDUE_DAYS",
  "CASH_DEPOSIT_LAG_DAYS",
  "SALES_PACE_ALERT_PERCENT",
  "LEAD_REPLY_TARGET_HOURS",
  "MARKETING_NO_SALES_DAYS",
  "CUSTOM_QUOTE_FOLLOWUP_DAYS",
  "REVIEW_ASK_DAYS",
  "PRODUCT_COVER_DAYS",
  "CATALOG_GAP_MIN_CENTS",
  "APPOINTMENT_CONVERSION_DAYS",
  "AUDIENCE_COOLDOWN_DAYS",
  "SEASON_LEAD_DAYS",
  "PAIRING_MIN_ORDERS",
  "PAIRING_WINDOW_DAYS",
  "FUNNEL_DROP_ALERT_PERCENT",
  "QUALITY_LEAD_MIN_CENTS",
  "PRICE_TARGET_MARGIN_PERCENT",
  "MONEY_RESULT_DAYS",
  "RETURN_RATE_ALERT_PERCENT",
  "GIFT_CARD_NUDGE_DAYS",
  "OTB_STOCK_TO_SALES",
  "OTB_MONTHS",
  "CUSTOMER_VALUE_MIN_COHORT",
  "REPAIR_LATE_GRACE_DAYS",
  "GOLD_HOLD_DAYS",

  "PO_LATE_GRACE_DAYS",

  "MEMO_TERM_DAYS",
] as const;
export type CalibratedSetting = (typeof CALIBRATED_SETTINGS)[number];

/** Customer value's calibration: the share of a cohort's average its standard error may be. */
export const CV_CALIBRATION_ERROR = 0.25;
/** A suggestion is the value this share of the store's own history stays within: the slowest or worst tenth is raised. */
export const THRESHOLD_PERCENTILE = 0.9;
/**
 * For a limit the rule raises at or under, such as the days a custom order has left before its due date, the worst
 * tenth is the lowest: the suggestion is drawn from this percentile instead.
 */
export const THRESHOLD_LOW_PERCENTILE = 0.1;
/** No suggestion is made from fewer observations than this. */
export const THRESHOLD_MIN_SAMPLE = 20;
/** Below this many observations a suggestion's confidence is low; below THRESHOLD_HIGH_SAMPLE, medium. */
export const THRESHOLD_MEDIUM_SAMPLE = 50;
export const THRESHOLD_HIGH_SAMPLE = 200;
/** The period read when none is asked for, in store days up to today. */
export const THRESHOLD_DEFAULT_DAYS = 180;
export const THRESHOLD_MIN_DAYS = 7;
export const THRESHOLD_MAX_DAYS = 730;
/** The most signals read for each rule. A store past it has its oldest history left out, and the report says so. */
export const THRESHOLD_SIGNAL_LIMIT = 100_000;

/** The settings' own bounds, as the instance's configuration accepts them. */
const REPLY_HOURS_RANGE = { min: 1, max: 72 };
const STAGE_DAYS_RANGE = { min: 1, max: 365 };
const LOSS_PERCENT_RANGE = { min: 0.1, max: 50 };
const AGED_DAYS_RANGE = { min: 1, max: 1095 };
const PICKUP_DAYS_RANGE = { min: 1, max: 365 };
const STALLED_DAYS_RANGE = { min: 1, max: 365 };
const AT_RISK_DAYS_RANGE = { min: 1, max: 90 };
const LAPSED_DAYS_RANGE = { min: 30, max: 1825 };
const OVERDUE_DAYS_RANGE = { min: 1, max: 365 };
const DEPOSIT_LAG_RANGE = { min: 1, max: 14 };
const PACE_PERCENT_RANGE = { min: 10, max: 90 };
const NO_SALES_DAYS_RANGE = { min: 2, max: 56 };
const QUOTE_FOLLOWUP_RANGE = { min: 1, max: 30 };
const REVIEW_ASK_RANGE = { min: 1, max: 30 };

const DAY_MS = 86_400_000;

/** What the rules run with now: the instance's settings, defaults filled in. */
export interface ThresholdSettings {
  storeHours: StoreHours;
  awaitingReplyHours?: number;
  bench?: BenchSettings;
  /** INVENTORY_AGED_DAYS through CASH_DEPOSIT_LAG_DAYS: the retail rules' day limits. */
  retailLimits?: RetailDayLimits;
  /** SALES_PACE_ALERT_PERCENT. Absent: 50. */
  salesPaceAlertPercent?: number;
  /** LEAD_REPLY_TARGET_HOURS. Absent: 2. */
  leadReplyTargetHours?: number;
  /** MARKETING_NO_SALES_DAYS. Absent: 7. */
  marketingNoSalesDays?: number;
  /** REVIEW_ASK_DAYS. Absent: 7. */
  reviewAskDays?: number;
  /** PRODUCT_COVER_DAYS. Absent: 14. */
  productCoverDays?: number;
  /** CATALOG_GAP_MIN_CENTS. Absent: 50000 ($500). */
  catalogGapMinCents?: number;
  /** APPOINTMENT_CONVERSION_DAYS. Absent: 14. */
  appointmentConversionDays?: number;
  /** AUDIENCE_COOLDOWN_DAYS. Absent: 14. */
  audienceCooldownDays?: number;
  /** SEASON_LEAD_DAYS. Absent: 45. */
  seasonLeadDays?: number;
  /** The store's season calendar (SEASON_EVENTS applied). Absent: the built-in peaks. */
  seasonCalendar?: readonly SeasonEvent[];
  /** PAIRING_MIN_ORDERS. Absent: 5. */
  pairingMinOrders?: number;
  /** PAIRING_WINDOW_DAYS. Absent: 365. */
  pairingWindowDays?: number;
  /** FUNNEL_DROP_ALERT_PERCENT. Absent: 25. */
  funnelDropAlertPercent?: number;
  /**
   * Each website funnel step's week-over-week drop in percent, for each whole week from fromDay to toDay (from and to
   * are the instants they span), for FUNNEL_DROP_ALERT_PERCENT. Absent: none.
   */
  funnelWeeklyDrops?: (fromDay: string, toDay: string, from: string, to: string) => Promise<readonly number[]>;
  /** QUALITY_LEAD_MIN_CENTS. Absent: 300000. */
  qualityLeadMinCents?: number;
  /** Each custom deal's won value, in cents, for deals won (deposited) from `from` to `to`, for QUALITY_LEAD_MIN_CENTS. Absent: none. */
  wonDealValues?: (from: string, to: string) => Promise<readonly number[]>;
  /** PRICE_TARGET_MARGIN_PERCENT. Absent: 50. */
  priceTargetMarginPercent?: number;
  /** MONEY_RESULT_DAYS. Absent: 14. */
  moneyResultDays?: number;
  /** RETURN_RATE_ALERT_PERCENT. Absent: 100. */
  returnRateAlertPercent?: number;
  /** GIFT_CARD_NUDGE_DAYS. Absent: 30. */
  giftCardNudgeDays?: number;
  /** GOLD_HOLD_DAYS. Absent: 10. */
  goldHoldDays?: number;
  /** Days each purchase made in [from, to) that names its lot was held until a refiner settled it (see gold-buying-desk.ts goldHoldSample). Absent: none. */
  goldHeld?: (from: string, to: string) => Promise<readonly number[]>;
  /** REPAIR_LATE_GRACE_DAYS. Absent: 0. */
  repairLateGraceDays?: number;
  /** Days past its promised day each repair finished late in [from, to) came in (see repair-desk.ts repairLatenessSample). Absent: none. */
  repairLateness?: (from: string, to: string) => Promise<readonly number[]>;
  /** PO_LATE_GRACE_DAYS. Absent: 3. */
  poLateGraceDays?: number;
  /** Days past its expected date each purchase order received late in [from, to) came in (see vendor-desk.ts vendorLatenessSample). Absent: none. */
  poLateness?: (from: string, to: string) => Promise<readonly number[]>;
  /** Days from each money list mark in [from, to) to its first outcome (see money-results.ts). Absent: none. */
  moneyResultLags?: (from: string, to: string) => Promise<readonly number[]>;
  /** OTB_STOCK_TO_SALES. Absent: 3. */
  otbStockToSales?: number;
  /** OTB_MONTHS. Absent: 3. */
  otbMonths?: number;
  /** The store's weekly stock-to-sales in its best-selling months from fromDay to toDay (see open-to-buy.ts stockToSalesRatios). Absent: none. */
  otbStockToSalesRatios?: (fromDay: string, toDay: string, from: string, to: string) => Promise<readonly number[]>;
  /** Days from each purchase order created in [from, to) to its receipt. Absent: none. */
  otbLeadDays?: (from: string, to: string) => Promise<readonly number[]>;
  /** MEMO_TERM_DAYS. Absent: 60. */
  memoTermDays?: number;
  /** Days from memo date to due-back day of each memo in [from, to) whose system gives its own (see memo-desk.ts memoTermDays). Absent: none. */
  memoTerms?: (from: string, to: string) => Promise<readonly number[]>;
  /** CUSTOMER_VALUE_MIN_COHORT. Absent: 10. */
  customerValueMinCohort?: number;
  /**
   * Customer value's channel cohorts with a first purchase from fromDay to toDay, and the spread (coefficient of
   * variation) of the store's year-old customers' 365-day value. Absent: none.
   */
  customerValueCohorts?: (fromDay: string, toDay: string) => Promise<{ sizes: readonly number[]; cv: number | null }>;
}

export type Confidence = "low" | "medium" | "high";

export interface ThresholdSuggestion {
  setting: CalibratedSetting;
  /** For BENCH_STAGE_LIMIT_DAYS: the stage, written as the setting takes it ("casting=5"). */
  stage?: LimitStage;
  unit: "business hours" | "days" | "percent" | "cents" | "visits" | "ratio" | "months" | "customers";
  /** What the rule runs with now. */
  current: number;
  /** What the store's history suggests, or null when there is too little of it (see reason). */
  suggested: number | null;
  /** Whether the suggestion is above, below or the same as the current value. */
  change: "raise" | "lower" | "keep" | null;
  /** Observations the suggestion is worked out from. */
  sample: number;
  minimumSample: number;
  confidence: Confidence | null;
  /**
   * The store's own distribution, in the setting's unit, when there is any sample. `p10` is there for a limit the
   * rule raises at or under, whose suggestion is drawn from the 10th percentile.
   */
  distribution: { median: number; p90: number; max: number; p10?: number } | null;
  /** How many the rule would have raised over the period: at the current value, and at the suggested one. */
  wouldRaise: { current: number; suggested: number | null; of: number; what: string };
  /** What was measured, in a sentence. */
  basis: string;
  /** Why there is no suggestion, when there isn't. */
  reason?: string;
}

export interface ThresholdReport {
  generatedAt: string;
  period: { startDay: string; endDay: string; timeZone: string; from: string; to: string; days: number };
  percentile: number;
  minimumSample: number;
  /** True when a rule's history went past THRESHOLD_SIGNAL_LIMIT, so its oldest part was left out. */
  truncated: boolean;
  suggestions: ThresholdSuggestion[];
  note: string;
}

/** The nearest-rank percentile of a sorted list: the smallest value at least `p` of the list is at or below. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new RangeError("no values");
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/** Low under THRESHOLD_MEDIUM_SAMPLE observations, medium under THRESHOLD_HIGH_SAMPLE, high from there. */
export function confidenceFor(sample: number): Confidence {
  return sample < THRESHOLD_MEDIUM_SAMPLE ? "low" : sample < THRESHOLD_HIGH_SAMPLE ? "medium" : "high";
}

const clamp = (n: number, range: { min: number; max: number }) => Math.min(range.max, Math.max(range.min, n));
const round1 = (n: number) => Math.round(n * 10) / 10;
const sortNumbers = (list: readonly number[]) => [...list].sort((a, b) => a - b);
const inPeriod = (at: string, from: string, to: string) => at >= from && at <= to;

interface Measured<T> {
  setting: CalibratedSetting;
  stage?: LimitStage;
  unit: ThresholdSuggestion["unit"];
  current: number;
  /** The finished observations a suggestion is drawn from. */
  sample: number[];
  /** Every observation the rule would judge, finished or not. */
  judged: T[];
  /** True when the rule raises an observation at this threshold. */
  raises: (observed: T, threshold: number) => boolean;
  /** The suggested threshold from the percentile, within the setting's bounds. */
  suggest: (p90: number) => number;
  /** "low" for a limit the rule raises at or under: the suggestion is drawn from THRESHOLD_LOW_PERCENTILE. */
  tail?: "low";
  /** In the setting's unit, for the distribution. */
  shown: (n: number) => number;
  what: string;
  basis: string;
  tooFew: string;
}

function suggestion<T>(m: Measured<T>): ThresholdSuggestion {
  const sorted = sortNumbers(m.sample);
  const count = (threshold: number) => m.judged.filter((o) => m.raises(o, threshold)).length;
  const enough = sorted.length >= THRESHOLD_MIN_SAMPLE;
  const low = m.tail === "low";
  const suggested = enough ? m.suggest(percentile(sorted, low ? THRESHOLD_LOW_PERCENTILE : THRESHOLD_PERCENTILE)) : null;
  return {
    setting: m.setting,
    ...(m.stage !== undefined ? { stage: m.stage } : {}),
    unit: m.unit,
    current: m.current,
    suggested,
    change: suggested === null ? null : suggested > m.current ? "raise" : suggested < m.current ? "lower" : "keep",
    sample: sorted.length,
    minimumSample: THRESHOLD_MIN_SAMPLE,
    confidence: enough ? confidenceFor(sorted.length) : null,
    distribution: sorted.length
      ? {
          median: m.shown(percentile(sorted, 0.5)),
          p90: m.shown(percentile(sorted, THRESHOLD_PERCENTILE)),
          max: m.shown(sorted.at(-1)!),
          ...(low ? { p10: m.shown(percentile(sorted, THRESHOLD_LOW_PERCENTILE)) } : {}),
        }
      : null,
    wouldRaise: { current: count(m.current), suggested: suggested === null ? null : count(suggested), of: m.judged.length, what: m.what },
    basis: m.basis,
    ...(enough
      ? {}
      : {
          reason:
            sorted.length === 0
              ? `there are no ${m.tooFew} in the period, so there is nothing to suggest from`
              : `only ${sorted.length} ${m.tooFew} in the period; at least ${THRESHOLD_MIN_SAMPLE} are needed before a suggestion means anything`,
        }),
  };
}

// ---------------------------------------------------------------------------
// Awaiting reply

/** One customer's wait: from their first unanswered message to the store's answer, or to now. */
interface Wait {
  hours: number;
  answered: boolean;
}

/**
 * Every wait for a reply that started in the period, as clienteling's
 * awaiting-reply rule sees customers: references linked into customers,
 * a later status of a record replacing an earlier one, and an address seen
 * only on email left out unless something else says it is a customer.
 * A wait is measured in the store's open hours, up to REPLY_LOOKBACK_DAYS
 * after it started, after which the rule leaves it alone.
 */
export function replyWaits(signals: readonly Signal[], from: string, to: string, hours: StoreHours): Wait[] {
  const links = customerLinks(signals);
  const touches = [...latestBySubject([...signals], ["customer.touch"]).values()].filter((s) => s.observedAt <= to);
  const known = new Set<string>();
  for (const s of signals) if (s.kind === "customer.identity") for (const r of value<{ refs: string[] }>(s).refs) known.add(links.find(r));
  const bought = new Set<string>();
  for (const s of signals) if (s.kind === "sale.customer_purchase") bought.add(links.find(s.subject.id));

  const byCustomer = new Map<string, Signal[]>();
  for (const s of touches) {
    for (const c of new Set(value<CustomerTouch>(s).refs.map((r) => links.find(r)))) byCustomer.set(c, [...(byCustomer.get(c) ?? []), s]);
  }
  const out: Wait[] = [];
  for (const customer of [...byCustomer.keys()].sort()) {
    const list = byCustomer.get(customer)!.sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id));
    if (list.every((s) => value<CustomerTouch>(s).channel === "email") && !known.has(customer) && !bought.has(customer)) continue;
    let since: string | undefined;
    const close = (end: string, answered: boolean) => {
      const cap = new Date(Date.parse(since!) + REPLY_LOOKBACK_DAYS * DAY_MS).toISOString();
      if (inPeriod(since!, from, to)) out.push({ hours: businessHoursBetween(since!, end < cap ? end : cap, hours), answered: answered && end <= cap });
      since = undefined;
    };
    for (const s of list) {
      const role = value<CustomerTouch>(s).role;
      if (role === "asked" && since === undefined) since = s.observedAt;
      else if (role === "answered" && since !== undefined) close(s.observedAt, true);
    }
    if (since !== undefined) close(to, false);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Bench

/** One spell a bench job spent in a stage: whole days, as the stuck rule counts them, and whether it has ended. */
interface Stint {
  stage: LimitStage;
  days: number;
  ended: boolean;
}

/**
 * Every spell a job started in a stage with a limit during the period, as
 * the stuck rule counts it: from the first of a run of records in the stage
 * to the first record in another stage, in whole days. A spell still going
 * counts to now, unless the job is closed.
 */
export function benchStints(signals: Signal[], from: string, to: string): Stint[] {
  const out: Stint[] = [];
  for (const job of benchJobs(signals)) {
    const records = job.records.filter((r) => r.at <= to);
    for (let i = 0; i < records.length; i++) {
      const r = records[i]!;
      if (i > 0 && records[i - 1]!.stage === r.stage) continue;
      if (!(LIMIT_STAGES as readonly string[]).includes(r.stage) || !inPeriod(r.at, from, to)) continue;
      const next = records.slice(i + 1).find((n) => n.stage !== r.stage);
      if (!next && job.closed) continue;
      out.push({ stage: r.stage as LimitStage, days: daysBetween(r.at, next ? next.at : to), ended: next !== undefined });
    }
  }
  return out;
}

/** To the milligram, as the metal-loss rule rounds. */
const mg = (grams: number) => Math.round(grams * 1000) / 1000;

/**
 * Each job's metal loss as a share of the most issued to it, for jobs last
 * weighed in the period, as the metal-loss rule works it out. `final` is
 * true once the job is closed, so its loss won't grow.
 */
export function metalLosses(signals: Signal[], from: string, to: string): { loss: number; issued: number; final: boolean }[] {
  return benchJobs(signals).flatMap((job) => {
    const weighed = job.records.filter((r) => r.metalIn !== undefined && r.metalOut !== undefined && r.at <= to);
    if (weighed.length === 0 || !inPeriod(weighed.at(-1)!.at, from, to)) return [];
    const issued = Math.max(...weighed.map((r) => r.metalIn!));
    const loss = mg(weighed.reduce((sum, r) => sum + r.metalIn! - r.metalOut!, 0));
    return [{ loss, issued, final: job.closed }];
  });
}

// ---------------------------------------------------------------------------
// Inventory, repairs and custom orders

/** In time order, ties by id, so the same signals give the same order however they were read. */
const byTime = (a: Signal, b: Signal) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id);
const subjectKey = (s: Signal) => `${s.subject.kind}:${s.subject.id}`;

/** How long a piece sat: whole days, as the aged-stock rule counts them, and whether it had sold. */
interface Sitting {
  days: number;
  sold: boolean;
}

/**
 * How long each piece sat before it sold, as inventory's aged-stock rule counts it: whole days since the SKU
 * last sold, or since it was first received when it hadn't sold before, at the moment it sold again. Every
 * sale in the period counts once per SKU and moment, however many lines it had. Then each SKU still on hand
 * now, counted the same way up to now, because the rule judges every one of them, whenever it came in.
 * A SKU whose first receipt was on memo is left out, as the rule leaves it out.
 */
export function stockSittings(signals: readonly Signal[], from: string, to: string): Sitting[] {
  const bySku = new Map<string, Signal[]>();
  for (const s of signals) {
    const sku = value<{ sku?: string }>(s).sku;
    if (!sku || s.observedAt > to) continue;
    bySku.set(sku, [...(bySku.get(sku) ?? []), s]);
  }
  const out: Sitting[] = [];
  for (const sku of [...bySku.keys()].sort()) {
    const list = bySku.get(sku)!.sort(byTime);
    const first = list.find((s) => s.kind === "inventory.received");
    if (!first || value<{ onMemo?: boolean }>(first).onMemo) continue;
    const sitting = (lastSale: string | undefined, at: string) => {
      const age = daysBetween(first.observedAt, at);
      return Math.min(age, lastSale ? daysBetween(lastSale, at) : age);
    };
    let lastSale: string | undefined;
    let onHand = 0;
    for (const s of list) {
      const v = value<{ quantity?: number; delta?: number }>(s);
      if (s.kind === "inventory.received" || s.kind === "sale.return_line") onHand += v.quantity ?? 0;
      else if (s.kind === "inventory.adjusted") onHand += v.delta ?? 0;
      else if (s.kind === "sale.line") {
        onHand -= v.quantity ?? 0;
        if (s.observedAt === lastSale) continue;
        if (s.observedAt >= first.observedAt && inPeriod(s.observedAt, from, to)) out.push({ days: sitting(lastSale, s.observedAt), sold: true });
        lastSale = s.observedAt;
      }
    }
    if (onHand > 0) out.push({ days: sitting(lastSale, to), sold: false });
  }
  return out;
}

/** One spell a finished repair waited for its customer: whole days, as the follow-up rule counts them, and whether it ended in pickup. */
interface ReadySpell {
  days: number;
  pickedUp: boolean;
}

/**
 * Every spell a repair ticket was ready for pickup that began in the period, as the follow-up rule counts it:
 * from a ready record to the ticket's next status record, in whole days, or to now when there is none yet.
 * Only a spell that ended with the customer picking the piece up is a finished wait.
 */
export function readySpells(signals: readonly Signal[], from: string, to: string): ReadySpell[] {
  const tickets = new Set(signals.filter((s) => s.kind === "repair.ticket" && s.observedAt <= to).map(subjectKey));
  const statuses = new Map<string, Signal[]>();
  for (const s of signals) {
    if (s.kind !== "repair.status" || s.observedAt > to || !tickets.has(subjectKey(s))) continue;
    statuses.set(subjectKey(s), [...(statuses.get(subjectKey(s)) ?? []), s]);
  }
  const out: ReadySpell[] = [];
  for (const key of [...statuses.keys()].sort()) {
    const list = statuses.get(key)!.sort(byTime);
    list.forEach((s, i) => {
      if (value<{ status: string }>(s).status !== "ready" || !inPeriod(s.observedAt, from, to)) return;
      const next = list[i + 1];
      out.push({ days: daysBetween(s.observedAt, next ? next.observedAt : to), pickedUp: next !== undefined && value<{ status: string }>(next).status === "picked_up" });
    });
  }
  return out;
}

/**
 * Every spell a custom order spent at an unfinished stage that began in the period, as the progress rule
 * counts it: from a stage record to the order's next stage record, in whole days, or to now when there is
 * none yet. Finished stages (ready, delivered, cancelled) aren't judged.
 */
export function customOrderSpells(signals: readonly Signal[], from: string, to: string): { days: number; ended: boolean }[] {
  const orders = new Set(signals.filter((s) => s.kind === "custom.order" && s.observedAt <= to).map(subjectKey));
  const stages = new Map<string, Signal[]>();
  for (const s of signals) {
    if (s.kind !== "custom.stage" || s.observedAt > to || !orders.has(subjectKey(s))) continue;
    stages.set(subjectKey(s), [...(stages.get(subjectKey(s)) ?? []), s]);
  }
  const out: { days: number; ended: boolean }[] = [];
  for (const key of [...stages.keys()].sort()) {
    const list = stages.get(key)!.sort(byTime);
    list.forEach((s, i) => {
      if ((CUSTOM_DONE_STAGES as readonly string[]).includes(value<{ stage: string }>(s).stage) || !inPeriod(s.observedAt, from, to)) return;
      const next = list[i + 1];
      out.push({ days: daysBetween(s.observedAt, next ? next.observedAt : to), ended: next !== undefined });
    });
  }
  return out;
}

/** How many calendar days a custom order had left before its due date when its work left the early stages, or has now. */
interface OrderSlack {
  days: number;
  /** True when the order reached finishing, ready or delivered; false when it is still early in the work. */
  reached: boolean;
}

const REACHED_STAGES: readonly string[] = CUSTOM_LATE_STAGES.filter((stage) => stage !== "cancelled");

/**
 * For each custom order taken in the period, the calendar days before its due date (negative after it) on the day
 * it first reached finishing, ready or delivered: the moment the progress rule stops calling it at risk, counted
 * the way the rule counts days left. An order not there yet is judged by its days left now, as the rule judges it.
 * An order whose latest stage is cancelled is left out, and so is one with no due date the rule can read.
 */
export function customOrderSlack(signals: readonly Signal[], from: string, to: string): OrderSlack[] {
  const records = new Map<string, Signal[]>();
  for (const s of signals) {
    if ((s.kind !== "custom.order" && s.kind !== "custom.stage") || s.observedAt > to) continue;
    records.set(subjectKey(s), [...(records.get(subjectKey(s)) ?? []), s]);
  }
  const out: OrderSlack[] = [];
  for (const key of [...records.keys()].sort()) {
    const list = records.get(key)!.sort(byTime);
    const orders = list.filter((s) => s.kind === "custom.order");
    const stages = list.filter((s) => s.kind === "custom.stage");
    // Taken in the period: its first order record. The due date is the latest one, as the rule reads it.
    if (orders.length === 0 || stages.length === 0 || !inPeriod(orders[0]!.observedAt, from, to)) continue;
    const due = value<{ dueBy?: string }>(orders.at(-1)!).dueBy;
    if (typeof due !== "string" || !DATE.test(due)) continue;
    if (value<{ stage: string }>(stages.at(-1)!).stage === "cancelled") continue;
    const reached = stages.find((s) => REACHED_STAGES.includes(value<{ stage: string }>(s).stage));
    // Days left, as the rule counts them; written 0 - n so a due date reached that day is 0, not -0.
    out.push({ days: 0 - calendarDaysSince(due, reached ? reached.observedAt : to), reached: reached !== undefined });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Clienteling and finance

/** One gap between a VIP's purchases: whole days, as the lapsed-VIP rule counts them, and whether a purchase ended it. */
interface Gap {
  days: number;
  ended: boolean;
}

/**
 * The gaps between purchases of each customer the lapsed-VIP rule would judge: one who consented to marketing
 * and whose purchases read come to VIP_LIFETIME_CENTS or more, as the rule works it out today. A gap is the
 * whole days from one purchase to the next, and belongs to the period its later purchase was made in; purchases
 * at the same moment count once. Then each such customer's days since their last purchase, up to now, because
 * the rule judges every one of them, whenever they last bought.
 */
export function vipGaps(signals: readonly Signal[], from: string, to: string): Gap[] {
  const seen = signals.filter((s) => s.observedAt <= to);
  const consent = new Set(
    [...latestBySubject([...seen], ["customer.profile"]).values()].filter((s) => value<{ marketingConsent?: boolean }>(s).marketingConsent === true).map((s) => s.subject.id),
  );
  const purchases = new Map<string, Signal[]>();
  for (const s of seen) if (s.kind === "sale.customer_purchase") purchases.set(s.subject.id, [...(purchases.get(s.subject.id) ?? []), s]);
  const out: Gap[] = [];
  for (const customer of [...purchases.keys()].sort()) {
    const list = purchases.get(customer)!;
    const lifetime = list.reduce((sum, s) => sum + (value<{ totalCents?: number }>(s).totalCents ?? 0), 0);
    if (!consent.has(customer) || lifetime < VIP_LIFETIME_CENTS) continue;
    const times = [...new Set(list.map((s) => s.observedAt))].sort();
    for (let i = 1; i < times.length; i++) if (inPeriod(times[i]!, from, to)) out.push({ days: daysBetween(times[i - 1]!, times[i]!), ended: true });
    out.push({ days: daysBetween(times.at(-1)!, to), ended: false });
  }
  return out;
}

/** Statuses (Xero's, lowercased) the overdue rule treats as owing nothing; only "paid" means the customer paid. */
const INVOICE_CLOSED = new Set(["paid", "voided", "deleted", "draft"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** How late an invoice was paid, or is so far: whole calendar days past its due date, as the overdue rule counts them. */
interface Lateness {
  days: number;
  paid: boolean;
}

/**
 * Every US dollar invoice due in the period, as the overdue-receivables rule judges invoices: whole calendar
 * days past its due date. An invoice the books showed as owed and then as paid, by a nil balance or a paid
 * status, counts to the first record that showed it paid, and one paid by its due date counts 0. An invoice
 * still owed counts to now. One deleted, voided or left in draft is left out, as is one first seen already paid,
 * since when it was paid isn't known.
 */
export function invoiceLateness(signals: readonly Signal[], to: string, period: { startDay: string; endDay: string }): Lateness[] {
  const byInvoice = new Map<string, Signal[]>();
  for (const s of signals) {
    if ((s.kind !== "receivable.invoice" && s.kind !== "receivable.removed") || s.observedAt > to) continue;
    byInvoice.set(subjectKey(s), [...(byInvoice.get(subjectKey(s)) ?? []), s]);
  }
  type Invoice = { balanceCents?: number | null; dueDate?: string; status?: string; currency?: string };
  const out: (Lateness & { due: string })[] = [];
  for (const key of [...byInvoice.keys()].sort()) {
    const list = byInvoice.get(key)!.sort(byTime);
    let due: string | undefined;
    let owed = false;
    let found: (Lateness & { due: string }) | undefined;
    let dropped = false;
    for (const s of list) {
      const v = s.kind === "receivable.invoice" ? value<Invoice>(s) : undefined;
      const status = v?.status ?? "";
      if (!v || (v.currency ?? "USD") !== "USD" || (INVOICE_CLOSED.has(status) && status !== "paid")) {
        dropped = true;
        break;
      }
      if (typeof v.dueDate === "string" && DATE.test(v.dueDate)) due = v.dueDate;
      if (status === "paid" || v.balanceCents === 0) {
        if (owed && due !== undefined) found = { days: Math.max(0, calendarDaysSince(due, s.observedAt)), paid: true, due };
        else dropped = true;
        break;
      }
      if (typeof v.balanceCents === "number" && v.balanceCents > 0) owed = true;
    }
    if (dropped) continue;
    if (!found) {
      // Still owed: judged as the rule judges it, by its latest record.
      const latest = value<Invoice>(list.at(-1)!);
      if (due === undefined || !(typeof latest.balanceCents === "number" && latest.balanceCents > 0)) continue;
      found = { days: Math.max(0, calendarDaysSince(due, to)), paid: false, due };
    }
    if (found.due >= period.startDay && found.due <= period.endDay) out.push(found);
  }
  return out.map(({ days, paid }) => ({ days, paid }));
}

/** How long a cash sale took to reach the bank: whole days, as the cash-deposits rule counts a sale's age, and whether it has. */
interface DepositLag {
  days: number;
  deposited: boolean;
}

/**
 * For each cash sale in the period, the whole days until the first cash deposit the bank recorded at or after
 * it, or to now when none has come yet. This is the store's rhythm of taking cash to the bank. Whether the
 * amounts match is the cash-deposits rule's own check, so amounts aren't compared here.
 */
export function cashDepositLags(signals: readonly Signal[], from: string, to: string): DepositLag[] {
  const deposits = signals
    .filter((s) => s.kind === "bank.transaction" && s.observedAt <= to && value<{ category?: string; amountCents?: number }>(s).category === "cash_deposit" && (value<{ amountCents?: number }>(s).amountCents ?? 0) > 0)
    .map((s) => s.observedAt)
    .sort();
  return signals
    .filter((s) => s.kind === "payment.cash_received" && inPeriod(s.observedAt, from, to))
    .sort(byTime)
    .map((s) => {
      const next = deposits.find((d) => d >= s.observedAt);
      return { days: daysBetween(s.observedAt, next ?? to), deposited: next !== undefined };
    });
}

// ---------------------------------------------------------------------------
// Leads

/** How long a lead waited for its first reply: open hours to the reply, or, unanswered, to its win, its close or now. */
interface LeadWait {
  hours: number;
  answered: boolean;
}

/**
 * Every lead first seen in the period that needed a first reply, as the lead desk works leads out (see
 * docs/lead-desk.md): open hours on the store's clock from first seen to the store's first answer. A lead that
 * began with the customer booking a time needs no reply and is left out. An unanswered lead counts up to the
 * purchase that won it, else its close, else now.
 */
export function leadReplyWaits(signals: readonly Signal[], from: string, to: string, hours: StoreHours): LeadWait[] {
  // Far enough back to reach the period's start; leads first seen before it are dropped just below.
  const lookbackDays = Math.max(1, Math.ceil((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1);
  return detectLeads(signals, "calibration", to, { storeHours: hours, lookbackDays })
    .filter((l) => l.replyDueAt !== null && inPeriod(l.firstSeenAt, from, to))
    .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.id.localeCompare(b.id))
    .map((l) =>
      l.firstReplyBusinessHours !== null
        ? { hours: l.firstReplyBusinessHours, answered: true }
        : { hours: businessHoursBetween(l.firstSeenAt, l.won?.at ?? l.closedAt ?? to, hours), answered: false },
    );
}

/** One quote's wait for the customer's answer, in whole days. */
interface QuoteWait {
  days: number;
  answered: boolean;
}

/**
 * Every quote sent in the period, as the quote follow-up rule reads quotes (see docs/custom-funnel.md): whole days
 * from when it was first sent to the customer accepting or declining it, or, unanswered, to when it ran out or to now.
 */
export function quoteWaits(signals: readonly Signal[], from: string, to: string): QuoteWait[] {
  return [...readQuotes(signals, to).values()]
    .filter((q) => inPeriod(q.sentAt, from, to))
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.quoteId.localeCompare(b.quoteId))
    .map((q) => {
      const answered = q.state === "accepted" || q.state === "declined";
      return { days: daysBetween(q.sentAt, q.answeredAt ?? to), answered };
    });
}

// ---------------------------------------------------------------------------
// The report

/** The signal kinds each rule's history is read from. */
export const REPLY_KINDS = ["customer.touch", "customer.identity", "sale.customer_purchase"] as const;
/** Bench's history also holds the repair tickets and custom orders the repairs and custom-order rules read. */
export const BENCH_KINDS = ["bench.job", "bench.stage", "repair.ticket", "repair.status", "custom.order", "custom.stage"] as const;
export const STOCK_KINDS = ["inventory.received", "inventory.adjusted", "sale.line", "sale.return_line"] as const;
/** The lapsed-VIP rule's: who consented, and what each customer bought. */
export const CUSTOMER_KINDS = ["customer.profile", "sale.customer_purchase"] as const;
/** The cash-deposits and overdue-receivables rules': cash taken, the bank's records, and invoices. */
export const FINANCE_KINDS = ["payment.cash_received", "bank.transaction", "receivable.invoice", "receivable.removed"] as const;

export interface ThresholdInput {
  replySignals: Signal[];
  benchSignals: Signal[];
  stockSignals: Signal[];
  /** CUSTOMER_KINDS. Absent: none. */
  customerSignals?: Signal[];
  /** FINANCE_KINDS. Absent: none. */
  financeSignals?: Signal[];
  /** Completed sales from PACE_BASELINE_WEEKS weeks before the period to now, for SALES_PACE_ALERT_PERCENT. Absent: none. */
  saleEvents?: readonly StoredEvent[];
  /** The store day of the first sale the instance has, so a week before it isn't read as a week without sales. */
  firstSaleDay?: string | null;
  /** LEAD_SIGNAL_KINDS, for LEAD_REPLY_TARGET_HOURS. Absent: none. */
  leadSignals?: Signal[];
  /** Ad platforms' daily campaign rows over the period, for MARKETING_NO_SALES_DAYS, with saleEvents. Absent: none. */
  adEvents?: readonly StoredEvent[];
  /** CUSTOM_QUOTE_SIGNAL_KINDS, for CUSTOM_QUOTE_FOLLOWUP_DAYS. Absent: none. */
  quoteSignals?: Signal[];
  /**
   * For REVIEW_ASK_DAYS: reviews in the period, online orders from REVIEW_LINK_DAYS before it, and the custom order and
   * repair signals (BENCH_KINDS has them). Customers are linked through replySignals' identity links. Absent: none.
   */
  reviewEvents?: readonly StoredEvent[];
  reviewOrderEvents?: readonly StoredEvent[];
  /** Stock readings (product.updated and inventory.counted) from a year before the period to now, for PRODUCT_COVER_DAYS. Absent: none. */
  stockEvents?: readonly StoredEvent[];
  /** Days from each money list mark in the period to its first outcome, for MONEY_RESULT_DAYS. Absent: none. */
  moneyResultLags?: readonly number[];
  /** Each website funnel step's week-over-week drop in percent, for FUNNEL_DROP_ALERT_PERCENT. Absent: none. */
  funnelDrops?: readonly number[];
  /** Won custom deals' values in cents, for QUALITY_LEAD_MIN_CENTS. Absent: none. */
  wonDealValues?: readonly number[];
  /** Booking events from APPOINTMENT_HISTORY_DAYS before the period to now, for APPOINTMENT_CONVERSION_DAYS. Absent: none. */
  appointmentEvents?: readonly StoredEvent[];
  /** Campaign sends (Mailchimp campaigns and audience members, Attentive messages) from before the period to now, for AUDIENCE_COOLDOWN_DAYS. Absent: none. */
  campaignEvents?: readonly StoredEvent[];
  /** Returns, refunds and sales in the period, for RETURN_RATE_ALERT_PERCENT. Absent: none. */
  returnEvents?: readonly StoredEvent[];
  /** The catalog and supplier invoice lines (PRICE_CATALOG_TYPES, PRICE_SUPPLIER_TYPES) from a year before the period to now, for PRICE_TARGET_MARGIN_PERCENT with saleEvents. Absent: none. */
  costEvents?: readonly StoredEvent[];
  /** Days from sale to first redemption of each gift card sold in the period and matched to its redemption, for GIFT_CARD_NUDGE_DAYS. Absent: none. */
  giftCardDays?: readonly number[];
  /** Days each purchase in the period that names its lot was held until settled, for GOLD_HOLD_DAYS. Absent: none. */
  goldHeld?: readonly number[];
  /** Days past its promised day each repair finished late in the period came in, for REPAIR_LATE_GRACE_DAYS. Absent: none. */
  repairLateness?: readonly number[];
  /** Days past its expected date each purchase order received late in the period came in, for PO_LATE_GRACE_DAYS. Absent: none. */
  poLateness?: readonly number[];
  /** The store's weekly stock-to-sales in its best-selling months of the period, for OTB_STOCK_TO_SALES. Absent: none. */
  otbRatios?: readonly number[];
  /** Days from each purchase order created in the period to its receipt, for OTB_MONTHS. Absent: none. */
  otbLeadDays?: readonly number[];
  /** Days from memo date to due-back day of each memo in the period whose system gives its own, for MEMO_TERM_DAYS. Absent: none. */
  memoTerms?: readonly number[];
  /** Customer value's channel cohort sizes in the period and its year-old customers' spread, for CUSTOMER_VALUE_MIN_COHORT. Absent: none. */
  cohorts?: { sizes: readonly number[]; cv: number | null };
  settings: ThresholdSettings;
  now: string;
  days: number;
  truncated?: boolean;
}

/** The period: whole store days, the last of them today, up to now. */
export function thresholdPeriod(now: string, days: number, timeZone: string): ThresholdReport["period"] {
  const endDay = localDay(Date.parse(now), timeZone);
  const startDay = addDays(endDay, -(days - 1));
  return { startDay, endDay, timeZone, from: dayBounds(startDay, timeZone).from, to: new Date(Date.parse(now)).toISOString(), days };
}

/** Suggestions from signals already read. Pure: the same signals, settings and time give the same report. */
export function suggestThresholds(input: ThresholdInput): ThresholdReport {
  const { settings, now } = input;
  const period = thresholdPeriod(now, input.days, settings.storeHours.timeZone);
  const { from, to } = period;
  const suggestions: ThresholdSuggestion[] = [];

  const waits = replyWaits(input.replySignals, from, to, settings.storeHours);
  suggestions.push(
    suggestion({
      setting: "AWAITING_REPLY_HOURS",
      unit: "business hours",
      current: settings.awaitingReplyHours ?? REPLY_BUSINESS_HOURS,
      sample: waits.filter((w) => w.answered).map((w) => w.hours),
      judged: waits.map((w) => w.hours),
      raises: (hours, threshold) => hours >= threshold,
      suggest: (p90) => clamp(Math.ceil(p90), REPLY_HOURS_RANGE),
      shown: round1,
      what: "customer waits for a reply",
      basis: `Open hours, on the store's clock, from a customer's first unanswered message to the store's answer on any channel, for waits that started in the period and were answered; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, rounded up to a whole hour.`,
      tooFew: "answered customer waits",
    }),
  );

  const stints = benchStints(input.benchSignals, from, to);
  for (const stage of LIMIT_STAGES) {
    const here = stints.filter((s) => s.stage === stage);
    suggestions.push(
      suggestion({
        setting: "BENCH_STAGE_LIMIT_DAYS",
        stage,
        unit: "days",
        current: settings.bench?.stageLimitDays?.[stage] ?? BENCH_STAGE_LIMIT_DAYS[stage],
        sample: here.filter((s) => s.ended).map((s) => s.days),
        judged: here.map((s) => s.days),
        raises: (days, limit) => days > limit,
        suggest: (p90) => clamp(Math.ceil(p90), STAGE_DAYS_RANGE),
        shown: (n) => n,
        what: `spells ${stage === "on_hold" ? "on hold" : `in ${STAGE_NAMES[stage]}`}`,
        basis: `Whole days bench jobs spent ${stage === "on_hold" ? "on hold" : `in ${STAGE_NAMES[stage]}`} before moving on, for spells that started in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, at least 1 day.`,
        tooFew: `finished spells ${stage === "on_hold" ? "on hold" : `in ${STAGE_NAMES[stage]}`}`,
      }),
    );
  }

  const losses = metalLosses(input.benchSignals, from, to);
  const tolerance = settings.bench?.metalLossShare ?? BENCH_METAL_LOSS_SHARE;
  const share = (l: { loss: number; issued: number }) => l.loss / l.issued;
  suggestions.push(
    suggestion({
      setting: "BENCH_METAL_LOSS_PERCENT",
      unit: "percent",
      current: round1(tolerance * 100),
      sample: losses.filter((l) => l.final).map((l) => share(l) * 100),
      judged: losses,
      // The rule compares grams to the milligram, so the same comparison is made here.
      raises: (l, percent) => l.loss > mg(l.issued * (percent / 100)),
      // Rounded to a millionth first, so 3.0000000001 from floating point isn't taken up to 3.1.
      suggest: (p90) => clamp(Math.ceil(Math.round(p90 * 1e6) / 1e5) / 10, LOSS_PERCENT_RANGE),
      shown: (n) => Math.round(n * 100) / 100,
      what: "bench jobs weighed",
      basis: `Metal lost across a finished job's stages, as a percent of the most issued to it, for jobs last weighed in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, rounded up to a tenth of a percent.`,
      tooFew: "finished bench jobs weighed in and out",
    }),
  );

  const limits = settings.retailLimits ?? {};
  const sittings = stockSittings(input.stockSignals, from, to);
  suggestions.push(
    suggestion({
      setting: "INVENTORY_AGED_DAYS",
      unit: "days",
      current: limits.inventoryAgedDays ?? INVENTORY_AGED_DAYS,
      sample: sittings.filter((s) => s.sold).map((s) => s.days),
      judged: sittings.map((s) => s.days),
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), AGED_DAYS_RANGE),
      shown: (n) => n,
      what: "pieces sold in the period or on hand now",
      basis: `Whole days a piece had sat in stock, since it was first received or last sold, at the moment it sold, for sales in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, at least 1 day.`,
      tooFew: "sales of stock received before them",
    }),
  );

  const unclaimed = limits.repairUnclaimedDays ?? REPAIR_UNCLAIMED_DAYS;
  const ready = readySpells(input.benchSignals, from, to);
  suggestions.push(
    suggestion({
      setting: "REPAIR_PICKUP_REMINDER_DAYS",
      unit: "days",
      current: limits.repairPickupReminderDays ?? REPAIR_PICKUP_REMINDER_DAYS,
      sample: ready.filter((r) => r.pickedUp).map((r) => r.days),
      judged: ready.map((r) => r.days),
      raises: (days, limit) => days >= limit,
      // Below the final notice, which the instance's configuration requires.
      suggest: (p90) => clamp(Math.ceil(p90), { min: PICKUP_DAYS_RANGE.min, max: Math.min(PICKUP_DAYS_RANGE.max, unclaimed - 1) }),
      shown: (n) => n,
      what: "finished repairs waiting for pickup",
      basis: `Whole days a finished repair waited from being marked ready to being picked up, for repairs marked ready in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, at least 1 day and less than REPAIR_UNCLAIMED_DAYS.`,
      tooFew: "repairs picked up after being marked ready",
    }),
  );

  const orderSpells = customOrderSpells(input.benchSignals, from, to);
  suggestions.push(
    suggestion({
      setting: "CUSTOM_ORDER_STALLED_DAYS",
      unit: "days",
      current: limits.customOrderStalledDays ?? CUSTOM_ORDER_STALLED_DAYS,
      sample: orderSpells.filter((o) => o.ended).map((o) => o.days),
      judged: orderSpells.map((o) => o.days),
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), STALLED_DAYS_RANGE),
      shown: (n) => n,
      what: "custom order stages",
      basis: `Whole days a custom order spent at an unfinished stage before its next stage was recorded, for stages entered in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, at least 1 day.`,
      tooFew: "finished custom order stages",
    }),
  );

  const slack = customOrderSlack(input.benchSignals, from, to);
  suggestions.push(
    suggestion({
      setting: "CUSTOM_ORDER_AT_RISK_DAYS",
      unit: "days",
      current: limits.customOrderAtRiskDays ?? CUSTOM_ORDER_AT_RISK_DAYS,
      sample: slack.filter((o) => o.reached).map((o) => o.days),
      judged: slack.map((o) => o.days),
      // The rule raises an order still early in the work with this many days left, or fewer.
      raises: (days, limit) => days <= limit,
      suggest: (p10) => clamp(p10, AT_RISK_DAYS_RANGE),
      tail: "low",
      shown: (n) => n,
      what: "custom orders taken in the period",
      basis: `Calendar days before its due date that a custom order first reached finishing, ready or delivered, for orders taken in the period; a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, so an order is raised once it is running later than nine in ten of the store's orders did, from 1 to 90 days.`,
      tooFew: "custom orders that reached finishing",
    }),
  );

  const gaps = vipGaps(input.customerSignals ?? [], from, to);
  suggestions.push(
    suggestion({
      setting: "VIP_LAPSED_DAYS",
      unit: "days",
      current: limits.vipLapsedDays ?? VIP_LAPSED_DAYS,
      sample: gaps.filter((g) => g.ended).map((g) => g.days),
      judged: gaps.map((g) => g.days),
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), LAPSED_DAYS_RANGE),
      shown: (n) => n,
      what: "gaps between VIP purchases, and VIPs' days since their last",
      basis: `Whole days between one purchase and the next by a customer the lapsed-VIP rule treats as a VIP, for purchases in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from 30 to 1825 days.`,
      tooFew: "gaps between VIP purchases",
    }),
  );

  const invoices = invoiceLateness(input.financeSignals ?? [], to, period);
  suggestions.push(
    suggestion({
      setting: "INVOICE_OVERDUE_DAYS",
      unit: "days",
      current: limits.invoiceOverdueDays ?? INVOICE_OVERDUE_DAYS,
      sample: invoices.filter((i) => i.paid).map((i) => i.days),
      judged: invoices.map((i) => i.days),
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), OVERDUE_DAYS_RANGE),
      shown: (n) => n,
      what: "US dollar invoices due in the period",
      basis: `Whole calendar days past its due date a US dollar invoice was paid, 0 when paid by then, for invoices due in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, at least 1 day.`,
      tooFew: "invoices paid after the books showed them owed",
    }),
  );

  const lags = cashDepositLags(input.financeSignals ?? [], from, to);
  suggestions.push(
    suggestion({
      setting: "CASH_DEPOSIT_LAG_DAYS",
      unit: "days",
      current: limits.cashDepositLagDays ?? CASH_DEPOSIT_LAG_DAYS,
      sample: lags.filter((l) => l.deposited).map((l) => l.days),
      judged: lags.map((l) => l.days),
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), DEPOSIT_LAG_RANGE),
      shown: (n) => n,
      what: "cash sales in the period",
      basis: `Whole days from a cash sale to the first cash deposit the bank recorded after it, for cash sales in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from 1 to 14 days.`,
      tooFew: "cash sales followed by a cash deposit",
    }),
  );

  // Whole days only: today isn't over, and the alert's normal is a whole weekday's.
  const shares = dailyPaceShares(input.saleEvents ?? [], period.timeZone, period.startDay, addDays(period.endDay, -1), input.firstSaleDay ?? null);
  suggestions.push(
    suggestion({
      setting: "SALES_PACE_ALERT_PERCENT",
      unit: "percent",
      current: settings.salesPaceAlertPercent ?? PACE_ALERT_SHARE * 100,
      sample: shares.map((d) => d.share * 100),
      judged: shares.map((d) => d.share * 100),
      // The alert is raised below the percent, so the worst tenth of the store's days sit under the suggestion.
      raises: (pct, limit) => pct < limit,
      suggest: (p10) => clamp(Math.floor(p10), PACE_PERCENT_RANGE),
      tail: "low",
      shown: round1,
      what: `${PACE_FOCUS_CHANNEL} sales days with a normal to compare with`,
      basis: `Each whole day's ${PACE_FOCUS_CHANNEL} sales as a percent of the same weekday's average over the ${PACE_BASELINE_WEEKS} weeks before it, for days in the period with enough history and orders; a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, so the alert would have been raised on the worst tenth of the store's days, from 10 to 90 percent. The alert itself compares part of a day, which swings more.`,
      tooFew: `${PACE_FOCUS_CHANNEL} sales days with enough history to compare`,
    }),
  );

  const leadWaits = leadReplyWaits(input.leadSignals ?? [], from, to, settings.storeHours);
  suggestions.push(
    suggestion({
      setting: "LEAD_REPLY_TARGET_HOURS",
      unit: "business hours",
      current: settings.leadReplyTargetHours ?? LEAD_REPLY_TARGET_HOURS,
      sample: leadWaits.filter((w) => w.answered).map((w) => w.hours),
      judged: leadWaits.map((w) => w.hours),
      // A lead goes past due once its wait passes the target.
      raises: (hours, target) => hours > target,
      suggest: (p90) => clamp(Math.ceil(p90), REPLY_HOURS_RANGE),
      shown: round1,
      what: "new leads that needed a first reply",
      basis: `Open hours, on the store's clock, from when the lead desk first saw a new inquiry (a form, a message, a missed call) to the store's first answer, for leads first seen in the period and answered; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, rounded up to a whole hour, from 1 to 72. It is what the store manages now; a shorter target can be the better goal.`,
      tooFew: "answered leads",
    }),
  );

  // Whole days only, as the rule counts them: today's spend and orders are still coming in.
  const dry = noSalesRunLengths(input.adEvents ?? [], input.saleEvents ?? [], period.timeZone, period.startDay, addDays(period.endDay, -1));
  suggestions.push(
    suggestion({
      setting: "MARKETING_NO_SALES_DAYS",
      unit: "days",
      current: settings.marketingNoSalesDays ?? MARKETING_NO_SALES_DAYS,
      sample: dry.filter((r) => r.ended).map((r) => r.days),
      judged: dry.map((r) => r.days),
      raises: (days, limit) => days >= limit,
      // One day past the usual dry spell that still ended in a sale, from 2 to 56.
      suggest: (p90) => clamp(Math.ceil(p90) + 1, NO_SALES_DAYS_RANGE),
      shown: (n) => n,
      what: "runs of paid ad spend days with no order traced to the channel",
      basis: `Days in a row a paid ad channel spent with no order the store could trace to it, for runs in the period that ended with a traced order; a suggestion is one day more than the ${THRESHOLD_PERCENTILE * 100}th percentile, from 2 to 56, so the signal is raised only once spend has gone longer without a sale than the store's spend usually does before one.`,
      tooFew: "dry spells of ad spend that ended with a traced order",
    }),
  );

  const quotes = quoteWaits(input.quoteSignals ?? [], from, to);
  suggestions.push(
    suggestion({
      setting: "CUSTOM_QUOTE_FOLLOWUP_DAYS",
      unit: "days",
      current: limits.customQuoteFollowUpDays ?? CUSTOM_QUOTE_FOLLOWUP_DAYS,
      sample: quotes.filter((q) => q.answered).map((q) => q.days),
      judged: quotes.map((q) => q.days),
      // The rule raises a quote once it has waited this many days with no answer.
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), QUOTE_FOLLOWUP_RANGE),
      shown: (n) => n,
      what: "custom quotes sent in the period",
      basis: `Whole days from a custom quote being sent to the customer accepting or declining it, for quotes sent in the period and answered; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from 1 to 30 days, so a quote is followed up once it has waited longer than nine in ten of the store's answered quotes took.`,
      tooFew: "custom quotes the customer answered",
    }),
  );

  const links = customerLinks(input.replySignals);
  const reviewGaps = reviewAskGaps({
    reviews: { events: input.reviewEvents ?? [], truncated: false },
    orders: { events: input.reviewOrderEvents ?? [], truncated: false },
    signals: input.benchSignals,
    customerOf: (ref) => links.find(ref),
    from,
    to,
  });
  suggestions.push(
    suggestion({
      setting: "REVIEW_ASK_DAYS",
      unit: "days",
      current: settings.reviewAskDays ?? REVIEW_ASK_DAYS,
      sample: reviewGaps,
      judged: reviewGaps,
      // An ask window this long would have come before the review: the customer was on the list when they wrote it.
      raises: (days, limit) => days <= limit,
      suggest: (p90) => clamp(Math.ceil(p90), REVIEW_ASK_RANGE),
      shown: (n) => n,
      what: "reviews written within the window after a delivery or pickup",
      basis: `Whole days from a customer's online order being delivered (or shipped, plus the days it takes to arrive), custom order picked up or repair collected to the review they wrote, for reviews in the period that name their customer (Judge.me and Yotpo do) with a handover up to ${REVIEW_LINK_DAYS} days before; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from 1 to 30 days, so the ask list keeps a customer for about as long as nine in ten of the store's own reviewers took to write unasked.`,
      tooFew: "reviews linked to a delivery or pickup",
    }),
  );
  // How long the store's pieces stayed sold out before they were back: a reorder placed with less cover than that
  // arrives after the piece has sold out.
  const outs = stockOutSpells(input.stockEvents ?? [], from, to);
  suggestions.push(
    suggestion({
      setting: "PRODUCT_COVER_DAYS",
      unit: "days",
      current: settings.productCoverDays ?? PRODUCT_COVER_DAYS,
      sample: outs.filter((o) => o.ended).map((o) => o.days),
      judged: outs.map((o) => o.days),
      raises: (days, limit) => days > limit,
      suggest: (p90) => clamp(Math.ceil(p90), PRODUCT_COVER_DAYS_RANGE),
      shown: (n) => n,
      what: "times a piece sold out and stayed out longer than the cover limit",
      basis: `Whole days a piece stayed sold out, from a stock reading at or under zero to the next one above it, for pieces that sold out in the period and came back; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${PRODUCT_COVER_DAYS_RANGE.min} to ${PRODUCT_COVER_DAYS_RANGE.max} days, so a strong seller is raised with as many days of cover as nine in ten of the store's restocks took.`,
      tooFew: "pieces that sold out and came back in stock",
    }),
  );
  // What the pieces the store sells online sell for: a piece in the case worth at least what nine in ten of them sold
  // for is the kind of piece that sells online, so it is worth raising when it isn't on the website.
  const online = onlineSaleValues(input.saleEvents ?? [], from, to);
  suggestions.push(
    suggestion({
      setting: "CATALOG_GAP_MIN_CENTS",
      unit: "cents",
      current: settings.catalogGapMinCents ?? CATALOG_GAP_MIN_CENTS,
      sample: online,
      judged: online,
      raises: (cents, limit) => cents >= limit,
      suggest: (p10) => clamp(Math.max(1, Math.round(p10 / 1000)) * 1000, CATALOG_GAP_MIN_CENTS_RANGE),
      tail: "low",
      shown: (n) => Math.round(n),
      what: "pieces sold online in the period worth at least the limit",
      basis: `The price of each piece sold online in the period (a completed online sale's line, at its unit price); a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded to $10, from $${CATALOG_GAP_MIN_CENTS_RANGE.min / 100} to $${CATALOG_GAP_MIN_CENTS_RANGE.max / 100}, so a piece in stock but not on the website is raised when it is worth at least what nine in ten of the store's online sales were.`,
      tooFew: "pieces sold online",
    }),
  );

  // How long the store's kept consults took to turn into a sale or a quote: a window shorter than that counts a consult
  // that did convert as one that didn't.
  const consultLags = appointmentConversionLags(input.appointmentEvents ?? [], [...(input.replySignals ?? []), ...(input.quoteSignals ?? [])], from, to, now, settings.storeHours.timeZone);
  suggestions.push(
    suggestion({
      setting: "APPOINTMENT_CONVERSION_DAYS",
      unit: "days",
      current: settings.appointmentConversionDays ?? APPOINTMENT_CONVERSION_DAYS,
      sample: consultLags,
      judged: consultLags,
      raises: (days, limit) => days > limit,
      suggest: (p90) => clamp(Math.ceil(p90), APPOINTMENT_CONVERSION_DAYS_RANGE),
      shown: (n) => n,
      what: "kept consults that converted after the window, so are counted as not converted",
      basis: `Whole days from a consult kept in the period (an Acuity Scheduling or Calendly booking neither cancelled nor a no-show) to the customer's first sale or quote, matched by identity, within ${APPOINTMENT_CALIBRATION_LINK_DAYS} days; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${APPOINTMENT_CONVERSION_DAYS_RANGE.min} to ${APPOINTMENT_CONVERSION_DAYS_RANGE.max} days, so the conversion window takes in nine in ten of the store's own consults that converted.`,
      tooFew: "kept consults followed by a sale or a quote",
    }),
  );
  // How long what the money list's entries marked done brought in took: a window shorter than that counts an entry that
  // did work as one that didn't.
  const resultLags = [...(input.moneyResultLags ?? [])];
  suggestions.push(
    suggestion({
      setting: "MONEY_RESULT_DAYS",
      unit: "days",
      current: settings.moneyResultDays ?? MONEY_RESULT_DAYS,
      sample: resultLags,
      judged: resultLags,
      raises: (days, limit) => days > limit,
      suggest: (p90) => clamp(Math.ceil(p90), MONEY_RESULT_DAYS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "money list entries marked done whose outcome came after the window, so are counted as not converted",
      basis: `Days from each money list entry marked done in the period to the first outcome its source stands for (a sale, a payment, an accepted quote, a booking, a listing), matched by identity or its record, within ${MONEY_RESULT_CALIBRATION_DAYS} days; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${MONEY_RESULT_DAYS_RANGE.min} to ${MONEY_RESULT_DAYS_RANGE.max} days, so the results window takes in nine in ten of the store's own outcomes.`,
      tooFew: "money list entries marked done followed by their outcome",
    }),
  );

  // How far apart the store's own campaigns reach the same customer: a cooldown longer than that keeps most of its
  // customers out of every audience, so the suggestion holds back only the closest tenth of its repeat sends.
  const sendLinks = customerLinks(input.replySignals);
  const sendGaps = campaignGaps({ events: input.campaignEvents ?? [], truncated: false }, from, to, (ref) => sendLinks.find(ref));
  suggestions.push(
    suggestion({
      setting: "AUDIENCE_COOLDOWN_DAYS",
      unit: "days",
      current: settings.audienceCooldownDays ?? AUDIENCE_COOLDOWN_DAYS,
      sample: sendGaps,
      judged: sendGaps,
      raises: (days, limit) => days < limit,
      suggest: (p10) => clamp(Math.max(1, Math.floor(p10)), AUDIENCE_COOLDOWN_DAYS_RANGE),
      tail: "low",
      shown: (n) => n,
      what: "repeat campaigns to a customer the cooldown would have held back",
      basis: `Days between two campaigns that reached the same customer, matched by identity, for repeat sends in the period (Mailchimp campaigns to an audience and Attentive one-time messages; Klaviyo's figures don't say who a campaign reached); a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded down to a whole day, from ${AUDIENCE_COOLDOWN_DAYS_RANGE.min} to ${AUDIENCE_COOLDOWN_DAYS_RANGE.max}, so the cooldown holds back only the closest tenth of the store's own repeat sends.`,
      tooFew: "repeat campaigns to the same customer",
    }),
  );

  // How far ahead of each peak the store's own season orders come in: the plan should show up early enough to reorder
  // (SEASON_REORDER_DAYS before the window) for nine in ten of them.
  const leads = seasonOrderLeads(input.saleEvents ?? [], settings.seasonCalendar ?? SEASON_EVENTS, period.timeZone, period.startDay, period.endDay);
  suggestions.push(
    suggestion({
      setting: "SEASON_LEAD_DAYS",
      unit: "days",
      current: settings.seasonLeadDays ?? SEASON_LEAD_DAYS,
      sample: leads,
      judged: leads,
      raises: (days, limit) => days + SEASON_REORDER_DAYS > limit,
      suggest: (p90) => clamp(Math.ceil(p90) + SEASON_REORDER_DAYS, SEASON_LEAD_DAYS_RANGE),
      shown: (n) => n,
      what: "season orders that came in too soon after the plan showed up to reorder for them",
      basis: `Days before its peak each order in a season window came in (from the window's first day to the peak), for peaks of the store's calendar in the period; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile plus the ${SEASON_REORDER_DAYS} days a reorder needs, from ${SEASON_LEAD_DAYS_RANGE.min} to ${SEASON_LEAD_DAYS_RANGE.max} days, so the plan shows up in time to restock for nine in ten of the season's orders.`,
      tooFew: "orders in a season window",
    }),
  );

  // Pairings: the pairs above chance in the first half of the period that weren't in the second are coincidences, and the
  // minimum should keep nine in ten of them out; the window should hold twice the time nine in ten customers take to come
  // back for their next piece, so a follow-on that starts in it is seen through.
  const pairingVisits = visitsFromSales(
    (input.saleEvents ?? []).filter((e) => e.occurredAt >= period.from && e.occurredAt < period.to),
    period.timeZone,
    pairingCategories({ events: input.stockEvents ?? [], truncated: false }, now).categoryOf,
  );
  const chance = pairingCoincidences(pairingVisits, period.startDay, period.endDay);
  suggestions.push(
    suggestion({
      setting: "PAIRING_MIN_ORDERS",
      unit: "visits",
      current: settings.pairingMinOrders ?? PAIRING_MIN_ORDERS,
      sample: chance.coincidences,
      judged: chance.judged,
      raises: (pair, limit) => !pair.held && pair.count >= limit,
      suggest: (p90) => clamp(Math.ceil(p90) + 1, PAIRING_MIN_ORDERS_RANGE),
      shown: (n) => n,
      what: "coincidences that would show: pairs above chance in the first half of the period that weren't in the second",
      basis: `For each pair of pieces or categories bought together twice or more in the first half of the period with a lift of 1.5 or more, whether it still had one in the second half; the visits together of those that didn't are coincidences, and a suggestion is one more than their ${THRESHOLD_PERCENTILE * 100}th percentile, from ${PAIRING_MIN_ORDERS_RANGE.min} to ${PAIRING_MIN_ORDERS_RANGE.max}, so nine in ten coincidences never show.`,
      tooFew: "pairs above chance in the first half of the period that weren't in the second",
    }),
  );
  const returnLags = pairingReturnLags(pairingVisits, period.startDay, period.endDay);
  suggestions.push(
    suggestion({
      setting: "PAIRING_WINDOW_DAYS",
      unit: "days",
      current: settings.pairingWindowDays ?? PAIRING_WINDOW_DAYS,
      sample: returnLags,
      judged: returnLags,
      raises: (days, limit) => days * 2 > limit,
      suggest: (p90) => clamp(Math.ceil((p90 * 2) / 30) * 30, PAIRING_WINDOW_DAYS_RANGE),
      shown: (n) => n,
      what: "customers' next purchases the window is too short to see twice over",
      basis: `Days from each known customer's first purchase in the period to their next; a suggestion is twice the ${THRESHOLD_PERCENTILE * 100}th percentile, rounded up to 30 days, from ${PAIRING_WINDOW_DAYS_RANGE.min} to ${PAIRING_WINDOW_DAYS_RANGE.max}, so a follow-on that starts in the window is seen through for nine in ten customers. A period shorter than the store's return time can only show the shorter returns: read a longer one.`,
      tooFew: "customers who came back for a second purchase",
    }),
  );

  // How far the store's own funnel steps fall from one week to the next: an alert below most of those drops fires on an
  // ordinary week, so the suggestion fires only on the worst tenth.
  const drops = [...(input.funnelDrops ?? [])];
  suggestions.push(
    suggestion({
      setting: "FUNNEL_DROP_ALERT_PERCENT",
      unit: "percent",
      current: settings.funnelDropAlertPercent ?? FUNNEL_DROP_ALERT_PERCENT,
      sample: drops,
      judged: drops,
      raises: (drop, limit) => drop >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), FUNNEL_DROP_ALERT_PERCENT_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "weeks a website funnel step would be raised as a drop",
      basis: `For each whole week in the period and each website funnel step with ${FUNNEL_MIN_ENTRIES} or more entries that week and the week before, how far its conversion fell against the week before, in percent (a rise is a negative drop); a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${FUNNEL_DROP_ALERT_PERCENT_RANGE.min} to ${FUNNEL_DROP_ALERT_PERCENT_RANGE.max}, so only the worst tenth of the store's own weeks raise an alert.`,
      tooFew: "weeks of website funnel steps with enough entries to compare",
    }),
  );

  // The store's own won custom deals: a quality line at the low tenth of them counts a lead budgeting what nine in ten
  // of the store's wins came to, so a lead that looks like a typical win is quality and one far below isn't.
  const won = [...(input.wonDealValues ?? [])];
  suggestions.push(
    suggestion({
      setting: "QUALITY_LEAD_MIN_CENTS",
      unit: "cents",
      current: settings.qualityLeadMinCents ?? QUALITY_LEAD_MIN_CENTS,
      sample: won,
      judged: won,
      // A won deal at or above the line would have counted as a quality lead on its value.
      raises: (cents, limit) => cents >= limit,
      suggest: (p10) => clamp(Math.floor(p10 / 10_000) * 10_000, QUALITY_LEAD_MIN_CENTS_RANGE),
      tail: "low",
      shown: (n) => Math.round(n),
      what: "won custom deals whose value would count as a quality lead",
      basis: `The won value (the order's amount, else the accepted quote's) of each custom deal whose deposit came in during the period; a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded down to $100, from ${QUALITY_LEAD_MIN_CENTS_RANGE.min} to ${QUALITY_LEAD_MIN_CENTS_RANGE.max} cents, so a custom lead budgeting or quoted at what nine in ten of the store's own wins came to counts as quality.`,
      tooFew: "won custom deals",
    }),
  );

  // The store's own sold margins: a target under nine in ten of them flags only the pieces priced thinner than the store
  // usually sells, so the suggestion is the 10th percentile.
  const margins = soldMargins({ catalog: input.costEvents ?? [], suppliers: input.costEvents ?? [], sales: input.saleEvents ?? [], timeZone: period.timeZone, from: period.from, to: period.to });
  suggestions.push(
    suggestion({
      setting: "PRICE_TARGET_MARGIN_PERCENT",
      unit: "percent",
      current: settings.priceTargetMarginPercent ?? PRICE_TARGET_MARGIN_PERCENT,
      sample: margins,
      judged: margins,
      // The price check flags a piece whose margin is under the target.
      raises: (margin, limit) => margin < limit,
      suggest: (p10) => clamp(Math.floor(p10), PRICE_TARGET_MARGIN_PERCENT_RANGE),
      tail: "low",
      shown: round1,
      what: "units sold in the period whose cost is known",
      basis: `The margin of each unit sold in the period whose cost is known ((its price after discount − its cost) ÷ its price); a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, so the price check flags only pieces priced thinner than nine in ten of the store's own sales, from ${PRICE_TARGET_MARGIN_PERCENT_RANGE.min} to ${PRICE_TARGET_MARGIN_PERCENT_RANGE.max} percent. It describes what the store sells at, not what it should: a higher target can be the right call.`,
      tooFew: "units sold with a known cost",
    }),
  );

  // How far above the store's own return rate its pieces run: a hotspot line below most of them flags pieces that are
  // only ordinary for this store, so the suggestion flags only the top tenth.
  const excess = returnRateExcessSample(input.returnEvents ?? [], [], from, new Date(Date.parse(to) + 1).toISOString(), now);
  suggestions.push(
    suggestion({
      setting: "RETURN_RATE_ALERT_PERCENT",
      unit: "percent",
      current: settings.returnRateAlertPercent ?? RETURN_RATE_ALERT_PERCENT,
      sample: excess,
      judged: excess,
      raises: (above, limit) => above >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), RETURN_RATE_ALERT_PERCENT_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "pieces flagged as returns hotspots",
      basis: `For each SKU with ${RETURN_MIN_VOLUME} or more units sold in the period, how far its return rate (units returned over units sold) runs above the store's own, in percent, among those above it; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${RETURN_RATE_ALERT_PERCENT_RANGE.min} to ${RETURN_RATE_ALERT_PERCENT_RANGE.max}, so only the tenth of pieces furthest above the store's rate are hotspots.`,
      tooFew: "pieces with 5 or more sold and a return rate above the store's",
    }),
  );

  // Days from a gift card's sale to its first redemption: a nudge age below most of them reminds holders who were coming
  // in anyway, so the suggestion nudges only the tenth slower than the store's usual.
  const giftCardDays = [...(input.giftCardDays ?? [])];
  suggestions.push(
    suggestion({
      setting: "GIFT_CARD_NUDGE_DAYS",
      unit: "days",
      current: settings.giftCardNudgeDays ?? GIFT_CARD_NUDGE_DAYS,
      sample: giftCardDays,
      judged: giftCardDays,
      raises: (days, limit) => days >= limit,
      suggest: (p90) => clamp(Math.ceil(p90), GIFT_CARD_NUDGE_DAYS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "gift cards that would have been listed to nudge before their first redemption",
      basis: `Days from each gift card's sale in the period to its first redemption, for cards matched to it by the card itself, its recipient or its buyer (not by allocation); a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${GIFT_CARD_NUDGE_DAYS_RANGE.min} to ${GIFT_CARD_NUDGE_DAYS_RANGE.max} days, so a card is listed to nudge only once it is slower than nine in ten of the store's cards.`,
      tooFew: "gift cards sold and redeemed",
    }),
  );

  // Open to buy's stock-to-sales: the stock the store carried each week of its best-selling months over a month of that
  // week's sales. A target above nearly all of them plans more stock than the store needed even at its best.
  const ratios = [...(input.otbRatios ?? [])];
  suggestions.push(
    suggestion({
      setting: "OTB_STOCK_TO_SALES",
      unit: "ratio",
      current: settings.otbStockToSales ?? OTB_STOCK_TO_SALES,
      sample: ratios,
      judged: ratios,
      raises: (ratio, limit) => ratio > limit,
      suggest: (p90) => clamp(Math.round(p90 * 10) / 10, OTB_STOCK_TO_SALES_RANGE),
      shown: (n) => Math.round(n * 100) / 100,
      what: "weeks of the best-selling months whose stock would have read as more than the plan carries",
      basis: `Each week of the store's best-selling months in the period (the top quarter of whole months by sales), each category's stock at retail at the week's start over that week's sales a month long; a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile, from ${OTB_STOCK_TO_SALES_RANGE.min} to ${OTB_STOCK_TO_SALES_RANGE.max}, so the plan carries what the store carried when it sold best, and only the heaviest tenth of those weeks read as overbought.`,
      tooFew: "category weeks with stock and sales in the best-selling months",
    }),
  );

  // Open to buy's months: how long a purchase order takes to arrive. The plan should reach past nine in ten of them, with
  // the current month, so what is ordered now lands inside it.
  const poLeads = [...(input.otbLeadDays ?? [])];
  suggestions.push(
    suggestion({
      setting: "OTB_MONTHS",
      unit: "months",
      current: settings.otbMonths ?? OTB_MONTHS,
      sample: poLeads,
      judged: poLeads,
      raises: (days, months) => days > months * 30,
      suggest: (p90) => clamp(Math.ceil(p90 / 30) + 1, OTB_MONTHS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "purchase orders that took longer to arrive than the plan reaches (30 days a month)",
      basis: `Days from each purchase order created in the period to its receipt (the buying desk's purchase_order.created and purchase_order.received); a suggestion is the ${THRESHOLD_PERCENTILE * 100}th percentile in 30-day months, rounded up, plus the current month, from ${OTB_MONTHS_RANGE.min} to ${OTB_MONTHS_RANGE.max}, so nine in ten orders placed now arrive inside the plan.`,
      tooFew: "purchase orders created and received",
    }),
  );

  // The memo desk's term: how long the store's vendors give, for memos whose system says. An estimate longer than a
  // vendor's own term reads a piece as not yet due when it is, so the suggestion sits at the short tail: nine in ten
  // memos ran at least that long.
  const memoTerms = [...(input.memoTerms ?? [])];
  suggestions.push(
    suggestion({
      setting: "MEMO_TERM_DAYS",
      unit: "days",
      current: settings.memoTermDays ?? MEMO_TERM_DAYS,
      sample: memoTerms,
      judged: memoTerms,
      tail: "low",
      raises: (days, limit) => days < limit,
      suggest: (p10) => clamp(Math.floor(p10), MEMO_TERM_DAYS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "memos whose own due-back day came sooner than the estimate would put it",
      basis: `Days from each memo's date to its own due-back day, for memos in the period whose system gives one (a memo line's dueBack or a receipt's memoDueAt); a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded down, from ${MEMO_TERM_DAYS_RANGE.min} to ${MEMO_TERM_DAYS_RANGE.max} days, so a memo with no due-back day of its own is estimated due no later than nine in ten of the store's vendors ask.`,
      tooFew: "memos with their own due-back day",
    }),
  );

  // Customer value's minimum cohort: the size at which a cohort's average 365-day value is within a quarter of the truth
  // (one standard error), from how much the store's own year-old customers' values vary.
  const cohorts = input.cohorts && input.cohorts.cv !== null ? [...input.cohorts.sizes] : [];
  const cv = input.cohorts?.cv ?? null;
  suggestions.push(
    suggestion({
      setting: "CUSTOMER_VALUE_MIN_COHORT",
      unit: "customers",
      current: settings.customerValueMinCohort ?? CUSTOMER_VALUE_MIN_COHORT,
      sample: cohorts,
      judged: cohorts,
      raises: (size, limit) => size < limit,
      suggest: () => clamp(Math.ceil(((cv ?? 0) / CV_CALIBRATION_ERROR) ** 2), CUSTOMER_VALUE_MIN_COHORT_RANGE),
      shown: (n) => n,
      what: "channel cohorts that would read too few to judge",
      basis: `The spread of the store's own customers' 365-day value (standard deviation ÷ mean, over every customer whose first purchase is a year old) gives the cohort size whose average is within ${CV_CALIBRATION_ERROR * 100}% of the truth, one standard error: (spread ÷ ${CV_CALIBRATION_ERROR})², rounded up, from ${CUSTOMER_VALUE_MIN_COHORT_RANGE.min} to ${CUSTOMER_VALUE_MIN_COHORT_RANGE.max}. The sample is each acquisition channel's monthly cohort of new customers in the period; wouldRaise counts those under the limit.`,
      tooFew: "channel cohorts of new customers (with year-old customers to measure the spread)",
    }),
  );

  // The repair desk's grace: how late the store's late repairs run. A grace as long as most of them hides the lateness
  // customers feel, so the suggestion sits under the short tail: nine in ten late repairs are still flagged.
  const lateness = [...(input.repairLateness ?? [])];
  suggestions.push(
    suggestion({
      setting: "REPAIR_LATE_GRACE_DAYS",
      unit: "days",
      current: settings.repairLateGraceDays ?? REPAIR_LATE_GRACE_DAYS,
      sample: lateness,
      judged: lateness,
      tail: "low",
      raises: (days, grace) => days > grace,
      suggest: (p10) => clamp(Math.max(0, Math.floor(p10) - 1), REPAIR_LATE_GRACE_DAYS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "repairs finished late that the desk would flag as late",
      basis: `Whole days past its promised day each repair finished late in the period came in; a suggestion is one day under the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded down, from ${REPAIR_LATE_GRACE_DAYS_RANGE.min} to ${REPAIR_LATE_GRACE_DAYS_RANGE.max} days, so at least nine in ten late repairs are still flagged.`,
      tooFew: "repairs finished after their promised day",
    }),
  );

  // The gold buying desk's hold: how long the store's own metal waited before a refiner settled it. The hold is the
  // state's to set; the suggestion only says what the store already does: nine in ten lots were held at least this long.
  const held = [...(input.goldHeld ?? [])];
  suggestions.push(
    suggestion({
      setting: "GOLD_HOLD_DAYS",
      unit: "days",
      current: settings.goldHoldDays ?? GOLD_HOLD_DAYS,
      sample: held,
      judged: held,
      tail: "low",
      raises: (days, hold) => days < hold,
      suggest: (p10) => clamp(Math.floor(p10), GOLD_HOLD_DAYS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "purchases a refiner settled before the hold had passed",
      basis: `Whole days from each purchase that names its refiner lot to the day a refiner settled that lot; a suggestion is the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded down, from ${GOLD_HOLD_DAYS_RANGE.min} to ${GOLD_HOLD_DAYS_RANGE.max} days: what the store already holds nine in ten lots for. Your state's hold period for secondhand goods comes first; never set it shorter than that.`,
      tooFew: "purchases with a lot a refiner settled",
    }),
  );


  // The vendor desk's grace: how late the store's late purchase orders run. A grace as long as most of them would hide the
  // orders worth chasing, so the suggestion sits under the short tail: nine in ten late orders are still flagged.
  const poLateness = [...(input.poLateness ?? [])];
  suggestions.push(
    suggestion({
      setting: "PO_LATE_GRACE_DAYS",
      unit: "days",
      current: settings.poLateGraceDays ?? PO_LATE_GRACE_DAYS,
      sample: poLateness,
      judged: poLateness,
      tail: "low",
      raises: (days, grace) => days > grace,
      suggest: (p10) => clamp(Math.max(0, Math.floor(p10) - 1), PO_LATE_GRACE_DAYS_RANGE),
      shown: (n) => Math.round(n * 10) / 10,
      what: "purchase orders received late that the desk would flag as late",
      basis: `Whole days past its expected date each purchase order received late in the period came in; a suggestion is one day under the ${THRESHOLD_LOW_PERCENTILE * 100}th percentile, rounded down, from ${PO_LATE_GRACE_DAYS_RANGE.min} to ${PO_LATE_GRACE_DAYS_RANGE.max} days, so at least nine in ten late orders are still flagged.`,
      tooFew: "purchase orders received after their expected date",
    }),
  );


  return {
    generatedAt: new Date(Date.parse(now)).toISOString(),
    period,
    percentile: THRESHOLD_PERCENTILE,
    minimumSample: THRESHOLD_MIN_SAMPLE,
    truncated: input.truncated ?? false,
    suggestions,
    note: "Suggestions only: nothing here changes a setting. Each describes what is usual for this store, not what is good, so a stricter value can be the right call.",
  };
}

/** Reads the organization's own history from the store and works out the suggestions. */
export async function readThresholdSuggestions(
  memory: Pick<MemoryStore, "recentSignals"> & Partial<Pick<MemoryStore, "eventsBetween">>,
  organizationId: string,
  settings: ThresholdSettings,
  now: string,
  days: number = THRESHOLD_DEFAULT_DAYS,
): Promise<ThresholdReport> {
  const [replySignals, benchSignals, stockSignals, customerSignals, financeSignals, leadSignals, quoteSignals, giftCardSignals] = await Promise.all([
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, REPLY_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, BENCH_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, STOCK_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, CUSTOMER_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, FINANCE_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, LEAD_SIGNAL_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, CUSTOM_QUOTE_SIGNAL_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, GIFT_CARD_SIGNAL_KINDS),
  ]);
  // Sales pace is judged from completed sales, which carry the channel, from the baseline before the period to now.
  const period = thresholdPeriod(now, days, settings.storeHours.timeZone);
  const timeZone = settings.storeHours.timeZone;
  const [sales, first, ads, reviews, reviewOrders, stock, appointments, campaigns, returns, giftCardSales, costs] = memory.eventsBetween
    ? await Promise.all([
        memory.eventsBetween(organizationId, PACE_SALE_TYPES, dayBounds(addDays(period.startDay, -7 * PACE_BASELINE_WEEKS), timeZone).from, period.to, THRESHOLD_SIGNAL_LIMIT),
        memory.eventsBetween(organizationId, PACE_SALE_TYPES, new Date(0).toISOString(), period.to, 1),
        // Ad rows are dated at midnight UTC of their account's day: a day either side is read, and the days kept are the period's.
        memory.eventsBetween(organizationId, MARKETING_AD_TYPES, new Date(Date.parse(period.from) - DAY_MS).toISOString(), new Date(Date.parse(period.to) + DAY_MS).toISOString(), THRESHOLD_SIGNAL_LIMIT),
        memory.eventsBetween(organizationId, REVIEW_TYPES, period.from, new Date(Date.parse(period.to) + 1).toISOString(), THRESHOLD_SIGNAL_LIMIT),
        memory.eventsBetween(organizationId, REVIEW_ORDER_TYPES, new Date(Date.parse(period.from) - REVIEW_LINK_DAYS * DAY_MS).toISOString(), new Date(Date.parse(period.to) + 1).toISOString(), THRESHOLD_SIGNAL_LIMIT),
        // Stock readings from a year before the period, so a piece already out when the period starts isn't counted as newly out.
        memory.eventsBetween(organizationId, ["product.updated", "inventory.counted"], new Date(Date.parse(period.from) - PRODUCT_CATALOG_DAYS * DAY_MS).toISOString(), period.to, THRESHOLD_SIGNAL_LIMIT),
        // Bookings: Calendly dates one when it was made, which can be long before the consult; Acuity when it starts.
        memory.eventsBetween(organizationId, APPOINTMENT_EVENT_TYPES, new Date(Date.parse(period.from) - APPOINTMENT_HISTORY_DAYS * DAY_MS).toISOString(), period.to, THRESHOLD_SIGNAL_LIMIT),
        // Campaign sends and the audience members they went to, which a sync may have seen long before.
        memory.eventsBetween(organizationId, AUDIENCE_SEND_TYPES, new Date(Date.parse(period.from) - AUDIENCE_HISTORY_DAYS * DAY_MS).toISOString(), period.to, THRESHOLD_SIGNAL_LIMIT),
        // Returns, the refunds that say why and the sales in the period, for each piece's return rate.
        memory.eventsBetween(organizationId, [...RETURN_EVENT_TYPES, ...RETURN_SALE_TYPES], period.from, new Date(Date.parse(period.to) + 1).toISOString(), THRESHOLD_SIGNAL_LIMIT),
        // Gift cards sold and spent from a year before the period, so a card sold earlier isn't taken for one in it.
        memory.eventsBetween(organizationId, [...GIFT_CARD_SALE_TYPES, ...GIFT_CARD_ORDER_TYPES], new Date(Date.parse(period.from) - 365 * DAY_MS).toISOString(), new Date(Date.parse(now) + 1).toISOString(), THRESHOLD_SIGNAL_LIMIT),
        // The catalog and supplier invoice lines from a year before the period, for each sold piece's cost.
        memory.eventsBetween(organizationId, [...PRICE_CATALOG_TYPES, ...PRICE_SUPPLIER_TYPES], new Date(Date.parse(period.from) - PRICE_SALES_DAYS * DAY_MS).toISOString(), new Date(Date.parse(now) + 1).toISOString(), THRESHOLD_SIGNAL_LIMIT),
      ])
    : [[], [], [], [], [], [], [], [], [], [], []];
  // Only the organization's own signals, whatever the store hands back.
  const own = (list: Signal[]) => list.filter((s) => s.organizationId === organizationId);
  return suggestThresholds({
    replySignals: own(replySignals),
    benchSignals: own(benchSignals),
    stockSignals: own(stockSignals),
    customerSignals: own(customerSignals),
    financeSignals: own(financeSignals),
    leadSignals: own(leadSignals),
    quoteSignals: own(quoteSignals),
    adEvents: ads.filter((e) => e.organizationId === organizationId),
    stockEvents: stock.filter((e) => e.organizationId === organizationId),
    saleEvents: sales.filter((e) => e.organizationId === organizationId),
    reviewEvents: reviews.filter((e) => e.organizationId === organizationId),
    appointmentEvents: appointments.filter((e) => e.organizationId === organizationId),
    campaignEvents: campaigns.filter((e) => e.organizationId === organizationId),
    returnEvents: returns.filter((e) => e.organizationId === organizationId),
    costEvents: costs.filter((e) => e.organizationId === organizationId),
    repairLateness: settings.repairLateness ? await settings.repairLateness(period.from, period.to) : [],
    goldHeld: settings.goldHeld ? await settings.goldHeld(period.from, period.to) : [],

    poLateness: settings.poLateness ? await settings.poLateness(period.from, period.to) : [],

    giftCardDays: daysToFirstRedemption(giftCardSales.filter((e) => e.organizationId === organizationId), own(giftCardSignals), period.from, new Date(Date.parse(period.to) + 1).toISOString(), now, timeZone),
    moneyResultLags: settings.moneyResultLags ? await settings.moneyResultLags(period.from, period.to) : [],
    otbRatios: settings.otbStockToSalesRatios ? await settings.otbStockToSalesRatios(period.startDay, period.endDay, period.from, period.to) : [],
    otbLeadDays: settings.otbLeadDays ? await settings.otbLeadDays(period.from, period.to) : [],
    memoTerms: settings.memoTerms ? await settings.memoTerms(period.from, period.to) : [],
    ...(settings.customerValueCohorts ? { cohorts: await settings.customerValueCohorts(period.startDay, period.endDay) } : {}),
    wonDealValues: settings.wonDealValues ? await settings.wonDealValues(period.from, period.to) : [],
    funnelDrops: settings.funnelWeeklyDrops ? await settings.funnelWeeklyDrops(period.startDay, addDays(period.endDay, -1), period.from, period.to) : [],
    reviewOrderEvents: reviewOrders.filter((e) => e.organizationId === organizationId),
    firstSaleDay: first[0] ? localDay(Date.parse(first[0].occurredAt), timeZone) : null,
    settings,
    now,
    days,
    truncated: [replySignals, benchSignals, stockSignals, customerSignals, financeSignals, leadSignals, quoteSignals, giftCardSignals, sales, ads, reviews, reviewOrders, stock, appointments, campaigns, returns, giftCardSales, costs].some((list) => list.length >= THRESHOLD_SIGNAL_LIMIT),
  });
}
