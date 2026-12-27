import { describe, expect, it } from "vitest";
import type { MoneyListAction, MoneyResultRecord, StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksSiteFunnel,
  catalogListingFlags,
  instanceCoverage,
  routeQuestion,
  buildSiteFunnel,
  conversionWith,
  funnelData,
  funnelMeasurer,
  funnelRates,
  funnelWeeklyDrops,
  latestFunnelRows,
  settleMoneyResults,
  siteFunnelFacts,
  siteFunnelForMoneyList,
  siteFunnelSettings,
  siteFunnelWindow,
  FUNNEL_FIXES_PER_RULE,
  FUNNEL_MAX_EVENTS,
  FUNNEL_MIN_ENTRIES,
  FUNNEL_MIN_PRODUCT_VIEWS,
  FUNNEL_MIN_SESSIONS,
  FUNNEL_PRODUCT_FIXES,
  FUNNEL_PRODUCTS_SHOWN,
  FUNNEL_READ_DAYS,
  FUNNEL_RESULT_MIN_ENTRIES,
  FUNNEL_SPLIT_SHOWN,
  type SiteFunnel,
} from "../src/index.js";
import { abandoned, fixture, item, NOW, ORDER_CENTS, ORG, order, reads, TZ } from "./site-funnel-fixture.js";
import { read, stored } from "./product-fixture.js";

/**
 * The website funnel's edges: each threshold at its boundary, each tie broken, each bad row left out. Small funnels
 * built by hand: GA4 rows on one day of the last 28 days (2027-01-20, also in the last 7) and one day of the 28 before
 * (2026-12-20), with no website store unless a test adds one, so every step is GA4's. Today is 2027-01-25.
 */

const CUR = "2027-01-20";
const PREV = "2026-12-20";
const STEPS = ["sessions", "product_view", "add_to_cart", "checkout", "purchase"] as const;
type Seg = { device?: string; channel?: string; source?: string; medium?: string; landingPage?: string };
type Counts = Partial<Record<(typeof STEPS)[number] | "engaged", number>>;

let k = 0;
const ga = (day: string, step: string, seg: Seg, sessions: number, extra: Record<string, unknown> = {}): StoredEvent =>
  stored(`t${String(++k).padStart(6, "0")}`, "analytics.funnel_reported", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:1", day, step, device: seg.device ?? "desktop", channel: seg.channel ?? "Organic Search", source: seg.source ?? "google", medium: seg.medium ?? "organic", landingPage: seg.landingPage ?? "/", sessions, ...extra }, "google_analytics");
const rowsOf = (day: string, seg: Seg, c: Counts) => STEPS.flatMap((s) => ((c[s] ?? 0) > 0 ? [ga(day, s, seg, c[s]!, s === "sessions" ? { engagedSessions: c.engaged ?? Math.round(c.sessions! / 2) } : {})] : []));

type Toy = {
  cur?: [Seg, Counts][];
  prev?: [Seg, Counts][];
  funnel?: StoredEvent[];
  sales?: StoredEvent[];
  checkouts?: StoredEvent[];
  products?: StoredEvent[];
  catalog?: StoredEvent[];
  dropAlertPercent?: number;
  truncated?: Partial<Record<"funnel" | "sales" | "checkouts" | "products" | "catalog", boolean>>;
};
const events = (t: Toy) => [...(t.cur ?? []).flatMap(([s, c]) => rowsOf(CUR, s, c)), ...(t.prev ?? []).flatMap(([s, c]) => rowsOf(PREV, s, c)), ...(t.funnel ?? [])];
const toy = (t: Toy): SiteFunnel => {
  const tr = t.truncated ?? {};
  return buildSiteFunnel({
    organizationId: ORG,
    now: NOW,
    timeZone: TZ,
    settings: t.dropAlertPercent === undefined ? {} : { dropAlertPercent: t.dropAlertPercent },
    funnel: read(events(t), tr.funnel),
    sales: read(t.sales ?? [], tr.sales),
    checkouts: read(t.checkouts ?? [], tr.checkouts),
    products: read(t.products ?? [], tr.products),
    catalog: read(t.catalog ?? [], tr.catalog),
  });
};
/** The same segment in both periods. */
const steady = (...segs: [Seg, Counts][]): Toy => ({ cur: segs, prev: segs });
const rule = (r: SiteFunnel, id: string) => r.rules.find((x) => x.rule === id)!;
const fixes = (r: SiteFunnel, id: string) => r.fixes.filter((f) => f.rule === id);
const step28 = (r: SiteFunnel, s: string) => r.periods.find((p) => p.days === 28)!.steps.find((x) => x.step === s)!;
/** A GA4 item row that gives the toy an average order ($400) without any rule reading it (under 50 views). */
const aovItem = () => item(CUR, "AOV-1", 10, 1, 1);

describe("website funnel edges: reading GA4 rows", () => {
  const raw = (id: string, payload: Record<string, unknown>, receivedAt = "2027-01-11T00:00:00.000Z", type = "analytics.funnel_reported") =>
    stored(id, type, `${String(payload.day)}T00:00:00.000Z`, { propertyId: "ga4:property:1", ...payload }, "google_analytics", receivedAt);

  it("keeps a row of 0 sessions, fills in what GA4 left out, and orders rows by day, then id", () => {
    const rows = latestFunnelRows([
      raw("b1", { day: "2027-01-10", step: "sessions", sessions: 4, source: "google" }),
      raw("a1", { day: "2027-01-10", step: "product_view", sessions: 0 }),
      raw("a0", { day: "2027-01-11", step: "sessions", sessions: 2, engagedSessions: 1, medium: "email" }),
    ]);
    expect(rows.map((r) => [r.eventId, r.day, r.step, r.sessions, r.engaged, r.device, r.channel, r.sourceMedium, r.landingPage])).toEqual([
      ["a1", "2027-01-10", "product_view", 0, 0, "(not set)", "(not set)", "(not set)", "(not set)"],
      ["b1", "2027-01-10", "sessions", 4, 0, "(not set)", "(not set)", "google / (not set)", "(not set)"],
      ["a0", "2027-01-11", "sessions", 2, 1, "(not set)", "(not set)", "(not set) / email", "(not set)"],
    ]);
  });

  it("reads only funnel rows, whatever another event's payload says", () => {
    expect(latestFunnelRows([raw("x1", { day: "2027-01-10", step: "sessions", sessions: 4 }, undefined, "analytics.traffic_reported")])).toEqual([]);
  });

  it("keeps a row's latest version: the one received last, then the higher id, whatever order they come in", () => {
    const at = "2027-01-11T00:00:00.000Z";
    const v1 = raw("v1", { day: "2027-01-10", step: "sessions", sessions: 1 }, at);
    const v2 = raw("v2", { day: "2027-01-10", step: "sessions", sessions: 2 }, at);
    expect(latestFunnelRows([v1, v2]).map((r) => r.sessions)).toEqual([2]);
    expect(latestFunnelRows([v2, v1]).map((r) => r.sessions)).toEqual([2]);
    const newer = raw("w1", { day: "2027-01-10", step: "sessions", sessions: 7 }, "2027-01-12T00:00:00.000Z");
    const older = raw("w2", { day: "2027-01-10", step: "sessions", sessions: 6 }, at);
    expect(latestFunnelRows([newer, older]).map((r) => r.sessions)).toEqual([7]);
    expect(latestFunnelRows([older, newer]).map((r) => r.sessions)).toEqual([7]);
  });
});

describe("website funnel edges: reading the website store", () => {
  const day = "2027-01-20";
  const T1 = `${day}T17:00:00.000Z`;
  const T2 = `${day}T18:00:00.000Z`;
  const co = (id: string, at: string, completed: boolean, extra: Record<string, unknown> = {}) => stored(id, "checkout.abandoned", at, { checkoutId: "shopify:checkout:one", createdAt: T1, completedAt: completed ? T2 : null, totalCents: ORDER_CENTS, ...extra });
  const checkouts = (list: StoredEvent[]) => funnelData({ funnel: read([]), sales: read([]), checkouts: read(list), timeZone: TZ }).checkouts.length;

  it("keeps a checkout's latest version: the later one, then the higher id, so one completed later isn't counted", () => {
    expect(checkouts([co("c1", T1, false), co("c2", T1, true)])).toBe(0);
    expect(checkouts([co("c2", T1, true), co("c1", T1, false)])).toBe(0);
    expect(checkouts([co("c1", T2, true), co("c2", T1, false)])).toBe(0);
    expect(checkouts([co("c2", T1, false), co("c1", T2, true)])).toBe(0);
    expect(checkouts([co("c2", T1, false)])).toBe(1);
  });

  it("leaves out a checkout with no id, no readable start, or of another type", () => {
    expect(checkouts([co("d1", T1, false, { checkoutId: null })])).toBe(0);
    expect(checkouts([co("d2", T1, false, { createdAt: "not a time" })])).toBe(0);
    expect(checkouts([stored("d3", "sale.completed", T1, { checkoutId: "shopify:checkout:two", createdAt: T1, completedAt: null })])).toBe(0);
  });

  it("leaves out an order with no total, or of another type", () => {
    const orders = (list: StoredEvent[]) => funnelData({ funnel: read([]), sales: read(list), checkouts: read([]), timeZone: TZ }).orders.length;
    const o = order(day, 0);
    expect(orders([o])).toBe(1);
    expect(orders([{ ...o, payload: { ...o.payload, totalCents: undefined } }])).toBe(0);
    expect(orders([{ ...o, type: "sale.refunded" }])).toBe(0);
  });
});

describe("website funnel edges: reading GA4 item rows", () => {
  const items = (list: StoredEvent[]) => funnelData({ funnel: read([]), sales: read([]), checkouts: read([]), products: read(list), timeZone: TZ }).items;
  const it_ = (id: string, payload: Record<string, unknown>, type = "analytics.product_views_reported", at = "2027-01-10T00:00:00.000Z") => stored(id, type, at, { propertyId: "ga4:property:1", ...payload }, "google_analytics");

  it("dates a row without a day by when it happened, fills in missing counts with 0, and leaves out a bad day or another type", () => {
    expect(items([it_("p1", { itemId: "RING-9", views: 5 })]).map((i) => [i.day, i.itemId, i.views, i.carts, i.purchases, i.revenueCents])).toEqual([["2027-01-10", "RING-9", 5, 0, 0, 0]]);
    expect(items([it_("p2", { itemId: "RING-9", day: "2027-13-01", views: 5 })])).toEqual([]);
    expect(items([it_("p3", { itemId: "RING-9", day: "2027-01-10", views: 5 }, "analytics.traffic_reported")])).toEqual([]);
    expect(items([it_("p4", { itemId: "RING-9", day: "2027-01-10", views: 5, revenueCents: 1.5 })])[0]!.revenueCents).toBe(0);
    expect(items([it_("p5", { itemId: "RING-9", day: "2027-01-10", addedToCart: 2 })]).map((i) => [i.views, i.carts])).toEqual([[0, 2]]);
  });
});

describe("website funnel edges: rates, periods and what was read", () => {
  it("rates a step every session reached, and multiplies a missing rate as 0 when the store has none either", () => {
    expect(funnelRates({ sessions: 1, product_view: 1, add_to_cart: 1, checkout: 1, purchase: 1, engaged: 1 })).toEqual({ product_view: 1, add_to_cart: 1, checkout: 1, purchase: 1 });
    const none = { product_view: null, add_to_cart: null, checkout: null, purchase: null };
    expect(conversionWith(none, none, null, 0)).toBe(0);
  });

  it("reads 182 days back from now, to just after now", () => {
    expect(FUNNEL_READ_DAYS).toBe(182);
    expect(siteFunnelWindow(new Date(NOW), TZ)).toEqual({ from: "2026-07-27T15:00:00.000Z", to: "2027-01-25T15:00:00.001Z", today: "2027-01-25" });
  });

  it("takes FUNNEL_DROP_ALERT_PERCENT at both ends of its range", () => {
    expect(siteFunnelSettings({ dropAlertPercent: 5 })).toEqual({ dropAlertPercent: 5 });
    expect(siteFunnelSettings({ dropAlertPercent: 90 })).toEqual({ dropAlertPercent: 90 });
  });

  it("judges a step at 30 entries in each period, not at 29 in either, and never judges sessions", () => {
    expect(FUNNEL_MIN_ENTRIES).toBe(30);
    const c = (pv: number): Counts => ({ sessions: 100, product_view: pv, add_to_cart: 10, checkout: 5, purchase: 2 });
    const judged = (cur: number, prev: number) => step28(toy({ cur: [[{}, c(cur)]], prev: [[{}, c(prev)]] }), "add_to_cart").judged;
    expect([judged(30, 30), judged(30, 29), judged(29, 30)]).toEqual([true, false, false]);
    expect(step28(toy(steady([{}, c(30)])), "sessions").judged).toBe(false);
  });

  it("gives no change when either period has no rate, or the one before was 0", () => {
    const noneNow = toy({ cur: [[{}, { sessions: 100 }]], prev: [[{}, { sessions: 100, product_view: 30, add_to_cart: 10 }]] });
    expect([step28(noneNow, "add_to_cart").rate, step28(noneNow, "add_to_cart").previousRate, step28(noneNow, "add_to_cart").change]).toEqual([null, 0.3333, null]);
    const zeroBefore = toy({ cur: [[{}, { sessions: 100, product_view: 30, add_to_cart: 10 }]], prev: [[{}, { sessions: 100, product_view: 30 }]] });
    expect([step28(zeroBefore, "add_to_cart").rate, step28(zeroBefore, "add_to_cart").previousRate, step28(zeroBefore, "add_to_cart").change]).toEqual([0.3333, 0, null]);
  });

  it("is partial when any one read was cut short", () => {
    for (const key of ["funnel", "sales", "checkouts", "products", "catalog"] as const) {
      const r = toy({ ...steady([{}, { sessions: 100 }]), truncated: { [key]: true } });
      expect(r.partial, key).toBe(true);
      expect(r.missing, key).toContain("More events were found than were read, so some figures may be low.");
    }
    expect(toy(steady([{}, { sessions: 100 }])).partial).toBe(false);
  });

  it("has data with online orders alone, or with one GA4 row", () => {
    expect(toy({ sales: [order(CUR, 0)] }).status).toBe("ok");
    const one = toy({ funnel: [ga(CUR, "sessions", {}, 5)] });
    expect([one.status, one.sources.sessions, one.splits === null]).toEqual(["ok", "google_analytics", false]);
    expect(funnelData({ funnel: read([ga(CUR, "sessions", {}, 5)]), sales: read([]), checkouts: read([]), timeZone: TZ }).sources.sessions).toBe("google_analytics");
  });

  it("gives no purchase rate when only the store's checkouts are counted, not its orders", () => {
    const r = toy({ checkouts: [abandoned(CUR, 0), abandoned(PREV, 0)] });
    expect(r.sources).toMatchObject({ checkout: "website_store", purchase: null });
    expect([step28(r, "purchase").count, step28(r, "purchase").rate, step28(r, "purchase").previousRate]).toEqual([null, null, null]);
  });

  it("has no splits and judges no rule with only the website store, and splits by product with GA4 item rows alone", () => {
    const store = toy({ sales: [order(CUR, 0), order(PREV, 0)], checkouts: [abandoned(CUR, 0)] });
    expect(store.splits).toBeNull();
    expect(store.rules.filter((r) => r.fired)).toEqual([]);
    expect(rule(store, "channel_no_carts").why).toBe("No Google Analytics funnel rows in the period, so channels aren't known.");
    expect(rule(store, "landing_page_exits").why).toBe("No Google Analytics funnel rows in the period, so landing pages aren't known.");
    const items = toy({ products: [item(CUR, "RING-7", 30, 3, 1)] });
    expect(items.splits?.product.map((p) => p.itemId)).toEqual(["RING-7"]);
  });
});

describe("website funnel edges: the average order", () => {
  const withTotal = (e: StoredEvent, totalCents: number): StoredEvent => ({ ...e, payload: { ...e.payload, totalCents } });
  const withItem = (purchases: number, revenueCents: number) => {
    const e = item(CUR, "RING-8", 10, 2, purchases);
    return { ...e, payload: { ...e.payload, revenueCents } };
  };
  const aov = (t: Toy) => toy(t).averageOrder;

  it("averages online orders, and without them GA4's item revenue over its items purchased", () => {
    expect(aov({ sales: [withTotal(order(CUR, 0), 100), withTotal(order(CUR, 1), 100)] })).toEqual({ cents: 100, orders: 2, days: 90, source: "website_store" });
    expect(aov({ products: [withItem(2, 100)] })).toEqual({ cents: 50, orders: 2, days: 90, source: "google_analytics" });
    expect(aov({ products: [withItem(1, 500)] })?.cents).toBe(500);
    expect(aov({ products: [withItem(1, 1)] })?.cents).toBe(1);
  });

  it("has none from GA4 with no purchases or no revenue", () => {
    expect(aov({ products: [withItem(0, 500)] })).toBeNull();
    expect(aov({ products: [withItem(1, 0)] })).toBeNull();
  });
});

describe("website funnel edges: splits", () => {
  it("orders a split by sessions, then by sessions the period before, then by name, and shows the top 20", () => {
    expect(FUNNEL_SPLIT_SHOWN).toBe(20);
    const r = toy({
      cur: [[{ channel: "X" }, { sessions: 100 }], [{ channel: "Y" }, { sessions: 100 }], [{ channel: "Z" }, { sessions: 200 }], [{ channel: "W" }, { sessions: 100 }]],
      prev: [[{ channel: "X" }, { sessions: 10 }], [{ channel: "Y" }, { sessions: 50 }], [{ channel: "W" }, { sessions: 50 }]],
    });
    expect(r.splits!.channel.map((c) => c.key)).toEqual(["Z", "W", "Y", "X"]);
    const many = toy({ cur: Array.from({ length: 21 }, (_, i): [Seg, Counts] => [{ channel: `C${String(i).padStart(2, "0")}` }, { sessions: 100 + i }]) });
    expect(many.splits!.channel.map((c) => c.key)).toEqual(Array.from({ length: 20 }, (_, i) => `C${String(20 - i).padStart(2, "0")}`));
  });

  it("orders pieces by views, then views the period before, then id; shows the top 25; and leaves out rows from neither period", () => {
    expect(FUNNEL_PRODUCTS_SHOWN).toBe(25);
    const r = toy({ products: [item(CUR, "A", 100, 0, 0), item(CUR, "B", 100, 0, 0), item(CUR, "C", 200, 0, 0), item(CUR, "D", 100, 0, 0), item(PREV, "A", 10, 0, 0), item(PREV, "B", 50, 0, 0), item(PREV, "D", 50, 0, 0), item("2026-10-01", "OLD", 900, 0, 0)] });
    expect(r.splits!.product.map((p) => [p.itemId, p.views, p.previous.views])).toEqual([["C", 200, 0], ["B", 100, 50], ["D", 100, 50], ["A", 100, 10]]);
    const many = toy({ products: Array.from({ length: 26 }, (_, i) => item(CUR, `P${String(i).padStart(2, "0")}`, 100 + i, 0, 0)) });
    expect(many.splits!.product).toHaveLength(25);
    expect(many.splits!.product.at(-1)!.itemId).toBe("P01");
  });
});

describe("website funnel edges: the biggest drop and the alert", () => {
  const purchaseDrop = (cur: number, prev: number, entries = 40): Toy => ({
    cur: [[{}, { sessions: 1000, product_view: 400, add_to_cart: 100, checkout: entries, purchase: cur }]],
    prev: [[{}, { sessions: 1000, product_view: 400, add_to_cart: 100, checkout: entries, purchase: prev }]],
  });

  it("fires at exactly FUNNEL_DROP_ALERT_PERCENT, and not just under it", () => {
    // 50% to 37.5%: exactly 25% lower. 50% to 37.6%: 24.8% lower.
    expect(rule(toy(purchaseDrop(15, 20)), "biggest_drop").fired).toBe(true);
    const under = toy(purchaseDrop(376, 500, 1000));
    expect(step28(under, "purchase").change).toBe(-0.248);
    expect(rule(under, "biggest_drop")).toMatchObject({ fired: false, why: "The biggest change was purchase at 37.60% against 50.00% (-24.8%), less than the 25% drop that raises it." });
  });

  it("names each count in words, one or many", () => {
    const r = toy(purchaseDrop(1, 15, 30));
    expect(fixes(r, "biggest_drop")[0]!.evidence.slice(0, 2)).toEqual(["Last 28 days: 1 purchase from 30 checkouts started, 3.33%.", "The 28 days before: 15 purchases from 30 checkouts started, 50.00%."]);
  });

  it("says a rate at the planning benchmark's low or high end is within it", () => {
    expect(fixes(toy(purchaseDrop(14, 40)), "biggest_drop")[0]!.evidence[2]).toBe("Against the planning benchmark (a planning figure set by KaratOS, not a measured statistic): 35.00% to 60.00%; 35.00% is within it.");
    expect(fixes(toy(purchaseDrop(24, 40)), "biggest_drop")[0]!.evidence[2]).toBe("Against the planning benchmark (a planning figure set by KaratOS, not a measured statistic): 35.00% to 60.00%; 60.00% is within it.");
  });

  it("judges only steps with enough entries: a big fall on too few isn't the biggest drop", () => {
    const r = toy({ cur: [[{}, { sessions: 1000, product_view: 29, add_to_cart: 5 }]], prev: [[{}, { sessions: 1000, product_view: 29, add_to_cart: 20 }]] });
    expect(rule(r, "biggest_drop")).toMatchObject({ fired: false, why: "The biggest change was product views at 2.90% against 2.90% (0%), less than the 25% drop that raises it." });
  });

  it("picks the step that fell the most", () => {
    const r = toy({
      cur: [[{}, { sessions: 1000, product_view: 400, add_to_cart: 80, checkout: 28, purchase: 14 }]],
      prev: [[{}, { sessions: 1000, product_view: 500, add_to_cart: 200, checkout: 100, purchase: 50 }]],
    });
    expect(fixes(r, "biggest_drop").map((f) => f.step)).toEqual(["add_to_cart"]);
  });

  it("says nothing fired when no step has enough entries to judge", () => {
    expect(rule(toy(steady([{}, { sessions: 10, product_view: 5, add_to_cart: 2, checkout: 1, purchase: 1 }])), "biggest_drop")).toMatchObject({ fired: false, why: "No step had 30 or more entries in both periods to judge." });
  });

  it("values a drop with no sessions counted at 0 purchases per session now", () => {
    const r = toy({ cur: [[{}, { add_to_cart: 100, checkout: 60, purchase: 15 }]], prev: [[{}, { add_to_cart: 100, checkout: 60, purchase: 30 }]] });
    expect(fixes(r, "biggest_drop")[0]).toMatchObject({ step: "purchase", currentRate: 0 });
  });

  it("cites GA4's rows for a GA4 step, and the store's checkouts and orders too for checkout and purchase", () => {
    const evs = events({ cur: [[{}, { sessions: 1000, product_view: 400, add_to_cart: 50 }]], prev: [[{}, { sessions: 1000, product_view: 400, add_to_cart: 100 }]] });
    const store = [order(CUR, 0), order(PREV, 0)];
    const r = toy({ funnel: evs, sales: store, checkouts: [abandoned(CUR, 0), abandoned(PREV, 0)] });
    const cited = fixes(r, "biggest_drop")[0]!.citation.eventIds;
    expect(cited.sort()).toEqual(evs.filter((e) => e.payload.day === CUR).map((e) => e.id).sort());
    const ga4Only = toy(purchaseDrop(15, 30));
    expect(fixes(ga4Only, "biggest_drop")[0]!.citation.eventIds.length).toBeGreaterThan(0);
    // The whole fixture's purchase drop cites Shopify's checkouts and orders.
    const f = fixture();
    const shopify = new Set([...f.sales, ...f.checkouts].map((e) => e.id));
    const whole = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, ...reads(f) });
    expect(fixes(whole, "biggest_drop")[0]!.citation.eventIds.some((id) => shopify.has(id))).toBe(true);
  });

  it("raises the 7-day alert at exactly the setting, not just under it, and not on too few entries", () => {
    const PREV7 = "2027-01-14";
    const alertOf = (pv: number, before: number, now: number) => toy({ funnel: [...rowsOf(CUR, {}, { sessions: 1000, product_view: pv, add_to_cart: now }), ...rowsOf(PREV7, {}, { sessions: 1000, product_view: pv, add_to_cart: before })] }).alerts.map((a) => a.step);
    expect(alertOf(40, 20, 15)).toEqual(["add_to_cart"]);
    expect(alertOf(1000, 500, 376)).toEqual([]);
    expect(alertOf(29, 20, 5)).toEqual([]);
  });
});

describe("website funnel edges: below the planning benchmark", () => {
  it("compares a step with 30 entries, below the low end but not at it", () => {
    expect(fixes(toy(steady([{}, { sessions: 1000, product_view: 400, add_to_cart: 30, checkout: 30, purchase: 3 }])), "below_benchmark").map((f) => f.step)).toEqual(["purchase"]);
    expect(rule(toy(steady([{}, { sessions: 1000, product_view: 400, add_to_cart: 40, checkout: 40, purchase: 14 }])), "below_benchmark")).toMatchObject({ fired: false, why: "No step with 30 or more entries is below the planning benchmark's low end." });
  });

  it("picks the step furthest below its low end, as a share of it, and cites GA4's rows", () => {
    // Product views at 30% (a seventh under 35%); adds to cart at 3% (two fifths under 5%).
    const r = toy(steady([{}, { sessions: 1000, product_view: 300, add_to_cart: 9, checkout: 9 }]));
    const f = fixes(r, "below_benchmark");
    expect(f.map((x) => x.step)).toEqual(["add_to_cart"]);
    expect(f[0]!.citation.eventIds.length).toBeGreaterThan(0);
  });

  it("values it at 0 purchases per session now when no sessions are counted", () => {
    expect(fixes(toy(steady([{}, { add_to_cart: 100, checkout: 100, purchase: 10 }])), "below_benchmark")[0]).toMatchObject({ step: "purchase", currentRate: 0 });
  });
});

describe("website funnel edges: pieces with views and no carts", () => {
  const pieces = (...list: StoredEvent[]) => toy({ ...steady([{}, { sessions: 1000 }]), products: [aovItem(), ...list] });

  it("works out the store's rates from every piece's views, carts and purchases", () => {
    // 1,110 views, 101 carts, 11 purchases: 9.10% of views to carts, 10.89% of carts to purchases.
    const r = pieces(item(CUR, "BEST", 1000, 100, 10), item(CUR, "SLOW", 100, 0, 0));
    expect(rule(r, "views_no_carts")).toMatchObject({ fired: true, why: "1 piece with 50 or more views turns views into carts at under half the store's 9.10%." });
    expect(fixes(r, "views_no_carts")[0]).toMatchObject({ measure: "add_to_cart|item:SLOW", currentRate: 0, betterRate: 0.0099 });
  });

  it("has no store rate to compare with when no piece was added to a cart", () => {
    const r = toy({ products: [item(CUR, "A", 100, 0, 0)] });
    expect(rule(r, "views_no_carts")).toMatchObject({ fired: false, why: "Google Analytics' item rows have no adds to cart or no purchases in the period, so there is no store rate to compare pieces with." });
  });

  it("judges a piece from 50 views, at under half the store's rate (not at half), keeping only those a better rate would add to", () => {
    expect(FUNNEL_MIN_PRODUCT_VIEWS).toBe(50);
    // 50 views, no carts: judged. 49: not.
    expect(fixes(pieces(item(CUR, "BEST", 1000, 100, 10), item(CUR, "FIFTY", 50, 0, 0)), "views_no_carts").map((f) => f.segment.key)).toEqual(["FIFTY"]);
    expect(fixes(pieces(item(CUR, "BEST", 1000, 100, 10), item(CUR, "FORTY9", 49, 0, 0)), "views_no_carts")).toEqual([]);
    // The store turns exactly 10% of views into carts; a piece at 5% is at half, not under it; one at 8% is near the store.
    const half = pieces(item(CUR, "BEST", 890, 96, 10), item(CUR, "HALF", 100, 5, 0), item(CUR, "NEAR", 100, 8, 0));
    expect(rule(half, "views_no_carts")).toMatchObject({ fired: false, why: "No piece with 50 or more views turns views into carts at under half the store's 10.00%." });
    // A piece that buys well from few carts would gain nothing: left out.
    expect(fixes(pieces(item(CUR, "BEST", 1000, 200, 10), item(CUR, "FEW", 100, 2, 2)), "views_no_carts")).toEqual([]);
  });

  it("keeps a fix worth less than one order, the most first, then by id, up to 5", () => {
    expect(FUNNEL_PRODUCT_FIXES).toBe(5);
    const small = fixes(pieces(item(CUR, "BEST", 1000, 100, 10), item(CUR, "FIFTY", 50, 0, 0)), "views_no_carts")[0]!;
    expect(small.extraOrders).toBeGreaterThan(0);
    expect(small.extraOrders).toBeLessThan(1);
    const two = fixes(pieces(item(CUR, "BEST", 1000, 100, 10), item(CUR, "A-LOW", 60, 0, 0), item(CUR, "Z-HIGH", 200, 0, 0)), "views_no_carts");
    expect(two.map((f) => f.segment.key)).toEqual(["Z-HIGH", "A-LOW"]);
    // BIG has the most views but buys from some of them, so it is worth less than each of the five Ps: left out.
    const big = fixes(pieces(item(CUR, "BEST", 1000, 100, 10), item(CUR, "BIG", 300, 0, 2), ...Array.from({ length: 5 }, (_, i) => item(CUR, `P${i}`, 100, 0, 0))), "views_no_carts");
    expect(big.map((f) => f.segment.key).sort()).toEqual(["P0", "P1", "P2", "P3", "P4"]);
    const six = fixes(pieces(item(CUR, "BEST", 1000, 100, 10), ...Array.from({ length: 6 }, (_, i) => item(CUR, `P${i}`, 100, 0, 0))), "views_no_carts");
    // Equal fixes: the first 5 by id are kept (P5 isn't), then listed by their own ids with the rest.
    expect(six.map((f) => f.segment.key).sort()).toEqual(["P0", "P1", "P2", "P3", "P4"]);
    expect(six.map((f) => f.id)).toEqual(six.map((f) => f.id).sort());
  });
});

describe("website funnel edges: mobile behind desktop at checkout", () => {
  const devices = (mobile: Counts, desktop: Counts, tablet?: Counts) => steady([{ device: "mobile" }, mobile], [{ device: "desktop" }, desktop], ...(tablet ? [[{ device: "tablet" }, tablet] as [Seg, Counts]] : []));

  it("judges from 30 entries on each, and below 60% of desktop's rate, not at it", () => {
    // Mobile 15 of 30 carts to checkout, desktop 30 of 30: half of it.
    const r = toy(devices({ sessions: 300, product_view: 100, add_to_cart: 30, checkout: 15 }, { sessions: 300, product_view: 100, add_to_cart: 30, checkout: 30 }));
    expect(fixes(r, "mobile_checkout_gap").map((f) => f.measure)).toEqual(["checkout|device:mobile"]);
    expect(rule(toy(devices({ sessions: 300, product_view: 100, add_to_cart: 30, checkout: 18 }, { sessions: 300, product_view: 100, add_to_cart: 30, checkout: 30 })), "mobile_checkout_gap").fired).toBe(false);
    expect(rule(toy(devices({ sessions: 300, product_view: 100, add_to_cart: 29, checkout: 5 }, { sessions: 300, product_view: 100, add_to_cart: 30, checkout: 30 })), "mobile_checkout_gap").fired).toBe(false);
    expect(rule(toy(devices({ sessions: 300, product_view: 100, add_to_cart: 30, checkout: 5 }, { sessions: 300, product_view: 100, add_to_cart: 29, checkout: 29 })), "mobile_checkout_gap")).toMatchObject({
      fired: false,
      why: "Mobile's checkout rates are at 60% of desktop's or more, or too few reached checkout (30 needed on each).",
    });
  });

  it("takes the step where mobile is furthest behind, and cites mobile's and desktop's rows only", () => {
    const evs = events(devices({ sessions: 600, product_view: 200, add_to_cart: 60, checkout: 30, purchase: 3 }, { sessions: 300, product_view: 100, add_to_cart: 30, checkout: 30, purchase: 15 }, { sessions: 100, product_view: 30 }));
    const r = toy({ funnel: evs });
    const f = fixes(r, "mobile_checkout_gap");
    expect(f.map((x) => x.measure)).toEqual(["purchase|device:mobile"]);
    expect([...f[0]!.citation.eventIds].sort()).toEqual(evs.filter((e) => e.payload.day === CUR && e.payload.device !== "tablet").map((e) => e.id).sort());
  });

  it("values mobile with no sessions counted at 0 purchases per session now", () => {
    const r = toy(devices({ add_to_cart: 30, checkout: 15 }, { sessions: 300, product_view: 100, add_to_cart: 30, checkout: 30 }));
    expect(fixes(r, "mobile_checkout_gap")[0]).toMatchObject({ currentRate: 0 });
  });
});

describe("website funnel edges: a channel with sessions and no carts", () => {
  const organic: [Seg, Counts] = [{ channel: "Organic Search", source: "google", medium: "organic" }, { sessions: 1000, product_view: 400, add_to_cart: 300, checkout: 150, purchase: 60 }];
  const channels = (...more: [Seg, Counts][]) => toy({ ...steady(organic, ...more), products: [aovItem()] });

  it("judges a channel from 100 sessions, at no more than a quarter of the store's rate to a cart", () => {
    expect(FUNNEL_MIN_SESSIONS).toBe(100);
    // The store: 200 carts from 1,000 sessions, 20%. X: 5 carts from 100 sessions, 5%: exactly a quarter.
    const quarter = toy({ ...steady([{ channel: "Organic Search" }, { sessions: 900, product_view: 400, add_to_cart: 195, checkout: 100, purchase: 40 }], [{ channel: "X" }, { sessions: 100, add_to_cart: 5 }]), products: [aovItem()] });
    expect(fixes(quarter, "channel_no_carts").map((f) => f.segment.key)).toEqual(["X"]);
    expect(fixes(channels([{ channel: "Small" }, { sessions: 99 }]), "channel_no_carts")).toEqual([]);
    // Half the store's rate isn't a channel with no carts.
    expect(fixes(toy({ ...steady([{ channel: "Organic Search" }, { sessions: 800, product_view: 400, add_to_cart: 200, checkout: 100, purchase: 40 }], [{ channel: "Y" }, { sessions: 200, add_to_cart: 25 }]), products: [aovItem()] }), "channel_no_carts")).toEqual([]);
  });

  it("takes a channel's own later steps once it has 30 entries into them, the store's before", () => {
    const better = (c: Counts) => fixes(channels([{ channel: "X" }, { sessions: 1000, ...c }]), "channel_no_carts")[0]!.betterRate;
    // Store: 330 carts from 2,000 sessions (16.5%), 160 checkouts, 60 purchases. X's own checkout rate from 30 carts: 10/30.
    expect(better({ add_to_cart: 30, checkout: 10 })).toBe(Math.round(0.165 * (10 / 30) * (60 / 160) * 10_000) / 10_000);
    expect(better({ add_to_cart: 29, checkout: 10 })).toBe(Math.round((329 / 2000) * (160 / 329) * (60 / 160) * 10_000) / 10_000);
    // X's own purchase rate from 30 checkouts: 3/30; from 29, the store's.
    expect(better({ add_to_cart: 40, checkout: 30, purchase: 3 })).toBe(Math.round(0.17 * 0.75 * 0.1 * 10_000) / 10_000);
    expect(better({ add_to_cart: 40, checkout: 29, purchase: 3 })).toBe(Math.round(0.17 * (29 / 40) * (63 / 179) * 10_000) / 10_000);
  });

  it("keeps only channels a better rate would add to, the most first, then by name, up to 3", () => {
    expect(FUNNEL_FIXES_PER_RULE).toBe(3);
    expect(fixes(channels([{ channel: "Buyers" }, { sessions: 100, purchase: 10 }]), "channel_no_carts")).toEqual([]);
    const small = fixes(toy({ ...steady([{ channel: "Organic Search" }, { sessions: 1000, product_view: 400, add_to_cart: 100, checkout: 50, purchase: 10 }], [{ channel: "X" }, { sessions: 100 }]), products: [aovItem()] }), "channel_no_carts");
    expect(small[0]!.extraOrders).toBeGreaterThan(0);
    expect(small[0]!.extraOrders).toBeLessThan(1);
    expect(fixes(channels([{ channel: "A-small" }, { sessions: 100 }], [{ channel: "Z-big" }, { sessions: 300 }]), "channel_no_carts").map((f) => f.segment.key)).toEqual(["Z-big", "A-small"]);
    // The three worth the most are kept, whatever order they were seen in.
    const top3 = fixes(channels([{ channel: "C-small" }, { sessions: 100 }], ...["Z1", "Z2", "Z3"].map((c): [Seg, Counts] => [{ channel: c }, { sessions: 300 }])), "channel_no_carts");
    expect(top3.map((f) => f.segment.key).sort()).toEqual(["Z1", "Z2", "Z3"]);
    const four = fixes(channels(...["C1", "C2", "C3", "C4"].map((c): [Seg, Counts] => [{ channel: c }, { sessions: 100 }])), "channel_no_carts");
    expect(four.map((f) => f.segment.key).sort()).toEqual(["C1", "C2", "C3"]);
  });

  it("names the channel's biggest source and cites only its rows", () => {
    const evs = events(steady(organic, [{ channel: "Paid Social", source: "facebook", medium: "paid" }, { sessions: 100 }], [{ channel: "Paid Social", source: "instagram", medium: "paid" }, { sessions: 200 }]));
    const f = fixes(toy({ funnel: evs, products: [aovItem()] }), "channel_no_carts")[0]!;
    expect(f.evidence[1]).toBe("Its biggest source is instagram / paid with 200 sessions.");
    expect([...f.citation.eventIds].sort()).toEqual(evs.filter((e) => e.payload.day === CUR && e.payload.channel === "Paid Social").map((e) => e.id).sort());
  });

  it("says why channels can't be compared: no sessions, or no carts", () => {
    expect(rule(toy(steady([{}, { product_view: 100, add_to_cart: 50 }])), "channel_no_carts")).toMatchObject({ fired: false, why: "No session reached a cart in the period, so channels can't be compared." });
    expect(rule(toy(steady([{}, { sessions: 500, product_view: 100 }])), "channel_no_carts")).toMatchObject({ fired: false, why: "No session reached a cart in the period, so channels can't be compared." });
    expect(rule(toy(steady([{}, { sessions: 500, add_to_cart: 500 }])), "channel_no_carts")).toMatchObject({ fired: false, why: "No channel with 100 or more sessions reaches a cart at 25% of the store's 100.00% or less." });
  });
});

describe("website funnel edges: a landing page shoppers leave", () => {
  const pages = (...list: [string, Counts][]) => toy({ ...steady(...list.map(([landingPage, c]): [Seg, Counts] => [{ landingPage }, c])), products: [aovItem()] });

  it("judges a page from 100 sessions, at 20 points or more over the store's exit rate", () => {
    // The store: 300 of 1,000 sessions not engaged, 30%; /x: 50 of 100, 50%: exactly 20 points over.
    const r = pages(["/", { sessions: 900, engaged: 650, purchase: 70 }], ["/x", { sessions: 100, engaged: 50 }]);
    expect(fixes(r, "landing_page_exits").map((f) => f.segment.key)).toEqual(["/x"]);
    // Too few sessions, "(not set)", or only 10 points over: none judged.
    const none = pages(["/", { sessions: 2000, engaged: 1600, purchase: 50 }], ["/y", { sessions: 50, engaged: 0 }], ["(not set)", { sessions: 200, engaged: 0 }], ["/z", { sessions: 200, engaged: 120 }]);
    expect(fixes(none, "landing_page_exits")).toEqual([]);
    expect(rule(none, "landing_page_exits").fired).toBe(false);
  });

  it("values a page's engaged sessions buying as its own do, the store's when it has none to go by", () => {
    const better = (q: Counts) => fixes(pages(["/", { sessions: 900, engaged: 630, purchase: 63 }], ["/q", q]), "landing_page_exits")[0]!.betterRate;
    // /q: 1 purchase from 20 engaged; the store engages 650 of 1,000.
    expect(better({ sessions: 100, engaged: 20, purchase: 1 })).toBe(Math.round(0.65 * (1 / 20) * 10_000) / 10_000);
    // /q: 1 purchase from 1 engaged.
    expect(better({ sessions: 100, engaged: 1, purchase: 1 })).toBe(Math.round(0.631 * 1 * 10_000) / 10_000);
    // /q: 1 purchase and nobody engaged: the store's 64 purchases from 630 engaged.
    expect(better({ sessions: 100, engaged: 0, purchase: 1 })).toBe(Math.round(0.63 * (64 / 630) * 10_000) / 10_000);
  });

  it("keeps only pages a better rate would add to, the most first, then by path, up to 3, and cites only their rows", () => {
    expect(fixes(pages(["/", { sessions: 900, engaged: 630 }], ["/q", { sessions: 100, engaged: 10 }]), "landing_page_exits")).toEqual([]);
    const small = fixes(pages(["/", { sessions: 900, engaged: 630, purchase: 1 }], ["/q", { sessions: 100, engaged: 20 }]), "landing_page_exits");
    expect(small[0]!.extraOrders).toBeGreaterThan(0);
    expect(small[0]!.extraOrders).toBeLessThan(1);
    const evs = events(steady(...([["/", { sessions: 2000, engaged: 1600, purchase: 100 }], ["/a", { sessions: 100, engaged: 20 }], ["/z", { sessions: 300, engaged: 60 }]] as [string, Counts][]).map(([landingPage, c]): [Seg, Counts] => [{ landingPage }, c])));
    const two = fixes(toy({ funnel: evs, products: [aovItem()] }), "landing_page_exits");
    expect(two.map((f) => f.segment.key)).toEqual(["/z", "/a"]);
    const top3 = fixes(pages(["/", { sessions: 2000, engaged: 1600, purchase: 100 }], ["/a-small", { sessions: 100, engaged: 20 }], ...["/z1", "/z2", "/z3"].map((k): [string, Counts] => [k, { sessions: 300, engaged: 60 }])), "landing_page_exits");
    expect(top3.map((f) => f.segment.key).sort()).toEqual(["/z1", "/z2", "/z3"]);
    expect([...two[0]!.citation.eventIds].sort()).toEqual(evs.filter((e) => e.payload.day === CUR && e.payload.landingPage === "/z").map((e) => e.id).sort());
  });

  it("says there were no sessions to compare", () => {
    expect(rule(toy(steady([{}, { product_view: 100 }])), "landing_page_exits")).toMatchObject({ fired: false, why: "No sessions in the period." });
  });
});

describe("website funnel edges: the fixes together, the goal and what's missing", () => {
  it("lists fixes with no dollar value by the orders they'd add, the most first", () => {
    // No online orders and no GA4 item revenue: no average order. A piece (views_no_carts), a channel (channel_no_carts)
    // and a landing page (landing_page_exits), each worth a different number of orders.
    const noRevenue = (e: StoredEvent): StoredEvent => ({ ...e, payload: { ...e.payload, revenueCents: 0 } });
    const r = toy({
      ...steady([{ channel: "Organic Search", landingPage: "/" }, { sessions: 2000, engaged: 1600, product_view: 800, add_to_cart: 400, checkout: 200, purchase: 100 }], [{ channel: "Email", landingPage: "/e" }, { sessions: 100, engaged: 90 }], [{ channel: "Organic Search", landingPage: "/sale" }, { sessions: 400, engaged: 80 }]),
      products: [noRevenue(item(CUR, "BEST", 1000, 100, 10)), noRevenue(item(CUR, "SLOW", 500, 0, 0))],
    });
    expect(r.averageOrder).toBeNull();
    // Found in the rules' order (below_benchmark, views_no_carts, channel_no_carts, landing_page_exits), listed by orders.
    expect(r.fixes.map((f) => [f.rule, f.valueCents])).toEqual([
      ["landing_page_exits", null],
      ["below_benchmark", null],
      ["channel_no_carts", null],
      ["views_no_carts", null],
    ]);
    const extras = r.fixes.map((f) => f.extraOrders);
    expect(extras).toEqual([...extras].sort((a, b) => b - a));
    expect(r.missing).toContain("No online orders in the last 90 days and no GA4 item revenue, so fixes are counted in orders, not dollars.");
    // Ask takes only figures it can cite with a number.
    for (const f of siteFunnelFacts(r)) expect(typeof f.value, f.label).toBe("number");
    expect(siteFunnelFacts(r).filter((f) => f.unit === "cents")).toEqual([]);
  });

  it("lists equal fixes of one rule by their ids", () => {
    const r = toy({ ...steady([{ channel: "Organic Search" }, { sessions: 1000, product_view: 400, add_to_cart: 300, checkout: 150, purchase: 60 }], ...["C1", "C2", "C3"].map((c): [Seg, Counts] => [{ channel: c }, { sessions: 100 }])), products: [aovItem()] });
    const ids = fixes(r, "channel_no_carts").map((f) => f.id);
    expect(ids).toHaveLength(3);
    expect(ids).toEqual([...ids].sort());
  });

  it("counts the goal over 28 days, and adds up what the fixes would bring", () => {
    const r = toy(steady([{}, { sessions: 1000, product_view: 400, add_to_cart: 100, checkout: 50, purchase: 14 }]));
    expect(r.goal.ordersPerDay).toBe(0.5);
    const whole = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, ...reads(fixture()) });
    expect(whole.goal.text).toBe("Web orders: 2 a day over the last 28 days, against a goal of 1 to 5 a day. Every fix below together would add about 2.9 a day.");
    expect(whole.missing).toEqual([]);
    // Every fix cites at most its last 20 events: the channel's 28 days of GA4 rows are more than that.
    expect(fixes(whole, "channel_no_carts")[0]!.citation.eventIds).toHaveLength(20);
  });

  it("gives ask only the steps that are counted", () => {
    const store = toy({ sales: [order(CUR, 0)], checkouts: [abandoned(CUR, 0)] });
    for (const f of siteFunnelFacts(store)) expect(f.value).not.toBeNull();
  });

  it("gives the money list only fixes worth more than $0", () => {
    const fix = (valueCents: number | null) => ({ id: `ff_${valueCents}`, valueCents });
    const r = { status: "ok", fixes: [fix(0), fix(1), fix(null)] } as unknown as SiteFunnel;
    expect(siteFunnelForMoneyList(r)!.fixes.map((f) => f.valueCents)).toEqual([1]);
  });
});

describe("website funnel edges: the words that ask", () => {
  it("reads the first letter and the first 2,000, splitting words only at what isn't a letter or digit", () => {
    expect(asksSiteFunnel("drop off")).toBe(true);
    expect(asksSiteFunnel(`${"a".repeat(1991)} drop off`)).toBe(true);
    expect(asksSiteFunnel(`${"a".repeat(1992)} drop off`)).toBe(false);
    for (const q of ["zdrop off", "9drop off", "0drop off", "drop offz", "drop off9", "drop off0"]) expect(asksSiteFunnel(q), q).toBe(false);
  });
});

describe("website funnel edges: weekly drops for calibration", () => {
  const drops = (days: [string, Counts][], from = "2027-01-04", to = "2027-01-17") =>
    funnelWeeklyDrops(funnelData({ funnel: read(days.flatMap(([d, c]) => rowsOf(d, {}, c))), sales: read([]), checkouts: read([]), timeZone: TZ }), from, to);
  const week = (atc: number, pv = 30): Counts => ({ sessions: 100, product_view: pv, add_to_cart: atc });

  it("reads every whole week ending on the last day, each against the 7 days before it, from 30 entries", () => {
    // Weeks 01-11..01-17 and 01-04..01-10, against 01-04..01-10 and 12-28..01-03. Each week's row is on its last day.
    expect(drops([["2027-01-03", week(12)], ["2027-01-10", week(12)], ["2027-01-17", week(6)]])).toEqual([0, 50, 0, 0]);
  });

  it("leaves out a step with under 30 entries in either week, or none reached the week before", () => {
    // Product views moved from 30 to 29 sessions in 100 (and back): only that step is compared.
    expect(drops([["2027-01-10", week(12)], ["2027-01-17", week(6, 29)]], "2027-01-11")).toEqual([3.33]);
    expect(drops([["2027-01-10", week(12, 29)], ["2027-01-17", week(6)]], "2027-01-11")).toEqual([-3.45]);
    expect(drops([["2027-01-10", week(0)], ["2027-01-17", week(6)]], "2027-01-11")).toEqual([0]);
    expect(drops([["2027-01-10", week(1)], ["2027-01-17", week(1)]], "2027-01-11")).toEqual([0, 0]);
  });
});

describe("website funnel edges: following a fix", () => {
  it("knows a GA4-only funnel's purchases have come in through GA4's last day", () => {
    const m = funnelMeasurer(funnelData({ funnel: read(rowsOf(CUR, {}, { sessions: 100, product_view: 40, add_to_cart: 10, checkout: 5, purchase: 2 })), sales: read([]), checkouts: read([]), timeZone: TZ }));
    expect(m("purchase|all:all", CUR, CUR)).toEqual({ entries: 5, reached: 2, complete: true });
  });

  it("judges a fix on exactly 20 entries each side, the moment its window closes", () => {
    expect(FUNNEL_RESULT_MIN_ENTRIES).toBe(20);
    const record: MoneyResultRecord = {
      organizationId: ORG,
      opportunityId: "mop_0123456789abcdef",
      itemId: "ml_0123456789abcdef",
      source: "funnel_fix",
      recordKind: "funnel_step",
      recordId: "purchase|all:all",
      recordSystem: null,
      customerRef: null,
      baseCents: 100_000,
      valueCents: 100_000,
      firstShownAt: "2027-01-01T15:00:00.000Z",
      lastShownAt: "2027-01-01T15:00:00.000Z",
      doneAt: "2027-01-01T15:00:00.000Z",
      status: "open",
      outcome: null,
      settledAt: null,
    };
    const done: MoneyListAction = { organizationId: ORG, itemId: record.itemId, opportunityId: record.opportunityId, state: "done", until: null, actor: "staff:example", note: null, recordedAt: record.doneAt! };
    const funnel = (_m: string, from: string) => (from >= "2027-01-02" ? { entries: 20, reached: 12, complete: true } : { entries: 20, reached: 10, complete: true });
    // 2027-01-01 + 14 days = 01-15; the window closes at the start of 01-16 in New York, 05:00Z.
    const out = settleMoneyResults({ records: [record], actions: [done], outcomes: [], now: "2027-01-16T05:00:00.000Z", windowDays: 14, funnel, timeZone: TZ }).records[0]!;
    expect(out.status).toBe("converted");
  });
});

it("reads FUNNEL_MAX_EVENTS events at most", () => {
  expect(FUNNEL_MAX_EVENTS).toBe(200_000);
});

describe("website funnel edges: ask", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };
  const intent = (q: string) => {
    const r = routeQuestion(q, clock);
    return r.kind === "intent" ? r.intent : r.kind;
  };

  it("leaves a funnel question that asks about syncing or names leads where it was, and a how-to with docs", () => {
    expect(intent("Where are we losing online shoppers? Is Google Analytics syncing?")).toBe("sync_health");
    expect(intent("Where are we losing online leads?")).not.toBe("site_funnel");
    expect(intent("How do I fix our landing page?")).toBe("docs");
  });

  it("answers with a real 0 when Google Analytics and the store are connected and nothing came in", () => {
    const ids = ["google_analytics", "shopify"];
    const coverage = instanceCoverage({ now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) }).feeds.funnel;
    const q = "Where are we losing online shoppers?";
    const a = answerQuestion(q, routeQuestion(q, clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, coverage, siteFunnel: toy({}) });
    expect([a.status, a.text.split("\n")[0]]).toEqual(["answered", "0 sessions, checkouts and online orders have come in, so there is no funnel yet."]);
  });
});

describe("website funnel edges: catalog gaps' listing flags", () => {
  const listingOf = (id: string, at: string, variantId: string, p: { status?: string; imageCount: number }) =>
    stored(id, "product.updated", at, { productId: "shopify:product:RING-5", title: "RING-5 ring", status: p.status ?? "ACTIVE", published: true, imageCount: p.imageCount, described: true, variants: [{ variantId, sku: "RING-5", priceCents: ORDER_CENTS, inventoryQuantity: 1 }] });
  const flags = (list: StoredEvent[]) => [...catalogListingFlags({ generatedAt: NOW, catalog: read(list) }).values()].map((f) => [f.live, f.reasons]);

  it("reads a SKU's live listing over a newer one that isn't, and the newer of two live ones", () => {
    expect(flags([listingOf("l1", "2026-12-01T17:00:00.000Z", "v1", { imageCount: 0 }), listingOf("l2", "2026-12-05T17:00:00.000Z", "v2", { status: "ARCHIVED", imageCount: 3 })])).toEqual([[true, ["no_image"]]]);
    expect(flags([listingOf("l1", "2026-12-01T17:00:00.000Z", "v1", { imageCount: 0 }), listingOf("l2", "2026-12-05T17:00:00.000Z", "v2", { imageCount: 3 })])).toEqual([[true, []]]);
  });
});
