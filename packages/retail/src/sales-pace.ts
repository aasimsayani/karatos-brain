import { durableEvent, payloadGone, type StoredEvent } from "@karatos/core";
import { addDays, cite, dayBounds, isDay, isTimeZone, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { VIP_LAPSED_DAYS, VIP_LIFETIME_CENTS } from "./departments/clienteling.js";
import { INVENTORY_AGED_DAYS } from "./departments/inventory.js";

/**
 * Sales pace: how sales, and online sales above all, are going today and
 * this week against what is normal for the store, and which sales can still
 * be won back. Worked out only from events the instance has already synced.
 *
 * - Pace compares today so far with the same weekday, cut at the same time of
 *   day, over the last PACE_BASELINE_WEEKS weeks, and this week so far with
 *   the same part of those weeks; and with the same weekday and week 52 weeks
 *   back, when the history reaches that far. A comparison with fewer than
 *   PACE_MIN_WEEKS weeks of history behind it says "not enough history"
 *   instead of a percentage.
 * - Recoverable sales are abandoned checkouts, orders still waiting on
 *   payment, pieces shoppers keep adding to their carts without buying, and
 *   best customers who have gone quiet. Each is a suggestion: KaratOS sends
 *   nothing, and any message, draft order or discount it could make waits
 *   behind the write gate and a named person's approval.
 * - Movers are the best sellers and the pieces whose sales dropped, beside
 *   their stock, so a fast seller running low and a slow piece with stock
 *   both show.
 *
 * This module is pure: the server reads the events and `buildSalesPace`
 * turns them into the report.
 */

/** The event types pace and movers count. Returns aren't pace: a refund is counted on its own day in the brief. */
export const PACE_SALE_TYPES = ["sale.completed"] as const;
/** Orders' latest states, for orders still waiting on payment. */
export const PACE_ORDER_TYPES = ["order.updated"] as const;
/** Abandoned checkouts, from a storefront that reports them (Shopify and Wix). */
export const PACE_CHECKOUT_TYPES = ["checkout.abandoned"] as const;
/** What stock and price each piece has: storefront products, counts and receipts. */
export const PACE_STOCK_TYPES = ["product.updated", "inventory.counted", "inventory.received"] as const;
/** Per-piece views and adds to cart, from web analytics (GA4). */
export const PACE_INTENT_TYPES = ["analytics.product_views_reported"] as const;

/** Weeks of the same weekday a day is compared with. */
export const PACE_BASELINE_WEEKS = 8;
/** Fewer weeks than this of history behind a comparison and it says "not enough history". */
export const PACE_MIN_WEEKS = 3;
/** The share of normal below which a day is "well below" pace: SALES_PACE_ALERT_PERCENT's default, 50%. */
export const PACE_ALERT_SHARE = 0.5;
/** A day is only called well below when a normal day has at least this many orders by the same time. */
export const PACE_MIN_EXPECTED_ORDERS = 3;
/** At or above this share of normal a day is "ahead"; at or above PACE_ON_PACE_SHARE, "on pace". */
export const PACE_AHEAD_SHARE = 1.1;
export const PACE_ON_PACE_SHARE = 0.9;
/** The channel the alert watches: what this report is for. */
export const PACE_FOCUS_CHANNEL = "online";
/** Days back an abandoned checkout is still worth a follow-up. */
export const RECOVER_CHECKOUT_DAYS = 7;
/** Days back an order still waiting on payment is listed. */
export const RECOVER_ORDER_DAYS = 14;
/** Days of analytics read for pieces added to carts and not bought. */
export const RECOVER_INTENT_DAYS = 7;
/** Adds to cart a piece needs beyond its purchases to be listed as high intent. */
export const RECOVER_INTENT_MIN_GAP = 3;
/** The movers' window: these days against the same number before them. */
export const MOVER_DAYS = 28;
/** A piece with fewer days of stock than this, at its recent pace, is running low. */
export const RUNNING_LOW_DAYS = 14;
/** A piece that sold at least this many in the window before is listed when it sold half or less since. */
export const MOVER_DROP_MIN_UNITS = 3;
/** How many of each list are shown; the rest are counted. */
export const PACE_SHOWN = 10;
/** How far back sales are read for new and returning customers, lapsed best customers and slow pieces: three years. */
export const PACE_HISTORY_DAYS = 1096;
/** Most events read for one part of the report. Past it that part is marked partial, never guessed. */
export const PACE_MAX_EVENTS = 50_000;
/** Event ids a figure's citation keeps in the JSON; the count is always whole. */
export const PACE_CITED_IDS = 50;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Input

/** Events read for one part of the report, oldest first, and whether there were more than were read. */
export interface PaceRead {
  events: readonly StoredEvent[];
  truncated: boolean;
}

export interface PaceSettings {
  /** SALES_PACE_ALERT_PERCENT as a share: below it, with enough orders expected, the day is well below normal. */
  alertShare: number;
  /** INVENTORY_AGED_DAYS: days without a sale before a piece with stock counts as slow. */
  agedDays: number;
  /** VIP_LAPSED_DAYS: days since a best customer's last purchase before they are due for outreach. */
  vipLapsedDays: number;
  /** What a best customer has spent, in cents, in the history read. */
  vipLifetimeCents: number;
}

export const DEFAULT_PACE_SETTINGS: PaceSettings = {
  alertShare: PACE_ALERT_SHARE,
  agedDays: INVENTORY_AGED_DAYS,
  vipLapsedDays: VIP_LAPSED_DAYS,
  vipLifetimeCents: VIP_LIFETIME_CENTS,
};

export interface SalesPaceInput {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  /** The store day reported, YYYY-MM-DD: today for a live report, the day before for the morning brief. */
  date: string;
  /** The instant the day is counted up to: now, or the end of the day for a day that is over. */
  asOf: string;
  /** Sales from the start of the baseline's first week up to asOf. */
  recent: PaceRead;
  /** Sales in the same week 52 weeks back. */
  lastYear: PaceRead;
  /** Sales from PACE_HISTORY_DAYS back to the start of the baseline. */
  history: PaceRead;
  /** The earliest sale the instance has, so a week before it is "no history", not "no sales". Null when none has synced. */
  firstSale: StoredEvent | null;
  orders: PaceRead;
  checkouts: PaceRead;
  stock: PaceRead;
  intent: PaceRead;
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  settings?: Partial<PaceSettings>;
  /** How many items each recoverable list shows: PACE_SHOWN unless given. The money list asks for all of them. */
  recoverableShown?: number;
}

// ---------------------------------------------------------------------------
// Output

export interface PaceFigures {
  orders: number;
  grossCents: number;
  /** Gross over orders; null with no orders. */
  averageOrderCents: number | null;
  /** Orders from customers with no earlier purchase in the history read. */
  newCustomerOrders: number;
  /** Orders from customers who bought before, here or in a linked system. */
  returningCustomerOrders: number;
  /** Orders with no customer named (guest checkouts, walk-ins). */
  guestOrders: number;
  /** The sale.completed events counted: the first PACE_CITED_IDS ids, and every system. */
  citation: Citation;
}

export interface PaceNormal {
  /** Weeks of history this normal is the average of. */
  weeks: number;
  orders: number;
  grossCents: number;
  averageOrderCents: number | null;
  /** For a day: what a whole normal day brings, so far-from-over days can be read against it. */
  fullGrossCents?: number;
}

export type PaceStatus = "not_enough_history" | "ahead" | "on_pace" | "behind" | "well_below";

export interface PaceComparison {
  /** The period counted: [from, to). */
  from: string;
  to: string;
  current: PaceFigures;
  /** The average of the same span in up to PACE_BASELINE_WEEKS earlier weeks with history; null with none. */
  normal: PaceNormal | null;
  /** The same span 52 weeks back, when the history reaches it; null when it doesn't. */
  lastYear: PaceFigures | null;
  /** Gross so far over normal gross by the same time; null when the normal is missing, short or zero. */
  share: number | null;
  status: PaceStatus;
}

export interface ChannelPace {
  /** "all", or a channel: online, store, phone, event. */
  channel: string;
  today: PaceComparison;
  week: PaceComparison;
}

export interface PaceAlert {
  channel: string;
  date: string;
  share: number;
  grossCents: number;
  normalGrossCents: number;
  orders: number;
  normalOrders: number;
  weeks: number;
  summary: string;
  citation: Citation;
}

export interface AbandonedCheckout {
  checkoutId: string;
  system: string;
  createdAt: string;
  customerId: string | null;
  totalCents: number;
  items: number;
  skus: string[];
  eventId: string;
  suggestion: string;
}

export interface UnpaidOrder {
  orderId: string;
  system: string;
  name: string | null;
  createdAt: string;
  status: string;
  customerId: string | null;
  totalCents: number;
  eventId: string;
  suggestion: string;
}

export interface HighIntentPiece {
  itemId: string;
  name: string | null;
  /** The catalog SKU the item stands for, when it matches one piece (see analyticsItemIndex); null otherwise. */
  sku: string | null;
  views: number;
  addedToCart: number;
  purchased: number;
  eventIds: string[];
  suggestion: string;
}

export interface LapsedCustomer {
  customerId: string;
  /** The references matched to this customer, across systems. */
  refs: string[];
  spentCents: number;
  orders: number;
  lastPurchaseAt: string;
  daysSince: number;
  eventIds: string[];
  suggestion: string;
}

export interface RecoverableList<T> {
  items: T[];
  /** All that qualified, listed or not. */
  count: number;
  valueCents: number;
  /** True when its events were more than were read. */
  partial: boolean;
}

export interface Mover {
  sku: string;
  title: string | null;
  units: number;
  previousUnits: number;
  revenueCents: number;
  onHand: number | null;
  /** Days the stock on hand lasts at the last MOVER_DAYS' pace; null when stock or sales aren't known. */
  daysOfCover: number | null;
  lastSaleAt: string | null;
  flag: "running_low" | "slow_with_stock" | null;
  suggestion: string;
}

export interface SlowPiece {
  sku: string;
  title: string | null;
  onHand: number;
  priceCents: number | null;
  /** Days since it last sold; null when it hasn't sold in the history read. */
  daysSinceSale: number | null;
  lastSaleAt: string | null;
  suggestion: string;
}

export interface SalesPaceReport {
  organizationId: string;
  date: string;
  timeZone: string;
  asOf: string;
  generatedAt: string;
  /** "no_data" when no sale has synced; "partial" when a read hit its cap. */
  status: "ok" | "partial" | "no_data";
  /** Whether the day is over: a brief's day is, a live one isn't. */
  dayComplete: boolean;
  channels: ChannelPace[];
  /** The focus channel, online, when it is well below normal. */
  alert: PaceAlert | null;
  recoverable: {
    abandonedCheckouts: RecoverableList<AbandonedCheckout> & { recoveredSince: number; available: boolean };
    unpaidOrders: RecoverableList<UnpaidOrder> & { paidSince: number };
    highIntent: RecoverableList<HighIntentPiece> & { available: boolean };
    lapsedBestCustomers: RecoverableList<LapsedCustomer>;
  };
  movers: { bestSellers: Mover[]; dropped: Mover[]; slowWithStock: SlowPiece[]; stockKnown: boolean };
  settings: PaceSettings;
  notes: string[];
  text: string;
}

// ---------------------------------------------------------------------------
// Reading events

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

interface SaleLine {
  sku: string;
  quantity: number;
  cents: number;
}

interface Sale {
  id: string;
  system: string;
  at: number;
  channel: string;
  cents: number;
  customer: string | null;
  saleId: string | null;
  lines: SaleLine[];
}

function readSale(event: StoredEvent): Sale | null {
  // An old sale is read from the fields retention kept of it (DURABLE_FIELDS), the same as a new one.
  const e = durableEvent(event);
  if (payloadGone(e) || e.type !== "sale.completed") return null;
  const p = e.payload;
  const cents = nonNegInt(p.totalCents);
  const at = Date.parse(e.occurredAt);
  if (cents === null || Number.isNaN(at)) return null;
  const lines: SaleLine[] = [];
  for (const raw of Array.isArray(p.lines) ? (p.lines as unknown[]) : []) {
    if (!isObject(raw)) continue;
    const sku = str(raw.sku);
    const quantity = nonNegInt(raw.quantity);
    if (!sku || quantity === null) continue;
    const unit = nonNegInt(raw.unitPriceCents) ?? 0;
    const discount = nonNegInt(raw.discountCents) ?? 0;
    lines.push({ sku, quantity, cents: Math.max(0, unit * quantity - discount) });
  }
  return { id: e.id, system: e.source, at, channel: str(p.channel) ?? "unknown", cents, customer: str(p.customerId), saleId: str(p.saleId), lines };
}

/** The latest version of each record, by its id field, from events oldest first. */
function latestBy(events: readonly StoredEvent[], field: string): StoredEvent[] {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const e = durableEvent(event);
    if (payloadGone(e)) continue;
    const id = str(e.payload[field]);
    if (!id) continue;
    const key = `${e.source}:${id}`;
    const seen = latest.get(key);
    if (!seen || Date.parse(e.occurredAt) >= Date.parse(seen.occurredAt)) latest.set(key, e);
  }
  return [...latest.values()];
}

// ---------------------------------------------------------------------------
// Pace

const share = (n: number, d: number) => Math.round((n / d) * 1000) / 1000;

function figures(sales: readonly Sale[], firstPurchase: ReadonlyMap<string, number>, customerOf: (ref: string) => string): PaceFigures {
  let gross = 0;
  let newer = 0;
  let returning = 0;
  let guest = 0;
  const systems = new Set<string>();
  for (const s of sales) {
    gross += s.cents;
    systems.add(s.system);
    if (s.customer === null) guest++;
    else if ((firstPurchase.get(customerOf(s.customer)) ?? s.at) < s.at) returning++;
    else newer++;
  }
  return {
    orders: sales.length,
    grossCents: gross,
    averageOrderCents: sales.length ? Math.round(gross / sales.length) : null,
    newCustomerOrders: newer,
    returningCustomerOrders: returning,
    guestOrders: guest,
    citation: { eventIds: sales.slice(0, PACE_CITED_IDS).map((s) => s.id), systems: [...systems].sort() },
  };
}

const within = (sales: readonly Sale[], from: number, to: number) => sales.filter((s) => s.at >= from && s.at < to);

function statusOf(current: PaceFigures, normal: PaceNormal | null, alertShare: number): { share: number | null; status: PaceStatus } {
  if (!normal || normal.weeks < PACE_MIN_WEEKS) return { share: null, status: "not_enough_history" };
  if (normal.grossCents === 0) return { share: null, status: current.grossCents > 0 ? "ahead" : "on_pace" };
  const s = share(current.grossCents, normal.grossCents);
  if (s >= PACE_AHEAD_SHARE) return { share: s, status: "ahead" };
  if (s >= PACE_ON_PACE_SHARE) return { share: s, status: "on_pace" };
  if (s < alertShare && normal.orders >= PACE_MIN_EXPECTED_ORDERS) return { share: s, status: "well_below" };
  return { share: s, status: "behind" };
}

/** Monday on or before a day. Weeks start on Monday, as they do in ask and views. */
export function weekStartOf(day: string): string {
  const weekday = new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

interface Span {
  from: number;
  to: number;
}

/**
 * The spans compared: the period itself and the same part of each earlier week. `start` is the period's first day
 * (the day, or its week's Monday); each span runs from that day's start to the same time of day on the reported
 * day's weekday, so a Tuesday at 14:00 is set beside Tuesdays to 14:00.
 */
function spansFor(start: string, date: string, elapsed: number, complete: boolean, timeZone: string, weeksBack: number): Span {
  const s = addDays(start, -7 * weeksBack);
  const d = dayBounds(addDays(date, -7 * weeksBack), timeZone);
  const from = Date.parse(dayBounds(s, timeZone).from);
  const to = complete ? Date.parse(d.to) : Math.min(Date.parse(d.from) + elapsed, Date.parse(d.to));
  return { from, to };
}

function compare(
  sales: readonly Sale[],
  lastYearSales: readonly Sale[],
  start: string,
  input: { date: string; elapsed: number; complete: boolean; timeZone: string; firstDay: string | null; alertShare: number },
  context: { firstPurchase: ReadonlyMap<string, number>; customerOf: (ref: string) => string; fullDay: boolean },
): PaceComparison {
  const { date, elapsed, complete, timeZone, firstDay } = input;
  const span = spansFor(start, date, elapsed, complete, timeZone, 0);
  const current = figures(within(sales, span.from, span.to), context.firstPurchase, context.customerOf);
  let weeks = 0;
  let orders = 0;
  let gross = 0;
  let full = 0;
  for (let k = 1; k <= PACE_BASELINE_WEEKS; k++) {
    // A week counts only when the history reaches back to its first day.
    if (firstDay === null || addDays(start, -7 * k) < firstDay) continue;
    const s = spansFor(start, date, elapsed, complete, timeZone, k);
    const part = within(sales, s.from, s.to);
    weeks++;
    orders += part.length;
    gross += part.reduce((n, x) => n + x.cents, 0);
    if (context.fullDay) {
      const day = dayBounds(addDays(date, -7 * k), timeZone);
      full += within(sales, Date.parse(day.from), Date.parse(day.to)).reduce((n, x) => n + x.cents, 0);
    }
  }
  const normal: PaceNormal | null = weeks
    ? {
        weeks,
        orders: Math.round((orders / weeks) * 10) / 10,
        grossCents: Math.round(gross / weeks),
        averageOrderCents: orders ? Math.round(gross / orders) : null,
        ...(context.fullDay ? { fullGrossCents: Math.round(full / weeks) } : {}),
      }
    : null;
  const ly = firstDay !== null && addDays(start, -364) >= firstDay ? spansFor(start, date, elapsed, complete, timeZone, 52) : null;
  const lastYear = ly ? figures(within(lastYearSales, ly.from, ly.to), context.firstPurchase, context.customerOf) : null;
  return { from: new Date(span.from).toISOString(), to: new Date(span.to).toISOString(), current, normal, lastYear, ...statusOf(current, normal, input.alertShare) };
}

// ---------------------------------------------------------------------------
// Recoverable sales

/** Payment states, lowercased, that say an order hasn't been paid in full yet, for a system this list doesn't name. */
const UNPAID_STATES: ReadonlySet<string> = new Set(["pending", "authorized", "partially_paid", "not_paid", "unpaid", "on-hold", "awaiting payment", "incomplete"]);

const states = (...s: string[]): ReadonlySet<string> => new Set(s);
const cancelled = (p: Record<string, unknown>) => str(p.cancelledAt) !== null || p.cancelled === true;
/** The field's value when it is one of the states (compared lowercased), as the system wrote it; null otherwise. */
function stateIn(p: Record<string, unknown>, field: string, unpaid: ReadonlySet<string>): string | null {
  const s = str(p[field]);
  return s && unpaid.has(s.toLowerCase()) ? s : null;
}

/** BigCommerce's unpaid order statuses by status_id: Incomplete, Pending, Awaiting Payment and Manual Verification Required. */
const BIGCOMMERCE_UNPAID: ReadonlyMap<number, string> = new Map([
  [0, "Incomplete"],
  [1, "Pending"],
  [7, "Awaiting Payment"],
  [12, "Manual Verification Required"],
]);

/**
 * How each storefront and marketplace says an order is still waiting on payment, in its own words and in the
 * order.updated field its connector writes. Each answers the state to show, or null when the order is paid,
 * cancelled, or in a state that isn't waiting on the buyer's money. See docs/sales-pace.md for each system's states.
 */
const UNPAID_BY_SYSTEM: Readonly<Record<string, (p: Record<string, unknown>) => string | null>> = {
  // displayFinancialStatus. EXPIRED is an authorization that lapsed before it was captured.
  shopify: (p) => (cancelled(p) ? null : stateIn(p, "financialStatus", states("pending", "authorized", "partially_paid", "expired"))),
  // paymentStatus. PENDING_MERCHANT is money the provider holds until the store finishes its setup; a REJECTED order is closed.
  wix: (p) => (cancelled(p) || str(p.status) === "REJECTED" ? null : stateIn(p, "financialStatus", states("not_paid", "pending", "partially_paid", "pending_merchant", "declined"))),
  // Pending payment, On hold (awaiting confirmation) and Failed (declined, nothing taken).
  woocommerce: (p) => (cancelled(p) ? null : stateIn(p, "status", states("pending", "on-hold", "failed"))),
  bigcommerce: (p) => {
    const id = p.statusId;
    if (typeof id !== "number" || !BIGCOMMERCE_UNPAID.has(id)) return null;
    return str(p.status) ?? BIGCOMMERCE_UNPAID.get(id)!;
  },
  // An open order with money still due; a completed one is paid in full and a draft can't be paid yet.
  square: (p) => (str(p.state) === "OPEN" && (nonNegInt(p.amountDueCents) ?? 0) > 0 ? "awaiting payment" : null),
  // paymentState; an order with no state is hidden and never shown at the register.
  clover: (p) => (str(p.state) === null ? null : stateIn(p, "financialStatus", states("open", "partially_paid"))),
  // paymentState, lowercased by the connector. Test orders and cancelled ones are left out.
  squarespace: (p) => (p.testMode === true || str(p.fulfillment) === "canceled" ? null : stateIn(p, "payment", states("pending", "authorized", "partially_paid", "failed"))),
  ebay: (p) => (cancelled(p) ? null : stateIn(p, "paymentStatus", states("pending", "failed"))),
  // Pending: placed, payment not yet authorized.
  amazon: (p) => stateIn(p, "status", states("pending")),
  etsy: (p) => (cancelled(p) || p.paid !== false ? null : "not paid"),
  whatnot: (p) => (cancelled(p) ? null : stateIn(p, "status", states("pending", "failed"))),
};

/** Marketplaces collect the buyer's payment themselves, so the store has no one to chase. */
const MARKETPLACES: ReadonlyMap<string, string> = new Map([
  ["amazon", "Amazon"],
  ["ebay", "eBay"],
  ["etsy", "Etsy"],
  ["whatnot", "Whatnot"],
]);

/**
 * Why an order is waiting on payment, or null when it isn't (or it was cancelled). `system` is the source that
 * synced it; a system without its own rule is read by the shared words most storefronts use.
 */
export function unpaidState(payload: Record<string, unknown>, system?: string): string | null {
  const rule = system !== undefined && Object.hasOwn(UNPAID_BY_SYSTEM, system) ? UNPAID_BY_SYSTEM[system]! : null;
  if (rule) return rule(payload);
  if (cancelled(payload)) return null;
  for (const field of ["financialStatus", "status"]) {
    const s = stateIn(payload, field, UNPAID_STATES);
    if (s) return s;
  }
  // Etsy says paid as a flag.
  if (payload.paid === false) return "not paid";
  return null;
}

/** True for a marketplace that collects the buyer's payment itself, so the store has no one to chase for it. */
export const collectsOwnPayment = (system: string): boolean => MARKETPLACES.has(system);

/** What to do about one order waiting on payment, by where it was placed. */
function unpaidSuggestion(system: string, label: string, total: number, state: string, channel: string | null): string {
  const marketplace = MARKETPLACES.get(system);
  if (marketplace) return `Order ${label} for ${dollars(total)} on ${marketplace} is still ${state.toLowerCase()}: ${marketplace} collects the payment, so there is no one to chase; don't ship it until ${marketplace} shows it paid.`;
  if (channel === "store") return `Order ${label} for ${dollars(total)} is still ${state.toLowerCase()} at the register: take the payment or void it.`;
  return `Order ${label} for ${dollars(total)} is still ${state.toLowerCase()}: check the payment and, if it failed, contact the customer.`;
}

function abandonedCheckouts(input: SalesPaceInput, asOf: number, sales: readonly Sale[], customerOf: (ref: string) => string) {
  const since = asOf - RECOVER_CHECKOUT_DAYS * DAY_MS;
  const items: AbandonedCheckout[] = [];
  let recoveredSince = 0;
  for (const e of latestBy(input.checkouts.events, "checkoutId")) {
    const p = e.payload;
    const created = Date.parse(str(p.createdAt) ?? e.occurredAt);
    const total = nonNegInt(p.totalCents);
    if (Number.isNaN(created) || created < since || created >= asOf || total === null || total === 0) continue;
    if (str(p.completedAt)) {
      recoveredSince++;
      continue;
    }
    const customer = str(p.customerId);
    // A customer who bought since, anywhere, has come back on their own.
    if (customer && sales.some((s) => s.customer !== null && s.at > created && s.at < asOf && customerOf(s.customer) === customerOf(customer))) {
      recoveredSince++;
      continue;
    }
    const lines = (Array.isArray(p.lines) ? (p.lines as unknown[]) : []).filter(isObject);
    const skus = [...new Set(lines.map((l) => str(l.sku)).filter((s): s is string => s !== null))];
    const items_ = lines.reduce((n, l) => n + (nonNegInt(l.quantity) ?? 0), 0);
    items.push({
      checkoutId: str(p.checkoutId)!,
      system: e.source,
      createdAt: new Date(created).toISOString(),
      customerId: customer,
      totalCents: total,
      items: items_,
      skus,
      eventId: e.id,
      suggestion: customer
        ? `Follow up personally with customer ${customer} about the ${dollars(total)} checkout they left; a store's own recovery email may already have gone.`
        : `A ${dollars(total)} checkout was left with no customer record to follow up with; check the storefront's own recovery email is on.`,
    });
  }
  items.sort((a, b) => b.totalCents - a.totalCents || a.createdAt.localeCompare(b.createdAt));
  return {
    items: items.slice(0, input.recoverableShown ?? PACE_SHOWN),
    count: items.length,
    valueCents: items.reduce((n, i) => n + i.totalCents, 0),
    partial: input.checkouts.truncated,
    recoveredSince,
    available: input.checkouts.events.length > 0,
  };
}

function unpaidOrders(input: SalesPaceInput, asOf: number, allSales: readonly Sale[]): RecoverableList<UnpaidOrder> & { paidSince: number } {
  const since = asOf - RECOVER_ORDER_DAYS * DAY_MS;
  const paid = new Set(allSales.flatMap((s) => (s.saleId ? [`${s.system}:${s.saleId}`] : [])));
  // Orders seen waiting on payment at any version read: one paid since came back on its own.
  const waited = new Set<string>();
  for (const event of input.orders.events) {
    const e = durableEvent(event);
    const id = str(e.payload.orderId);
    if (id && !payloadGone(e) && unpaidState(e.payload, e.source) !== null) waited.add(`${e.source}:${id}`);
  }
  const items: UnpaidOrder[] = [];
  let paidSince = 0;
  for (const e of latestBy(input.orders.events, "orderId")) {
    const p = e.payload;
    const created = Date.parse(str(p.createdAt) ?? e.occurredAt);
    const total = nonNegInt(p.totalCents);
    const state = unpaidState(p, e.source);
    const orderId = str(p.orderId)!;
    const key = `${e.source}:${orderId}`;
    if (total === null || total === 0 || Number.isNaN(created) || created < since || created >= asOf) continue;
    if (state === null || paid.has(key)) {
      if (waited.has(key) && (paid.has(key) || !cancelled(p))) paidSince++;
      continue;
    }
    const name = str(p.name);
    items.push({
      orderId,
      system: e.source,
      name,
      createdAt: new Date(created).toISOString(),
      status: state,
      customerId: str(p.customerId),
      totalCents: total,
      eventId: e.id,
      suggestion: unpaidSuggestion(e.source, name ?? orderId, total, state, str(p.channel)),
    });
  }
  items.sort((a, b) => b.totalCents - a.totalCents || a.createdAt.localeCompare(b.createdAt));
  return { items: items.slice(0, input.recoverableShown ?? PACE_SHOWN), count: items.length, valueCents: items.reduce((n, i) => n + i.totalCents, 0), partial: input.orders.truncated, paidSince };
}

function highIntent(input: SalesPaceInput, asOf: number) {
  const since = asOf - RECOVER_INTENT_DAYS * DAY_MS;
  const byItem = new Map<string, { name: string | null; views: number; added: number; bought: number; ids: string[] }>();
  // A revised row is a new version of the same day's figures, not more of them.
  for (const e of latestAnalyticsRows(input.intent.events)) {
    const at = Date.parse(e.occurredAt);
    const itemId = str(e.payload.itemId);
    if (Number.isNaN(at) || at < since || at >= asOf || !itemId || itemId === "(not set)") continue;
    const row = byItem.get(itemId) ?? { name: null, views: 0, added: 0, bought: 0, ids: [] };
    row.name ??= str(e.payload.itemName);
    row.views += nonNegInt(e.payload.views) ?? 0;
    row.added += nonNegInt(e.payload.addedToCart) ?? 0;
    row.bought += nonNegInt(e.payload.purchased) ?? 0;
    row.ids.push(e.id);
    byItem.set(itemId, row);
  }
  const index = analyticsItemIndex(input.stock.events);
  const items: HighIntentPiece[] = [...byItem.entries()]
    .filter(([, r]) => r.added - r.bought >= RECOVER_INTENT_MIN_GAP)
    .map(([itemId, r]) => ({
      itemId,
      name: r.name,
      sku: ((m) => (m && m.skus.length === 1 ? m.skus[0]! : null))(index.match(itemId, r.name)),
      views: r.views,
      addedToCart: r.added,
      purchased: r.bought,
      eventIds: r.ids.slice(0, PACE_CITED_IDS),
      suggestion: `${r.name ?? itemId} was added to carts ${r.added} times in ${RECOVER_INTENT_DAYS} days and bought ${r.bought}: check its price, photos, sizing and shipping time.`,
    }))
    .sort((a, b) => b.addedToCart - b.purchased - (a.addedToCart - a.purchased) || a.itemId.localeCompare(b.itemId));
  return { items: items.slice(0, PACE_SHOWN), count: items.length, valueCents: 0, partial: input.intent.truncated, available: input.intent.events.length > 0 };
}

function lapsedBest(sales: readonly Sale[], asOf: number, settings: PaceSettings, customerOf: (ref: string) => string, partial: boolean, shown: number): RecoverableList<LapsedCustomer> {
  const byCustomer = new Map<string, { refs: Set<string>; spent: number; orders: number; last: Sale; ids: string[] }>();
  for (const s of sales) {
    if (s.customer === null || s.at >= asOf) continue;
    const c = customerOf(s.customer);
    const row = byCustomer.get(c) ?? { refs: new Set<string>(), spent: 0, orders: 0, last: s, ids: [] };
    row.refs.add(s.customer);
    row.spent += s.cents;
    row.orders++;
    if (s.at >= row.last.at) row.last = s;
    row.ids.push(s.id);
    byCustomer.set(c, row);
  }
  const items: LapsedCustomer[] = [];
  for (const [customerId, r] of byCustomer) {
    const daysSince = Math.floor((asOf - r.last.at) / DAY_MS);
    if (r.spent < settings.vipLifetimeCents || daysSince < settings.vipLapsedDays) continue;
    items.push({
      customerId,
      refs: [...r.refs].sort(),
      spentCents: r.spent,
      orders: r.orders,
      lastPurchaseAt: new Date(r.last.at).toISOString(),
      daysSince,
      eventIds: r.ids.slice(-PACE_CITED_IDS),
      suggestion: `A best customer (${dollars(r.spent)} over ${r.orders} ${r.orders === 1 ? "order" : "orders"}) last bought ${daysSince} days ago: a personal note or an invitation to see something new, if they agreed to hear from the store.`,
    });
  }
  items.sort((a, b) => b.spentCents - a.spentCents || a.customerId.localeCompare(b.customerId));
  return { items: items.slice(0, shown), count: items.length, valueCents: items.reduce((n, i) => n + i.spentCents, 0), partial };
}

// ---------------------------------------------------------------------------
// Movers

interface StockLine {
  title: string | null;
  onHand: number | null;
  onHandAt: number;
  priceCents: number | null;
  firstSeen: number;
}

function stockBySku(events: readonly StoredEvent[], asOf: number): Map<string, StockLine> {
  const lines = new Map<string, StockLine>();
  const line = (sku: string, at: number) => {
    let l = lines.get(sku);
    if (!l) lines.set(sku, (l = { title: null, onHand: null, onHandAt: Number.NEGATIVE_INFINITY, priceCents: null, firstSeen: at }));
    l.firstSeen = Math.min(l.firstSeen, at);
    return l;
  };
  for (const event of events) {
    const e = durableEvent(event);
    const at = Date.parse(e.occurredAt);
    if (payloadGone(e) || Number.isNaN(at) || at >= asOf) continue;
    const p = e.payload;
    if (e.type === "product.updated") {
      for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
        if (!isObject(v)) continue;
        const sku = str(v.sku);
        if (!sku) continue;
        const l = line(sku, at);
        l.title = str(p.title) ?? l.title;
        const q = typeof v.inventoryQuantity === "number" && Number.isSafeInteger(v.inventoryQuantity) ? v.inventoryQuantity : null;
        if (q !== null && at >= l.onHandAt) {
          l.onHand = q;
          l.onHandAt = at;
        }
        l.priceCents = nonNegInt(v.priceCents) ?? l.priceCents;
      }
    } else {
      const sku = str(p.sku);
      if (!sku) continue;
      const l = line(sku, at);
      l.title ??= str(p.title);
      if (e.type === "inventory.counted") {
        const q = nonNegInt(p.onHand);
        if (q !== null && at >= l.onHandAt) {
          l.onHand = q;
          l.onHandAt = at;
        }
      } else {
        l.priceCents ??= nonNegInt(p.retailPriceCents);
      }
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Matching web analytics items to the catalog

/** One product as the catalog knows it: its system's id, title and SKUs. */
export interface CatalogProduct {
  /** `<system>:<productId>`, such as `shopify:shopify:product:8001`. */
  key: string;
  title: string | null;
  skus: string[];
}

/** What a web analytics item id stands for in the catalog, and how it was matched. */
export interface AnalyticsItemMatch {
  /**
   * sku: the item id is a SKU. variant: it is a storefront variant id, alone or in Shopify's Google channel form
   * (shopify_US_<product>_<variant>). product: it is a product id. title: its name is one product's title, and only one's.
   */
  by: "sku" | "variant" | "product" | "title";
  /** The SKUs it covers: one for a SKU or variant, every variant's for a product. */
  skus: string[];
  /** The product, when it was matched by product or title, or its one SKU belongs to a known product. */
  product: CatalogProduct | null;
}

export interface AnalyticsItemIndex {
  match(itemId: string, itemName?: string | null): AnalyticsItemMatch | null;
  /** The product a SKU belongs to, when the catalog says. */
  productOf(sku: string): CatalogProduct | null;
}

/** The part of an id after its last ":" (Shopify's `shopify:variant:4401` is 4401), lowercased. */
const tailOf = (id: string) => id.slice(id.lastIndexOf(":") + 1).trim().toLowerCase();

/**
 * An index of the catalog for matching web analytics items (GA4's itemId and itemName) to SKUs, from product.updated,
 * inventory.counted and inventory.received events. GA4 holds whatever the storefront's tag sends as item_id: the
 * SKU, the variant id, Shopify's Google channel id (shopify_US_<product>_<variant>) or the product id. Each is tried
 * in that order, then the item's name against product titles that only one product has. Case is ignored.
 */
export function analyticsItemIndex(events: readonly StoredEvent[]): AnalyticsItemIndex {
  const skus = new Map<string, string>();
  const variants = new Map<string, string>();
  const products = new Map<string, CatalogProduct>();
  const byProductId = new Map<string, CatalogProduct>();
  const bySku = new Map<string, CatalogProduct>();
  const titles = new Map<string, Set<CatalogProduct>>();
  const sorted = [...events].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
  for (const event of sorted) {
    const e = durableEvent(event);
    if (payloadGone(e)) continue;
    const p = e.payload;
    if (e.type !== "product.updated") {
      const sku = str(p.sku);
      if (sku) skus.set(sku.toLowerCase(), sku);
      continue;
    }
    const productId = str(p.productId);
    const key = productId ? `${e.source}:${productId}` : null;
    let product: CatalogProduct | null = null;
    if (key) {
      product = products.get(key) ?? { key, title: null, skus: [] };
      products.set(key, product);
      product.title = str(p.title) ?? product.title;
      byProductId.set(tailOf(productId!), product);
    }
    for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
      if (!isObject(v)) continue;
      const sku = str(v.sku);
      if (!sku) continue;
      skus.set(sku.toLowerCase(), sku);
      const variant = str(v.variantId);
      if (variant) variants.set(tailOf(variant), sku);
      if (product) {
        if (!product.skus.includes(sku)) product.skus.push(sku);
        bySku.set(sku, product);
      }
    }
  }
  for (const product of products.values()) {
    product.skus.sort();
    const t = product.title?.toLowerCase();
    if (t) titles.set(t, (titles.get(t) ?? new Set()).add(product));
  }
  const one = (by: AnalyticsItemMatch["by"], sku: string): AnalyticsItemMatch => ({ by, skus: [sku], product: bySku.get(sku) ?? null });
  const whole = (by: AnalyticsItemMatch["by"], product: CatalogProduct): AnalyticsItemMatch | null => (product.skus.length ? { by, skus: [...product.skus], product } : null);
  return {
    productOf: (sku) => bySku.get(sku) ?? null,
    match(itemId, itemName) {
      const id = itemId.trim().toLowerCase();
      if (!id || id === "(not set)") return null;
      const sku = skus.get(id);
      if (sku) return one("sku", sku);
      // Shopify's Google & YouTube channel: shopify_<country>_<product id>_<variant id>.
      const parts = id.split("_");
      const shopify = parts.length === 4 && parts[0] === "shopify" ? { product: parts[2]!, variant: parts[3]! } : null;
      const variant = variants.get(shopify ? shopify.variant : id);
      if (variant) return one("variant", variant);
      const product = byProductId.get(shopify ? shopify.product : id);
      if (product) {
        const m = whole("product", product);
        if (m) return m;
      }
      const named = itemName ? titles.get(itemName.trim().toLowerCase()) : undefined;
      if (named && named.size === 1) return whole("title", [...named][0]!);
      return null;
    },
  };
}

/** A GA4 product row's own key: its system, property, day and item, so a revised row replaces the version before it. */
export function analyticsRowKey(e: StoredEvent): string | null {
  const itemId = str(e.payload.itemId);
  if (!itemId) return null;
  const day = str(e.payload.day) ?? e.occurredAt.slice(0, 10);
  return [e.source, str(e.payload.propertyId) ?? "", day, itemId].join("\u0000");
}

/** Each GA4 product row at its latest version: the one received last, then the higher id. Oldest first. */
export function latestAnalyticsRows(events: readonly StoredEvent[]): StoredEvent[] {
  const latest = new Map<string, StoredEvent>();
  for (const event of events) {
    const e = durableEvent(event);
    if (payloadGone(e)) continue;
    const key = analyticsRowKey(e);
    if (key === null) continue;
    const known = latest.get(key);
    if (!known || e.receivedAt > known.receivedAt || (e.receivedAt === known.receivedAt && e.id > known.id)) latest.set(key, e);
  }
  return [...latest.values()].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
}

function movers(allSales: readonly Sale[], input: SalesPaceInput, asOf: number, settings: PaceSettings, firstSaleAt: number | null) {
  const recentFrom = asOf - MOVER_DAYS * DAY_MS;
  const priorFrom = recentFrom - MOVER_DAYS * DAY_MS;
  const bySku = new Map<string, { units: number; previous: number; revenue: number; last: number | null }>();
  for (const s of allSales) {
    if (s.at >= asOf) continue;
    for (const l of s.lines) {
      const row = bySku.get(l.sku) ?? { units: 0, previous: 0, revenue: 0, last: null };
      if (s.at >= recentFrom) {
        row.units += l.quantity;
        row.revenue += l.cents;
      } else if (s.at >= priorFrom) row.previous += l.quantity;
      row.last = row.last === null ? s.at : Math.max(row.last, s.at);
      bySku.set(l.sku, row);
    }
  }
  const stock = stockBySku(input.stock.events, asOf);
  const mover = (sku: string, r: { units: number; previous: number; revenue: number; last: number | null }): Mover => {
    const st = stock.get(sku);
    const onHand = st?.onHand ?? null;
    const cover = onHand !== null && r.units > 0 ? Math.round((onHand / (r.units / MOVER_DAYS)) * 10) / 10 : null;
    const low = onHand !== null && r.units > 0 && (onHand <= 1 || (cover !== null && cover < RUNNING_LOW_DAYS));
    const slow = onHand !== null && onHand > 0 && r.units < r.previous;
    const title = st?.title ?? null;
    const name = title ? `${title} (${sku})` : sku;
    return {
      sku,
      title,
      units: r.units,
      previousUnits: r.previous,
      revenueCents: r.revenue,
      onHand,
      daysOfCover: cover,
      lastSaleAt: r.last === null ? null : new Date(r.last).toISOString(),
      flag: low ? "running_low" : slow ? "slow_with_stock" : null,
      suggestion: low
        ? `${name} sold ${r.units} in ${MOVER_DAYS} days with ${Math.max(onHand ?? 0, 0)} left: reorder or remake before it sells out.`
        : slow
          ? `${name} sold ${r.units} in the last ${MOVER_DAYS} days against ${r.previous} before, with ${onHand} on hand: feature it again or check its listing.`
          : r.units >= r.previous
            ? `${name} is selling: keep it in front of shoppers.`
            : `${name} sold ${r.units} in the last ${MOVER_DAYS} days against ${r.previous} before.`,
    };
  };
  const rows = [...bySku.entries()];
  const bestSellers = rows
    .filter(([, r]) => r.units > 0)
    .sort(([a, x], [b, y]) => y.units - x.units || y.revenue - x.revenue || a.localeCompare(b))
    .slice(0, PACE_SHOWN)
    .map(([sku, r]) => mover(sku, r));
  const dropped = rows
    .filter(([, r]) => r.previous >= MOVER_DROP_MIN_UNITS && r.units * 2 <= r.previous)
    .sort(([a, x], [b, y]) => y.previous - y.units - (x.previous - x.units) || a.localeCompare(b))
    .slice(0, PACE_SHOWN)
    .map(([sku, r]) => mover(sku, r));
  // Slow: stock on hand and no sale in agedDays, as the aged-stock rule counts it, once the history reaches that far.
  const agedFrom = asOf - settings.agedDays * DAY_MS;
  const historyReaches = firstSaleAt !== null && firstSaleAt <= agedFrom;
  const slowWithStock: SlowPiece[] = [...stock.entries()]
    .flatMap(([sku, st]) => {
      if (st.onHand === null || st.onHand <= 0) return [];
      const last = bySku.get(sku)?.last ?? null;
      if (last !== null ? last > agedFrom : !historyReaches || st.firstSeen > agedFrom) return [];
      const daysSinceSale = last === null ? null : Math.floor((asOf - last) / DAY_MS);
      const name = st.title ? `${st.title} (${sku})` : sku;
      return [
        {
          sku,
          title: st.title,
          onHand: st.onHand,
          priceCents: st.priceCents,
          daysSinceSale,
          lastSaleAt: last === null ? null : new Date(last).toISOString(),
          suggestion: `${name} has ${st.onHand} on hand and ${daysSinceSale === null ? "no sale on record" : `no sale in ${daysSinceSale} days`}: feature it online, move it to another channel, or mark it down.`,
        },
      ];
    })
    .sort((a, b) => b.onHand * (b.priceCents ?? 0) - a.onHand * (a.priceCents ?? 0) || a.sku.localeCompare(b.sku))
    .slice(0, PACE_SHOWN);
  return { bestSellers, dropped, slowWithStock, stockKnown: stock.size > 0 };
}

// ---------------------------------------------------------------------------
// Text

const pctText = (s: number) => `${Math.round(s * 100)}%`;

function comparisonText(label: string, c: PaceComparison): string {
  const cur = `${c.current.orders} ${c.current.orders === 1 ? "order" : "orders"}, ${dollars(c.current.grossCents)}${c.current.averageOrderCents !== null ? ` (average ${dollars(c.current.averageOrderCents)})` : ""}`;
  const who = c.current.orders ? `; ${c.current.newCustomerOrders} new, ${c.current.returningCustomerOrders} returning, ${c.current.guestOrders} guest` : "";
  const cites = c.current.orders ? ` ${cite(c.current.citation)}` : "";
  let vs: string;
  if (c.status === "not_enough_history") vs = `not enough history to say what is normal (${c.normal?.weeks ?? 0} of ${PACE_MIN_WEEKS} weeks needed)`;
  else if (c.share === null) vs = `normal is ${dollars(c.normal!.grossCents)} by now over ${c.normal!.weeks} weeks`;
  else vs = `${pctText(c.share)} of normal (${dollars(c.normal!.grossCents)}, ${c.normal!.orders} orders by now, over ${c.normal!.weeks} weeks): ${c.status.replace(/_/g, " ")}`;
  const ly = c.lastYear ? `; same time last year ${c.lastYear.orders} orders, ${dollars(c.lastYear.grossCents)}` : "";
  return `${label}: ${cur}${who}${cites}; ${vs}${ly}.`;
}

function render(r: Omit<SalesPaceReport, "text">): string {
  const lines = [`Sales pace for ${r.date} (${r.timeZone}), ${r.dayComplete ? "the whole day" : `as of ${r.asOf}`}`];
  if (r.status === "no_data") {
    lines.push("No sales have synced into this instance yet, so there is no pace to report. Connect an online store or point of sale to see it here.");
    return lines.join("\n");
  }
  if (r.alert) lines.push(`Alert: ${r.alert.summary}`);
  for (const c of r.channels) {
    lines.push("", c.channel === "all" ? "All channels" : `Channel ${c.channel}`);
    lines.push(comparisonText(r.dayComplete ? "The day" : "Today so far", c.today), comparisonText("This week so far", c.week));
  }
  const rec = r.recoverable;
  lines.push("", "Recoverable (suggestions only; KaratOS sends nothing)");
  const ac = rec.abandonedCheckouts;
  lines.push(
    ac.available
      ? `Abandoned checkouts, last ${RECOVER_CHECKOUT_DAYS} days: ${ac.count} worth ${dollars(ac.valueCents)}; ${ac.recoveredSince} came back on their own.`
      : "Abandoned checkouts: none have synced (Shopify and Wix report them).",
    ...ac.items.map((i) => `- ${i.suggestion} [event ${i.eventId}; ${i.system}]`),
    `Orders waiting on payment, last ${RECOVER_ORDER_DAYS} days: ${rec.unpaidOrders.count} worth ${dollars(rec.unpaidOrders.valueCents)}; ${rec.unpaidOrders.paidSince} paid since.`,
    ...rec.unpaidOrders.items.map((i) => `- ${i.suggestion} [event ${i.eventId}; ${i.system}]`),
    rec.highIntent.available
      ? `Pieces added to carts and not bought, last ${RECOVER_INTENT_DAYS} days: ${rec.highIntent.count}.`
      : "Pieces added to carts and not bought: no web analytics have synced (connect Google Analytics).",
    ...rec.highIntent.items.map((i) => `- ${i.suggestion}`),
    `Best customers due for outreach: ${rec.lapsedBestCustomers.count}.`,
    ...rec.lapsedBestCustomers.items.map((i) => `- ${i.customerId}: ${i.suggestion}`),
  );
  lines.push("", `Movers (last ${MOVER_DAYS} days against the ${MOVER_DAYS} before)`);
  if (!r.movers.bestSellers.length) lines.push("No pieces sold in the window.");
  else lines.push(`Best sellers: ${r.movers.bestSellers.map((m) => `${m.sku} ${m.units}${m.flag === "running_low" ? " (running low)" : ""}`).join(", ")}.`);
  if (r.movers.dropped.length) lines.push(`Dropped: ${r.movers.dropped.map((m) => `${m.sku} ${m.previousUnits} to ${m.units}`).join(", ")}.`);
  if (r.movers.slowWithStock.length) lines.push(`Slow with stock: ${r.movers.slowWithStock.map((m) => `${m.sku} (${m.onHand} on hand)`).join(", ")}.`);
  lines.push(...r.notes);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------

/** Builds the sales pace report. Pure: the same input always gives the same report. */
export function buildSalesPace(input: SalesPaceInput): SalesPaceReport {
  if (!isDay(input.date)) throw new RangeError("date must be a day written YYYY-MM-DD");
  if (!isTimeZone(input.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  const settings: PaceSettings = { ...DEFAULT_PACE_SETTINGS, ...input.settings };
  if (!(settings.alertShare > 0 && settings.alertShare < 1)) throw new RangeError("the pace alert share must be above 0 and below 1");
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const day = dayBounds(input.date, input.timeZone);
  const dayStart = Date.parse(day.from);
  const dayEnd = Date.parse(day.to);
  const asOfMs = Date.parse(input.asOf);
  if (Number.isNaN(asOfMs) || asOfMs < dayStart) throw new RangeError("asOf must be an instant on or after the start of the day reported");
  const complete = asOfMs >= dayEnd;
  const asOf = Math.min(asOfMs, dayEnd);
  const elapsed = asOf - dayStart;

  const parse = (read: PaceRead) => read.events.flatMap((e) => readSale(e) ?? []);
  const recent = parse(input.recent);
  const lastYear = parse(input.lastYear);
  const history = parse(input.history);
  const all = [...history, ...lastYear, ...recent].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  const unique = all.filter((s, i) => i === 0 || all[i - 1]!.id !== s.id);
  const firstPurchase = new Map<string, number>();
  for (const s of unique) if (s.customer !== null && !firstPurchase.has(customerOf(s.customer))) firstPurchase.set(customerOf(s.customer), s.at);

  const firstSaleAt = input.firstSale ? Date.parse(input.firstSale.occurredAt) : null;
  const firstDay = firstSaleAt === null ? null : localDay(firstSaleAt, input.timeZone);
  const base = { date: input.date, elapsed, complete, timeZone: input.timeZone, firstDay, alertShare: settings.alertShare };
  const inPeriod = recent.filter((s) => s.at < asOf);
  // Every channel with a sale in the baseline weeks or today, so a channel with none yet today still shows (and alerts).
  const channelNames = [...new Set(recent.map((s) => s.channel))].sort((a, b) => (a === PACE_FOCUS_CHANNEL ? -1 : b === PACE_FOCUS_CHANNEL ? 1 : a.localeCompare(b)));
  const channels: ChannelPace[] = ["all", ...channelNames].map((channel) => {
    const pick = (list: readonly Sale[]) => (channel === "all" ? list : list.filter((s) => s.channel === channel));
    const sales = pick(inPeriod);
    const ly = pick(lastYear);
    return {
      channel,
      today: compare(sales, ly, input.date, base, { firstPurchase, customerOf, fullDay: true }),
      week: compare(sales, ly, weekStartOf(input.date), base, { firstPurchase, customerOf, fullDay: false }),
    };
  });

  const focus = channels.find((c) => c.channel === PACE_FOCUS_CHANNEL);
  let alert: PaceAlert | null = null;
  if (focus && focus.today.status === "well_below" && focus.today.share !== null && focus.today.normal) {
    const t = focus.today;
    alert = {
      channel: PACE_FOCUS_CHANNEL,
      date: input.date,
      share: t.share!,
      grossCents: t.current.grossCents,
      normalGrossCents: t.normal!.grossCents,
      orders: t.current.orders,
      normalOrders: t.normal!.orders,
      weeks: t.normal!.weeks,
      summary: `Online sales ${complete ? `on ${input.date} were` : "today are"} at ${pctText(t.share!)} of a normal ${weekdayName(input.date)}${complete ? "" : " by this time"}: ${dollars(t.current.grossCents)} from ${t.current.orders} ${t.current.orders === 1 ? "order" : "orders"} against ${dollars(t.normal!.grossCents)} from ${t.normal!.orders} over the last ${t.normal!.weeks} weeks. Check the site, checkout and payments, and that ads and emails went out.`,
      citation: t.current.citation,
    };
  }

  const partial = [input.recent, input.lastYear, input.history].some((r) => r.truncated);
  const notes: string[] = [];
  if (input.recent.truncated) notes.push(`More than ${PACE_MAX_EVENTS} recent sales were found; only the first ${PACE_MAX_EVENTS} were read, so pace is a floor.`);
  if (input.history.truncated) notes.push(`More than ${PACE_MAX_EVENTS} older sales were found; new and returning customers, best customers and slow pieces use the first ${PACE_MAX_EVENTS}.`);
  notes.push(
    `New means no earlier purchase in the ${PACE_HISTORY_DAYS} days of sales read, in any system linked by identity matching. Pace counts sales, not returns, and normal is the same weekday cut at the same time of day.`,
  );
  const report = {
    organizationId: input.organizationId,
    date: input.date,
    timeZone: input.timeZone,
    asOf: new Date(asOf).toISOString(),
    generatedAt: input.generatedAt,
    status: (input.firstSale === null && unique.length === 0 ? "no_data" : partial ? "partial" : "ok") as SalesPaceReport["status"],
    dayComplete: complete,
    channels,
    alert,
    recoverable: {
      abandonedCheckouts: abandonedCheckouts(input, asOf, unique, customerOf),
      unpaidOrders: unpaidOrders(input, asOf, unique),
      highIntent: highIntent(input, asOf),
      lapsedBestCustomers: lapsedBest(unique, asOf, settings, customerOf, input.history.truncated, input.recoverableShown ?? PACE_SHOWN),
    },
    movers: movers(unique, input, asOf, settings, firstSaleAt),
    settings,
    notes,
  };
  return { ...report, text: render(report) };
}

function weekdayName(day: string): string {
  return ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay()]!;
}

/** One figure of a pace answer, cited, in the shape ask's facts take. */
export interface PaceFact {
  label: string;
  value: number;
  unit: "count" | "cents";
  citation: Citation;
}

/**
 * The short answer to "how are online sales today?": the focus channel (or all channels, when the store has no
 * online sales) today and this week against normal, then what can be recovered and what is moving.
 */
export function paceAnswer(report: SalesPaceReport): { text: string; facts: PaceFact[] } {
  const focus = report.channels.find((c) => c.channel === PACE_FOCUS_CHANNEL) ?? report.channels[0]!;
  const name = focus.channel === "all" ? "All sales" : `${focus.channel[0]!.toUpperCase()}${focus.channel.slice(1)} sales`;
  const lines: string[] = [];
  if (report.alert) lines.push(report.alert.summary);
  lines.push(comparisonText(`${name} ${report.dayComplete ? `on ${report.date}` : "today so far"}`, focus.today), comparisonText(`${name} this week so far`, focus.week));
  const all = report.channels[0]!;
  if (focus !== all) lines.push(comparisonText(`All channels ${report.dayComplete ? `on ${report.date}` : "today so far"}`, all.today));
  const rec = report.recoverable;
  const parts = [
    rec.abandonedCheckouts.available ? `${rec.abandonedCheckouts.count} abandoned ${rec.abandonedCheckouts.count === 1 ? "checkout" : "checkouts"} worth ${dollars(rec.abandonedCheckouts.valueCents)}` : null,
    `${rec.unpaidOrders.count} ${rec.unpaidOrders.count === 1 ? "order" : "orders"} waiting on payment worth ${dollars(rec.unpaidOrders.valueCents)}`,
    rec.highIntent.available ? `${rec.highIntent.count} ${rec.highIntent.count === 1 ? "piece" : "pieces"} added to carts and not bought` : null,
    `${rec.lapsedBestCustomers.count} best ${rec.lapsedBestCustomers.count === 1 ? "customer" : "customers"} due for outreach`,
  ].filter((p): p is string => p !== null);
  lines.push(`Recoverable: ${parts.join("; ")}. Suggestions only; KaratOS sends nothing.`);
  const low = report.movers.bestSellers.filter((m) => m.flag === "running_low");
  if (report.movers.bestSellers.length) {
    lines.push(`Best sellers, last ${MOVER_DAYS} days: ${report.movers.bestSellers.slice(0, 5).map((m) => `${m.title ?? m.sku} (${m.units})`).join(", ")}${low.length ? `; running low: ${low.map((m) => m.title ?? m.sku).join(", ")}` : ""}.`);
  }
  const facts: PaceFact[] = [];
  for (const [label, c] of [
    [`${focus.channel} today`, focus.today],
    [`${focus.channel} this week`, focus.week],
  ] as const) {
    if (!c.current.citation.eventIds.length) continue;
    facts.push({ label: `${label}: orders`, value: c.current.orders, unit: "count", citation: c.current.citation });
    facts.push({ label: `${label}: gross`, value: c.current.grossCents, unit: "cents", citation: c.current.citation });
  }
  return { text: lines.join("\n"), facts };
}

/** One whole store day's sales on a channel against a normal one, as the pace alert would have judged it. */
export interface DailyPaceShare {
  day: string;
  grossCents: number;
  normalGrossCents: number;
  normalOrders: number;
  weeks: number;
  /** grossCents over normalGrossCents. */
  share: number;
}

/**
 * For each whole store day from `fromDay` through `toDay`, one channel's gross as a share of the same weekday's
 * normal over the PACE_BASELINE_WEEKS weeks before it, as the alert works it out for a day that is over. A day is
 * left out when fewer than PACE_MIN_WEEKS of those weeks are on or after `firstDay` (the first sale the instance
 * has), or when a normal day has fewer than PACE_MIN_EXPECTED_ORDERS orders or no sales: the alert would say
 * nothing on it. `events` must reach back PACE_BASELINE_WEEKS weeks before `fromDay`.
 */
export function dailyPaceShares(
  events: readonly StoredEvent[],
  timeZone: string,
  fromDay: string,
  toDay: string,
  firstDay: string | null,
  channel: string = PACE_FOCUS_CHANNEL,
): DailyPaceShare[] {
  if (firstDay === null) return [];
  const byDay = new Map<string, { gross: number; orders: number }>();
  for (const e of events) {
    const s = readSale(e);
    if (!s || s.channel !== channel) continue;
    const d = localDay(s.at, timeZone);
    const row = byDay.get(d) ?? { gross: 0, orders: 0 };
    row.gross += s.cents;
    row.orders++;
    byDay.set(d, row);
  }
  const out: DailyPaceShare[] = [];
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
    let weeks = 0;
    let gross = 0;
    let orders = 0;
    for (let k = 1; k <= PACE_BASELINE_WEEKS; k++) {
      const past = addDays(day, -7 * k);
      if (past < firstDay) continue;
      weeks++;
      gross += byDay.get(past)?.gross ?? 0;
      orders += byDay.get(past)?.orders ?? 0;
    }
    if (weeks < PACE_MIN_WEEKS || gross === 0 || orders / weeks < PACE_MIN_EXPECTED_ORDERS) continue;
    const normal = gross / weeks;
    const own = byDay.get(day)?.gross ?? 0;
    out.push({ day, grossCents: own, normalGrossCents: Math.round(normal), normalOrders: Math.round((orders / weeks) * 10) / 10, weeks, share: share(own, normal) });
  }
  return out;
}

/** Whole store days, ending yesterday, the year-over-year pace compares with the same days 52 weeks back. */
export const PACE_YOY_DAYS = 28;

/** The store's year-over-year pace: its sales over the last PACE_YOY_DAYS whole days against the same weekdays a year back. */
export interface YearOverYearPace {
  /** The days counted now, and 364 days (52 weeks) back, so each weekday sits beside the same weekday. */
  fromDay: string;
  toDay: string;
  lastYearFromDay: string;
  lastYearToDay: string;
  days: number;
  currentCents: number;
  currentOrders: number;
  lastYearCents: number;
  lastYearOrders: number;
  /** currentCents over lastYearCents, to three places; null when the history doesn't reach back a year or last year had no sales. */
  share: number | null;
  /** Why there is no share, when there isn't. */
  reason: string | null;
  citation: Citation;
}

/**
 * The store's year-over-year pace as of `today`: completed sales (every channel) over the PACE_YOY_DAYS whole store days
 * ending yesterday, against the same days 52 weeks back. Null share, with the reason, when the store's first sale
 * (`firstDay`) is after the start of last year's days, or last year's days had no sales: never a made-up 1.
 * `events` must cover both spans; anything else in it is ignored.
 */
export function yearOverYearPace(events: readonly StoredEvent[], timeZone: string, today: string, firstDay: string | null, days: number = PACE_YOY_DAYS): YearOverYearPace {
  const toDay = addDays(today, -1);
  const fromDay = addDays(today, -days);
  const lastYearFromDay = addDays(fromDay, -364);
  const lastYearToDay = addDays(toDay, -364);
  const span = (from: string, to: string) => [Date.parse(dayBounds(from, timeZone).from), Date.parse(dayBounds(to, timeZone).to)] as const;
  const [nowFrom, nowTo] = span(fromDay, toDay);
  const [lyFrom, lyTo] = span(lastYearFromDay, lastYearToDay);
  const seen = new Set<string>();
  let currentCents = 0;
  let currentOrders = 0;
  let lastYearCents = 0;
  let lastYearOrders = 0;
  const ids: string[] = [];
  const systems = new Set<string>();
  for (const e of events) {
    const s = readSale(e);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    if (s.at >= nowFrom && s.at < nowTo) {
      currentCents += s.cents;
      currentOrders++;
    } else if (s.at >= lyFrom && s.at < lyTo) {
      lastYearCents += s.cents;
      lastYearOrders++;
    } else continue;
    systems.add(s.system);
    if (ids.length < PACE_CITED_IDS) ids.push(s.id);
  }
  const reaches = firstDay !== null && firstDay <= lastYearFromDay;
  const reason = !reaches
    ? `the store's sales history doesn't reach back to ${lastYearFromDay}, so there is no year-over-year pace yet`
    : lastYearCents === 0
      ? `there were no sales from ${lastYearFromDay} to ${lastYearToDay} to compare with`
      : currentCents === 0
        ? `there were no sales from ${fromDay} to ${toDay} to set a pace from, and KaratOS doesn't read that as a pace of 0`
        : null;
  return {
    fromDay,
    toDay,
    lastYearFromDay,
    lastYearToDay,
    days,
    currentCents,
    currentOrders,
    lastYearCents,
    lastYearOrders,
    share: reason === null ? share(currentCents, lastYearCents) : null,
    reason,
    citation: { eventIds: ids, systems: [...systems].sort() },
  };
}
