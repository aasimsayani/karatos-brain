import type { MemoryStore, Reasoner, Recommendation, Signal, StoredEvent } from "@karatos/core";
import {
  addDays,
  buildSalesPace,
  customerLinks,
  dayBounds,
  isDay,
  localDay,
  PACE_BASELINE_WEEKS,
  PACE_CHECKOUT_TYPES,
  PACE_HISTORY_DAYS,
  PACE_INTENT_TYPES,
  PACE_MAX_EVENTS,
  PACE_ORDER_TYPES,
  PACE_SALE_TYPES,
  PACE_STOCK_TYPES,
  paceAnswer,
  RECOVER_CHECKOUT_DAYS,
  RECOVER_INTENT_DAYS,
  RECOVER_ORDER_DAYS,
  VIEW_SNAPSHOT_LOOKBACK_DAYS,
  weekStartOf,
  type BriefPace,
  type PaceRead,
  type PaceSettings,
  type SalesPaceReport,
} from "@karatos/retail";
import { HttpError } from "./http.js";

/**
 * Sales pace on a running instance: reading what the report needs from the
 * store, and the rule that raises a finding when online sales fall well below
 * normal. Read-only: nothing is sent to a customer or a vendor. See
 * docs/sales-pace.md.
 */

export interface PaceSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** The instance's own settings: SALES_PACE_ALERT_PERCENT, INVENTORY_AGED_DAYS and VIP_LAPSED_DAYS. Absent: defaults. */
  settings?: Partial<PaceSettings>;
  /** How many items each recoverable list shows. Absent: PACE_SHOWN. The money list asks for every one. */
  recoverableShown?: number;
}

const DAY_MS = 86_400_000;

/** The rule's name, by which its findings are known in the brief and the feedback loop. */
export const SALES_PACE_RULE = "sales.online-pace";

/** The signal recorded when online sales are well below normal, once per day. */
export const PACE_SIGNAL_KIND = "sales.pace_below_normal";

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: number, to: number): Promise<PaceRead> {
  if (!(to > from)) return { events: [], truncated: false };
  const events = await memory.eventsBetween(organizationId, types, new Date(from).toISOString(), new Date(to).toISOString(), PACE_MAX_EVENTS + 1);
  return { events: events.slice(0, PACE_MAX_EVENTS), truncated: events.length > PACE_MAX_EVENTS };
}

/** The day a report covers, checked: today when none is named, never a day still to come. */
export function paceDay(day: string | null, now: Date, timeZone: string): string {
  const today = localDay(now.getTime(), timeZone);
  if (day === null) return today;
  if (!isDay(day)) throw new HttpError(400, "date must be a day, such as 2026-11-18");
  if (day > today) throw new HttpError(400, "date can't be after today in the store's time zone");
  return day;
}

/**
 * Reads everything one day's report needs and builds it: today up to now, or a day that is over in whole. Sales from
 * the baseline's first week, the same week a year back and three years of history before that; recent orders,
 * checkouts and analytics; a year of stock; and the identity links that match customers across systems.
 */
export async function readSalesPace(sources: PaceSources, date: string): Promise<SalesPaceReport> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const day = dayBounds(date, timeZone);
  const asOf = Math.min(now.getTime(), Date.parse(day.to));
  if (asOf < Date.parse(day.from)) throw new HttpError(400, "date can't be after today in the store's time zone");
  const baselineStart = Date.parse(dayBounds(addDays(weekStartOf(date), -7 * PACE_BASELINE_WEEKS), timeZone).from);
  const lastYearFrom = Date.parse(dayBounds(addDays(weekStartOf(date), -364), timeZone).from);
  const lastYearTo = Date.parse(dayBounds(addDays(date, -364), timeZone).to);
  const historyFrom = asOf - PACE_HISTORY_DAYS * DAY_MS;
  const [recent, lastYear, history, first, orders, checkouts, stock, intent, identities] = await Promise.all([
    read(memory, organizationId, PACE_SALE_TYPES, baselineStart, asOf),
    // Last year's week is read on its own, so a long history cut off at its cap still has it; overlaps are counted once.
    read(memory, organizationId, PACE_SALE_TYPES, lastYearFrom, Math.min(lastYearTo, baselineStart)),
    read(memory, organizationId, PACE_SALE_TYPES, historyFrom, baselineStart),
    memory.eventsBetween(organizationId, PACE_SALE_TYPES, new Date(0).toISOString(), new Date(asOf).toISOString(), 1),
    read(memory, organizationId, PACE_ORDER_TYPES, asOf - (RECOVER_ORDER_DAYS + 1) * DAY_MS, asOf),
    // A checkout left a week ago can be updated since, so its latest state is read up to now.
    read(memory, organizationId, PACE_CHECKOUT_TYPES, asOf - (RECOVER_CHECKOUT_DAYS + 1) * DAY_MS, asOf),
    read(memory, organizationId, PACE_STOCK_TYPES, asOf - VIEW_SNAPSHOT_LOOKBACK_DAYS * DAY_MS, asOf),
    read(memory, organizationId, PACE_INTENT_TYPES, asOf - (RECOVER_INTENT_DAYS + 1) * DAY_MS, asOf),
    memory.recentSignals(organizationId, PACE_MAX_EVENTS, ["customer.identity", "customer.touch"]),
  ]);
  const links = customerLinks(identities);
  return buildSalesPace({
    organizationId,
    timeZone,
    generatedAt: now.toISOString(),
    date,
    asOf: new Date(asOf).toISOString(),
    recent,
    lastYear,
    history,
    firstSale: (first[0] as StoredEvent | undefined) ?? null,
    orders,
    checkouts,
    stock,
    intent,
    customerOf: (ref) => links.find(ref),
    ...(sources.settings ? { settings: sources.settings } : {}),
    ...(sources.recoverableShown !== undefined ? { recoverableShown: sources.recoverableShown } : {}),
  });
}

/** The brief's pace section for a day: the report and its short summary. */
export async function readBriefPace(sources: PaceSources, date: string): Promise<BriefPace> {
  const report = await readSalesPace(sources, date);
  return { summary: paceAnswer(report).text, report };
}

/**
 * The rule that watches online pace: each run works out today's report and, when online sales are well below normal
 * by this time of day (below SALES_PACE_ALERT_PERCENT of the same weekday over enough weeks, with enough orders
 * expected), records a `sales.pace_below_normal` signal and raises a finding to check the site. Once a day: the
 * signal's id and the finding's carry the day, so a later run that day changes neither.
 */
export function salesPaceReasoner(sources: Omit<PaceSources, "organizationId">): Reasoner {
  return {
    name: SALES_PACE_RULE,
    reason: async ({ organizationId, now }): Promise<Recommendation[]> => {
      const at = new Date(now);
      const report = await readSalesPace({ ...sources, organizationId, now: () => at }, localDay(at.getTime(), sources.timeZone));
      const alert = report.alert;
      if (!alert) return [];
      const signal: Signal = {
        id: `sig_${PACE_SIGNAL_KIND}_channel_${alert.channel}_${alert.date}`,
        organizationId,
        kind: PACE_SIGNAL_KIND,
        subject: { kind: "channel", id: alert.channel },
        value: { date: alert.date, share: alert.share, grossCents: alert.grossCents, normalGrossCents: alert.normalGrossCents, orders: alert.orders, normalOrders: alert.normalOrders, weeks: alert.weeks, asOf: report.asOf },
        confidence: Math.min(0.9, 0.5 + alert.weeks * 0.05),
        derivedFromEventIds: alert.citation.eventIds,
        observedAt: report.asOf,
      };
      const recorded = await sources.memory.recentSignals(organizationId, 50, [PACE_SIGNAL_KIND]);
      if (!recorded.some((s) => s.id === signal.id)) await sources.memory.appendSignals([signal]);
      return [
        {
          id: `rec_sales_pace_${alert.channel}_${alert.date}`,
          organizationId,
          summary: alert.summary,
          confidence: signal.confidence,
          expectedImpact: "Catches a broken checkout, payment or campaign the same day",
          provenance: { eventIds: alert.citation.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        },
      ];
    },
  };
}
