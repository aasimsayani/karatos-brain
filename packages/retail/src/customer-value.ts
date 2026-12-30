import type { Lead, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, isTimeZone, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { isLapsed, VIP_LAPSED_DAYS, VIP_LIFETIME_CENTS } from "./departments/clienteling.js";
import { LEAD_WON_WITHIN_DAYS } from "./lead-desk.js";
import { adSpendDays, MARKETING_AD_TYPES, MARKETING_CHANNELS, MARKETING_MIN_SPEND_CENTS, marketingChannelLabel, saleVisitChannel, type MarketingChannelId } from "./marketing-return.js";
import { firstOpenDayOfMonth } from "./open-to-buy.js";
import type { PaceRead } from "./sales-pace.js";
import type { StoreHours } from "./store-hours.js";

/**
 * Customer value: what the store's customers are worth over time, not just on their first order, so marketing money
 * goes where it brings customers who come back (for the band, the anniversary, the gifts). Worked out from what the
 * instance already keeps, with nothing made up:
 *
 * - Cohorts by the month of each customer's first purchase: how many, what the first order came to, cumulative revenue
 *   per customer 30, 90, 180, 365 and 730 days on (shown once every customer in the cohort has had that long), the
 *   repeat rate and the median days to the second purchase.
 * - By acquisition channel: each customer's first order is credited to the channel marketing return credits it with
 *   (its visit's UTM tags, click ID or referring site); a first order with no visit recorded (in store, or online with
 *   nothing kept) goes to the lead desk's source when the customer came in as a lead, and is otherwise in store or
 *   unattributed. Per channel: customers, the first-order average, 365-day value per customer, the 365-day repeat rate
 *   and the share who became VIPs (VIP_LIFETIME_CENTS, as clienteling). Where an ad connector reports the channel's
 *   spend in a cohort's month: cost per new customer, and the 365-day value-to-cost ratio beside the first-order-only
 *   ratio, so the owner sees which channels pay back later.
 * - Tiers as of now: new, repeat, VIP and lapsed (clienteling's lapsed rule, VIP_LAPSED_DAYS), with their revenue
 *   share, and the top 10% of customers' share of revenue. Counts and dollars only: never a name.
 * - A projection, named and labelled as one: this month's new customers' expected 365-day value, as their channel mix ×
 *   each channel's measured 365-day value per customer. Only channels the store has measured; nothing past its history.
 *
 * Fewer customers than CUSTOMER_VALUE_MIN_COHORT behind a figure is said in words ("too few to judge") and the figure
 * is null. Revenue is completed sales' totals, before returns. Pure and read-only: nothing is sent, changed or bought.
 * See docs/customer-value.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Customers behind a cohort's or a channel's figures before they are judged: CUSTOMER_VALUE_MIN_COHORT's default. */
export const CUSTOMER_VALUE_MIN_COHORT = 10;
export const CUSTOMER_VALUE_MIN_COHORT_RANGE = { min: 3, max: 200 } as const;
/** Days after a first purchase that cumulative revenue per customer is read at. */
export const CV_HORIZONS = [30, 90, 180, 365, 730] as const;
export type CvHorizon = (typeof CV_HORIZONS)[number];
/** The horizon channels, ratios and the projection are judged at. */
export const CV_VALUE_DAYS = 365;
/** Days of sales and ad spend read back: four years, so a cohort two years old has its 730 days and its own past. */
export const CV_HISTORY_DAYS = 1461;
/** Most events of each kind read for one report. Past it the report says it is partial. */
export const CV_MAX_EVENTS = 200_000;
/** Cohorts listed, the latest first. */
export const CV_COHORTS_SHOWN = 36;
/** The share of customers, by lifetime revenue, whose share of revenue is given. */
export const CV_TOP_SHARE = 0.1;
/** Days of spend a channel's share of the budget is read over, for the money list's shift. */
export const CV_RECENT_SPEND_DAYS = 90;
/** A channel spending this share of the paid budget or less counts as small spend. */
export const CV_SMALL_SPEND_SHARE = 0.25;
/** A channel's 365-day value-to-cost must beat every other judged channel's by this share to be named. */
export const CV_RATIO_MARGIN = 0.25;
/** The shift the money list values: this share of the last CV_RECENT_SPEND_DAYS' spend on the other paid channels. */
export const CV_SHIFT_SHARE = 0.1;
/** Days a channel_value entry's window waits for its last day to sync before it is judged on what has. */
export const CV_RESULT_GRACE_DAYS = 7;

export const CV_SALE_TYPES = ["sale.completed"] as const;
export const CV_AD_TYPES = MARKETING_AD_TYPES;

const DAY_MS = 86_400_000;
const CITED = 20;

export interface CustomerValueSettings {
  /** CUSTOMER_VALUE_MIN_COHORT. */
  minCohort: number;
  /** VIP_LAPSED_DAYS: days since the last purchase before a customer is lapsed, as clienteling's rule. */
  lapsedDays: number;
}

export const DEFAULT_CUSTOMER_VALUE_SETTINGS: CustomerValueSettings = { minCohort: CUSTOMER_VALUE_MIN_COHORT, lapsedDays: VIP_LAPSED_DAYS };

/** Settings checked: whole numbers within their bounds. */
export function customerValueSettings(settings: Partial<CustomerValueSettings> = {}): CustomerValueSettings {
  const out = { ...DEFAULT_CUSTOMER_VALUE_SETTINGS, ...settings };
  if (!Number.isInteger(out.minCohort) || out.minCohort < CUSTOMER_VALUE_MIN_COHORT_RANGE.min || out.minCohort > CUSTOMER_VALUE_MIN_COHORT_RANGE.max) {
    throw new RangeError(`minCohort must be a whole number from ${CUSTOMER_VALUE_MIN_COHORT_RANGE.min} to ${CUSTOMER_VALUE_MIN_COHORT_RANGE.max}`);
  }
  if (!Number.isInteger(out.lapsedDays) || out.lapsedDays < 1) throw new RangeError("lapsedDays must be a whole number of days, 1 or more");
  return { minCohort: out.minCohort, lapsedDays: out.lapsedDays };
}

// ---------------------------------------------------------------------------
// Input and output

export interface CustomerValueInput {
  organizationId: string;
  timeZone: string;
  /** When the report is worked out, ISO 8601. */
  now: string;
  /** Completed sales (CV_SALE_TYPES) from CV_HISTORY_DAYS back to now. */
  sales: PaceRead;
  /** Ad platforms' daily campaign rows (CV_AD_TYPES) over the same days. */
  ads: PaceRead;
  /** True when the instance has sales from before the days read: a customer who bought then counts from their first purchase since. */
  historyBefore?: boolean;
  /** The lead desk's leads, for customers who came in as one. Absent or null: no lead sources. */
  leads?: readonly Lead[] | null;
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  settings?: Partial<CustomerValueSettings>;
}

/** A figure, with the customers behind it, held back (null) under the minimum. */
export interface CohortValue {
  days: CvHorizon;
  /** Cumulative revenue per customer by then; null until every customer has had that long, or with too few. */
  perCustomerCents: number | null;
  /** "not_yet": some customers haven't had that long; "too_few": under the minimum. */
  held: "not_yet" | "too_few" | null;
}

export interface CustomerCohort {
  /** The month of the customers' first purchase, YYYY-MM, in the store's time zone. */
  month: string;
  customers: number;
  firstOrderCents: number;
  firstOrderAverageCents: number;
  values: CohortValue[];
  /** Customers with an order on a later day than their first, so far; null with too few. */
  repeatCustomers: number;
  repeatRate: number | null;
  /** The median days from the first purchase to the second (on a later day); null with none or too few. */
  medianDaysToSecond: number | null;
  /** True when the cohort has CUSTOMER_VALUE_MIN_COHORT customers or more. */
  judged: boolean;
}

/** One month of one channel's ad spend, against the new customers it brought that month. */
export interface ChannelMonth {
  month: string;
  spendCents: number;
  newCustomers: number;
  /** Spend ÷ new customers; null with none. */
  costPerNewCustomerCents: number | null;
  firstOrderCents: number;
  /** First orders' revenue ÷ spend. */
  firstOrderRatio: number | null;
  /** The month's new customers' revenue within 365 days of their first purchase; null until the month is a year old. */
  value365Cents: number | null;
  value365Ratio: number | null;
}

export interface ChannelPaid {
  /** Every month with spend reported for the channel. */
  spendCents: number;
  newCustomers: number;
  costPerNewCustomerCents: number | null;
  /** The months with spend whose customers have all had 365 days: like against like. */
  matured: {
    months: number;
    spendCents: number;
    customers: number;
    firstOrderCents: number;
    value365Cents: number;
    firstOrderRatio: number | null;
    /** 365-day revenue ÷ spend; null with too few customers. */
    value365Ratio: number | null;
    judged: boolean;
  };
  /** Spend over the last CV_RECENT_SPEND_DAYS. */
  recentSpendCents: number;
  months: ChannelMonth[];
}

export interface ChannelValue {
  channel: string;
  label: string;
  paid: boolean;
  customers: number;
  firstOrderAverageCents: number;
  /** Customers whose first purchase is at least 365 days ago: the 365-day figures' base. */
  maturedCustomers: number;
  value365PerCustomerCents: number | null;
  /** Of the matured customers, those with an order on a later day within 365 days of their first. */
  repeatRate365: number | null;
  /** Customers with lifetime spend of VIP_LIFETIME_CENTS or more, so far. */
  vips: number;
  vipShare: number | null;
  /** True when CUSTOMER_VALUE_MIN_COHORT or more customers are a year old. */
  judged: boolean;
  /** Ad spend, when an ad connector reports it for the channel. Null otherwise: not known, never 0. */
  spend: ChannelPaid | null;
  words: string;
}

export type CustomerTier = "new" | "repeat" | "vip" | "lapsed";
export const CUSTOMER_TIERS: readonly CustomerTier[] = ["new", "repeat", "vip", "lapsed"];

export interface TierRow {
  tier: CustomerTier;
  customers: number;
  revenueCents: number;
  revenueShare: number | null;
}

export interface CustomerTiers {
  rows: TierRow[];
  /** Lapsed customers with VIP_LIFETIME_CENTS or more: clienteling's lapsed VIPs, before consent. */
  lapsedVips: number;
  top: { share: number; customers: number; revenueCents: number; revenueShare: number | null };
  rule: string;
}

export interface ChannelProjection {
  channel: string;
  label: string;
  customers: number;
  /** The channel's measured 365-day value per customer; null when not measured, so not projected. */
  value365PerCustomerCents: number | null;
  expectedCents: number | null;
}

export interface CustomerValueProjection {
  /** The month whose new customers are projected, YYYY-MM. */
  month: string;
  /** True when the month isn't over yet. */
  partial: boolean;
  customers: number;
  /** Customers in channels with a measured 365-day value. */
  projectedCustomers: number;
  /** Expected 365-day revenue from them; null when no channel of theirs is measured. */
  expectedCents: number | null;
  perCustomerCents: number | null;
  byChannel: ChannelProjection[];
  label: string;
  formula: string;
}

/** The money list's channel_value candidate: a channel that pays back far better than the others on small spend. */
export interface ChannelShift {
  id: string;
  channel: string;
  label: string;
  month: string;
  value365Ratio: number;
  /** The weighted 365-day value-to-cost of the other judged paid channels. */
  othersRatio: number;
  nextBestRatio: number;
  recentSpendCents: number;
  recentSpendShare: number;
  othersRecentSpendCents: number;
  shiftCents: number;
  valueCents: number;
  formula: string;
  why: string;
  nextStep: string;
  eventIds: string[];
}

export interface CustomerValue {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  today: string;
  /** no_data: no sale at all; no_customers: sales, none naming a customer; ok otherwise. */
  status: "ok" | "no_customers" | "no_data";
  settings: CustomerValueSettings & { vipLifetimeCents: number; horizons: readonly number[] };
  /** Counts only. */
  totals: { customers: number; orders: number; revenueCents: number; salesWithoutCustomer: number; adSpendCents: number | null };
  cohorts: CustomerCohort[];
  channels: ChannelValue[];
  tiers: CustomerTiers | null;
  projection: CustomerValueProjection | null;
  /** The month before's new customers, projected the same way: what the monthly brief shows. */
  previousProjection: CustomerValueProjection | null;
  /** The channel that pays back best, judged, with its first-order ratio beside it. */
  bestPayback: { channel: string; label: string; value365Ratio: number; firstOrderRatio: number | null } | null;
  shift: ChannelShift | null;
  sources: { storefronts: string[]; ads: string[]; leads: boolean };
  formulas: Record<"cumulative" | "repeat" | "medianSecond" | "channel" | "cost" | "ratio" | "vip" | "tiers" | "projection" | "shift", string>;
  missing: string[];
  notes: string[];
  citation: Citation;
  text: string;
}

// ---------------------------------------------------------------------------
// Reading

const str = (v: unknown, max = 200): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

interface Order {
  id: string;
  eventId: string;
  source: string;
  at: number;
  day: string;
  cents: number;
  online: boolean;
  visitChannel: MarketingChannelId;
  recorded: boolean;
}

interface Customer {
  id: string;
  orders: Order[];
  first: Order;
  firstDay: string;
  month: string;
  channel: string;
  lifetimeCents: number;
  /** Store days from the first purchase to today. */
  ageDays: number;
  /** Store days from the first purchase to each order. */
  offsets: number[];
}

/** Whole store days from one day (YYYY-MM-DD) to another. */
const dayDiff = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const lastDayOf = (month: string) => addDays(`${nextMonth(month)}-01`, -1);
function nextMonth(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}
function previousMonth(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** A lead source as a channel id: its letters and digits, every other run one underscore. */
export function leadChannelId(source: string): string {
  let out = "";
  for (const ch of source.trim().toLowerCase().slice(0, 60)) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
    else if (out && !out.endsWith("_")) out += "_";
  }
  while (out.endsWith("_")) out = out.slice(0, -1);
  return `lead:${out || "unknown"}`;
}

const IN_STORE = "in_store";
const PAID: ReadonlySet<string> = new Set(MARKETING_CHANNELS.filter((c) => c.paid).map((c) => c.id));

/** What a channel is called in the text. */
export function customerChannelLabel(id: string, leadSources: ReadonlyMap<string, string> = new Map()): string {
  if (id === IN_STORE) return "In store, by phone or at an event";
  if (id.startsWith("lead:")) return `Lead via ${leadSources.get(id) ?? id.slice(5).replace(/_/g, " ")}`;
  const known = MARKETING_CHANNELS.find((c) => c.id === id);
  return known ? marketingChannelLabel(known.id) : id;
}

/** Each sale once (the latest version of each order), with its customer; sales with no customer counted. */
function readOrders(events: readonly StoredEvent[], timeZone: string, customerOf: (ref: string) => string): { byCustomer: Map<string, Order[]>; anonymous: number; unreadable: number; storefronts: Set<string> } {
  const latest = new Map<string, { e: StoredEvent; customer: string | null }>();
  let unreadable = 0;
  for (const event of events) {
    const e = durableEvent(event);
    const p = e.payload;
    if (payloadGone(e) || nonNegInt(p.totalCents) === undefined || !str(p.saleId) || Number.isNaN(Date.parse(e.occurredAt))) {
      unreadable++;
      continue;
    }
    const key = `${e.source}\u0000${p.saleId as string}`;
    const known = latest.get(key);
    // The later of two versions of the same order: the one received last, then the higher id.
    if (known && (known.e.receivedAt > e.receivedAt || (known.e.receivedAt === e.receivedAt && known.e.id > e.id))) continue;
    const ref = str(p.customerId, 128);
    latest.set(key, { e, customer: ref ? customerOf(ref) : null });
  }
  const byCustomer = new Map<string, Order[]>();
  const storefronts = new Set<string>();
  let anonymous = 0;
  for (const { e, customer } of latest.values()) {
    storefronts.add(e.source);
    if (!customer) {
      anonymous++;
      continue;
    }
    const p = e.payload;
    const at = Date.parse(e.occurredAt);
    const online = p.channel === "online";
    const visit = online ? saleVisitChannel(p) : { channel: "unattributed" as MarketingChannelId, recorded: false };
    const list = byCustomer.get(customer) ?? [];
    list.push({ id: p.saleId as string, eventId: e.id, source: e.source, at, day: localDay(at, timeZone), cents: p.totalCents as number, online, visitChannel: visit.channel, recorded: visit.recorded });
    byCustomer.set(customer, list);
  }
  return { byCustomer, anonymous, unreadable, storefronts };
}

/** The lead each customer came in as: their earliest lead, by the customer identity matching resolves it to. */
function firstLeads(leads: readonly Lead[], customerOf: (ref: string) => string): Map<string, Lead> {
  const out = new Map<string, Lead>();
  for (const l of leads) {
    if (!l.customerRef || Number.isNaN(Date.parse(l.firstSeenAt))) continue;
    const c = customerOf(l.customerRef);
    const known = out.get(c);
    if (!known || l.firstSeenAt < known.firstSeenAt) out.set(c, l);
  }
  return out;
}

/**
 * The channel a customer's first order is credited to: the visit marketing return credits it with when the order
 * recorded one; otherwise the lead desk's source when the customer came in as a lead (first seen before the order,
 * within LEAD_WON_WITHIN_DAYS, with nothing bought before); otherwise in store, or unattributed online.
 */
function acquisitionChannel(first: Order, lead: Lead | undefined, leadSources: Map<string, string>): string {
  if (first.online && first.recorded) return first.visitChannel;
  if (lead) {
    const seen = Date.parse(lead.firstSeenAt);
    if (seen <= first.at && first.at - seen <= LEAD_WON_WITHIN_DAYS * DAY_MS && lead.priorSpendCents === 0) {
      const id = leadChannelId(lead.source);
      if (!leadSources.has(id)) leadSources.set(id, lead.source.trim().slice(0, 60));
      return id;
    }
  }
  return first.online ? "unattributed" : IN_STORE;
}

// ---------------------------------------------------------------------------
// Building

const share = (top: number, bottom: number) => (bottom > 0 ? Math.round((top / bottom) * 10_000) / 10_000 : null);
const ratio = (top: number, bottom: number) => (bottom > 0 ? Math.round((top / bottom) * 100) / 100 : null);
const perEach = (cents: number, count: number) => (count > 0 ? Math.round(cents / count) : null);
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const pctText = (x: number) => `${Math.round(x * 1000) / 10}%`;
/** A ratio as the text shows it, to one place, from the unrounded figures. */
const times = (top: number, bottom: number) => `${(Math.round((top * 10) / bottom) / 10).toFixed(1)}x`;

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round(((s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
}

/** Revenue from a customer's orders within `days` store days of the first (the first included). */
const within = (c: Customer, days: number) => c.orders.reduce((n, o, i) => n + (c.offsets[i]! <= days ? o.cents : 0), 0);
/** True when a customer has had `days` whole store days since their first purchase. */
const hasHad = (c: Customer, days: number) => c.ageDays > days;
/** The offset of the customer's first order on a later day than their first, or null. */
const secondOffset = (c: Customer) => c.offsets.find((d) => d > 0) ?? null;

export const CUSTOMER_VALUE_FORMULAS: CustomerValue["formulas"] = {
  cumulative:
    "cumulative revenue per customer at N days = revenue from the cohort's customers' orders placed within N store days of each one's first purchase (the first included) ÷ the cohort's customers; shown once every customer in the cohort has had N whole days",
  repeat: "repeat rate = customers with an order on a later day than their first ÷ the cohort's customers, so far",
  medianSecond: "median days to the second purchase = the middle of the days from each repeat customer's first purchase to their next one on a later day",
  channel:
    "a customer's acquisition channel = the channel marketing return credits their first order's visit to; with no visit recorded, the lead desk's source when they came in as a lead, else in store (or unattributed online)",
  cost: "cost per new customer = the channel's ad spend in the month ÷ the customers whose first purchase it brought that month",
  ratio:
    "365-day value-to-cost = the revenue those customers brought within 365 days of their first purchase ÷ the spend, over the months whose customers have all had 365 days; first-order-only = their first orders' revenue ÷ the same spend",
  vip: `VIP share = customers whose lifetime spend so far is ${dollars(VIP_LIFETIME_CENTS)} or more (VIP_LIFETIME_CENTS, as clienteling) ÷ the channel's customers`,
  tiers:
    "lapsed = no purchase in VIP_LAPSED_DAYS or more (clienteling's lapsed rule); otherwise VIP = lifetime spend of VIP_LIFETIME_CENTS or more; otherwise repeat = an order on a later day than the first; otherwise new. Revenue share = the tier's lifetime revenue ÷ all customers' revenue",
  projection:
    "expected 365-day value = Σ over channels (the month's new customers from the channel × the channel's measured 365-day value per customer); channels with too few year-old customers are left out, never guessed",
  shift: `value of a shift = the amount moved (${pctText(CV_SHIFT_SHARE)} of the last ${CV_RECENT_SPEND_DAYS} days' spend on the other paid channels) × (the channel's 365-day value-to-cost − the others' weighted 365-day value-to-cost)`,
};

function cohortsOf(customers: readonly Customer[], min: number, today: string): CustomerCohort[] {
  const byMonth = new Map<string, Customer[]>();
  for (const c of customers) byMonth.set(c.month, [...(byMonth.get(c.month) ?? []), c]);
  return [...byMonth.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, CV_COHORTS_SHOWN)
    .map(([month, list]) => {
      const n = list.length;
      const judged = n >= min;
      const firstOrderCents = list.reduce((s, c) => s + c.first.cents, 0);
      const age = dayDiff(lastDayOf(month), today);
      const values: CohortValue[] = CV_HORIZONS.map((days) => {
        if (!judged) return { days, perCustomerCents: null, held: "too_few" as const };
        if (age <= days) return { days, perCustomerCents: null, held: "not_yet" as const };
        return { days, perCustomerCents: perEach(list.reduce((s, c) => s + within(c, days), 0), n), held: null };
      });
      const seconds = list.map(secondOffset).filter((d): d is number => d !== null);
      return {
        month,
        customers: n,
        firstOrderCents,
        firstOrderAverageCents: perEach(firstOrderCents, n) ?? 0,
        values,
        repeatCustomers: seconds.length,
        repeatRate: judged ? share(seconds.length, n) : null,
        medianDaysToSecond: judged ? median(seconds) : null,
        judged,
      };
    });
}

interface SpendIndex {
  /** channel → month → cents */
  byMonth: Map<string, Map<string, number>>;
  recent: Map<string, number>;
  total: number;
  sources: Set<string>;
  eventIds: Map<string, string[]>;
}

function spendIndex(read: PaceRead, today: string): { index: SpendIndex; unreadable: number } {
  const { rows, unreadable } = adSpendDays(read.events);
  const index: SpendIndex = { byMonth: new Map(), recent: new Map(), total: 0, sources: new Set(), eventIds: new Map() };
  const recentFrom = addDays(today, -CV_RECENT_SPEND_DAYS);
  for (const r of rows) {
    if (r.day > today) continue;
    const months = index.byMonth.get(r.channel) ?? new Map<string, number>();
    months.set(r.day.slice(0, 7), (months.get(r.day.slice(0, 7)) ?? 0) + r.spendCents);
    index.byMonth.set(r.channel, months);
    if (r.day >= recentFrom && r.day < today) index.recent.set(r.channel, (index.recent.get(r.channel) ?? 0) + r.spendCents);
    index.total += r.spendCents;
    index.sources.add(r.source);
    const ids = index.eventIds.get(r.channel) ?? [];
    if (ids.length < CITED) ids.push(r.eventId);
    index.eventIds.set(r.channel, ids);
  }
  return { index, unreadable };
}

function channelSpend(channel: string, list: readonly Customer[], spend: SpendIndex, min: number, today: string): ChannelPaid | null {
  const months = spend.byMonth.get(channel);
  if (!months) return null;
  const rows: ChannelMonth[] = [...months.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, cents]) => {
      const mine = list.filter((c) => c.month === month);
      const firstOrderCents = mine.reduce((s, c) => s + c.first.cents, 0);
      const matured = dayDiff(lastDayOf(month), today) > CV_VALUE_DAYS;
      const value365Cents = matured ? mine.reduce((s, c) => s + within(c, CV_VALUE_DAYS), 0) : null;
      return {
        month,
        spendCents: cents,
        newCustomers: mine.length,
        costPerNewCustomerCents: perEach(cents, mine.length),
        firstOrderCents,
        firstOrderRatio: ratio(firstOrderCents, cents),
        value365Cents,
        value365Ratio: value365Cents === null ? null : ratio(value365Cents, cents),
      };
    });
  const spendCents = rows.reduce((s, r) => s + r.spendCents, 0);
  const newCustomers = rows.reduce((s, r) => s + r.newCustomers, 0);
  const matured = rows.filter((r) => r.value365Cents !== null);
  const m = {
    months: matured.length,
    spendCents: matured.reduce((s, r) => s + r.spendCents, 0),
    customers: matured.reduce((s, r) => s + r.newCustomers, 0),
    firstOrderCents: matured.reduce((s, r) => s + r.firstOrderCents, 0),
    value365Cents: matured.reduce((s, r) => s + r.value365Cents!, 0),
  };
  const judged = m.customers >= min && m.spendCents > 0;
  return {
    spendCents,
    newCustomers,
    costPerNewCustomerCents: perEach(spendCents, newCustomers),
    matured: { ...m, firstOrderRatio: judged ? ratio(m.firstOrderCents, m.spendCents) : null, value365Ratio: judged ? ratio(m.value365Cents, m.spendCents) : null, judged },
    recentSpendCents: spend.recent.get(channel) ?? 0,
    months: rows,
  };
}

function channelWords(c: Omit<ChannelValue, "words">, min: number): string {
  const head = `${c.label}: ${plural(c.customers, "customer")}, first order ${dollars(c.firstOrderAverageCents)} on average`;
  const value = c.judged
    ? `, ${dollars(c.value365PerCustomerCents!)} each within a year, ${pctText(c.repeatRate365!)} came back within a year`
    : `; 365-day value: too few to judge (${plural(c.maturedCustomers, "customer")} a year old, fewer than ${min})`;
  const vip = c.vipShare !== null ? `, ${pctText(c.vipShare)} became VIPs` : "";
  let paid = "";
  if (c.spend) {
    const s = c.spend;
    const cost = s.costPerNewCustomerCents !== null ? `${dollars(s.costPerNewCustomerCents)} per new customer` : "no new customer from it";
    const pay = s.matured.judged
      ? `; a year on it returned ${times(s.matured.value365Cents, s.matured.spendCents)} its spend against ${times(s.matured.firstOrderCents, s.matured.spendCents)} on first orders alone`
      : s.matured.months
        ? `; payback: too few to judge (${plural(s.matured.customers, "customer")} from months a year old)`
        : "; payback: no month of spend is a year old yet";
    paid = `. ${dollars(s.spendCents)} spent, ${cost}${pay}`;
  }
  return `${head}${value}${vip}${paid}.`;
}

function projectionFor(month: string, today: string, customers: readonly Customer[], channels: readonly ChannelValue[]): CustomerValueProjection {
  const mine = customers.filter((c) => c.month === month);
  const by = new Map<string, number>();
  for (const c of mine) by.set(c.channel, (by.get(c.channel) ?? 0) + 1);
  const byChannel: ChannelProjection[] = [...by.entries()]
    .map(([channel, n]) => {
      const ch = channels.find((x) => x.channel === channel)!;
      const v = ch.judged ? ch.value365PerCustomerCents : null;
      return { channel, label: ch.label, customers: n, value365PerCustomerCents: v, expectedCents: v === null ? null : n * v };
    })
    .sort((a, b) => b.customers - a.customers || a.channel.localeCompare(b.channel));
  const projected = byChannel.filter((x) => x.expectedCents !== null);
  const projectedCustomers = projected.reduce((s, x) => s + x.customers, 0);
  const expectedCents = projected.length ? projected.reduce((s, x) => s + x.expectedCents!, 0) : null;
  const terms = projected.map((x) => `${x.customers} × ${dollars(x.value365PerCustomerCents!)} (${x.label})`);
  return {
    month,
    partial: month === today.slice(0, 7),
    customers: mine.length,
    projectedCustomers,
    expectedCents,
    perCustomerCents: expectedCents === null ? null : perEach(expectedCents, projectedCustomers),
    byChannel,
    label: `Projection, not a forecast: what ${month}'s new customers would bring in within a year if each channel's customers do what its past customers did`,
    formula: projected.length ? `${terms.join(" + ")} = ${dollars(expectedCents!)}` : "no channel of theirs has enough year-old customers to measure, so nothing is projected",
  };
}

function shiftOf(channels: readonly ChannelValue[], today: string): ChannelShift | null {
  const judged = channels.filter((c) => PAID.has(c.channel) && c.spend && c.spend.matured.judged && c.spend.matured.value365Ratio !== null && c.spend.matured.spendCents >= MARKETING_MIN_SPEND_CENTS);
  if (judged.length < 2) return null;
  const ranked = [...judged].sort((a, b) => b.spend!.matured.value365Ratio! - a.spend!.matured.value365Ratio! || a.channel.localeCompare(b.channel));
  const best = ranked[0]!;
  const others = ranked.slice(1);
  const rBest = best.spend!.matured.value365Cents / best.spend!.matured.spendCents;
  const nextBest = others[0]!.spend!.matured.value365Cents / others[0]!.spend!.matured.spendCents;
  if (rBest < nextBest * (1 + CV_RATIO_MARGIN)) return null;
  const othersValue = others.reduce((s, c) => s + c.spend!.matured.value365Cents, 0);
  const othersSpend = others.reduce((s, c) => s + c.spend!.matured.spendCents, 0);
  const rOthers = othersValue / othersSpend;
  const paidRecent = channels.filter((c) => PAID.has(c.channel) && c.spend).reduce((s, c) => s + c.spend!.recentSpendCents, 0);
  const othersRecent = paidRecent - best.spend!.recentSpendCents;
  if (paidRecent <= 0 || othersRecent <= 0) return null;
  const recentShare = best.spend!.recentSpendCents / paidRecent;
  if (recentShare > CV_SMALL_SPEND_SHARE) return null;
  const shiftCents = Math.round(othersRecent * CV_SHIFT_SHARE);
  const valueCents = Math.round(shiftCents * (rBest - rOthers));
  if (shiftCents <= 0 || valueCents <= 0) return null;
  const month = today.slice(0, 7);
  const fmt = (x: number) => (Math.round(x * 100) / 100).toFixed(2);
  const otherLabels = others.map((c) => c.label).join(", ");
  return {
    id: `channel_value:${best.channel}:${month}`,
    channel: best.channel,
    label: best.label,
    month,
    value365Ratio: Math.round(rBest * 100) / 100,
    othersRatio: Math.round(rOthers * 100) / 100,
    nextBestRatio: Math.round(nextBest * 100) / 100,
    recentSpendCents: best.spend!.recentSpendCents,
    recentSpendShare: Math.round(recentShare * 10_000) / 10_000,
    othersRecentSpendCents: othersRecent,
    shiftCents,
    valueCents,
    formula: `${dollars(shiftCents)} moved (${pctText(CV_SHIFT_SHARE)} of ${dollars(othersRecent)} spent on ${otherLabels} in the last ${CV_RECENT_SPEND_DAYS} days) × (${fmt(rBest)} − ${fmt(rOthers)}) = ${dollars(valueCents)} more revenue within a year`,
    why: `Customers from ${best.label} brought in ${times(best.spend!.matured.value365Cents, best.spend!.matured.spendCents)} its spend within a year (${plural(best.spend!.matured.customers, "customer")}), against ${times(othersValue, othersSpend)} for ${otherLabels}, yet it had only ${pctText(recentShare)} of the paid budget in the last ${CV_RECENT_SPEND_DAYS} days.`,
    nextStep: `Try moving ${dollars(shiftCents)} of next month's budget from ${otherLabels} to ${best.label}, and watch its new customers. KaratOS changes no budget.`,
    eventIds: channelEventIds(best).slice(0, CITED),
  };
}

const CHANNEL_EVENTS = new WeakMap<ChannelValue, string[]>();
const channelEventIds = (c: ChannelValue) => CHANNEL_EVENTS.get(c) ?? [];

export function buildCustomerValue(input: CustomerValueInput): CustomerValue {
  if (!isTimeZone(input.timeZone)) throw new RangeError(`unknown time zone: ${input.timeZone}`);
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be an ISO 8601 instant");
  const settings = customerValueSettings(input.settings ?? {});
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const sales = input.sales.events.filter((e) => Date.parse(e.occurredAt) <= nowMs);
  const { byCustomer, anonymous, unreadable, storefronts } = readOrders(sales, tz, customerOf);
  const leads = input.leads ? firstLeads(input.leads, customerOf) : new Map<string, Lead>();
  const leadSources = new Map<string, string>();

  const customers: Customer[] = [...byCustomer.entries()]
    .map(([id, list]) => {
      const orders = [...list].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
      const first = orders[0]!;
      const firstDay = first.day;
      return {
        id,
        orders,
        first,
        firstDay,
        month: firstDay.slice(0, 7),
        channel: acquisitionChannel(first, leads.get(id), leadSources),
        lifetimeCents: orders.reduce((s, o) => s + o.cents, 0),
        ageDays: dayDiff(firstDay, today),
        offsets: orders.map((o) => dayDiff(firstDay, o.day)),
      };
    })
    .sort((a, b) => a.first.at - b.first.at || a.id.localeCompare(b.id));

  const { index: spend, unreadable: adUnreadable } = spendIndex({ events: input.ads.events, truncated: input.ads.truncated }, today);
  const min = settings.minCohort;

  // Channels: every channel a customer came through, and every one with spend, in marketing return's order, then the
  // lead sources, then in store.
  const channelIds = new Set<string>([...customers.map((c) => c.channel), ...spend.byMonth.keys()]);
  const order = (id: string) => {
    const i = MARKETING_CHANNELS.findIndex((c) => c.id === id);
    return i >= 0 ? i : id === IN_STORE ? 1000 : 500;
  };
  const channels: ChannelValue[] = [...channelIds]
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((channel) => {
      const list = customers.filter((c) => c.channel === channel);
      const matured = list.filter((c) => hasHad(c, CV_VALUE_DAYS));
      const judged = matured.length >= min;
      const vips = list.filter((c) => c.lifetimeCents >= VIP_LIFETIME_CENTS).length;
      const base = {
        channel,
        label: customerChannelLabel(channel, leadSources),
        paid: PAID.has(channel),
        customers: list.length,
        firstOrderAverageCents: perEach(list.reduce((s, c) => s + c.first.cents, 0), list.length) ?? 0,
        maturedCustomers: matured.length,
        value365PerCustomerCents: judged ? perEach(matured.reduce((s, c) => s + within(c, CV_VALUE_DAYS), 0), matured.length) : null,
        repeatRate365: judged ? share(matured.filter((c) => { const d = secondOffset(c); return d !== null && d <= CV_VALUE_DAYS; }).length, matured.length) : null,
        vips,
        vipShare: list.length >= min ? share(vips, list.length) : null,
        judged,
        spend: channelSpend(channel, list, spend, min, today),
      };
      const out: ChannelValue = { ...base, words: channelWords(base, min) };
      CHANNEL_EVENTS.set(out, [...(spend.eventIds.get(channel) ?? []), ...list.slice(-CITED).map((c) => c.first.eventId)].slice(0, CITED));
      return out;
    })
    .filter((c) => c.customers > 0 || c.spend !== null);

  // Tiers.
  let tiers: CustomerTiers | null = null;
  if (customers.length) {
    const tierOf = (c: Customer): CustomerTier => {
      const last = new Date(c.orders.at(-1)!.at).toISOString();
      if (isLapsed(last, input.now, settings.lapsedDays)) return "lapsed";
      if (c.lifetimeCents >= VIP_LIFETIME_CENTS) return "vip";
      return secondOffset(c) !== null ? "repeat" : "new";
    };
    const total = customers.reduce((s, c) => s + c.lifetimeCents, 0);
    const tiered = customers.map((c) => ({ c, tier: tierOf(c) }));
    const k = Math.max(1, Math.ceil(customers.length * CV_TOP_SHARE));
    const topRevenue = [...customers].sort((a, b) => b.lifetimeCents - a.lifetimeCents).slice(0, k).reduce((s, c) => s + c.lifetimeCents, 0);
    tiers = {
      rows: CUSTOMER_TIERS.map((tier) => {
        const list = tiered.filter((t) => t.tier === tier);
        const revenueCents = list.reduce((s, t) => s + t.c.lifetimeCents, 0);
        return { tier, customers: list.length, revenueCents, revenueShare: share(revenueCents, total) };
      }),
      lapsedVips: tiered.filter((t) => t.tier === "lapsed" && t.c.lifetimeCents >= VIP_LIFETIME_CENTS).length,
      top: { share: CV_TOP_SHARE, customers: k, revenueCents: topRevenue, revenueShare: share(topRevenue, total) },
      rule: CUSTOMER_VALUE_FORMULAS.tiers,
    };
  }

  const cohorts = cohortsOf(customers, min, today);
  const projection = customers.length ? projectionFor(today.slice(0, 7), today, customers, channels) : null;
  const previousProjection = customers.length ? projectionFor(previousMonth(today.slice(0, 7)), today, customers, channels) : null;
  const paybacks = channels.filter((c) => c.spend?.matured.judged && c.spend.matured.value365Ratio !== null);
  const best = [...paybacks].sort((a, b) => b.spend!.matured.value365Ratio! - a.spend!.matured.value365Ratio! || a.channel.localeCompare(b.channel))[0];
  const shift = shiftOf(channels, today);

  const status: CustomerValue["status"] = sales.length === 0 ? "no_data" : customers.length === 0 ? "no_customers" : "ok";
  const missing: string[] = [];
  if (input.sales.truncated) missing.push(`Sales: more than ${CV_MAX_EVENTS.toLocaleString("en-US")} in the days read, so the latest are left out and the figures are partial.`);
  if (input.ads.truncated) missing.push(`Ad spend: more than ${CV_MAX_EVENTS.toLocaleString("en-US")} rows in the days read, so spend is partial.`);
  if (unreadable) missing.push(`${plural(unreadable, "sale")} couldn't be read (no order, total or date) and ${unreadable === 1 ? "is" : "are"} left out.`);
  if (adUnreadable) missing.push(`${plural(adUnreadable, "ad row")} couldn't be read and ${adUnreadable === 1 ? "is" : "are"} left out.`);
  if (!spend.sources.size) missing.push("Ad spend: no ad connector reports spend, so cost per new customer and value-to-cost aren't known, not 0.");
  if (!input.leads) missing.push("Leads: the lead desk isn't read, so a customer who came in as a lead is credited to in store or unattributed.");
  const notes: string[] = [];
  if (anonymous) notes.push(`${plural(anonymous, "sale")} ${anonymous === 1 ? "names" : "name"} no customer and ${anonymous === 1 ? "isn't" : "aren't"} in any figure.`);
  if (input.historyBefore) notes.push(`Sales are read from ${addDays(today, -CV_HISTORY_DAYS)}: a customer who bought before then counts from their first purchase since.`);
  notes.push("Revenue is completed sales' totals, before returns. A first order on a channel is the store's own observation; platforms' own claims aren't used.");

  const cited = [...new Set(channels.flatMap(channelEventIds))].slice(0, CITED);
  const totals = {
    customers: customers.length,
    orders: customers.reduce((s, c) => s + c.orders.length, 0),
    revenueCents: customers.reduce((s, c) => s + c.lifetimeCents, 0),
    salesWithoutCustomer: anonymous,
    adSpendCents: spend.sources.size ? spend.total : null,
  };
  const report: Omit<CustomerValue, "text"> = {
    organizationId: input.organizationId,
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: tz,
    today,
    status,
    settings: { ...settings, vipLifetimeCents: VIP_LIFETIME_CENTS, horizons: CV_HORIZONS },
    totals,
    cohorts,
    channels,
    tiers,
    projection,
    previousProjection,
    bestPayback: best ? { channel: best.channel, label: best.label, value365Ratio: best.spend!.matured.value365Ratio!, firstOrderRatio: best.spend!.matured.firstOrderRatio } : null,
    shift,
    sources: { storefronts: [...storefronts].sort(), ads: [...spend.sources].sort(), leads: input.leads !== undefined && input.leads !== null },
    formulas: CUSTOMER_VALUE_FORMULAS,
    missing,
    notes,
    citation: { eventIds: cited, systems: [...new Set([...storefronts, ...spend.sources])].sort() },
  };
  return { ...report, text: customerValueText(report) };
}

// ---------------------------------------------------------------------------
// Text

const TIER_WORDS: Readonly<Record<CustomerTier, string>> = { new: "new (one purchase day)", repeat: "repeat", vip: "VIP", lapsed: "lapsed" };

export function tiersText(t: CustomerTiers): string {
  const rows = t.rows.map((r) => `${r.customers} ${TIER_WORDS[r.tier]}${r.revenueShare !== null ? ` (${pctText(r.revenueShare)} of revenue)` : ""}`);
  const top = t.top.revenueShare !== null ? ` The top ${pctText(t.top.share)} of customers (${t.top.customers}) brought in ${pctText(t.top.revenueShare)} of revenue.` : "";
  return `Customers: ${rows.join(", ")}.${t.lapsedVips ? ` ${plural(t.lapsedVips, "lapsed customer")} spent ${dollars(VIP_LIFETIME_CENTS)} or more.` : ""}${top}`;
}

export function projectionText(p: CustomerValueProjection): string {
  if (!p.customers) return `${p.month}: no new customers${p.partial ? " yet" : ""}.`;
  if (p.expectedCents === null) return `${p.month}: ${plural(p.customers, "new customer")}${p.partial ? " so far" : ""}; ${p.formula}.`;
  const left = p.customers - p.projectedCustomers;
  return `${p.month}: ${plural(p.customers, "new customer")}${p.partial ? " so far" : ""}, expected to bring in ${dollars(p.expectedCents)} within a year (${p.formula})${left ? `; ${plural(left, "customer")} from channels too new to measure ${left === 1 ? "isn't" : "aren't"} projected` : ""}. ${p.label}.`;
}

function cohortLine(c: CustomerCohort): string {
  if (!c.judged) return `- ${c.month}: ${plural(c.customers, "customer")}, first order ${dollars(c.firstOrderAverageCents)} on average; too few to judge.`;
  const shown = c.values.filter((v) => v.perCustomerCents !== null).map((v) => `${dollars(v.perCustomerCents!)} by ${v.days} days`);
  const second = c.medianDaysToSecond !== null ? `, second purchase after ${c.medianDaysToSecond} days (median)` : "";
  return `- ${c.month}: ${plural(c.customers, "customer")}, first order ${dollars(c.firstOrderAverageCents)} on average${shown.length ? `, ${shown.join(", ")}` : ""}; ${pctText(c.repeatRate!)} came back${second}.`;
}

function customerValueText(r: Omit<CustomerValue, "text">): string {
  if (r.status === "no_data") return "Customer value: no sales have come in, so there is nothing to work out yet.";
  if (r.status === "no_customers") return `Customer value: ${plural(r.totals.salesWithoutCustomer, "sale")}, none naming a customer, so no customer can be followed over time.`;
  const lines = [`Customer value: ${plural(r.totals.customers, "customer")} over ${plural(r.totals.orders, "order")}, ${dollars(r.totals.revenueCents)} in all.`];
  if (r.bestPayback) {
    const first = r.bestPayback.firstOrderRatio !== null ? ` (${r.bestPayback.firstOrderRatio.toFixed(2)}x on first orders alone)` : "";
    lines.push(`Best payback: ${r.bestPayback.label}, ${r.bestPayback.value365Ratio.toFixed(2)}x its spend within a year${first}.`);
  }
  lines.push("By channel:", ...r.channels.filter((c) => c.customers > 0 || c.spend).map((c) => `- ${c.words}`));
  if (r.tiers) lines.push(tiersText(r.tiers));
  if (r.projection) lines.push(`Projection: ${projectionText(r.projection)}`);
  if (r.shift) lines.push(`Budget: ${r.shift.why} ${r.shift.nextStep} (${r.shift.formula})`);
  lines.push("Cohorts by month of first purchase:", ...r.cohorts.slice(0, 12).map(cohortLine));
  lines.push(...r.missing, ...r.notes);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, the money list, money list results and ask

export interface BriefCustomerValue {
  date: string;
  /** The month just ended, whose new customers the section is about. */
  month: string;
  newCustomers: number;
  expectedCents: number | null;
  text: string;
}

/**
 * The brief's monthly section for the morning `readOn`: on the first open day of the month, last month's new customers
 * by channel with their projected 365-day value, the channel that pays back best and the tiers. Null on other days,
 * with no customer, or when the report isn't of `readOn` or the day before.
 */
export function briefCustomerValue(r: CustomerValue, readOn: string, hours?: StoreHours): BriefCustomerValue | null {
  if (r.status !== "ok") return null;
  const ahead = dayDiff(r.today, readOn);
  if (ahead < 0 || ahead > 1) return null;
  if (readOn !== firstOpenDayOfMonth(readOn, hours)) return null;
  const month = previousMonth(readOn.slice(0, 7));
  const p = month === r.previousProjection?.month ? r.previousProjection : month === r.projection?.month ? r.projection : null;
  if (!p) return null;
  const lines: string[] = [];
  const mix = p.byChannel.slice(0, 6).map((x) => `${x.label} ${x.customers}`);
  lines.push(p.customers ? `${month}: ${plural(p.customers, "new customer")} (${mix.join(", ")}).` : `${month}: no new customers.`);
  if (p.customers && p.expectedCents !== null) lines.push(`Projected to bring in ${dollars(p.expectedCents)} within a year: ${p.formula}. ${p.label}.`);
  if (r.bestPayback) lines.push(`Best payback: ${r.bestPayback.label}, ${r.bestPayback.value365Ratio.toFixed(2)}x its spend within a year${r.bestPayback.firstOrderRatio !== null ? ` against ${r.bestPayback.firstOrderRatio.toFixed(2)}x on first orders` : ""}.`);
  if (r.shift) lines.push(`${r.shift.why} {${r.shift.id}}`);
  if (r.tiers) lines.push(tiersText(r.tiers));
  lines.push("See GET /v1/customers/value for every cohort, channel and formula. Counts and dollars only; KaratOS sends nothing.");
  return { date: readOn, month, newCustomers: p.customers, expectedCents: p.customers ? p.expectedCents : null, text: lines.join("\n") };
}

/** What the money list takes: the shift, when one is worth suggesting. */
export interface CustomerValueForMoneyList {
  shift: ChannelShift | null;
}

export function customerValueForMoneyList(r: CustomerValue): CustomerValueForMoneyList | null {
  if (r.status !== "ok") return null;
  return { shift: r.shift };
}

/** A count of new customers from one channel over store days [fromDay, toDay], and whether sales have come in through toDay. */
export interface ChannelCustomersResult {
  newCustomers: number;
  complete: boolean;
}
export type ChannelMeasurer = (channel: string, fromDay: string, toDay: string) => ChannelCustomersResult | null;

/** The new customers each channel brought, by the day of their first purchase, for money list results' channel_value entries. */
export function channelMeasurer(r: Pick<CustomerValue, "status">, firsts: readonly { channel: string; day: string }[], lastSaleDay: string | null): ChannelMeasurer {
  return (channel, fromDay, toDay) => {
    if (r.status === "no_data") return null;
    const newCustomers = firsts.filter((f) => f.channel === channel && f.day >= fromDay && f.day <= toDay).length;
    return { newCustomers, complete: lastSaleDay !== null && lastSaleDay >= toDay };
  };
}

/** Each customer's acquisition channel and first purchase day, from the same reading as the report. */
export function customerFirsts(input: Omit<CustomerValueInput, "settings">): { firsts: { channel: string; day: string }[]; lastSaleDay: string | null } {
  const tz = input.timeZone;
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const nowMs = Date.parse(input.now);
  const { byCustomer } = readOrders(input.sales.events.filter((e) => Date.parse(e.occurredAt) <= nowMs), tz, customerOf);
  const leads = input.leads ? firstLeads(input.leads, customerOf) : new Map<string, Lead>();
  const firsts: { channel: string; day: string }[] = [];
  let last: string | null = null;
  for (const [id, list] of byCustomer) {
    const orders = [...list].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    firsts.push({ channel: acquisitionChannel(orders[0]!, leads.get(id), new Map()), day: orders[0]!.day });
    const l = orders.at(-1)!.day;
    if (last === null || l > last) last = l;
  }
  // A sale with no customer still says the store's sales have come in through its day.
  for (const e of input.sales.events) {
    const d = localDay(Date.parse(e.occurredAt), tz);
    if (Date.parse(e.occurredAt) <= nowMs && (last === null || d > last)) last = d;
  }
  return { firsts, lastSaleDay: last };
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

/** Phrases that ask what customers are worth over time, or which channel brings the best ones. */
const VALUE_PHRASES = [
  "customer value",
  "customers value",
  "customer lifetime value",
  "lifetime value",
  "ltv",
  "clv",
  "cltv",
  "customer worth",
  "customers worth",
  "a customer worth",
  "customer is worth",
  "customers are worth",
  "worth over time",
  "cohort",
  "cohorts",
  "repeat rate",
  "repeat purchase rate",
  "customer acquisition cost",
  "cac",
  "cost per new customer",
  "cost per customer",
  "pay back",
  "pays back",
  "paid back",
  "payback",
  "value per customer",
  "revenue per customer",
  "customer tiers",
  "top 10",
];
/** "Which channel brings the best customers?": a channel word and a customer-quality word together. */
const CHANNEL_WORDS = ["channel", "channels", "source", "sources", "ads", "ad", "advertising", "marketing", "platform", "platforms"];
const QUALITY_WORDS = ["best customers", "better customers", "most valuable customers", "valuable customers", "loyal customers", "repeat customers", "customers who come back", "customers that come back", "customers who return", "new customers"];

/** True when a question asks what a customer is worth or which channel brings the best customers. */
export function asksCustomerValue(text: string): boolean {
  const s = spaced(text);
  if (VALUE_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  return CHANNEL_WORDS.some((p) => s.includes(` ${p} `)) && QUALITY_WORDS.some((p) => s.includes(` ${p} `));
}

/** The report's figures for ask, each cited. */
export function customerValueFacts(r: CustomerValue): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  if (r.status !== "ok" || !r.citation.eventIds.length) return [];
  const out: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [
    { label: "customers", value: r.totals.customers, unit: "count", citation: r.citation },
    { label: "customer revenue", value: r.totals.revenueCents, unit: "cents", citation: r.citation },
  ];
  for (const c of r.channels.filter((x) => x.value365PerCustomerCents !== null)) out.push({ label: `365-day value per customer, ${c.label}`, value: c.value365PerCustomerCents!, unit: "cents", citation: r.citation });
  if (r.projection?.expectedCents !== null && r.projection?.expectedCents !== undefined) out.push({ label: `projected 365-day value of ${r.projection.month}'s new customers`, value: r.projection.expectedCents, unit: "cents", citation: r.citation });
  return out;
}

/** Counts and dollars only, for the Slack agents: never a customer. */
export function customerValueSummary(r: Pick<CustomerValue, "generatedAt" | "text">): string {
  return `Customer value as of ${r.generatedAt} (cohorts by month of first purchase, value by acquisition channel, tiers and a projection; counts and dollars only, no customer named; KaratOS sends nothing).\n${r.text}`;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * For CUSTOMER_VALUE_MIN_COHORT: the size of each channel's monthly cohort of new customers whose first purchase is
 * from `fromDay` through `toDay`, and the spread of the store's year-old customers' 365-day value (its coefficient of
 * variation, standard deviation ÷ mean), from which the cohort size whose average is within a quarter of the truth
 * (one standard error) follows: (cv ÷ 0.25)². Null cv with fewer than two year-old customers or a mean of 0.
 */
export function cohortSizes(input: Omit<CustomerValueInput, "settings">, fromDay: string, toDay: string): { sizes: number[]; cv: number | null; matured: number } {
  const tz = input.timeZone;
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const nowMs = Date.parse(input.now);
  const today = localDay(nowMs, tz);
  const { byCustomer } = readOrders(input.sales.events.filter((e) => Date.parse(e.occurredAt) <= nowMs), tz, customerOf);
  const leads = input.leads ? firstLeads(input.leads, customerOf) : new Map<string, Lead>();
  const groups = new Map<string, number>();
  const values: number[] = [];
  for (const [id, list] of byCustomer) {
    const orders = [...list].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    const first = orders[0]!;
    if (first.day >= fromDay && first.day <= toDay) {
      const key = `${acquisitionChannel(first, leads.get(id), new Map())}\u0000${first.day.slice(0, 7)}`;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    if (dayDiff(first.day, today) > CV_VALUE_DAYS) values.push(orders.reduce((s, o) => s + (dayDiff(first.day, o.day) <= CV_VALUE_DAYS ? o.cents : 0), 0));
  }
  let cv: number | null = null;
  if (values.length >= 2) {
    const mean = values.reduce((s, v) => s + v, 0) / values.length;
    const variance = values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length - 1);
    cv = mean > 0 ? Math.sqrt(variance) / mean : null;
  }
  return { sizes: [...groups.values()], cv, matured: values.length };
}

/** The read window: CV_HISTORY_DAYS back from now, to now. */
export function customerValueWindow(now: Date): { from: string; to: string } {
  return { from: new Date(now.getTime() - CV_HISTORY_DAYS * DAY_MS).toISOString(), to: new Date(now.getTime() + 1).toISOString() };
}
