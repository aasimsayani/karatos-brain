import { describe, expect, it } from "vitest";
import type { MoneyListAction, MoneyResultRecord } from "@karatos/core";
import {
  asksSiteFunnel,
  briefSiteFunnel,
  buildSiteFunnel,
  conversionWith,
  funnelData,
  funnelMeasurer,
  funnelPeriodDays,
  funnelRates,
  funnelWeeklyDrops,
  latestFunnelRows,
  routeQuestion,
  settleMoneyResults,
  siteFunnelFacts,
  siteFunnelForMoneyList,
  siteFunnelSettings,
  siteFunnelSummary,
  FUNNEL_BENCHMARK,
  FUNNEL_DROP_ALERT_PERCENT,
  FUNNEL_DROP_ALERT_PERCENT_RANGE,
  FUNNEL_RESULT_GRACE_DAYS,
  FUNNEL_RULES,
  FUNNEL_STEPS,
  MONEY_RESULT_RULES,
  type SiteFunnel,
} from "../src/index.js";
import { abandoned, fixture, funnelRow, item, listing, NOW, ORDER_CENTS, ORG, order, reads, SEGMENTS, TZ } from "./site-funnel-fixture.js";
import { read, stored } from "./product-fixture.js";

const none = read([]);
const build = (f = fixture(), now = NOW, settings = {}): SiteFunnel => buildSiteFunnel({ organizationId: ORG, now, timeZone: TZ, settings, ...reads(f) });
const period = (r: SiteFunnel, days: number) => r.periods.find((p) => p.days === days)!;
const step = (r: SiteFunnel, days: number, s: string) => period(r, days).steps.find((x) => x.step === s)!;
const fix = (r: SiteFunnel, rule: string) => r.fixes.filter((f) => f.rule === rule);

describe("website funnel: the steps, worked by hand", () => {
  const r = build();

  it("counts each step over the last 28 days against the 28 before, from GA4 and Shopify", () => {
    expect(r.status).toBe("ok");
    expect(r.today).toBe("2027-01-25");
    expect(r.sources).toEqual({ sessions: "google_analytics", product_view: "google_analytics", add_to_cart: "google_analytics", checkout: "website_store", purchase: "website_store" });
    const p = period(r, 28);
    expect([p.from, p.to, p.previousFrom, p.previousTo]).toEqual(["2026-12-28", "2027-01-24", "2026-11-30", "2026-12-27"]);
    expect(p.steps.map((s) => [s.step, s.count, s.previousCount])).toEqual([
      ["sessions", 2240, 2240],
      ["product_view", 868, 868],
      ["add_to_cart", 224, 224],
      ["checkout", 168, 168],
      ["purchase", 56, 84],
    ]);
    expect(p.steps.map((s) => s.rate)).toEqual([null, 0.3875, 0.2581, 0.75, 0.3333]);
    expect(step(r, 28, "purchase")).toMatchObject({ previousRate: 0.5, change: -0.3333, judged: true });
    expect(p.conversion).toBe(0.025);
    expect(p.previousConversion).toBe(0.0375);
    expect(p.ordersPerDay).toBe(2);
  });

  it("works out 7 and 90 days the same way", () => {
    const p7 = period(r, 7);
    expect([p7.from, p7.to]).toEqual(["2027-01-18", "2027-01-24"]);
    expect(p7.steps.map((s) => s.count)).toEqual([560, 217, 56, 42, 14]);
    expect(p7.steps.map((s) => s.previousCount)).toEqual([560, 217, 56, 42, 14]);
    const p90 = period(r, 90);
    expect([p90.from, p90.to, p90.previousFrom]).toEqual(["2026-10-27", "2027-01-24", "2026-07-29"]);
    // 28 days after the change at 2 orders, 62 before at 3; the 90 before, from 2026-07-29, all at 3 (the data starts 07-27).
    expect(step(r, 90, "purchase")).toMatchObject({ count: 242, previousCount: 270 });
    expect(step(r, 90, "sessions")).toMatchObject({ count: 7200, previousCount: 7200 });
  });

  it("splits by device, channel, source and landing page, the most sessions first, with the exit rate", () => {
    const s = r.splits!;
    expect(s.days).toBe(28);
    expect(s.device.map((d) => [d.key, d.current.sessions, d.current.add_to_cart, d.current.checkout, d.current.purchase])).toEqual([
      ["mobile", 1400, 112, 112, 28],
      ["desktop", 840, 112, 56, 28],
    ]);
    expect(s.device[0]!.current.rates).toEqual({ product_view: 0.38, add_to_cart: 0.2105, checkout: 1, purchase: 0.25 });
    expect(s.device[0]!.previous.purchase).toBe(56);
    expect(s.channel.map((c) => [c.key, c.current.sessions, c.current.add_to_cart])).toEqual([
      ["Organic Search", 1960, 224],
      ["Paid Social", 280, 0],
    ]);
    expect(s.source.map((c) => c.key)).toEqual(["google / organic", "instagram / paid"]);
    expect(s.landingPage.map((l) => [l.key, l.current.sessions, l.current.engaged, l.current.exitRate])).toEqual([
      ["/rings", 1120, 672, 0.4],
      ["/", 840, 588, 0.3],
      ["/sale", 280, 56, 0.8],
    ]);
  });

  it("splits by product, view to cart to purchase, with catalog gaps' listing flags", () => {
    expect(r.splits!.product.map((p) => [p.itemId, p.sku, p.views, p.carts, p.purchases, p.viewToCart, p.cartToPurchase, p.listingFlags])).toEqual([
      ["RING-1", "RING-1", 600, 6, 2, 0.01, 0.3333, ["no_image"]],
      ["RING-2", "RING-2", 400, 60, 20, 0.15, 0.3333, []],
    ]);
    expect(r.splits!.product[0]!.previous).toEqual({ views: 600, carts: 6, purchases: 2, viewToCart: 0.01, cartToPurchase: 0.3333 });
  });

  it("uses the average online order over 90 days for values", () => {
    expect(r.averageOrder).toEqual({ cents: ORDER_CENTS, orders: 242, days: 90, source: "website_store" });
    expect(r.goal).toMatchObject({ ordersPerDay: 2, low: 1, high: 5 });
    expect(r.goal.text).toContain("2 a day over the last 28 days, against a goal of 1 to 5 a day");
  });
});

describe("website funnel: the rules and what each fix is worth", () => {
  const r = build();

  it("fires every rule the fixture was built for, with its evidence, and says why the others didn't", () => {
    expect(r.rules.map((x) => [x.rule, x.fired])).toEqual([
      ["biggest_drop", true],
      ["below_benchmark", false],
      ["views_no_carts", true],
      ["mobile_checkout_gap", true],
      ["channel_no_carts", true],
      ["landing_page_exits", true],
    ]);
    expect(r.rules.find((x) => x.rule === "below_benchmark")!.why).toContain("biggest drop");
    for (const x of r.rules) expect(x.name).toBe(FUNNEL_RULES[x.rule]);
    expect(r.fixes.map((f) => [f.rule, f.valueCents])).toEqual([
      ["biggest_drop", 1_120_000],
      ["mobile_checkout_gap", 1_120_000],
      ["views_no_carts", 448_000],
      ["channel_no_carts", 280_000],
      ["landing_page_exits", 280_000],
    ]);
  });

  it("values the biggest drop at sessions × (the store's own better rate − now) × the average order", () => {
    const [f] = fix(r, "biggest_drop");
    expect(f).toMatchObject({ step: "purchase", measure: "purchase|all:all", segment: { kind: "all", key: "all" }, sessions: 2240, currentRate: 0.025, betterRate: 0.0375, betterFrom: "own_past", averageOrderCents: ORDER_CENTS, extraOrders: 28, valueCents: 1_120_000 });
    expect(f!.formula).toBe("2,240 sessions × (3.75% − 2.50%) purchases per session × $400.00 average order = $11,200.00 over 28 days (28 more orders)");
    expect(f!.evidence.join(" ")).toContain("50.00%");
    expect(f!.evidence.join(" ")).toContain("33.33%");
    expect(f!.id).toMatch(/^ff_[0-9a-f]{16}$/);
    expect(f!.citation.systems).toEqual(["google_analytics", "shopify"]);
    expect(f!.citation.eventIds.length).toBeGreaterThan(0);
  });

  it("values mobile against desktop at checkout", () => {
    const [f] = fix(r, "mobile_checkout_gap");
    expect(f).toMatchObject({ step: "purchase", measure: "purchase|device:mobile", sessions: 1400, currentRate: 0.02, betterRate: 0.04, betterFrom: "desktop", extraOrders: 28, valueCents: 1_120_000 });
    expect(f!.evidence.join(" ")).toMatch(/25\.00%.*50\.00%/);
  });

  it("values a piece with many views and few carts, naming its listing's missing photos", () => {
    const [f] = fix(r, "views_no_carts");
    expect(f).toMatchObject({ step: "add_to_cart", measure: "add_to_cart|item:RING-1", segment: { kind: "item", key: "RING-1" }, sessions: 600, betterRate: 0.022, betterFrom: "store", extraOrders: 11.2, valueCents: 448_000 });
    expect(f!.currentRate).toBeCloseTo(2 / 600, 4);
    expect(f!.evidence.join(" ")).toContain("no photos");
    expect(f!.nextStep).toContain("photos");
    expect(fix(r, "views_no_carts")).toHaveLength(1);
  });

  it("values a channel with sessions and no carts, and a landing page with a high exit rate", () => {
    const [c] = fix(r, "channel_no_carts");
    expect(c).toMatchObject({ measure: "add_to_cart|channel:Paid Social", sessions: 280, currentRate: 0, betterRate: 0.025, extraOrders: 7, valueCents: 280_000 });
    const [l] = fix(r, "landing_page_exits");
    expect(l).toMatchObject({ step: "engaged", measure: "engaged|landing:/sale", sessions: 280, currentRate: 0, betterRate: 0.025, extraOrders: 7, valueCents: 280_000 });
    expect(l!.evidence.join(" ")).toMatch(/80\.00%.*41\.25%/);
  });

  it("keeps a fix's id the same each time it is worked out, and apart from every other fix", () => {
    const again = build();
    expect(again.fixes.map((f) => f.id)).toEqual(r.fixes.map((f) => f.id));
    expect(new Set(r.fixes.map((f) => f.id)).size).toBe(r.fixes.length);
    // Another day, the same segments: the same ids.
    const later = build(fixture({ lastDay: "2027-01-25" }), "2027-01-26T15:00:00.000Z");
    expect(later.fixes.filter((f) => f.rule === "biggest_drop").map((f) => f.id)).toEqual(fix(r, "biggest_drop").map((f) => f.id));
  });

  it("labels the benchmark a planning figure and judges the store's own past first", () => {
    expect(r.benchmark.name).toBe(FUNNEL_BENCHMARK.name);
    expect(r.benchmark.label).toContain("planning benchmark");
    expect(r.text).toContain("planning benchmark");
    expect(r.text).toContain("the store's own past comes first");
    expect(r.text).toContain("KaratOS changes nothing on the website");
  });

  it("writes the text a person reads, every fix with its formula and id", () => {
    expect(r.text.split("\n").slice(0, 7)).toEqual([
      "Website funnel as of 2027-01-25, last 28 days (2026-12-28 to 2027-01-24) against the 28 before; each step's count, then its conversion from the step before:",
      "- Sessions: 2,240 (was 2,240).",
      "- Product views: 868 (was 868), 38.75% (was 38.75%, 0%).",
      "- Add to cart: 224 (was 224), 25.81% (was 25.81%, 0%).",
      "- Checkout started: 168 (was 168), 75.00% (was 75.00%, 0%).",
      "- Purchase: 56 (was 84), 33.33% (was 50.00%, -33.3%).",
      "Sessions to purchase: 2.50% (was 3.75%).",
    ]);
    for (const f of r.fixes) expect(r.text).toContain(`{${f.id}}`);
  });
});

describe("website funnel: when rules don't fire", () => {
  it("finds nothing to fix in a steady funnel with no weak segment", () => {
    const f = fixture();
    // Only segment A, every day the same, from GA4 alone (its purchases don't fall), and no item rows.
    const steady = { ...f, funnel: f.funnel.filter((e) => e.payload.landingPage === "/"), products: [], sales: [], checkouts: [] };
    const r = build(steady);
    // 30 sessions: 40% view, 33% cart, 50% checkout, 50% purchase: every rate inside or above the planning range.
    expect(period(r, 28).steps.map((x) => x.rate)).toEqual([null, 0.4, 0.3333, 0.5, 0.5]);
    expect(r.rules.filter((x) => x.fired)).toEqual([]);
    expect(r.fixes).toEqual([]);
    expect(r.text).toContain("No rule found a fix to make this period.");
    expect(r.rules.find((x) => x.rule === "mobile_checkout_gap")!.why).toMatch(/mobile/i);
  });

  it("judges no change on too few entries", () => {
    const f = fixture();
    // Only the sale page, from GA4: 280 sessions and 84 views judge their rates, but no cart means nothing to judge
    // checkouts and purchases by, and the biggest drop can't fire on them.
    const small = { ...f, funnel: f.funnel.filter((e) => e.payload.landingPage === "/sale"), sales: [], checkouts: [] };
    const r = build(small);
    expect(step(r, 28, "product_view")).toMatchObject({ count: 84, rate: 0.3, judged: true, change: 0 });
    expect(step(r, 28, "add_to_cart")).toMatchObject({ count: 0, rate: 0, judged: true });
    expect(step(r, 28, "checkout")).toMatchObject({ count: 0, rate: null, change: null, judged: false });
    expect(r.rules.find((x) => x.rule === "biggest_drop")!.fired).toBe(false);
  });

  it("flags a step below the planning benchmark when it isn't the biggest drop", () => {
    const f = fixture();
    // With the alert at 90%, purchase's third lower isn't the biggest drop, and at 33.33% it is under the planning
    // range's 35%: valued as the whole funnel with purchase at 35%.
    const r = build(f, NOW, { dropAlertPercent: 90 });
    expect(r.rules.find((x) => x.rule === "biggest_drop")!.fired).toBe(false);
    expect(r.rules.find((x) => x.rule === "below_benchmark")!.fired).toBe(true);
    const [b] = fix(r, "below_benchmark");
    expect(b).toMatchObject({ step: "purchase", betterFrom: "benchmark" });
    expect(b!.betterRate).toBeCloseTo(0.3875 * 0.2581 * 0.75 * FUNNEL_BENCHMARK.ranges.purchase.low, 3);
  });
});

describe("website funnel: the alert, the brief and the money list", () => {
  it("alerts when a step's 7-day conversion fell past FUNNEL_DROP_ALERT_PERCENT", () => {
    // On 2027-01-05 the last 7 days (12-29 to 01-04) bought at 14 / 42; the 7 before (12-22 to 12-28) at 20 / 42.
    const r = build(fixture({ lastDay: "2027-01-04" }), "2027-01-05T15:00:00.000Z");
    expect(r.alerts).toEqual([{ step: "purchase", rate: 0.3333, previousRate: 0.4762, change: -0.3, text: "Purchase fell to 33.33% over the last 7 days from 47.62% the 7 days before (-30%), past the 25% alert." }]);
    expect(build(fixture({ lastDay: "2027-01-04" }), "2027-01-05T15:00:00.000Z", { dropAlertPercent: 31 }).alerts).toEqual([]);
    // 2027-01-05 is a Tuesday: the brief's section is the alert.
    const brief = briefSiteFunnel(r, "2027-01-05")!;
    expect(brief.kind).toBe("alert");
    expect(brief.text.split("\n")[0]).toBe(`Alert: ${r.alerts[0]!.text}`);
    expect(brief.text).not.toContain("Last 28 days");
  });

  it("shows the weekly section on Mondays and nothing on a quiet day", () => {
    const r = build();
    expect(r.alerts).toEqual([]);
    const monday = briefSiteFunnel(r, "2027-01-25")!;
    expect(monday.kind).toBe("weekly");
    expect(monday.topFix).toEqual({ id: r.fixes[0]!.id, title: r.fixes[0]!.title, valueCents: 1_120_000 });
    expect(monday.text).toContain("Last 28 days: 2,240 sessions → product views 38.75% → add to cart 25.81% → checkout started 75.00% → purchase 33.33%.");
    expect(monday.text).toContain(`{${r.fixes[0]!.id}}`);
    expect(briefSiteFunnel(r, "2027-01-26")).toBeNull();
    expect(briefSiteFunnel(build(fixture(), NOW), "2027-01-24")).toBeNull();
  });

  it("gives the money list only fixes worth dollars, and nothing with no data", () => {
    const r = build();
    expect(siteFunnelForMoneyList(r)!.fixes.map((f) => f.rule)).toEqual(r.fixes.map((f) => f.rule));
    const empty = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, funnel: none, sales: none, checkouts: none, products: none, catalog: none });
    expect(empty.status).toBe("no_data");
    expect(siteFunnelForMoneyList(empty)).toBeNull();
    expect(briefSiteFunnel(empty, "2027-01-25")).toBeNull();
  });
});

describe("website funnel: what isn't connected", () => {
  it("says what is missing per step, never 0, with no GA4", () => {
    const f = fixture();
    const r = build({ ...f, funnel: [], products: [] });
    expect(r.status).toBe("ok");
    expect(r.sources).toEqual({ sessions: null, product_view: null, add_to_cart: null, checkout: "website_store", purchase: "website_store" });
    const p = period(r, 28);
    expect(p.steps.map((s) => s.count)).toEqual([null, null, null, 168, 56]);
    expect(p.steps.slice(0, 3).every((s) => s.missing?.includes("Google Analytics"))).toBe(true);
    expect(p.steps[3]).toMatchObject({ rate: null });
    expect(p.steps[4]).toMatchObject({ rate: 0.3333, previousRate: 0.5 });
    expect(p.conversion).toBeNull();
    expect(r.missing.slice(0, 3).map((m) => m.split(":")[0])).toEqual(["Sessions", "Product views", "Add to cart"]);
    expect(r.text).toContain("Sessions: not counted (no Google Analytics funnel rows have come in");
  });

  it("counts checkouts and purchases from GA4 with no website store", () => {
    const f = fixture();
    const r = build({ ...f, sales: [], checkouts: [] });
    expect(r.sources).toMatchObject({ checkout: "google_analytics", purchase: "google_analytics" });
    expect(period(r, 28).steps.map((s) => s.count)).toEqual([2240, 868, 224, 168, 56]);
    expect(r.averageOrder).toEqual({ cents: ORDER_CENTS, orders: 44, days: 90, source: "google_analytics" });
  });

  it("is no_data with nothing at all, and says what to connect", () => {
    const r = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, funnel: none, sales: none, checkouts: none, products: none, catalog: none });
    expect(r.status).toBe("no_data");
    expect(r.text).toContain("Connect Google Analytics and the website store");
    expect(r.fixes).toEqual([]);
  });

  it("notes GA4's thresholding and a truncated read", () => {
    const f = fixture();
    f.funnel[f.funnel.length - 1]!.payload.thresholded = true;
    expect(build(f).missing).toContain("Google Analytics withheld some rows on 1 day of the last 28 to protect small groups (thresholding), so its counts for those days may be low.");
    const r = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, ...reads(fixture()), funnel: read(fixture().funnel, true) });
    expect(r.partial).toBe(true);
    expect(r.missing).toContain("More events were found than were read, so some figures may be low.");
  });
});

describe("website funnel: reading rows", () => {
  it("keeps each GA4 row at its latest version, by property and dimensions", () => {
    const seg = SEGMENTS[0];
    const a = funnelRow("2027-01-10", "sessions", seg, 30, 21);
    const revised = { ...funnelRow("2027-01-10", "sessions", seg, 33, 22), receivedAt: "2027-01-12T00:00:00.000Z" };
    const other = { ...funnelRow("2027-01-10", "sessions", seg, 5, 1), payload: { ...funnelRow("2027-01-10", "sessions", seg, 5, 1).payload, propertyId: "ga4:property:9" } };
    const rows = latestFunnelRows([a, revised, other]);
    expect(rows.map((x) => [x.sessions, x.engaged]).sort()).toEqual([[33, 22], [5, 1]]);
    // A row with an unknown step, a bad day or a negative count is left out.
    const bad = [funnelRow("2027-01-10", "page_view", seg, 3), funnelRow("2027-13-10", "sessions", seg, 3), funnelRow("2027-01-10", "sessions", seg, -1)];
    expect(latestFunnelRows(bad)).toEqual([]);
  });

  it("counts a completed checkout as its order, and only the website store's online orders", () => {
    const day = "2027-01-20";
    const data = funnelData({
      funnel: none,
      sales: read([order(day, 0), order(day, 0), { ...order(day, 1), payload: { ...order(day, 1).payload, channel: "store" } }, stored("pos1", "sale.completed", `${day}T17:00:00.000Z`, { saleId: "pos:1", channel: "online", totalCents: 1 }, "inventory_pos")]),
      checkouts: read([abandoned(day, 0), abandoned(day, 1, true), stored("pos2", "checkout.abandoned", `${day}T17:00:00.000Z`, { checkoutId: "x", createdAt: `${day}T17:00:00.000Z` }, "inventory_pos")]),
      timeZone: TZ,
    });
    expect(data.orders).toHaveLength(1);
    expect(data.checkouts).toHaveLength(1);
    expect(data.sources).toMatchObject({ sessions: null, checkout: "website_store", purchase: "website_store" });
  });

  it("works out rates and the conversion a segment would have at a better rate", () => {
    const rates = funnelRates({ sessions: 100, product_view: 40, add_to_cart: 10, checkout: 5, purchase: 2, engaged: 60 });
    expect(rates).toEqual({ product_view: 0.4, add_to_cart: 0.25, checkout: 0.5, purchase: 0.4 });
    expect(funnelRates({ sessions: 0, product_view: 0, add_to_cart: 0, checkout: 0, purchase: 0, engaged: 0 })).toEqual({ product_view: null, add_to_cart: null, checkout: null, purchase: null });
    expect(conversionWith(rates, rates, "purchase", 0.8)).toBeCloseTo(0.4 * 0.25 * 0.5 * 0.8, 10);
    expect(conversionWith(rates, rates, null, 0)).toBeCloseTo(0.4 * 0.25 * 0.5 * 0.4, 10);
    expect(funnelPeriodDays("2027-01-25", 7)).toEqual({ from: "2027-01-18", to: "2027-01-24", previousFrom: "2027-01-11", previousTo: "2027-01-17" });
  });
});

describe("website funnel: settings", () => {
  it("bounds FUNNEL_DROP_ALERT_PERCENT", () => {
    expect(FUNNEL_DROP_ALERT_PERCENT).toBe(25);
    expect(FUNNEL_DROP_ALERT_PERCENT_RANGE).toEqual({ min: 5, max: 90 });
    expect(siteFunnelSettings()).toEqual({ dropAlertPercent: 25 });
    expect(siteFunnelSettings({ dropAlertPercent: 40 })).toEqual({ dropAlertPercent: 40 });
    for (const bad of [4, 91, 2.5, Number.NaN]) expect(() => siteFunnelSettings({ dropAlertPercent: bad }), String(bad)).toThrow(RangeError);
  });
});

describe("website funnel: following a fix, and calibrating the alert", () => {
  const f = fixture();
  const data = funnelData({ ...reads(f), timeZone: TZ });
  const measure = funnelMeasurer(data);

  it("measures a fix's step for its segment over a stretch of days", () => {
    // Before the change: 3 orders of 6 checkouts a day; after: 2 of 6.
    expect(measure("purchase|all:all", "2026-12-14", "2026-12-27")).toEqual({ entries: 84, reached: 42, complete: true });
    expect(measure("purchase|all:all", "2026-12-29", "2027-01-11")).toEqual({ entries: 84, reached: 28, complete: true });
    expect(measure("purchase|device:mobile", "2026-12-29", "2027-01-11")).toEqual({ entries: 56, reached: 14, complete: true });
    expect(measure("add_to_cart|channel:Paid Social", "2026-12-29", "2027-01-11")).toEqual({ entries: 42, reached: 0, complete: true });
    expect(measure("engaged|landing:/sale", "2026-12-29", "2027-01-11")).toEqual({ entries: 140, reached: 28, complete: true });
    expect(measure("add_to_cart|item:RING-1", "2027-01-01", "2027-01-24")).toEqual({ entries: 600, reached: 6, complete: true });
    for (const bad of ["purchase", "purchase|all", "sessions|all:all", "purchase|item:RING-1", "purchase|city:x", "|all:all"]) expect(measure(bad, "2027-01-01", "2027-01-24"), bad).toBeNull();
    // Data runs to 2027-01-24: a window ending after it isn't complete yet, for every kind of measure.
    for (const m of ["purchase|all:all", "purchase|device:mobile", "add_to_cart|channel:Paid Social", "engaged|landing:/sale", "add_to_cart|item:RING-1"]) {
      expect(measure(m, "2027-01-20", "2027-01-24")!.complete, m).toBe(true);
      expect(measure(m, "2027-01-20", "2027-01-25")!.complete, m).toBe(false);
    }
    // The whole funnel's purchase is the website store's: GA4 coming in later doesn't make it complete, nor the other way.
    const lagging = funnelMeasurer(funnelData({ ...reads({ ...f, sales: f.sales.filter((e) => e.occurredAt < "2027-01-20"), checkouts: f.checkouts.filter((e) => e.occurredAt < "2027-01-20") }), timeZone: TZ }));
    expect(lagging("purchase|all:all", "2027-01-10", "2027-01-22")!.complete).toBe(false);
    expect(lagging("purchase|device:mobile", "2027-01-10", "2027-01-22")!.complete).toBe(true);
  });

  const record = (doneAt: string | null, firstShownAt = "2026-12-28T15:00:00.000Z"): MoneyResultRecord => ({
    organizationId: ORG,
    opportunityId: "mop_0123456789abcdef",
    itemId: "ml_0123456789abcdef",
    source: "funnel_fix",
    recordKind: "funnel_step",
    recordId: "purchase|all:all",
    recordSystem: null,
    customerRef: null,
    baseCents: 1_120_000,
    valueCents: 1_120_000,
    firstShownAt,
    lastShownAt: firstShownAt,
    doneAt,
    status: "open",
    outcome: null,
    settledAt: null,
  });
  const done = (r: MoneyResultRecord, at: string): MoneyListAction => ({ organizationId: ORG, itemId: r.itemId, opportunityId: r.opportunityId, state: "done", until: null, actor: "staff:example", note: null, recordedAt: at });

  it("counts a fix as followed when its step's conversion rose over the window after its mark, against the window before", () => {
    expect(MONEY_RESULT_RULES.funnel_fix).toEqual({ outcomes: ["funnel_step_improved"], match: "funnel" });
    // Marked on 2026-12-20, before the change, measured by the real funnel: before 12-06..12-19 at 50%, after
    // 12-21..01-03 partly at 33%: worse, so no outcome.
    const worse = record("2026-12-20T15:00:00.000Z", "2026-12-20T15:00:00.000Z");
    const settledWorse = settleMoneyResults({ records: [worse], actions: [done(worse, "2026-12-20T15:00:00.000Z")], outcomes: [], now: NOW, windowDays: 14, funnel: measure, timeZone: TZ }).records[0]!;
    expect(settledWorse).toMatchObject({ status: "no_outcome", outcome: null });
    // A fix that came good: a measurer that sees the window after the mark (01-02..01-15) at 60%, before (12-18..12-31) at 50%.
    const asked: string[] = [];
    const better = (m: string, from: string, to: string) => {
      asked.push(`${m} ${from}..${to}`);
      return from >= "2027-01-02" ? { entries: 50, reached: 30, complete: true } : { entries: 50, reached: 25, complete: true };
    };
    const marked = record("2027-01-01T15:00:00.000Z", "2027-01-01T15:00:00.000Z");
    const up = settleMoneyResults({ records: [marked], actions: [done(marked, "2027-01-01T15:00:00.000Z")], outcomes: [], now: NOW, windowDays: 14, funnel: better, timeZone: TZ }).records[0]!;
    expect(up.status).toBe("converted");
    expect(up.outcome).toMatchObject({ kind: "funnel_step_improved", cents: 0, money: "none", ref: "funnel:mop_0123456789abcdef" });
    // The window closes at the start of the store day after its last day: 2027-01-01 + 14 = 01-15, so 01-16 at 05:00Z.
    expect(up.outcome!.at).toBe("2027-01-16T05:00:00.000Z");
    expect(asked).toEqual(["purchase|all:all 2026-12-18..2026-12-31", "purchase|all:all 2027-01-02..2027-01-15"]);
    // The same rate after is not a rise; nor is one with fewer than 20 entries on either side.
    for (const after of [{ entries: 50, reached: 25, complete: true }, { entries: 19, reached: 19, complete: true }]) {
      const flat = (m: string, from: string) => (from >= "2027-01-02" ? after : { entries: 50, reached: 25, complete: true });
      expect(settleMoneyResults({ records: [marked], actions: [done(marked, "2027-01-01T15:00:00.000Z")], outcomes: [], now: NOW, windowDays: 14, funnel: flat, timeZone: TZ }).records[0]!.status, JSON.stringify(after)).toBe("no_outcome");
    }
    const early = settleMoneyResults({ records: [marked], actions: [done(marked, "2027-01-01T15:00:00.000Z")], outcomes: [], now: "2027-01-16T04:59:59.000Z", windowDays: 14, funnel: better, timeZone: TZ }).records[0]!;
    expect(early.status).toBe("open");
  });

  it("waits for a window whose last day hasn't synced, up to a week past it", () => {
    const marked = record("2027-01-01T15:00:00.000Z", "2027-01-01T15:00:00.000Z");
    const behind = (m: string, from: string) => (from >= "2027-01-02" ? { entries: 50, reached: 40, complete: false } : { entries: 50, reached: 25, complete: true });
    const settle = (now: string) => settleMoneyResults({ records: [marked], actions: [done(marked, "2027-01-01T15:00:00.000Z")], outcomes: [], now, windowDays: 14, funnel: behind, timeZone: TZ }).records[0]!;
    // The window closes at 2027-01-16T05:00Z; the sync is still behind, so it waits.
    expect(settle("2027-01-16T15:00:00.000Z").status).toBe("open");
    expect(settle("2027-01-23T04:59:00.000Z").status).toBe("open");
    // A week past the window, it is judged on what came in.
    expect(FUNNEL_RESULT_GRACE_DAYS).toBe(7);
    expect(settle("2027-01-23T05:00:00.000Z").status).toBe("converted");
  });

  it("settles a fix with no outcome when too few entered, or with nothing to measure by", () => {
    const tiny = funnelMeasurer(funnelData({ funnel: none, sales: read([order("2027-01-03", 0)]), checkouts: read([abandoned("2027-01-03", 0)]), timeZone: TZ }));
    const r = record("2027-01-01T15:00:00.000Z", "2027-01-01T15:00:00.000Z");
    for (const funnel of [tiny, undefined]) {
      const out = settleMoneyResults({ records: [r], actions: [done(r, "2027-01-01T15:00:00.000Z")], outcomes: [], now: NOW, windowDays: 14, ...(funnel ? { funnel } : {}), timeZone: TZ }).records[0]!;
      expect(out.status).toBe("no_outcome");
    }
  });

  it("follows a fix never marked done the same way, from when it was first shown: the baseline", () => {
    const r = record(null, "2026-12-27T15:00:00.000Z");
    const out = settleMoneyResults({ records: [r], actions: [], outcomes: [], now: NOW, windowDays: 14, funnel: measure, timeZone: TZ }).records[0]!;
    // Before 12-13..12-26 at 50%; after 12-28..01-10 at 33%: no outcome.
    expect(out.status).toBe("no_outcome");
  });

  it("gives each week's drop in each step for the alert's calibration", () => {
    const drops = funnelWeeklyDrops(data, "2026-12-01", "2027-01-24");
    // Week ending 01-03 (12-28..01-03) against 12-21..12-27: purchase 14/42 against 21/42, a third lower.
    expect(drops).toContain(33.33);
    expect(drops.filter((d) => d !== 0)).toEqual([33.33]);
  });
});

describe("website funnel: ask and the agents", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };
  const intent = (q: string) => {
    const r = routeQuestion(q, clock);
    return r.kind === "intent" ? r.intent : r.kind;
  };

  it("routes the funnel's questions to it", () => {
    for (const q of [
      "Where are we losing online shoppers?",
      "Why aren't website visitors buying?",
      "What's our checkout drop-off?",
      "Where do shoppers drop off on the site?",
      "How is the website funnel?",
      "Which landing pages have a high bounce rate?",
      "Why is our online conversion rate so low?",
      "Where are we losing website visitors?",
    ]) {
      expect(asksSiteFunnel(q), q).toBe(true);
      expect(intent(q), q).toBe("site_funnel");
    }
  });

  it("keeps the existing order: custom deals, sales, pace, products, docs and sync stay theirs", () => {
    const expected: [string, string][] = [
      ["How are custom deals converting?", "custom_funnel"],
      ["Which quotes need a follow-up?", "custom_funnel"],
      ["How is our funnel converting quotes?", "custom_funnel"],
      ["How's our sales funnel?", "custom_funnel"],
      ["How are online sales today?", "pace"],
      ["Which products should we push?", "product_performance"],
      ["What's not on the website?", "catalog_gaps"],
      ["How do I connect Google Analytics?", "docs"],
      ["Is Google Analytics syncing?", "sync_health"],
      ["Revenue last month", "sales"],
    ];
    for (const [q, want] of expected) expect(intent(q), q).toBe(want);
    for (const q of ["How are custom deals converting?", "Which quotes are we losing?", "How were sales last month?", "Which website visitors buy the most?", "Is the site down?"]) expect(asksSiteFunnel(q), q).toBe(false);
  });

  it("gives ask its figures, each cited, and the agents only aggregates", () => {
    const r = build();
    const facts = siteFunnelFacts(r);
    expect(facts.map((x) => x.label).slice(0, 5)).toEqual(FUNNEL_STEPS.map((s) => `${r.periods[1]!.steps.find((x) => x.step === s)!.label}, last 28 days`));
    expect(facts.filter((x) => x.unit === "cents").map((x) => x.value)).toEqual([1_120_000, 1_120_000, 448_000]);
    for (const x of facts) expect(x.citation.eventIds.length).toBeGreaterThan(0);
    const summary = siteFunnelSummary(r);
    expect(summary).toContain("KaratOS changes nothing");
    expect(summary).not.toMatch(/@|customer:/);
  });
});

describe("website funnel: catalog gaps' listing flags", () => {
  it("names a listing with no price or description too", () => {
    const f = fixture();
    const catalog = [stored("l1", "product.updated", "2026-12-01T17:00:00.000Z", { productId: "shopify:product:RING-1", title: "RING-1 ring", status: "ACTIVE", published: true, imageCount: 2, described: false, variants: [{ variantId: "v", sku: "RING-1", priceCents: 0, inventoryQuantity: 2 }] }), listing("RING-2", 4)];
    const r = build({ ...f, catalog });
    expect(r.splits!.product[0]!.listingFlags).toEqual(["no_price", "no_description"]);
    expect(fix(r, "views_no_carts")[0]!.evidence.join(" ")).toMatch(/no price.*no description/);
    // No listing known: no flags, and the fix says so.
    const unlisted = build({ ...f, catalog: [], products: [item("2027-01-10", "RING-1", 600, 6, 2), item("2027-01-10", "RING-2", 400, 60, 20)] });
    expect(unlisted.splits!.product[0]!.listingFlags).toBeNull();
  });
});
