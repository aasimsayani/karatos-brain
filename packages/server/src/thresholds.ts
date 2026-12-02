import type { MemoryStore, Signal } from "@karatos/core";
import { BENCH_METAL_LOSS_SHARE, BENCH_STAGE_LIMIT_DAYS, benchJobs, LIMIT_STAGES, STAGE_NAMES, type BenchSettings, type LimitStage } from "@karatos/manufacturing";
import {
  addDays,
  businessHoursBetween,
  CUSTOM_DONE_STAGES,
  CUSTOM_ORDER_STALLED_DAYS,
  customerLinks,
  daysBetween,
  dayBounds,
  INVENTORY_AGED_DAYS,
  latestBySubject,
  localDay,
  REPAIR_PICKUP_REMINDER_DAYS,
  REPAIR_UNCLAIMED_DAYS,
  REPLY_BUSINESS_HOURS,
  REPLY_LOOKBACK_DAYS,
  value,
  type CustomerTouch,
  type RetailSettings,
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
] as const;
export type CalibratedSetting = (typeof CALIBRATED_SETTINGS)[number];

/** A suggestion is the value this share of the store's own history stays within: the slowest or worst tenth is raised. */
export const THRESHOLD_PERCENTILE = 0.9;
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

const DAY_MS = 86_400_000;

/** What the rules run with now: the instance's settings, defaults filled in. */
export interface ThresholdSettings {
  storeHours: StoreHours;
  awaitingReplyHours?: number;
  bench?: BenchSettings;
  /** INVENTORY_AGED_DAYS, REPAIR_PICKUP_REMINDER_DAYS, REPAIR_UNCLAIMED_DAYS and CUSTOM_ORDER_STALLED_DAYS. */
  retailLimits?: Pick<RetailSettings, "inventoryAgedDays" | "repairPickupReminderDays" | "repairUnclaimedDays" | "customOrderStalledDays">;
}

export type Confidence = "low" | "medium" | "high";

export interface ThresholdSuggestion {
  setting: CalibratedSetting;
  /** For BENCH_STAGE_LIMIT_DAYS: the stage, written as the setting takes it ("casting=5"). */
  stage?: LimitStage;
  unit: "business hours" | "days" | "percent";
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
  /** The store's own distribution, in the setting's unit, when there is any sample. */
  distribution: { median: number; p90: number; max: number } | null;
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
  const suggested = enough ? m.suggest(percentile(sorted, THRESHOLD_PERCENTILE)) : null;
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
      ? { median: m.shown(percentile(sorted, 0.5)), p90: m.shown(percentile(sorted, THRESHOLD_PERCENTILE)), max: m.shown(sorted.at(-1)!) }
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

// ---------------------------------------------------------------------------
// The report

/** The signal kinds each rule's history is read from. */
export const REPLY_KINDS = ["customer.touch", "customer.identity", "sale.customer_purchase"] as const;
/** Bench's history also holds the repair tickets and custom orders the repairs and custom-order rules read. */
export const BENCH_KINDS = ["bench.job", "bench.stage", "repair.ticket", "repair.status", "custom.order", "custom.stage"] as const;
export const STOCK_KINDS = ["inventory.received", "inventory.adjusted", "sale.line", "sale.return_line"] as const;

export interface ThresholdInput {
  replySignals: Signal[];
  benchSignals: Signal[];
  stockSignals: Signal[];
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
  memory: Pick<MemoryStore, "recentSignals">,
  organizationId: string,
  settings: ThresholdSettings,
  now: string,
  days: number = THRESHOLD_DEFAULT_DAYS,
): Promise<ThresholdReport> {
  const [replySignals, benchSignals, stockSignals] = await Promise.all([
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, REPLY_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, BENCH_KINDS),
    memory.recentSignals(organizationId, THRESHOLD_SIGNAL_LIMIT, STOCK_KINDS),
  ]);
  // Only the organization's own signals, whatever the store hands back.
  const own = (list: Signal[]) => list.filter((s) => s.organizationId === organizationId);
  return suggestThresholds({
    replySignals: own(replySignals),
    benchSignals: own(benchSignals),
    stockSignals: own(stockSignals),
    settings,
    now,
    days,
    truncated: [replySignals, benchSignals, stockSignals].some((list) => list.length >= THRESHOLD_SIGNAL_LIMIT),
  });
}
