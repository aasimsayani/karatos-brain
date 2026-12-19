import { describe, expect, it } from "vitest";
import { sha256Json, type StoredEvent } from "@karatos/core";
import {
  addDays,
  answerQuestion,
  buildDailyBrief,
  buildSalesPace,
  dailyPaceShares,
  DEFAULT_PACE_SETTINGS,
  evaluateView,
  paceAnswer,
  paceDayOf,
  MOVER_DAYS,
  MOVER_DROP_MIN_UNITS,
  PACE_ALERT_SHARE,
  PACE_BASELINE_WEEKS,
  PACE_CITED_IDS,
  PACE_HISTORY_DAYS,
  PACE_MAX_EVENTS,
  PACE_MIN_EXPECTED_ORDERS,
  PACE_MIN_WEEKS,
  PACE_SHOWN,
  RECOVER_CHECKOUT_DAYS,
  RECOVER_INTENT_DAYS,
  RECOVER_INTENT_MIN_GAP,
  RECOVER_ORDER_DAYS,
  RUNNING_LOW_DAYS,
  routeQuestion,
  unpaidState,
  validateViewSpec,
  weekStartOf,
  zonedInstant,
  type PaceRead,
  type SalesPaceInput,
  type ViewSpec,
} from "../src/index.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** A Thursday. */
const DATE = "2026-12-17";

/** An instant on the store's clock: the day at hh:mm, New York time, whatever the offset that day. */
const at = (day: string, hh: number, mm = 0) => new Date(zonedInstant(day, hh, TZ) + mm * 60_000).toISOString();

function stored(id: string, type: string, occurredAt: string, payload: Record<string, unknown>, source = "shopify", cleared = false): StoredEvent {
  return {
    id,
    organizationId: ORG,
    source,
    type,
    occurredAt,
    receivedAt: occurredAt,
    idempotencyKey: `${source}:${id}`,
    payload: cleared ? { cleared: true } : payload,
    sourceRef: { system: source, recordId: id },
    payloadSha256: sha256Json(payload),
    payloadClearedAt: cleared ? occurredAt : null,
  };
}

let n = 0;
function sale(when: string, cents: number, extra: { channel?: string; customer?: string; sku?: string; qty?: number; source?: string; saleId?: string } = {}): StoredEvent {
  n++;
  const qty = extra.qty ?? 1;
  return stored(`ev_sale_${n}`, "sale.completed", when, {
    saleId: extra.saleId ?? `shopify:order:${n}`,
    channel: extra.channel ?? "online",
    ...(extra.customer ? { customerId: extra.customer } : {}),
    lines: [{ sku: extra.sku ?? "SKU-RING", quantity: qty, unitPriceCents: Math.round(cents / qty), discountCents: 0 }],
    totalCents: cents,
    payments: [{ method: "card", amountCents: cents }],
  }, extra.source ?? "shopify");
}

const read = (events: StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)), truncated });
const none: PaceRead = { events: [], truncated: false };

/** Every Thursday of the eight weeks before DATE: six online orders of $250 by 14:00 and two after, $2,000 a day. */
function baselineThursdays(weeks = 8): StoredEvent[] {
  const out: StoredEvent[] = [];
  for (let k = 1; k <= weeks; k++) {
    const day = addDays(DATE, -7 * k);
    for (const [hh, mm] of [[9, 0], [10, 0], [11, 0], [12, 0], [13, 0], [13, 30], [16, 0], [18, 0]] as const) {
      out.push(sale(at(day, hh, mm), 25_000, k === 1 && hh === 9 ? { customer: "shopify:customer:1" } : {}));
    }
  }
  return out;
}

function input(over: Partial<SalesPaceInput> = {}): SalesPaceInput {
  const recent = over.recent ?? read([]);
  return {
    organizationId: ORG,
    timeZone: TZ,
    generatedAt: at(DATE, 14),
    date: DATE,
    asOf: at(DATE, 14),
    recent,
    lastYear: none,
    history: none,
    firstSale: recent.events[0] ?? null,
    orders: none,
    checkouts: none,
    stock: none,
    intent: none,
    ...over,
  };
}

describe("sales pace: today and this week against normal", () => {
  it("sets today so far beside the same weekday to the same time over eight weeks, per channel and in all", () => {
    const today = [
      sale(at(DATE, 9, 15), 10_000, { customer: "square:customer:9" }),
      sale(at(DATE, 11), 20_000, { customer: "shopify:customer:2" }),
      // After the time asked about: not counted yet.
      sale(at(DATE, 15), 99_000),
      sale(at(DATE, 10), 50_000, { channel: "store", source: "square" }),
    ];
    const report = buildSalesPace(input({ recent: read([...baselineThursdays(), ...today]), customerOf: (ref) => (ref === "square:customer:9" ? "shopify:customer:1" : ref) }));
    expect(report.status).toBe("ok");
    expect(report.dayComplete).toBe(false);
    expect(report.channels.map((c) => c.channel)).toEqual(["all", "online", "store"]);
    const online = report.channels[1]!;
    // Two online orders by 14:00 for $300; normal is six orders, $1,500, by 14:00 over 8 Thursdays.
    expect(online.today.current).toMatchObject({ orders: 2, grossCents: 30_000, averageOrderCents: 15_000, newCustomerOrders: 1, returningCustomerOrders: 1, guestOrders: 0 });
    expect(online.today.normal).toEqual({ weeks: 8, orders: 6, grossCents: 150_000, averageOrderCents: 25_000, fullGrossCents: 200_000 });
    expect(online.today.share).toBe(0.2);
    expect(online.today.status).toBe("well_below");
    expect(online.today.from).toBe(at(DATE, 0));
    expect(online.today.to).toBe(at(DATE, 14));
    // The week so far: Monday to Thursday 14:00 against the same in each earlier week; only Thursdays sold.
    expect(online.week.current.grossCents).toBe(30_000);
    // The eighth week back began on a Monday before the first sale, so seven weeks of history are behind the week.
    expect(online.week.normal).toEqual({ weeks: 7, orders: 6, grossCents: 150_000, averageOrderCents: 25_000 });
    expect(online.week.from).toBe(at(weekStartOf(DATE), 0));
    expect(online.week.status).toBe("well_below");
    // All channels add the store sale: $800 against $1,500.
    expect(report.channels[0]!.today.current.grossCents).toBe(80_000);
    expect(report.channels[0]!.today.share).toBe(0.533);
    expect(report.channels[0]!.today.status).toBe("behind");
    // The store channel had no sale in the baseline weeks: a normal of nothing, and today is ahead of it.
    expect(report.channels[2]!.today).toMatchObject({ share: null, status: "ahead" });
    expect(report.alert).toMatchObject({ channel: "online", date: DATE, share: 0.2, grossCents: 30_000, normalGrossCents: 150_000, orders: 2, normalOrders: 6, weeks: 8 });
    expect(report.alert!.summary).toContain("at 20% of a normal Thursday by this time");
    expect(report.alert!.citation.eventIds).toEqual([today[0]!.id, today[1]!.id]);
    expect(report.text).toContain("Alert: Online sales today are at 20%");
  });

  it("calls each status by its share and says nothing is well below with too few orders expected", () => {
    const status = (todayCents: number[], perDay = 6) => {
      const base: StoredEvent[] = [];
      for (let k = 1; k <= 4; k++) for (let i = 0; i < perDay; i++) base.push(sale(at(addDays(DATE, -7 * k), 9, i), 10_000));
      const today = todayCents.map((c, i) => sale(at(DATE, 10, i), c));
      return buildSalesPace(input({ recent: read([...base, ...today]) })).channels[1]!.today;
    };
    // Normal: $600 from six orders.
    expect(status([66_000])).toMatchObject({ share: 1.1, status: "ahead" });
    expect(status([65_900])).toMatchObject({ status: "on_pace" });
    expect(status([54_000])).toMatchObject({ share: 0.9, status: "on_pace" });
    expect(status([53_900])).toMatchObject({ status: "behind" });
    expect(status([30_000])).toMatchObject({ share: 0.5, status: "behind" });
    expect(status([29_900])).toMatchObject({ status: "well_below" });
    // Two orders a normal day: too few to call a day well below, however low.
    expect(status([1_000], 2)).toMatchObject({ status: "behind" });
    expect(status([1_000], 3)).toMatchObject({ status: "well_below" });
    // A tunable share: at 25%, 29.9% is only behind.
    const base: StoredEvent[] = [];
    for (let k = 1; k <= 4; k++) for (let i = 0; i < 6; i++) base.push(sale(at(addDays(DATE, -7 * k), 9, i), 10_000));
    const tuned = buildSalesPace(input({ recent: read([...base, sale(at(DATE, 10), 17_940)]), settings: { alertShare: 0.25 } }));
    expect(tuned.channels[1]!.today).toMatchObject({ share: 0.299, status: "behind" });
    expect(tuned.alert).toBeNull();
    expect(tuned.settings).toEqual({ ...DEFAULT_PACE_SETTINGS, alertShare: 0.25 });
  });

  it("says there isn't enough history instead of a percentage, under three weeks", () => {
    const two = baselineThursdays(2);
    const report = buildSalesPace(input({ recent: read([...two, sale(at(DATE, 10), 1_000)]) }));
    expect(report.channels[1]!.today).toMatchObject({ share: null, status: "not_enough_history", normal: { weeks: 2 } });
    expect(report.alert).toBeNull();
    expect(report.text).toContain("not enough history to say what is normal (2 of 3 weeks needed)");
    // Weeks before the first sale aren't weeks without sales: with history back three weeks, three count.
    const three = buildSalesPace(input({ recent: read([...baselineThursdays(3), sale(at(DATE, 10), 1_000)]) }));
    expect(three.channels[1]!.today.normal).toMatchObject({ weeks: 3, grossCents: 150_000 });
    // A first sale older than the baseline: all eight weeks count, empty ones as nothing sold.
    const old = sale(at("2026-01-05", 10), 5_000);
    const eight = buildSalesPace(input({ recent: read([...baselineThursdays(3), sale(at(DATE, 10), 1_000)]), firstSale: old }));
    expect(eight.channels[1]!.today.normal).toMatchObject({ weeks: 8, grossCents: Math.round((3 * 150_000) / 8) });
  });

  it("adds the same weekday and week 52 weeks back once the history reaches it", () => {
    const ly = addDays(DATE, -364);
    expect(ly).toBe("2025-12-18");
    const lastYear = [sale(at(ly, 11), 40_000, { customer: "shopify:customer:2" }), sale(at(ly, 15), 10_000), sale(at(addDays(ly, -3), 12), 7_000)];
    const report = buildSalesPace(input({ recent: read([...baselineThursdays(), sale(at(DATE, 10), 1_000, { customer: "shopify:customer:2" })]), lastYear: read(lastYear), firstSale: lastYear[2]! }));
    const online = report.channels[1]!;
    expect(online.today.lastYear).toMatchObject({ orders: 1, grossCents: 40_000, newCustomerOrders: 1 });
    expect(online.week.lastYear).toMatchObject({ orders: 2, grossCents: 47_000 });
    // Today's customer bought last year, so is returning.
    expect(online.today.current).toMatchObject({ returningCustomerOrders: 1, newCustomerOrders: 0 });
    expect(report.text).toContain("same time last year 1 orders, $400.00");
    // History starting after that day: no last-year figure at all, rather than a zero.
    expect(buildSalesPace(input({ recent: read(baselineThursdays()) })).channels[1]!.today.lastYear).toBeNull();
  });

  it("counts a day that is over in whole, for the morning brief", () => {
    const today = [sale(at(DATE, 10), 50_000), sale(at(DATE, 20), 150_000), sale(at(addDays(DATE, 1), 1), 9_999)];
    const report = buildSalesPace(input({ asOf: at(addDays(DATE, 1), 7), recent: read([...baselineThursdays(), ...today]) }));
    expect(report.dayComplete).toBe(true);
    expect(report.asOf).toBe(at(addDays(DATE, 1), 0));
    // The whole day, $2,000, against whole normal days, $2,000.
    expect(report.channels[1]!.today).toMatchObject({ current: { orders: 2, grossCents: 200_000 }, normal: { grossCents: 200_000, orders: 8 }, share: 1, status: "on_pace" });
    expect(report.text).toContain("the whole day");
  });

  it("says when nothing has synced, and when a read was cut off", () => {
    const empty = buildSalesPace(input());
    expect(empty.status).toBe("no_data");
    expect(empty.channels.map((c) => c.channel)).toEqual(["all"]);
    expect(empty.text).toContain("No sales have synced");
    const partial = buildSalesPace(input({ recent: read(baselineThursdays(), true), history: read([], true) }));
    expect(partial.status).toBe("partial");
    expect(partial.notes.join(" ")).toContain("pace is a floor");
    expect(partial.notes.join(" ")).toContain("older sales were found");
    // A sale whose raw data retention cleared, or that isn't a sale, isn't counted.
    const cleared = stored("ev_cleared", "sale.completed", at(DATE, 9), {}, "shopify", true);
    const odd = stored("ev_odd", "sale.completed", at(DATE, 9), { totalCents: -5, channel: "online" });
    expect(buildSalesPace(input({ recent: read([...baselineThursdays(), cleared, odd]) })).channels[1]!.today.current.orders).toBe(0);
  });

  it("turns down a day it can't read, a share outside 0 to 1, and a time before the day", () => {
    expect(() => buildSalesPace(input({ date: "2026-13-01" }))).toThrow("date must be a day");
    expect(() => buildSalesPace(input({ timeZone: "Mars/Olympus" }))).toThrow("timeZone must be");
    expect(() => buildSalesPace(input({ settings: { alertShare: 1 } }))).toThrow("alert share");
    expect(() => buildSalesPace(input({ settings: { alertShare: 0 } }))).toThrow("alert share");
    expect(() => buildSalesPace(input({ asOf: at(addDays(DATE, -1), 23) }))).toThrow("asOf must be");
    expect(() => buildSalesPace(input({ asOf: "soon" }))).toThrow("asOf must be");
  });
});

describe("sales pace: recoverable sales", () => {
  const checkout = (id: string, created: string, updated: string, cents: number | null, extra: Record<string, unknown> = {}) =>
    stored(`ev_co_${id}_${updated}`, "checkout.abandoned", updated, {
      checkoutId: `shopify:checkout:${id}`,
      createdAt: created,
      completedAt: null,
      totalCents: cents,
      lines: [{ sku: "SKU-RING", quantity: 2, unitPriceCents: 1 }, { sku: "SKU-RING", quantity: 1 }, { sku: "SKU-PEND", quantity: 1 }, "junk"],
      ...extra,
    });

  it("lists checkouts left in the last week by value, at their latest state, less those that came back", () => {
    const events = [
      checkout("1", at(DATE, 9), at(DATE, 9, 5), 120_000, { customerId: "shopify:customer:5" }),
      checkout("2", at(addDays(DATE, -3), 9), at(addDays(DATE, -3), 9), 80_000),
      // Completed later: its latest version says so.
      checkout("3", at(addDays(DATE, -2), 9), at(addDays(DATE, -2), 9), 50_000),
      checkout("3", at(addDays(DATE, -2), 9), at(addDays(DATE, -1), 9), 50_000, { completedAt: at(addDays(DATE, -1), 9) }),
      // Too old, after now, unpriced or worth nothing.
      checkout("4", at(addDays(DATE, -8), 9), at(DATE, 8), 70_000),
      checkout("5", at(DATE, 15), at(DATE, 15), 70_000),
      checkout("6", at(DATE, 8), at(DATE, 8), null),
      checkout("7", at(DATE, 8), at(DATE, 8), 0),
      // The customer bought since, in another system linked to them.
      checkout("8", at(addDays(DATE, -1), 9), at(addDays(DATE, -1), 9), 60_000, { customerId: "shopify:customer:6" }),
    ];
    const recent = read([...baselineThursdays(), sale(at(DATE, 10), 60_000, { customer: "square:customer:6", source: "square" })]);
    const report = buildSalesPace(input({ recent, checkouts: read(events), customerOf: (r) => (r === "square:customer:6" ? "shopify:customer:6" : r) }));
    const ac = report.recoverable.abandonedCheckouts;
    expect(ac.items.map((i) => i.checkoutId)).toEqual(["shopify:checkout:1", "shopify:checkout:2"]);
    expect(ac).toMatchObject({ count: 2, valueCents: 200_000, recoveredSince: 2, available: true, partial: false });
    expect(ac.items[0]).toMatchObject({ customerId: "shopify:customer:5", items: 4, skus: ["SKU-RING", "SKU-PEND"], system: "shopify", createdAt: at(DATE, 9) });
    expect(ac.items[0]!.suggestion).toContain("Follow up personally with customer shopify:customer:5");
    expect(ac.items[1]!.suggestion).toContain("no customer record");
    expect(report.text).toContain("Abandoned checkouts, last 7 days: 2 worth $2,000.00; 2 came back on their own.");
    // No checkout ever synced: said so, not zero.
    const none_ = buildSalesPace(input({ recent }));
    expect(none_.recoverable.abandonedCheckouts.available).toBe(false);
    expect(none_.text).toContain("Abandoned checkouts: none have synced (Shopify and Wix report them).");
  });

  it("lists orders still waiting on payment that no sale has paid, in every storefront's words", () => {
    const order = (id: string, source: string, created: string, payload: Record<string, unknown>) =>
      stored(`ev_ord_${id}_${payload.financialStatus ?? payload.status ?? "x"}`, "order.updated", created, { orderId: `${source}:order:${id}`, createdAt: created, totalCents: 30_000, ...payload }, source);
    const paidSale = sale(at(DATE, 9), 30_000, { saleId: "shopify:order:3" });
    const events = [
      order("1", "shopify", at(DATE, 8), { financialStatus: "PENDING", name: "#1001", customerId: "shopify:customer:1" }),
      order("2", "woocommerce", at(addDays(DATE, -2), 8), { status: "on-hold" }),
      order("3", "shopify", at(DATE, 8), { financialStatus: "PENDING" }),
      order("4", "shopify", at(DATE, 8), { financialStatus: "PAID" }),
      order("5", "shopify", at(DATE, 8), { financialStatus: "PENDING", cancelledAt: at(DATE, 9) }),
      order("6", "etsy", at(DATE, 8), { paid: false, totalCents: 90_000 }),
      order("7", "shopify", at(addDays(DATE, -20), 8), { financialStatus: "PENDING" }),
      order("8", "bigcommerce", at(DATE, 8), { status: "Awaiting Payment", totalCents: 0 }),
      // A later version paid in full replaces the pending one.
      order("9", "shopify", at(DATE, 7), { financialStatus: "PENDING" }),
      order("9", "shopify", at(DATE, 9), { financialStatus: "PAID" }),
    ];
    const report = buildSalesPace(input({ recent: read([...baselineThursdays(), paidSale]), orders: read(events) }));
    const unpaid = report.recoverable.unpaidOrders;
    expect(unpaid.items.map((i) => [i.orderId, i.status])).toEqual([
      ["etsy:order:6", "not paid"],
      ["woocommerce:order:2", "on-hold"],
      ["shopify:order:1", "PENDING"],
    ]);
    // Order 3 has a sale and order 9 a paid version since: both came back on their own.
    expect(unpaid).toMatchObject({ count: 3, valueCents: 150_000, paidSince: 2 });
    expect(report.text).toContain("Orders waiting on payment, last 14 days: 3 worth $1,500.00; 2 paid since.");
    expect(unpaid.items[2]).toMatchObject({ name: "#1001", customerId: "shopify:customer:1" });
    expect(unpaid.items[2]!.suggestion).toBe("Order #1001 for $300.00 is still pending: check the payment and, if it failed, contact the customer.");
    expect(unpaidState({ financialStatus: "AUTHORIZED" })).toBe("AUTHORIZED");
    expect(unpaidState({ status: "Incomplete" })).toBe("Incomplete");
    expect(unpaidState({ status: "processing" })).toBeNull();
    expect(unpaidState({ financialStatus: "PENDING", cancelled: true })).toBeNull();
    expect(unpaidState({ paid: true })).toBeNull();
  });

  it("reads each storefront's and marketplace's own payment states, and nothing that only looks like one", () => {
    const cases: [string, Record<string, unknown>, string | null][] = [
      // Shopify's displayFinancialStatus.
      ["shopify", { financialStatus: "PENDING" }, "PENDING"],
      ["shopify", { financialStatus: "AUTHORIZED" }, "AUTHORIZED"],
      ["shopify", { financialStatus: "PARTIALLY_PAID" }, "PARTIALLY_PAID"],
      ["shopify", { financialStatus: "EXPIRED" }, "EXPIRED"],
      ["shopify", { financialStatus: "PAID" }, null],
      ["shopify", { financialStatus: "VOIDED" }, null],
      ["shopify", { financialStatus: "PENDING", cancelledAt: at(DATE, 9) }, null],
      ["shopify", { status: "pending" }, null],
      // Wix's paymentStatus; a rejected or cancelled order is closed.
      ["wix", { financialStatus: "NOT_PAID", status: "APPROVED" }, "NOT_PAID"],
      ["wix", { financialStatus: "PENDING", status: "PENDING" }, "PENDING"],
      ["wix", { financialStatus: "PARTIALLY_PAID" }, "PARTIALLY_PAID"],
      ["wix", { financialStatus: "PENDING_MERCHANT" }, "PENDING_MERCHANT"],
      ["wix", { financialStatus: "DECLINED" }, "DECLINED"],
      ["wix", { financialStatus: "DECLINED", status: "REJECTED" }, null],
      ["wix", { financialStatus: "NOT_PAID", status: "CANCELED", cancelledAt: at(DATE, 9) }, null],
      ["wix", { financialStatus: "PAID" }, null],
      ["wix", { financialStatus: "FULLY_REFUNDED" }, null],
      // WooCommerce's order statuses.
      ["woocommerce", { status: "pending" }, "pending"],
      ["woocommerce", { status: "on-hold" }, "on-hold"],
      ["woocommerce", { status: "failed" }, "failed"],
      ["woocommerce", { status: "processing" }, null],
      ["woocommerce", { status: "pending", cancelledAt: at(DATE, 9) }, null],
      ["woocommerce", { financialStatus: "pending" }, null],
      // BigCommerce by status_id, in the store's own label when it has one.
      ["bigcommerce", { statusId: 0 }, "Incomplete"],
      ["bigcommerce", { statusId: 1, status: "Pending" }, "Pending"],
      ["bigcommerce", { statusId: 7, status: "Waiting on bank wire" }, "Waiting on bank wire"],
      ["bigcommerce", { statusId: 12 }, "Manual Verification Required"],
      ["bigcommerce", { statusId: 11, status: "Awaiting Fulfillment" }, null],
      ["bigcommerce", { statusId: 6, status: "Declined" }, null],
      ["bigcommerce", { statusId: 5, status: "Awaiting Payment" }, null],
      ["bigcommerce", { status: "Awaiting Payment" }, null],
      ["bigcommerce", { statusId: "7" }, null],
      // Square: open with money due.
      ["square", { state: "OPEN", amountDueCents: 5_000 }, "awaiting payment"],
      ["square", { state: "OPEN", amountDueCents: 0 }, null],
      ["square", { state: "OPEN", amountDueCents: 1 }, "awaiting payment"],
      ["square", { state: "OPEN" }, null],
      ["square", { state: "DRAFT", amountDueCents: 5_000 }, null],
      ["square", { state: "COMPLETED", amountDueCents: 5_000 }, null],
      // Clover's paymentState, on an order shown at the register.
      ["clover", { financialStatus: "OPEN", state: "open" }, "OPEN"],
      ["clover", { financialStatus: "PARTIALLY_PAID", state: "locked" }, "PARTIALLY_PAID"],
      ["clover", { financialStatus: "OPEN" }, null],
      ["clover", { financialStatus: "PAID", state: "locked" }, null],
      // Squarespace's paymentState, lowercased; test and cancelled orders left out.
      ["squarespace", { payment: "pending" }, "pending"],
      ["squarespace", { payment: "authorized" }, "authorized"],
      ["squarespace", { payment: "partially_paid" }, "partially_paid"],
      ["squarespace", { payment: "failed" }, "failed"],
      ["squarespace", { payment: "not_charged" }, null],
      ["squarespace", { payment: "paid" }, null],
      ["squarespace", { payment: "pending", testMode: true }, null],
      ["squarespace", { payment: "pending", fulfillment: "canceled" }, null],
      // Marketplaces.
      ["ebay", { paymentStatus: "PENDING", status: "NOT_STARTED" }, "PENDING"],
      ["ebay", { paymentStatus: "FAILED" }, "FAILED"],
      ["ebay", { paymentStatus: "PAID" }, null],
      ["ebay", { paymentStatus: "PENDING", cancelled: true }, null],
      ["amazon", { status: "PENDING" }, "PENDING"],
      ["amazon", { status: "PENDING_AVAILABILITY" }, null],
      ["amazon", { status: "UNSHIPPED" }, null],
      ["etsy", { paid: false, status: "PAYMENT_PROCESSING" }, "not paid"],
      ["etsy", { paid: true, status: "PAID" }, null],
      ["etsy", { status: "OPEN" }, null],
      ["etsy", { paid: false, cancelled: true }, null],
      ["whatnot", { status: "PENDING", paid: false }, "PENDING"],
      ["whatnot", { status: "FAILED", paid: false }, "FAILED"],
      ["whatnot", { status: "PENDING_FULFILLMENT", paid: true }, null],
      ["whatnot", { status: "PENDING", cancelled: true }, null],
      // A system without its own rule: the shared words.
      ["lightspeed", { status: "Awaiting Payment" }, "Awaiting Payment"],
      ["lightspeed", { financialStatus: "unpaid" }, "unpaid"],
      ["lightspeed", { paid: false }, "not paid"],
      ["lightspeed", { status: "pending", cancelled: true }, null],
      ["lightspeed", { state: "LAYBY" }, null],
    ];
    for (const [system, payload, want] of cases) expect(unpaidState(payload, system), `${system} ${JSON.stringify(payload)}`).toBe(want);
    // A system's own name is a key of the list, never one inherited from an object.
    expect(unpaidState({ status: "pending" }, "toString")).toBe("pending");
    expect(unpaidState({ status: "pending" }, "constructor")).toBe("pending");
  });

  it("lists unpaid orders from every storefront with the next step that fits where they were placed", () => {
    const order = (id: string, source: string, payload: Record<string, unknown>, created = at(DATE, 8)) =>
      stored(`ev_o_${source}_${id}_${created}`, "order.updated", created, { orderId: `${source}:order:${id}`, createdAt: created, totalCents: 40_000, ...payload }, source);
    const events = [
      order("w1", "wix", { financialStatus: "PENDING_MERCHANT", status: "APPROVED", name: "#10001", channel: "online" }),
      order("b1", "bigcommerce", { statusId: 7, status: "Awaiting Payment", channel: "online" }),
      order("s1", "square", { state: "OPEN", amountDueCents: 40_000, channel: "store" }),
      order("c1", "clover", { financialStatus: "OPEN", state: "open", channel: "store", totalCents: 10_000 }),
      order("q1", "squarespace", { payment: "failed", channel: "web" }),
      order("e1", "ebay", { paymentStatus: "PENDING", channel: "online" }),
      order("a1", "amazon", { status: "PENDING", channel: "amazon", totalCents: 20_000 }),
      // Paid since on their own: a later version, or a sale for the same order.
      order("w2", "wix", { financialStatus: "NOT_PAID" }, at(DATE, 7)),
      order("w2", "wix", { financialStatus: "PAID" }, at(DATE, 9)),
      order("b2", "bigcommerce", { statusId: 0 }),
      // Waited, then cancelled: not paid since.
      order("o1", "woocommerce", { status: "pending" }, at(DATE, 7)),
      order("o1", "woocommerce", { status: "cancelled", cancelledAt: at(DATE, 9) }, at(DATE, 9)),
      // Never waited: not counted either way.
      order("o2", "woocommerce", { status: "processing" }),
    ];
    const paidB2 = sale(at(DATE, 9), 40_000, { saleId: "bigcommerce:order:b2", source: "bigcommerce" });
    const report = buildSalesPace(input({ recent: read([...baselineThursdays(), paidB2]), orders: read(events) }));
    const unpaid = report.recoverable.unpaidOrders;
    expect(unpaid).toMatchObject({ count: 7, valueCents: 230_000, paidSince: 2 });
    const by = Object.fromEntries(unpaid.items.map((i) => [i.system, i]));
    expect(Object.keys(by).sort()).toEqual(["amazon", "bigcommerce", "clover", "ebay", "square", "squarespace", "wix"]);
    expect(by.wix!.suggestion).toBe("Order #10001 for $400.00 is still pending_merchant: check the payment and, if it failed, contact the customer.");
    expect(by.bigcommerce!.status).toBe("Awaiting Payment");
    expect(by.square!.suggestion).toBe("Order square:order:s1 for $400.00 is still awaiting payment at the register: take the payment or void it.");
    expect(by.clover!.suggestion).toBe("Order clover:order:c1 for $100.00 is still open at the register: take the payment or void it.");
    expect(by.squarespace!.suggestion).toContain("is still failed: check the payment");
    expect(by.ebay!.suggestion).toBe("Order ebay:order:e1 for $400.00 on eBay is still pending: eBay collects the payment, so there is no one to chase; don't ship it until eBay shows it paid.");
    expect(by.amazon!.suggestion).toBe("Order amazon:order:a1 for $200.00 on Amazon is still pending: Amazon collects the payment, so there is no one to chase; don't ship it until Amazon shows it paid.");
    expect(report.text).toContain("; 2 paid since.");
    // A cleared order version is neither listed nor counted as having waited.
    const cleared = stored("ev_cleared", "order.updated", at(DATE, 7), { orderId: "wix:order:w9", createdAt: at(DATE, 7), totalCents: 40_000, financialStatus: "NOT_PAID" }, "wix", true);
    const paidLater = order("w9", "wix", { financialStatus: "PAID" }, at(DATE, 9));
    expect(buildSalesPace(input({ recent: read(baselineThursdays()), orders: read([cleared, paidLater]) })).recoverable.unpaidOrders).toMatchObject({ count: 0, paidSince: 0 });
    // Out of the window, free or undated: neither listed nor counted as paid since.
    const old = at(addDays(DATE, -RECOVER_ORDER_DAYS - 1), 8);
    const edges = [
      order("z1", "wix", { financialStatus: "NOT_PAID", totalCents: 0 }),
      order("z2", "wix", { financialStatus: "NOT_PAID" }, old),
      order("z3", "wix", { financialStatus: "NOT_PAID" }, at(DATE, 15)),
      order("z4", "wix", { financialStatus: "NOT_PAID", createdAt: "not a date" }),
      order("z5", "wix", { financialStatus: "NOT_PAID" }, old),
      order("z5", "wix", { financialStatus: "PAID", createdAt: old }, at(DATE, 9)),
    ];
    const edge = buildSalesPace(input({ recent: read(baselineThursdays()), orders: read(edges) })).recoverable.unpaidOrders;
    expect(edge).toMatchObject({ count: 0, valueCents: 0, paidSince: 0 });
  });

  it("counts a Wix checkout left by a customer who bought since on any storefront as come back, and one recovered on Wix", () => {
    const wixCheckout = (id: string, payload: Record<string, unknown>) =>
      stored(`ev_wc_${id}`, "checkout.abandoned", at(DATE, 9), { checkoutId: `wix:checkout:${id}`, createdAt: at(DATE, 8), completedAt: null, currency: "USD", totalCents: 98_000, lines: [{ sku: "SKU-RING", quantity: 1, unitPriceCents: 98_000 }], linesComplete: true, ...payload }, "wix");
    const events = [
      wixCheckout("1", { customerId: "wix:customer:a" }),
      wixCheckout("2", { customerId: "wix:customer:b" }),
      wixCheckout("3", { completedAt: at(DATE, 10) }),
      wixCheckout("4", {}),
    ];
    // Customer a bought on BigCommerce after leaving the Wix checkout; identity matching links the two.
    const sales = [...baselineThursdays(), sale(at(DATE, 11), 98_000, { customer: "bigcommerce:customer:a", source: "bigcommerce", saleId: "bigcommerce:order:1" })];
    const report = buildSalesPace(input({ recent: read(sales), checkouts: read(events), customerOf: (r) => (r === "bigcommerce:customer:a" ? "wix:customer:a" : r) }));
    const ac = report.recoverable.abandonedCheckouts;
    expect(ac).toMatchObject({ count: 2, valueCents: 196_000, recoveredSince: 2, available: true });
    expect(ac.items.map((i) => [i.checkoutId, i.system])).toEqual([
      ["wix:checkout:2", "wix"],
      ["wix:checkout:4", "wix"],
    ]);
  });

  it("lists pieces added to carts and not bought, from web analytics, and says when there are none", () => {
    const row = (item: string, day: string, added: number, bought: number, name?: string) =>
      stored(`ev_ga_${item}_${day}`, "analytics.product_views_reported", at(day, 0), { itemId: item, ...(name ? { itemName: name } : {}), views: 40, addedToCart: added, purchased: bought }, "google_analytics");
    const events = [
      row("SKU-RING", addDays(DATE, -1), 4, 1, "Halo Ring"),
      row("SKU-RING", addDays(DATE, -2), 3, 0),
      row("SKU-PEND", addDays(DATE, -1), 3, 1),
      row("SKU-EAR", addDays(DATE, -1), 5, 2),
      row("SKU-OLD", addDays(DATE, -9), 30, 0),
      row("(not set)", addDays(DATE, -1), 30, 0),
    ];
    const report = buildSalesPace(input({ recent: read(baselineThursdays()), intent: read(events) }));
    const hi = report.recoverable.highIntent;
    expect(hi.items.map((i) => [i.itemId, i.addedToCart, i.purchased, i.views])).toEqual([
      ["SKU-RING", 7, 1, 80],
      ["SKU-EAR", 5, 2, 40],
    ]);
    expect(hi.items[0]!.name).toBe("Halo Ring");
    expect(hi.items[0]!.suggestion).toContain("Halo Ring was added to carts 7 times in 7 days and bought 1");
    expect(hi).toMatchObject({ count: 2, available: true });
    expect(buildSalesPace(input({ recent: read(baselineThursdays()) })).text).toContain("no web analytics have synced");
  });

  it("lists best customers who have gone quiet, across linked systems, biggest first", () => {
    const history = [
      sale(at("2025-01-10", 12), 300_000, { customer: "shopify:customer:10" }),
      sale(at("2025-02-10", 12), 250_000, { customer: "square:customer:10", channel: "store", source: "square" }),
      sale(at("2025-03-10", 12), 900_000, { customer: "shopify:customer:11" }),
      // Spent enough, but bought recently.
      sale(at("2025-03-10", 12), 900_000, { customer: "shopify:customer:12" }),
      // Lapsed but under the spend.
      sale(at("2025-01-10", 12), 100_000, { customer: "shopify:customer:13" }),
    ];
    const recent = read([...baselineThursdays(), sale(at(addDays(DATE, -10), 12), 1_000, { customer: "shopify:customer:12" })]);
    const report = buildSalesPace(input({ recent, history: read(history), customerOf: (r) => (r === "square:customer:10" ? "shopify:customer:10" : r) }));
    const lapsed = report.recoverable.lapsedBestCustomers;
    expect(lapsed.items.map((i) => [i.customerId, i.spentCents, i.orders])).toEqual([
      ["shopify:customer:11", 900_000, 1],
      ["shopify:customer:10", 550_000, 2],
    ]);
    expect(lapsed.items[1]).toMatchObject({ refs: ["shopify:customer:10", "square:customer:10"], lastPurchaseAt: at("2025-02-10", 12) });
    expect(lapsed.items[1]!.daysSince).toBe(Math.floor((Date.parse(at(DATE, 14)) - Date.parse(at("2025-02-10", 12))) / 86_400_000));
    expect(lapsed.items[1]!.suggestion).toContain("if they agreed to hear from the store");
    // Settings move both limits.
    const tuned = buildSalesPace(input({ recent, history: read(history), settings: { vipLapsedDays: 600, vipLifetimeCents: 50_000 } }));
    // Without identity matching, the same person's two systems are two customers.
    expect(tuned.recoverable.lapsedBestCustomers.items.map((i) => i.customerId)).toEqual(["shopify:customer:11", "shopify:customer:10", "square:customer:10", "shopify:customer:13"]);
    expect(tuned.recoverable.lapsedBestCustomers.count).toBe(4);
    const shorter = buildSalesPace(input({ recent, history: read(history), settings: { vipLapsedDays: 600 } }));
    expect(shorter.recoverable.lapsedBestCustomers.items.map((i) => i.customerId)).toEqual(["shopify:customer:11"]);
  });

  it("shows at most ten of each list and counts the rest", () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      stored(`ev_many_${i}`, "checkout.abandoned", at(DATE, 9), { checkoutId: `shopify:checkout:m${i}`, createdAt: at(DATE, 9), completedAt: null, totalCents: 1_000 + i, lines: [] }),
    );
    const report = buildSalesPace(input({ recent: read(baselineThursdays()), checkouts: read(many, true) }));
    expect(report.recoverable.abandonedCheckouts.items).toHaveLength(PACE_SHOWN);
    expect(report.recoverable.abandonedCheckouts).toMatchObject({ count: 14, partial: true, valueCents: 14 * 1_000 + 91 });
    expect(report.recoverable.abandonedCheckouts.items[0]!.totalCents).toBe(1_013);
  });
});

describe("sales pace: movers beside stock", () => {
  const product = (id: string, when: string, variants: { sku: string; inventoryQuantity: number | null; priceCents?: number }[], title = `Piece ${id}`) =>
    stored(`ev_prod_${id}_${when}`, "product.updated", when, { productId: `shopify:product:${id}`, title, variants });

  it("names best sellers, flags one running low, and pieces whose sales halved, with their stock", () => {
    const d = (days: number, hh = 12) => at(addDays(DATE, -days), hh);
    const sales = [
      // SKU-FAST: 6 in the last 28 days, 2 left: 10 days of cover.
      ...[1, 3, 5, 8, 12, 20].map((x) => sale(d(x), 10_000, { sku: "SKU-FAST", channel: "store" })),
      // SKU-SLOW: 6 before, 2 since, 9 on hand.
      ...[30, 32, 35, 40, 45, 50].map((x) => sale(d(x), 10_000, { sku: "SKU-SLOW" })),
      ...[2, 15].map((x) => sale(d(x), 10_000, { sku: "SKU-SLOW" })),
      // SKU-STEADY: 3 and 3, plenty on hand.
      ...[4, 9, 14, 31, 36, 41].map((x) => sale(d(x), 30_000, { sku: "SKU-STEADY" })),
      // SKU-NOSTOCK: sold, stock unknown.
      sale(d(6), 5_000, { sku: "SKU-NOSTOCK", qty: 2 }),
    ];
    const stock = [
      product("1", d(100), [{ sku: "SKU-FAST", inventoryQuantity: 9, priceCents: 10_000 }], "Fast Ring"),
      product("1", d(1), [{ sku: "SKU-FAST", inventoryQuantity: 2, priceCents: 10_000 }], "Fast Ring"),
      product("2", d(1), [{ sku: "SKU-SLOW", inventoryQuantity: 9 }]),
      product("3", d(1), [{ sku: "SKU-STEADY", inventoryQuantity: 40 }]),
    ];
    const report = buildSalesPace(input({ recent: read(sales), stock: read(stock) }));
    const best = report.movers.bestSellers;
    expect(best.map((m) => [m.sku, m.units, m.previousUnits, m.onHand, m.daysOfCover, m.flag])).toEqual([
      ["SKU-FAST", 6, 0, 2, 9.3, "running_low"],
      ["SKU-STEADY", 3, 3, 40, 373.3, null],
      // Tied on units: the one that brought in more first.
      ["SKU-SLOW", 2, 6, 9, 126, "slow_with_stock"],
      ["SKU-NOSTOCK", 2, 0, null, null, null],
    ]);
    expect(best[0]!.title).toBe("Fast Ring");
    expect(best[0]!.suggestion).toBe("Fast Ring (SKU-FAST) sold 6 in 28 days with 2 left: reorder or remake before it sells out.");
    expect(best[1]!.suggestion).toBe("Piece 3 (SKU-STEADY) is selling: keep it in front of shoppers.");
    expect(best[2]!.suggestion).toContain("sold 2 in the last 28 days against 6 before, with 9 on hand");
    expect(best[3]!.suggestion).toBe("SKU-NOSTOCK is selling: keep it in front of shoppers.");
    expect(report.movers.dropped.map((m) => [m.sku, m.previousUnits, m.units])).toEqual([["SKU-SLOW", 6, 2]]);
    expect(report.movers.stockKnown).toBe(true);
    expect(report.text).toContain("Best sellers: SKU-FAST 6 (running low)");
    expect(report.text).toContain("Dropped: SKU-SLOW 6 to 2.");
  });

  it("names slow pieces with stock once the history reaches back far enough, by stock value", () => {
    const old = sale(at("2025-06-01", 12), 10_000, { sku: "SKU-OLD" });
    const stock = [
      product("1", at("2025-01-01", 12), [{ sku: "SKU-OLD", inventoryQuantity: 3, priceCents: 50_000 }]),
      product("2", at("2025-01-01", 12), [{ sku: "SKU-NEVER", inventoryQuantity: 1, priceCents: 400_000 }]),
      product("3", at(addDays(DATE, -30), 12), [{ sku: "SKU-NEW", inventoryQuantity: 5, priceCents: 9_000 }]),
      product("4", at("2025-01-01", 12), [{ sku: "SKU-GONE", inventoryQuantity: 0 }]),
      stored("ev_count", "inventory.counted", at("2025-01-02", 12), { sku: "SKU-COUNTED", onHand: 2 }, "rfid_counts"),
      stored("ev_recv", "inventory.received", at("2025-01-02", 11), { sku: "SKU-COUNTED", title: "Counted Pendant", retailPriceCents: 20_000, quantity: 2 }, "inventory_pos"),
    ];
    const report = buildSalesPace(input({ recent: read(baselineThursdays()), history: read([old]), firstSale: old, stock: read(stock) }));
    expect(report.movers.slowWithStock.map((s) => [s.sku, s.onHand, s.daysSinceSale, s.priceCents])).toEqual([
      ["SKU-NEVER", 1, null, 400_000],
      ["SKU-OLD", 3, Math.floor((Date.parse(at(DATE, 14)) - Date.parse(at("2025-06-01", 12))) / 86_400_000), 50_000],
      ["SKU-COUNTED", 2, null, 20_000],
    ]);
    expect(report.movers.slowWithStock[2]!.title).toBe("Counted Pendant");
    expect(report.movers.slowWithStock[0]!.suggestion).toContain("no sale on record");
    // History shorter than the aged-stock days: a piece never sold isn't called slow yet.
    const young = buildSalesPace(input({ recent: read(baselineThursdays()), stock: read(stock) }));
    expect(young.movers.slowWithStock.map((s) => s.sku)).toEqual([]);
    // INVENTORY_AGED_DAYS moves it.
    const tuned = buildSalesPace(input({ recent: read(baselineThursdays()), history: read([old]), firstSale: old, stock: read(stock), settings: { agedDays: 20 } }));
    expect(tuned.movers.slowWithStock.map((s) => s.sku)).toContain("SKU-NEW");
  });
});

describe("sales pace: asking, the brief, dashboards and calibration", () => {
  const now = new Date(at(DATE, 14));

  it("routes pace questions by their words and answers from the report", () => {
    const route = (q: string) => routeQuestion(q, { now, timeZone: TZ });
    for (const q of ["How are online sales today?", "how's the website doing", "Any abandoned carts?", "who are our best sellers", "are we on track this week", "how were sales yesterday"]) {
      expect(route(q), q).toMatchObject({ kind: "intent", intent: "pace" });
    }
    expect(route("What sold this week?")).toMatchObject({ intent: "sales" });
    expect(route("What's low on stock?")).toMatchObject({ intent: "stock" });
    expect(paceDayOf(undefined, DATE)).toBe(DATE);
    const yesterday = route("how were sales yesterday");
    expect(yesterday.kind === "intent" && paceDayOf(yesterday.period, DATE)).toBe(addDays(DATE, -1));
    const week = route("how are sales this week");
    expect(week.kind === "intent" && paceDayOf(week.period, DATE)).toBe(DATE);

    const report = buildSalesPace(input({ recent: read([...baselineThursdays(), sale(at(DATE, 10), 30_000)]) }));
    const answer = answerQuestion("How are online sales today?", route("How are online sales today?"), { organizationId: ORG, timeZone: TZ, generatedAt: now.toISOString(), pace: report });
    expect(answer.status).toBe("answered");
    expect(answer.text.split("\n")[0]).toBe(report.alert!.summary);
    expect(answer.text).toContain("Online sales today so far: 1 order, $300.00");
    expect(answer.text).toContain("Suggestions only; KaratOS sends nothing.");
    expect(answer.facts.map((f) => [f.label, f.value])).toEqual([
      ["online today: orders", 1],
      ["online today: gross", 30_000],
      ["online this week: orders", 1],
      ["online this week: gross", 30_000],
    ]);
    const longer = answerQuestion("how are sales this week", week, { organizationId: ORG, timeZone: TZ, generatedAt: now.toISOString(), pace: report });
    expect(longer.notes[0]).toContain("Pace covers one day and its week");
    // Only a period longer than a day gets the note.
    const oneDay = answerQuestion("how were sales yesterday", yesterday, { organizationId: ORG, timeZone: TZ, generatedAt: now.toISOString(), pace: report });
    expect(oneDay.notes).toEqual([]);
    const twoDays = route("how are sales over the past 2 days");
    expect(twoDays).toMatchObject({ intent: "pace", period: { days: 2 } });
    expect(answerQuestion("how are sales over the past 2 days", twoDays, { organizationId: ORG, timeZone: TZ, generatedAt: now.toISOString(), pace: report }).notes[0]).toContain("Pace covers one day and its week");
    const nothing = answerQuestion("how are sales", route("how are sales"), { organizationId: ORG, timeZone: TZ, generatedAt: now.toISOString() });
    expect(nothing).toMatchObject({ status: "no_data", intent: "pace" });
  });

  it("answers for all channels when the store sells only in person", () => {
    const store = [];
    for (let k = 1; k <= 4; k++) store.push(sale(at(addDays(DATE, -7 * k), 10), 10_000, { channel: "store" }));
    const report = buildSalesPace(input({ recent: read([...store, sale(at(DATE, 9), 10_000, { channel: "store", sku: "SKU-A" })]) }));
    expect(report.alert).toBeNull();
    const { text } = paceAnswer(report);
    expect(text.split("\n")[0]).toContain("All sales today so far: 1 order");
    expect(text).not.toContain("All channels today");
  });

  it("puts the pace in the brief beside sales, and leaves it out with no sales", () => {
    const report = buildSalesPace(input({ asOf: at(addDays(DATE, 1), 7), recent: read([...baselineThursdays(), sale(at(DATE, 10), 30_000)]) }));
    const day = { events: [sale(at(DATE, 10), 30_000)], truncated: false };
    const brief = buildDailyBrief({
      organizationId: ORG,
      date: DATE,
      timeZone: TZ,
      generatedAt: at(addDays(DATE, 1), 7),
      day,
      lastWeek: { events: [], truncated: false },
      lastSaleBefore: null,
      recommendations: [],
      feedback: [],
      pace: { summary: paceAnswer(report).text, report },
    });
    expect(brief.pace?.report.date).toBe(DATE);
    expect(brief.text).toContain(`Sales pace\n${paceAnswer(report).text}`);
    const empty = buildDailyBrief({
      organizationId: ORG,
      date: DATE,
      timeZone: TZ,
      generatedAt: at(addDays(DATE, 1), 7),
      day: { events: [], truncated: false },
      lastWeek: { events: [], truncated: false },
      lastSaleBefore: null,
      recommendations: [],
      feedback: [],
      pace: { summary: "x", report },
    });
    expect(empty).not.toHaveProperty("pace");
    expect(empty.text).not.toContain("Sales pace");
  });

  it("adds abandoned checkouts to the dashboard catalog, each at its latest state", () => {
    const spec = validateViewSpec({ version: 1, title: "Abandoned", measures: ["abandoned_checkouts", "abandoned_checkout_value"], period: { kind: "relative", name: "this_week" }, grain: "total", chart: "table" });
    expect(spec.ok).toBe(true);
    const events = [
      stored("c1a", "checkout.abandoned", at(DATE, 9), { checkoutId: "shopify:checkout:1", totalCents: 50_000, completedAt: null }),
      stored("c1b", "checkout.abandoned", at(DATE, 10), { checkoutId: "shopify:checkout:1", totalCents: 50_000, completedAt: at(DATE, 10) }),
      stored("c2", "checkout.abandoned", at(DATE, 9), { checkoutId: "shopify:checkout:2", totalCents: 20_000, completedAt: null }),
      stored("c3", "checkout.abandoned", at(DATE, 9), { checkoutId: "shopify:checkout:3", totalCents: 30_000 }),
      stored("c4", "checkout.abandoned", at(DATE, 9), { totalCents: 30_000 }),
    ];
    const period = { label: "today", fromDay: DATE, toDay: DATE, from: at(DATE, 0), to: at(addDays(DATE, 1), 0), days: 1, defaulted: false };
    const read_ = { events, truncated: false };
    const result = evaluateView((spec as { ok: true; spec: ViewSpec }).spec, period, { timeZone: TZ, generatedAt: at(DATE, 14), events: { abandoned_checkouts: read_, abandoned_checkout_value: read_ } });
    // Checkout 1 was completed later and 4 has no id; 2 and 3 are still left.
    expect(result.totals).toEqual({ abandoned_checkouts: 2, abandoned_checkout_value: 50_000 });
    expect(result.uncounted).toBe(2);
  });

  it("works out each whole day's online share of a normal one, for calibrating the alert", () => {
    const events = [...baselineThursdays(), sale(at(DATE, 10), 100_000), sale(at(DATE, 11), 20_000, { channel: "store" })];
    const shares = dailyPaceShares(events, TZ, addDays(DATE, -14), DATE, addDays(DATE, -56));
    // Only Thursdays have a normal with sales; the two earlier Thursdays in range have six and seven weeks behind them.
    expect(shares.map((s) => [s.day, s.share, s.weeks])).toEqual([
      [addDays(DATE, -14), 1, 6],
      [addDays(DATE, -7), 1, 7],
      [DATE, 0.5, 8],
    ]);
    expect(shares[2]).toMatchObject({ grossCents: 100_000, normalGrossCents: 200_000, normalOrders: 8 });
    expect(dailyPaceShares(events, TZ, DATE, DATE, null)).toEqual([]);
    // Fewer than three weeks behind a day: left out.
    expect(dailyPaceShares(events, TZ, DATE, DATE, addDays(DATE, -14))).toEqual([]);
  });
});

describe("sales pace: edges", () => {
  const DAY = 86_400_000;
  const asOfMs = Date.parse(at(DATE, 14));
  const ago = (days: number, ms = 0) => new Date(asOfMs - days * DAY + ms).toISOString();

  it("keeps the windows and limits the docs describe", () => {
    expect({
      RECOVER_CHECKOUT_DAYS,
      RECOVER_ORDER_DAYS,
      RECOVER_INTENT_DAYS,
      RECOVER_INTENT_MIN_GAP,
      MOVER_DAYS,
      RUNNING_LOW_DAYS,
      MOVER_DROP_MIN_UNITS,
      PACE_SHOWN,
      PACE_HISTORY_DAYS,
      PACE_MAX_EVENTS,
      PACE_CITED_IDS,
      PACE_BASELINE_WEEKS,
      PACE_MIN_WEEKS,
      PACE_ALERT_SHARE,
      PACE_MIN_EXPECTED_ORDERS,
    }).toEqual({
      RECOVER_CHECKOUT_DAYS: 7,
      RECOVER_ORDER_DAYS: 14,
      RECOVER_INTENT_DAYS: 7,
      RECOVER_INTENT_MIN_GAP: 3,
      MOVER_DAYS: 28,
      RUNNING_LOW_DAYS: 14,
      MOVER_DROP_MIN_UNITS: 3,
      PACE_SHOWN: 10,
      PACE_HISTORY_DAYS: 1096,
      PACE_MAX_EVENTS: 50_000,
      PACE_CITED_IDS: 50,
      PACE_BASELINE_WEEKS: 8,
      PACE_MIN_WEEKS: 3,
      PACE_ALERT_SHARE: 0.5,
      PACE_MIN_EXPECTED_ORDERS: 3,
    });
  });

  it("reads each sale line's units and revenue, skipping lines it can't read", () => {
    const odd = stored("ev_lines", "sale.completed", ago(1), {
      saleId: "shopify:order:lines",
      channel: "online",
      totalCents: 19_400,
      lines: [
        { sku: "SKU-A", quantity: 2, unitPriceCents: 10_000, discountCents: 1_000 },
        null,
        "junk",
        [],
        { quantity: 1, unitPriceCents: 5 },
        { sku: "SKU-B" },
        { sku: "SKU-C", quantity: 1 },
        { sku: "SKU-D", quantity: 1, unitPriceCents: 100, discountCents: 500 },
        { sku: "SKU-E", quantity: 1, unitPriceCents: 300 },
      ],
    });
    const report = buildSalesPace(input({ recent: read([odd]) }));
    // $200 less $10 off for two; no price is nothing; a discount above the price is nothing, not less.
    expect(report.movers.bestSellers.map((m) => [m.sku, m.units, m.revenueCents])).toEqual([
      ["SKU-A", 2, 19_000],
      ["SKU-E", 1, 300],
      ["SKU-C", 1, 0],
      ["SKU-D", 1, 0],
    ]);
    // A $0 sale is still an order.
    const free = buildSalesPace(input({ recent: read([...baselineThursdays(), sale(at(DATE, 10), 0)]) }));
    expect(free.channels[1]!.today.current).toMatchObject({ orders: 1, grossCents: 0 });
  });

  it("counts a sale at the start of the day and not one at the moment asked about, and three weeks as enough", () => {
    const three = baselineThursdays(3);
    // A week back, a sale at exactly 14:00 is past the same time of day, so not in that week's normal.
    const report = buildSalesPace(input({ recent: read([...three, sale(at(addDays(DATE, -7), 14), 30_000), sale(at(DATE, 0), 5_000), sale(at(DATE, 14), 7_000)]) }));
    expect(report.channels[1]!.today.current).toMatchObject({ orders: 1, grossCents: 5_000 });
    expect(report.channels[1]!.today.normal).toMatchObject({ weeks: 3, orders: 6, grossCents: 150_000 });
    expect(report.channels[1]!.today.status).not.toBe("not_enough_history");
    // One week: the normal is that week's own figures, to the cent.
    const one = buildSalesPace(input({ recent: read([...baselineThursdays(1), sale(at(DATE, 10), 1_000)]) }));
    expect(one.channels[1]!.today.normal).toEqual({ weeks: 1, orders: 6, grossCents: 150_000, averageOrderCents: 25_000, fullGrossCents: 200_000 });
    // The week a week back began on its Monday, before the first sale: no week of history yet.
    expect(one.channels[1]!.week.normal).toBeNull();
    // A report as of the first instant of the day is allowed.
    expect(buildSalesPace(input({ recent: read(three), asOf: at(DATE, 0) })).asOf).toBe(at(DATE, 0));
  });

  it("calls a channel with no normal on pace with nothing sold, and ahead with a cent, online first then by name", () => {
    const monday = weekStartOf(DATE);
    const sales = [
      ...baselineThursdays(4),
      sale(at(monday, 10), 3_000, { channel: "store" }),
      sale(at(DATE, 9), 1, { channel: "event" }),
      sale(at(DATE, 9), 2_000, { channel: "phone" }),
    ];
    const report = buildSalesPace(input({ recent: read(sales) }));
    expect(report.channels.map((c) => c.channel)).toEqual(["all", "online", "event", "phone", "store"]);
    expect(report.channels.find((c) => c.channel === "store")!.today).toMatchObject({ share: null, status: "on_pace", current: { grossCents: 0 } });
    expect(report.channels.find((c) => c.channel === "event")!.today).toMatchObject({ share: null, status: "ahead" });
    expect(report.text).toContain("\nChannel online\n");
    expect(report.text).toContain("\nAll channels\n");
    // Sales and no first sale given, or a first sale and none read: there is data either way.
    expect(buildSalesPace(input({ recent: read(sales), firstSale: null })).status).toBe("ok");
    expect(buildSalesPace(input({ firstSale: sales[0]! })).status).toBe("ok");
  });

  it("answers in words with what can be recovered, what is running low, and only figures it has", () => {
    const monday = weekStartOf(DATE);
    const report = buildSalesPace(
      input({
        recent: read([...baselineThursdays(4), sale(at(monday, 10), 3_000, { sku: "SKU-LOW" })]),
        stock: read([stored("ev_low", "product.updated", ago(1), { productId: "shopify:product:9", title: "Low Ring", variants: [{ sku: "SKU-LOW", inventoryQuantity: 1 }] })]),
      }),
    );
    const { text, facts } = paceAnswer(report);
    expect(text).toContain("Recoverable: 0 orders waiting on payment worth $0.00; 0 best customers due for outreach. Suggestions only; KaratOS sends nothing.");
    expect(text).toContain("; running low: Low Ring.");
    // Nothing sold today: only this week's figures are facts.
    expect(facts.map((f) => f.label)).toEqual(["online this week: orders", "online this week: gross"]);
  });

  it("takes a checkout's latest readable version, and holds the window to the day and the moment", () => {
    const checkout = (id: string | null, created: string, cents: number, extra: Record<string, unknown> = {}) =>
      stored(`ev_cx_${id}_${created}`, "checkout.abandoned", created, { ...(id ? { checkoutId: `shopify:checkout:${id}` } : {}), createdAt: created, completedAt: null, totalCents: cents, lines: [{ sku: "SKU-RING" }, { sku: "SKU-PEND", quantity: 2 }], ...extra });
    const events = [
      // Started exactly a week before now: in. Started at now: not yet.
      checkout("edge", ago(7), 10_000),
      checkout("now", ago(0), 20_000),
      // No id: can't be told apart, so left out.
      checkout(null, ago(1), 30_000),
      // Its customer bought at the very moment it was started, and at the moment asked about: neither is after it and before now.
      checkout("same", ago(2), 40_000, { customerId: "shopify:customer:7" }),
    ];
    const sales = [...baselineThursdays(), sale(ago(2), 1_000, { customer: "shopify:customer:7" }), sale(ago(0), 1_000, { customer: "shopify:customer:7" })];
    const ac = buildSalesPace(input({ recent: read(sales), checkouts: read(events) })).recoverable.abandonedCheckouts;
    expect(ac.items.map((i) => [i.checkoutId, i.items])).toEqual([
      ["shopify:checkout:same", 2],
      ["shopify:checkout:edge", 2],
    ]);
    expect(ac).toMatchObject({ count: 2, recoveredSince: 0, available: true });
    // One checkout synced is enough to say they are available.
    expect(buildSalesPace(input({ recent: read(sales), checkouts: read([checkout("only", ago(30), 5_000)]) })).recoverable.abandonedCheckouts).toMatchObject({ available: true, count: 0 });
  });

  it("holds the unpaid-order window to the day and the moment", () => {
    const order = (id: string, created: string) => stored(`ev_o_${id}`, "order.updated", created, { orderId: `shopify:order:${id}`, createdAt: created, totalCents: 30_000, financialStatus: "PENDING" });
    const report = buildSalesPace(input({ recent: read(baselineThursdays()), orders: read([order("edge", ago(14)), order("now", ago(0)), order("old", ago(14, -1))]) }));
    expect(report.recoverable.unpaidOrders.items.map((o) => o.orderId)).toEqual(["shopify:order:edge"]);
  });

  it("reads analytics rows inside the window, counts missing figures as none, cites every row and sorts by the gap", () => {
    const row = (id: string, item: string | null, when: string, p: Record<string, unknown>) =>
      stored(`ev_r_${id}`, "analytics.product_views_reported", when, { ...(item ? { itemId: item } : {}), ...p }, "google_analytics");
    const events = [
      row("edge", "SKU-EDGE", ago(7), { views: 1, addedToCart: 3, purchased: 0 }),
      row("now", "SKU-EDGE", ago(0), { views: 1, addedToCart: 30, purchased: 0 }),
      row("noid", null, ago(1), { views: 1, addedToCart: 30, purchased: 0 }),
      // Missing views and purchases count as none.
      row("bare", "SKU-BARE", ago(1), { addedToCart: 6 }),
      row("busy1", "SKU-BUSY", ago(1), { views: 5, addedToCart: 9, purchased: 5 }),
      // Missing adds and purchases count as none too.
      row("busy2", "SKU-BUSY", ago(2), { views: 5 }),
    ];
    const hi = buildSalesPace(input({ recent: read(baselineThursdays()), intent: read(events) })).recoverable.highIntent;
    // Gaps: BARE 6, BUSY 4, EDGE 3; by adds and purchases together BUSY (14) would come first.
    expect(hi.items.map((i) => [i.itemId, i.views, i.addedToCart, i.purchased])).toEqual([
      ["SKU-BARE", 0, 6, 0],
      ["SKU-BUSY", 10, 9, 5],
      ["SKU-EDGE", 1, 3, 0],
    ]);
    expect(hi.items[1]!.eventIds).toEqual(["ev_r_busy2", "ev_r_busy1"]);
    // Pieces in carts have no dollar value to add up.
    expect(hi.valueCents).toBe(0);
    // One row synced is enough to say analytics are there.
    expect(buildSalesPace(input({ recent: read(baselineThursdays()), intent: read([events[0]!]) })).recoverable.highIntent.available).toBe(true);
    // More than ten: ten shown, biggest gap first, all counted.
    const many = Array.from({ length: 12 }, (_, i) => row(`m${i}`, `SKU-M${String(i).padStart(2, "0")}`, ago(1), { views: 1, addedToCart: 3 + i, purchased: 0 }));
    const capped = buildSalesPace(input({ recent: read(baselineThursdays()), intent: read(many) })).recoverable.highIntent;
    expect(capped.count).toBe(12);
    expect(capped.items).toHaveLength(10);
    expect(capped.items[0]!.itemId).toBe("SKU-M11");
  });

  it("calls a best customer lapsed at exactly the spend and the days, and leaves out guests and later sales", () => {
    const history = [
      sale(ago(365), 500_000, { customer: "shopify:customer:20" }),
      sale(ago(400), 900_000),
      sale(ago(400), 600_000, { customer: "shopify:customer:21" }),
    ];
    // Customer 21 buys again at the moment asked about and after it: neither counts yet.
    const recent = [...baselineThursdays(), sale(ago(0), 1_000, { customer: "shopify:customer:21" }), sale(ago(0, 3_600_000), 1_000, { customer: "shopify:customer:21" })];
    const lapsed = buildSalesPace(input({ recent: read(recent), history: read(history) })).recoverable.lapsedBestCustomers;
    expect(lapsed.items.map((i) => [i.customerId, i.spentCents, i.daysSince])).toEqual([
      ["shopify:customer:21", 600_000, 400],
      ["shopify:customer:20", 500_000, 365],
    ]);
    expect(lapsed.valueCents).toBe(1_100_000);
  });

  it("flags movers at the edges of their windows and limits", () => {
    const at_ = (days: number) => ago(days);
    const s = (days: number, sku: string, cents = 10_000) => sale(at_(days), cents, { sku });
    const sales = [
      // EDGE: one sale exactly 28 days back counts in the last 28; none left.
      s(28, "SKU-EDGE"),
      // PRIOR: three before the window, one exactly 56 days back; one left.
      s(56, "SKU-PRIOR"),
      s(40, "SKU-PRIOR"),
      s(40, "SKU-PRIOR"),
      // ZERO: six before, none since, none left.
      ...[30, 31, 32, 33, 34, 35].map((d) => s(d, "SKU-ZERO")),
      // HALF: six before, three since, plenty left.
      ...[30, 31, 32, 33, 34, 35].map((d) => s(d, "SKU-HALF")),
      ...[1, 2, 3].map((d) => s(d, "SKU-HALF")),
      // BIG: ten before, five since: dropped by five.
      ...[30, 31, 32, 33, 34, 35, 36, 37, 38, 39].map((d) => s(d, "SKU-BIG")),
      ...[6, 7, 8, 9, 10].map((d) => s(d, "SKU-BIG")),
      // FOUR: four in the window, two left: exactly 14 days of cover.
      ...[1, 2, 3, 4].map((d) => s(d, "SKU-FOUR")),
      // ONE: one sale, one left.
      s(5, "SKU-ONE"),
      // LATE: at the moment asked about and after it.
      s(0, "SKU-LATE"),
      sale(ago(0, 3_600_000), 10_000, { sku: "SKU-LATE" }),
    ];
    const product = (sku: string, onHand: number) => stored(`ev_p_${sku}`, "product.updated", at_(1), { productId: `shopify:product:${sku}`, variants: [{ sku, inventoryQuantity: onHand }] });
    const stock = [product("SKU-EDGE", 0), product("SKU-PRIOR", 1), product("SKU-ZERO", 0), product("SKU-HALF", 40), product("SKU-FOUR", 2), product("SKU-ONE", 1), product("SKU-LATE", 5)];
    // The history read overlaps the recent one: a sale in both is counted once.
    const { movers } = buildSalesPace(input({ recent: read(sales), history: read(sales.filter((x) => (x.payload.lines as { sku: string }[])[0]!.sku === "SKU-BIG")), stock: read(stock) }));
    const row = (m: { sku: string; units: number; previousUnits: number; onHand: number | null; daysOfCover: number | null; flag: string | null }) => [m.sku, m.units, m.previousUnits, m.onHand, m.daysOfCover, m.flag];
    expect(movers.bestSellers.map(row)).toEqual([
      ["SKU-BIG", 5, 10, null, null, null],
      ["SKU-FOUR", 4, 0, 2, 14, null],
      ["SKU-HALF", 3, 6, 40, 373.3, "slow_with_stock"],
      ["SKU-EDGE", 1, 0, 0, 0, "running_low"],
      ["SKU-ONE", 1, 0, 1, 28, "running_low"],
    ]);
    expect(movers.bestSellers[1]!.lastSaleAt).toBe(at_(1));
    // Biggest drop first, ties by name.
    expect(movers.dropped.map(row)).toEqual([
      ["SKU-ZERO", 0, 6, 0, null, null],
      ["SKU-BIG", 5, 10, null, null, null],
      ["SKU-HALF", 3, 6, 40, 373.3, "slow_with_stock"],
      ["SKU-PRIOR", 0, 3, 1, null, "slow_with_stock"],
    ]);
  });

  it("lists slow pieces at the edge of the aged days, keeps the latest readable stock, and sorts unpriced ones by name", () => {
    const agedFrom = ago(20);
    const first = sale(agedFrom, 10_000, { sku: "SKU-FIRST" });
    const stock = [
      stored("ev_s1", "product.updated", agedFrom, { productId: "shopify:product:1", variants: [{ sku: "SKU-NEVER", inventoryQuantity: 1, priceCents: 1_000 }, null, { inventoryQuantity: 4, priceCents: 1 }] }),
      // A later version without a readable count keeps the earlier one.
      stored("ev_s2", "product.updated", ago(1), { productId: "shopify:product:1", variants: [{ sku: "SKU-NEVER", inventoryQuantity: null }] }),
      stored("ev_s3", "product.updated", agedFrom, { productId: "shopify:product:2", variants: [{ sku: "SKU-FIRST", inventoryQuantity: 7 }] }),
      stored("ev_s4", "product.updated", ago(1), { productId: "shopify:product:2", variants: [{ sku: "SKU-FIRST", inventoryQuantity: 2.5 }] }),
      stored("ev_s5", "inventory.counted", agedFrom, { onHand: 3 }, "rfid_counts"),
      stored("ev_s6", "inventory.counted", agedFrom, { sku: "SKU-CNT", onHand: 5 }, "rfid_counts"),
      stored("ev_s7", "inventory.counted", ago(1), { sku: "SKU-CNT" }, "rfid_counts"),
      // Counted at the moment asked about: not yet.
      stored("ev_s8", "inventory.counted", ago(0), { sku: "SKU-CNT", onHand: 0 }, "rfid_counts"),
    ];
    const report = buildSalesPace(input({ recent: read(baselineThursdays()), history: read([first]), firstSale: first, stock: read(stock), settings: { agedDays: 20 } }));
    expect(report.movers.slowWithStock.map((p) => [p.sku, p.onHand, p.daysSinceSale, p.lastSaleAt])).toEqual([
      ["SKU-NEVER", 1, null, null],
      ["SKU-CNT", 5, null, null],
      ["SKU-FIRST", 7, 20, agedFrom],
    ]);
    // Stock is known from one piece.
    const single = buildSalesPace(input({ recent: read(baselineThursdays()), stock: read([stock[2]!]) }));
    expect(single.movers.stockKnown).toBe(true);
    expect(buildSalesPace(input({ recent: read(baselineThursdays()) })).movers.stockKnown).toBe(false);
  });

  it("leaves a day out of calibration with too few orders in its normal, or none, and counts empty days as nothing", () => {
    // Three weeks back, every Thursday has three $100 orders; the week before last has none.
    const thursdays = (weeks: number[], perDay: number, cents = 10_000) =>
      weeks.flatMap((k) => Array.from({ length: perDay }, (_, i) => sale(at(addDays(DATE, -7 * k), 10, i), cents)));
    const exact = dailyPaceShares([...thursdays([1, 2, 3], 3)], TZ, DATE, DATE, addDays(DATE, -21));
    // Exactly three weeks and exactly three orders a normal day: in, at nothing sold today.
    expect(exact).toEqual([{ day: DATE, grossCents: 0, normalGrossCents: 30_000, normalOrders: 3, weeks: 3, share: 0 }]);
    // A week with no sales counts as nothing: (3 + 0 + 3 + 3) orders over 4 weeks is under three.
    expect(dailyPaceShares([...thursdays([1, 3, 4], 3)], TZ, DATE, DATE, addDays(DATE, -28))).toEqual([]);
    const gap = dailyPaceShares([...thursdays([1, 3, 4], 4)], TZ, DATE, DATE, addDays(DATE, -28));
    expect(gap).toEqual([{ day: DATE, grossCents: 0, normalGrossCents: 30_000, normalOrders: 3, weeks: 4, share: 0 }]);
    // Two orders a normal day: out, however much they came to.
    expect(dailyPaceShares(thursdays([1, 2, 3], 2, 90_000), TZ, DATE, DATE, addDays(DATE, -21))).toEqual([]);
    // Orders worth nothing: no normal to compare with.
    expect(dailyPaceShares(thursdays([1, 2, 3], 3, 0), TZ, DATE, DATE, addDays(DATE, -21))).toEqual([]);
  });
});
