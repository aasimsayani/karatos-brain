import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import {
  briefSeasonPlan,
  buildMoneyList,
  buildSalesPace,
  buildSeasonPlan,
  nextPeaks,
  parseSeasonEvents,
  SEASON_EVENTS,
  seasonCalendar,
  seasonEventOf,
  seasonForMoneyList,
  seasonOrderLeads,
  seasonSettings,
  seasonWindows,
  storeHours,
  yearOverYearPace,
  type SeasonPlanInput,
} from "../src/index.js";
import { read } from "./product-fixture.js";
import { adRow, at, counted, ev, fixture, listed, NOW, ORG, received, sale, TZ } from "./season-fixture.js";

/**
 * The season plan's edges: the calendar as built in, what SEASON_EVENTS takes at its bounds, sales that can't be
 * read, the days a window starts and ends on, ties, and the caps on what is shown. Each figure is worked by hand
 * against the store in season-fixture.ts or the few sales named in the test.
 */

const ANY = "2025-01-01";
/** A plan over just these sales and catalog readings, on the fixture's day. */
function plan(sales: StoredEvent[], catalog: StoredEvent[] = [], extra: Partial<SeasonPlanInput> = {}) {
  const first = sale(ANY, "OLD-0", 1, 100, "store");
  return buildSeasonPlan({ organizationId: ORG, timeZone: TZ, now: NOW, calendar: SEASON_EVENTS, sales: read([first, ...sales]), firstSale: first, catalog: read(catalog), ...extra });
}
const raw = (payload: Record<string, unknown>, type = "sale.completed", day = "2026-02-01") => ev("shopify", type, at(day), payload);

describe("the built-in calendar", () => {
  it("is the six peaks, each with its window, delivery date, categories and audiences", () => {
    expect(SEASON_EVENTS.map((e) => [e.id, e.rule, e.daysBefore, e.daysAfter, e.deliverBy, e.builtIn, e.categories, e.audiences])).toEqual([
      ["valentines", { kind: "fixed", month: 2, day: 14 }, 27, 0, true, true, null, ["occasions_next_30_days", "lapsed_best_customers", "second_purchase", "viewed_not_bought"]],
      ["mothers_day", { kind: "nth_weekday", month: 5, weekday: 0, n: 2, offsetDays: 0 }, 20, 0, true, true, null, ["occasions_next_30_days", "lapsed_best_customers", "second_purchase", "viewed_not_bought"]],
      ["graduation", { kind: "fixed", month: 6, day: 1 }, 20, 14, true, true, null, ["occasions_next_30_days", "second_purchase", "viewed_not_bought"]],
      ["thanksgiving_weekend", { kind: "nth_weekday", month: 11, weekday: 4, n: 4, offsetDays: 1 }, 1, 3, false, true, null, ["lapsed_best_customers", "viewed_not_bought", "back_in_stock_wish_lists"]],
      ["holidays", { kind: "fixed", month: 12, day: 24 }, 27, 0, true, true, null, ["lapsed_best_customers", "occasions_next_30_days", "viewed_not_bought", "back_in_stock_wish_lists"]],
      ["engagement_season", { kind: "fixed", month: 12, day: 25 }, 41, 0, true, true, ["engagement_ring"], ["bridal_follow_on", "viewed_not_bought", "lapsed_best_customers"]],
    ]);
  });

  it("orders peaks on the same day by the calendar", () => {
    const cal = seasonCalendar(parseSeasonEvents("xmas_sale=12-25"));
    expect(nextPeaks(cal, "2026-12-01").slice(0, 3).map((o) => [o.eventId, o.peak])).toEqual([
      ["holidays", "2026-12-24"],
      ["engagement_season", "2026-12-25"],
      ["xmas_sale", "2026-12-25"],
    ]);
    const three = seasonCalendar(parseSeasonEvents("b_sale=12-25; a_sale=12-25"));
    expect(nextPeaks(three, "2026-12-01").slice(1, 4).map((o) => o.eventId)).toEqual(["engagement_season", "b_sale", "a_sale"]);
  });
});

describe("SEASON_EVENTS at its bounds", () => {
  it("takes ids of 2 to 40 characters, windows of 1 to 60 days and every day of the year", () => {
    const forty = `a${"b".repeat(39)}`;
    expect(parseSeasonEvents(`ab=03-15; ${forty}=03-16`).added.map((e) => e.id)).toEqual(["ab", forty]);
    expect(() => parseSeasonEvents(`${forty}c=03-15`)).toThrow("isn't an id");
    expect(() => parseSeasonEvents("a=03-15")).toThrow("isn't an id");
    expect(() => parseSeasonEvents("1sale=03-15")).toThrow("isn't an id");
    expect(parseSeasonEvents("one=03-15/1; two=03-15/60; three=03-15/7").added.map((e) => e.daysBefore)).toEqual([1, 60, 7]);
    expect(() => parseSeasonEvents("one=03-15/060")).toThrow("isn't a number of days");
    expect(() => parseSeasonEvents("one=03-15/")).toThrow("isn't a number of days");
    expect(parseSeasonEvents("one=01-01; two=12-31; three=02-29; four=04-30").added.map((e) => e.rule)).toEqual([
      { kind: "fixed", month: 1, day: 1 },
      { kind: "fixed", month: 12, day: 31 },
      { kind: "fixed", month: 2, day: 29 },
      { kind: "fixed", month: 4, day: 30 },
    ]);
    for (const bad of ["00-10", "01-00", "04-31", "12-32", "13-01"]) expect(() => parseSeasonEvents(`one=${bad}`), bad).toThrow("isn't a day of the year");
    expect(() => parseSeasonEvents("=03-15")).toThrow("isn't an id");
    expect(() => parseSeasonEvents("one=/14")).toThrow("isn't a date");
  });

  it("gives an added peak the defaults, and a moved built-in its own window and what it counts", () => {
    const [sale] = parseSeasonEvents("anniversary_sale=03-15").added;
    expect(sale).toMatchObject({ name: "Anniversary sale", daysBefore: 21, daysAfter: 0, deliverBy: true, categories: null, builtIn: false, audiences: ["lapsed_best_customers", "occasions_next_30_days", "second_purchase"], dateWords: "every year on 03-15" });
    const [grad] = parseSeasonEvents("graduation=06-05").added;
    expect(grad).toMatchObject({ name: "Graduation", daysBefore: 20, daysAfter: 14, builtIn: true, rule: { kind: "fixed", month: 6, day: 5 } });
    const [eng] = parseSeasonEvents("engagement_season=12-31/30").added;
    expect(eng).toMatchObject({ daysBefore: 30, categories: ["engagement_ring"], builtIn: true });
  });

  it("names a store's own event in a question by its id or its name", () => {
    const cal = seasonCalendar(parseSeasonEvents("trunk_show=03-01; spring_sale=04-01"));
    expect(seasonEventOf("Are we ready for the trunk show?", cal)).toBe("trunk_show");
    expect(seasonEventOf("Are we ready for the spring sale?", cal)).toBe("spring_sale");
    expect(seasonEventOf("Are we ready for Valentine's?", cal)).toBe("valentines");
    expect(seasonEventOf("Ready for the trunk-show, Mom's day too?", cal)).toBe("trunk_show");
    const digits = seasonCalendar(parseSeasonEvents("sale90=03-01; blitz=04-01; anniv_2027=05-01"));
    expect(["Ready for sale90?", "Ready for the BLITZ?", "Are we ready for anniv 2027?"].map((q) => seasonEventOf(q, digits))).toEqual(["sale90", "blitz", "anniv_2027"]);
  });
});

describe("the settings at their bounds", () => {
  it("takes 14 and 120 lead days, 1 and 21 ship days", () => {
    expect(seasonSettings({ leadDays: 14, shipDays: 1 })).toEqual({ leadDays: 14, shipDays: 1 });
    expect(seasonSettings({ leadDays: 120, shipDays: 21 })).toEqual({ leadDays: 120, shipDays: 21 });
    expect(seasonSettings({})).toEqual({ leadDays: 45, shipDays: 5 });
  });
});

describe("reading sales", () => {
  it("counts a line at its price less its discount, and leaves out what can't be read", () => {
    const p = plan([
      sale("2026-02-01", "RING-1", 2, 50_000),
      raw({ saleId: "d1", channel: "store", totalCents: 18_500, lines: [{ sku: "PEND-2", quantity: 1, unitPriceCents: 20_000, discountCents: 1_500 }] }),
      raw({ saleId: "bad-total", channel: "store", totalCents: -5, lines: [{ sku: "X-1", quantity: 1, unitPriceCents: 100, discountCents: 0 }] }),
      raw({ saleId: "no-total", channel: "store", lines: [{ sku: "X-2", quantity: 1, unitPriceCents: 100, discountCents: 0 }] }),
      raw({ saleId: "float", channel: "store", totalCents: 10.5, lines: [] }),
      raw({ saleId: "lines", channel: "store", totalCents: 700, lines: ["not a line", { quantity: 1, unitPriceCents: 300 }, { sku: "X-3", quantity: 0, unitPriceCents: 300 }, { sku: "X-4", quantity: -1, unitPriceCents: 300 }, { sku: "X-5", quantity: "2", unitPriceCents: 300 }, { sku: "  ", quantity: 1, unitPriceCents: 300 }, null, { sku: "EAR-3", quantity: 1, unitPriceCents: 700 }, { sku: "GIFT-9", quantity: 1 }] }),
      raw({ saleId: "refund", channel: "store", totalCents: 999 }, "sale.refunded"),
      raw({ saleId: "d1", channel: "store", totalCents: 18_500, lines: [{ sku: "PEND-2", quantity: 1, unitPriceCents: 20_000, discountCents: 1_500 }] }),
    ]);
    const l = p.lastSeason!;
    // $1,000 + $185 + the $7 order with one readable line: 3 orders, $1,192.
    expect([l.revenueCents, l.orders, l.units]).toEqual([119_200, 3, 5]);
    expect(p.topMovers.map((m) => [m.sku, m.units, m.revenueCents, m.unitPriceCents])).toEqual([
      ["RING-1", 2, 100_000, 50_000],
      // One unit each: the more revenue first.
      ["PEND-2", 1, 18_500, 18_500],
      ["EAR-3", 1, 700, 700],
      // A line with no price counts its unit at $0.
      ["GIFT-9", 1, 0, 0],
    ]);
  });

  it("counts the window's first and last days, and neither day beside them", () => {
    const p = plan([sale("2026-01-17", "A-1", 1, 1_000), sale("2026-01-18", "B-1", 1, 2_000), sale("2026-02-14", "C-1", 1, 4_000), sale("2026-02-15", "D-1", 1, 8_000)]);
    expect([p.lastSeason!.revenueCents, p.lastSeason!.baseline.revenueCents]).toEqual([6_000, 1_000]);
  });

  it("cites at most 20 sales", () => {
    const many = Array.from({ length: 25 }, (_, i) => sale("2026-02-01", `S-${i}`, 1, 1_000));
    const p = plan(many);
    expect([p.lastSeason!.orders, p.lastSeason!.citation.eventIds.length]).toEqual([25, 20]);
  });

  it("shows 10 top movers, ranked by units, then revenue, then SKU, and says how many gaps there are beyond 5", () => {
    const sales = [
      ...Array.from({ length: 12 }, (_, i) => sale("2026-02-01", `M-${String(i).padStart(2, "0")}`, 1, 1_000)),
      sale("2026-02-02", "TOP-1", 3, 1_000),
      sale("2026-02-02", "TOP-2", 2, 2_000),
      sale("2026-02-02", "TOP-3", 2, 1_500),
    ];
    const catalog = [...["TOP-1", "TOP-2", "TOP-3"], ...Array.from({ length: 12 }, (_, i) => `M-${String(i).padStart(2, "0")}`)].map((sku) => counted(sku, 0));
    const p = plan(sales, catalog, { marketing: null });
    expect(p.topMovers.map((m) => m.sku)).toEqual(["TOP-1", "TOP-2", "TOP-3", "M-00", "M-01", "M-02", "M-03", "M-04", "M-05", "M-06"]);
    // TOP-1 needs 3 × 1 (no pace: no sales in the last 28 days) = 3: $3,000; TOP-2 2 × $2,000; TOP-3 2 × $1,500; then
    // seven $1,000 gaps, worth the same, by SKU.
    expect(p.gaps.map((g) => [g.sku, g.valueCents])).toEqual([
      ["TOP-2", 4_000],
      ["TOP-1", 3_000],
      ["TOP-3", 3_000],
      ...["M-00", "M-01", "M-02", "M-03", "M-04", "M-05", "M-06"].map((sku) => [sku, 1_000]),
    ]);
    expect(p.text).toContain("and 5 more gaps.");
    expect(p.text.split("\n").filter((x) => x.includes(" Next: "))).toHaveLength(5);
    const five = plan(["A-1", "A-2", "A-3", "A-4", "A-5"].map((sku) => sale("2026-02-01", sku, 1, 1_000)), ["A-1", "A-2", "A-3", "A-4", "A-5"].map((sku) => counted(sku, 0)));
    expect([five.gaps.length, five.text.includes("more gap")]).toEqual([5, false]);
    expect(five.text).toContain("By category: other $50.00.");
    const reorder = p.actions.find((a) => a.kind === "reorder_by")!;
    expect(reorder.formula).toBe("the units short × last season's price: $40.00 (TOP-2) + $30.00 (TOP-1) + $30.00 (TOP-3) + $10.00 (M-00) + $10.00 (M-01) + 5 more = $170.00");
    expect(reorder.skus).toHaveLength(10);
    const b = briefSeasonPlan(p, "2027-01-25")!;
    expect(b.text.split("\n").filter((x) => x.startsWith("- ") && x.includes("{sg_"))).toHaveLength(3);
    expect(seasonForMoneyList(p, 4)!.gaps.map((g) => g.sku)).toEqual(["TOP-2", "TOP-1", "TOP-3", "M-00"]);
    // Two gaps on one piece, worth the same: by kind. Short 1 × $10; unlisted $20 × half the season online.
    const twin = plan([sale("2026-02-01", "T-1", 1, 1_000), sale("2026-02-01", "T-1", 1, 1_000, "store")], [counted("T-1", 1), listed("T-1", "DRAFT", 1_000)]);
    expect(twin.gaps.map((g) => [g.kind, g.valueCents])).toEqual([["short_cover", 1_000], ["unlisted", 1_000]]);
  });

  it("lists categories that sold, most revenue first, then by name, and not one that only sold in the baseline", () => {
    const catalog = [received("R-1", "ring", 1_000, 1, "2025-12-01"), received("P-1", "pendant", 1_000, 1, "2025-12-01"), received("B-1", "bracelet", 1_000, 1, "2025-12-01"), received("F-1", "freebie", 0, 1, "2025-12-01")];
    const p = plan([sale("2026-02-01", "R-1", 1, 1_000), sale("2026-02-01", "P-1", 1, 1_000), sale("2025-12-15", "B-1", 1, 1_000), sale("2026-02-02", "F-1", 1, 0)], catalog);
    expect(p.lastSeason!.byCategory.map((c) => [c.category, c.revenueCents, c.units])).toEqual([
      ["pendant", 1_000, 1],
      ["ring", 1_000, 1],
      // A category the store's systems give that KaratOS doesn't know is "other".
      ["other", 0, 1],
    ]);
  });
});

describe("the history's first day", () => {
  it("plans from a history that starts on the window's first day, with no baseline", () => {
    const first = sale("2026-01-18", "R-1", 1, 1_000);
    const p = buildSeasonPlan({ organizationId: ORG, timeZone: TZ, now: NOW, calendar: SEASON_EVENTS, sales: read([first]), firstSale: first, catalog: read([]) });
    expect([p.status, p.lastSeason!.baseline.days, p.lastSeason!.baseline.complete, p.lastSeason!.lift]).toEqual(["ok", 0, false, null]);
    const late = sale("2026-01-19", "R-1", 1, 1_000);
    expect(buildSeasonPlan({ organizationId: ORG, timeZone: TZ, now: NOW, calendar: SEASON_EVENTS, sales: read([late]), firstSale: late, catalog: read([]) }).status).toBe("no_history");
  });

  it("calls a baseline whole when the history starts on its first day", () => {
    const first = sale("2025-11-23", "R-1", 1, 5_600);
    const p = buildSeasonPlan({ organizationId: ORG, timeZone: TZ, now: NOW, calendar: SEASON_EVENTS, sales: read([first, sale("2026-02-01", "R-1", 1, 2_800)]), firstSale: first, catalog: read([]) });
    // ($2,800 / 28) / ($5,600 / 56) = 1.
    expect([p.lastSeason!.baseline.days, p.lastSeason!.baseline.complete, p.lastSeason!.lift]).toEqual([56, true, 1]);
  });

  it("says no_history, not no_data, for sales with no first sale on record, and no_data only with neither", () => {
    const s = sale("2026-02-01", "R-1", 1, 1_000);
    const base = { organizationId: ORG, timeZone: TZ, now: NOW, calendar: SEASON_EVENTS, catalog: read([]) };
    expect(buildSeasonPlan({ ...base, sales: read([s]), firstSale: null }).status).toBe("no_history");
    const old = sale("2025-01-01", "R-1", 1, 1_000);
    expect(buildSeasonPlan({ ...base, sales: read([]), firstSale: old }).status).toBe("ok");
    expect(buildSeasonPlan({ ...base, sales: read([]), firstSale: null }).status).toBe("no_data");
  });

  it("says when no peak is left on the calendar", () => {
    const cal = seasonCalendar(parseSeasonEvents("-valentines; -mothers_day; -graduation; -thanksgiving_weekend; -holidays; -engagement_season; show=2026-01-01"));
    const p = buildSeasonPlan({ ...fixture().input, calendar: cal });
    expect([p.event, p.plan.formula, p.actions, p.text]).toEqual([null, "No peak is on the store's calendar.", [], "Season plan: no peak is on the store's calendar."]);
  });
});

describe("stock, listings and the store's hours", () => {
  it("takes the sales after the store's last count off what it has", () => {
    const { input } = fixture();
    const p = buildSeasonPlan({ ...input, sales: read([...input.sales.events, sale("2027-01-24", "RING-1", 1, 50_000, "store")]), catalog: read([...input.catalog.events, counted("RING-1", 3, "2027-01-23")].filter((e) => !(e.type === "inventory.counted" && e.payload.sku === "RING-1" && e.occurredAt.startsWith("2027-01-24")))) });
    expect(p.topMovers.find((m) => m.sku === "RING-1")!.onHand).toBe(2);
  });

  it("calls stock on hand equal to what is needed enough", () => {
    const { input } = fixture();
    const p = buildSeasonPlan({ ...input, catalog: read([...input.catalog.events, counted("EAR-3", 3, "2027-01-24"), counted("RING-1", 8, "2027-01-24")]) });
    expect(p.topMovers.map((m) => [m.sku, m.onHand, m.neededUnits, m.stock])).toEqual([
      ["RING-1", 8, 8, "enough"],
      ["PEND-2", 0, 5, "out"],
      ["EAR-3", 3, 3, "enough"],
    ]);
  });

  it("draws no unlisted gap for a store that sold nothing online last season", () => {
    const p = plan([sale("2026-02-01", "P-1", 1, 1_000, "store")], [counted("P-1", 5), listed("P-1", "DRAFT", 1_000)]);
    expect([p.topMovers[0]!.live, p.topMovers[0]!.gaps, p.gaps]).toEqual([false, [], []]);
    const m = plan([sale("2026-02-01", "P-1", 1, 1_000, "store")], [counted("P-1", 5)], { marketing: { ads: read([]), email: read([]) } });
    expect([m.marketing!.paidShare, m.marketing!.emailShare]).toEqual([null, null]);
    expect(m.actions.find((a) => a.kind === "ads_by")!.formula).toContain("no online sales last season");
    expect(m.actions.find((a) => a.kind === "campaign_by")!.formula).toContain("no online sales last season to trace to email or text");
  });

  it("moves a date back to an open day up to two weeks, and leaves it when the store opens on none", () => {
    const { input } = fixture();
    const closed = (from: string, n: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(`${from}T12:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10)).join(", ");
    // Closed the 13 days to 02-09: the last day to ship moves to 01-27.
    expect(buildSeasonPlan({ ...input, storeHours: storeHours(TZ, "mon-sun 10:00-18:00", closed("2027-02-09", 13)) }).event!.lastShipBy).toBe("2027-01-27");
    // Closed the 14 days to 02-09: no open day in two weeks, so the date stays.
    expect(buildSeasonPlan({ ...input, storeHours: storeHours(TZ, "mon-sun 10:00-18:00", closed("2027-02-09", 14)) }).event!.lastShipBy).toBe("2027-02-09");
  });

  it("shows at most four steps in the brief", () => {
    // 2027-02-03: reorder, list, ads and the campaign overdue, the last day to ship in 6 days.
    const p = buildSeasonPlan({ ...fixture().input, now: "2027-02-03T15:00:00.000Z" });
    expect(p.actions.filter((a) => a.status === "overdue" || a.daysLeft <= 7)).toHaveLength(5);
    expect(briefSeasonPlan(p, "2027-02-03")!.text.split("\n").filter((x) => x.includes("{season_valentines_2027_"))).toHaveLength(4);
  });

  it("marks a step due today", () => {
    const p = buildSeasonPlan({ ...fixture().input, now: "2027-02-02T15:00:00.000Z" });
    expect(p.actions.find((a) => a.kind === "campaign_by")).toMatchObject({ daysLeft: 0, status: "today" });
    expect(briefSeasonPlan(p, "2027-02-02")!.text).toContain("- Due today: ");
  });

  it("shows the brief's steps due within a week, and not one due in 8 days", () => {
    const p = buildSeasonPlan({ ...fixture().input, now: "2027-01-26T15:00:00.000Z" });
    const text = briefSeasonPlan(p, "2027-01-26")!.text;
    expect(text).toContain("Due 2027-02-02: Send the season's audience campaign");
    expect(text).not.toContain("{season_valentines_2027_last_ship_by}");
    const earlier = briefSeasonPlan(buildSeasonPlan({ ...fixture().input, now: "2027-01-25T15:00:00.000Z" }), "2027-01-25")!.text;
    expect(earlier).not.toContain("{season_valentines_2027_campaign_by}");
  });

  it("gives the money list nothing after the peak or with no gaps", () => {
    const { input } = fixture();
    expect(seasonForMoneyList(buildSeasonPlan({ ...input, now: "2027-02-14T15:00:00.000Z" }), 10)).not.toBeNull();
    expect(seasonForMoneyList(buildSeasonPlan({ ...input, catalog: read([]) }), 10)).toBeNull();
  });
});

describe("ads and the money list's words", () => {
  it("counts ad spend on the window's first and last days, and neither day beside them", () => {
    const { input } = fixture();
    const ads = read([...input.marketing!.ads.events, adRow("2026-01-17", 100), adRow("2026-01-18", 200), adRow("2026-02-14", 400), adRow("2026-02-15", 800)]);
    expect(buildSeasonPlan({ ...input, marketing: { ads, email: read([]) } }).marketing!.lastSeason.spendCents).toBe(40_600);
  });

  it("says reorder by and list by for entries not yet due", () => {
    // 2026-12-31, the first day of the lead window: reordering is due 2027-01-04, listing 2027-01-11.
    const { input } = fixture();
    // The counts as of 2026-12-30 (the fixture's are dated 2027-01-24, after this day).
    const catalog = read([...input.catalog.events.filter((e) => e.type !== "inventory.counted" && e.type !== "product.updated"), counted("RING-1", 3, "2026-12-30"), counted("PEND-2", 0, "2026-12-30"), counted("EAR-3", 5, "2026-12-30"), { ...listed("EAR-3", "DRAFT", 30_000), occurredAt: at("2026-12-30") }, { ...listed("RING-1", "ACTIVE", 50_000), occurredAt: at("2026-12-30") }]);
    const p = buildSeasonPlan({ ...input, now: "2026-12-31T15:00:00.000Z", catalog });
    const pace = buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: p.generatedAt, date: "2026-12-31", asOf: p.generatedAt, recent: read([]), lastYear: read([]), history: read([]), firstSale: null, orders: read([]), checkouts: read([]), stock: read([]), intent: read([]) });
    const list = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: p.generatedAt, pace, sales: [], products: read([]), deals: read([]), signals: [], leads: null, limit: 100, season: seasonForMoneyList(p, 10) });
    const opps = list.items.flatMap((i) => i.opportunities).filter((o) => o.source === "season_prep");
    expect(opps.map((o) => [o.record.id, o.urgency.level, o.urgency.reason])).toEqual([
      ["RING-1", "this_week", "reorder by 2027-01-04"],
      ["PEND-2", "this_week", "reorder by 2027-01-04"],
      ["EAR-3", "open", "list by 2027-01-11"],
    ]);
  });
});

describe("the windows the server reads", () => {
  it("reads the last 28 days and last season's window for ads, a day either side", () => {
    const w = seasonWindows({ now: new Date(NOW), timeZone: TZ, calendar: SEASON_EVENTS });
    expect(w.marketing).toEqual([
      { from: "2026-12-27T05:00:00.000Z", to: "2027-01-25T15:00:00.001Z" },
      { from: "2026-01-17T05:00:00.000Z", to: "2026-02-16T05:00:00.000Z" },
    ]);
    expect(w.catalog).toEqual({ from: "2025-11-23T05:00:00.000Z", to: "2027-01-25T15:00:00.001Z" });
  });
});

describe("the pace and calibration at their edges", () => {
  it("counts the pace's first and last days, and neither beside them", () => {
    const sales = [sale("2025-11-01", "OLD", 1, 1, "store"), sale("2026-12-27", "A", 1, 1_000), sale("2026-12-28", "B", 1, 2_000), sale("2027-01-24", "C", 1, 4_000), sale("2027-01-25", "D", 1, 8_000), sale("2025-12-28", "E", 1, 100), sale("2025-12-29", "F", 1, 200), sale("2026-01-25", "G", 1, 400), sale("2026-01-26", "H", 1, 800)];
    const p = yearOverYearPace(sales, TZ, "2027-01-25", "2025-11-01");
    expect([p.currentCents, p.currentOrders, p.lastYearCents, p.lastYearOrders]).toEqual([6_000, 2, 600, 2]);
    expect(yearOverYearPace(sales, TZ, "2027-01-25", "2025-12-29").share).toBe(10);
    expect(p.citation.eventIds).toHaveLength(4);
  });

  it("counts season orders from the window's first day to the peak, for peaks inside the period", () => {
    const sales = [sale("2026-01-17", "A", 1, 1), sale("2026-01-18", "B", 1, 1), sale("2026-02-14", "C", 1, 1), sale("2026-02-15", "D", 1, 1)];
    expect(seasonOrderLeads(sales, SEASON_EVENTS, TZ, "2026-02-14", "2026-02-14").sort((a, b) => a - b)).toEqual([0, 27]);
    expect(seasonOrderLeads(sales, SEASON_EVENTS, TZ, "2026-02-15", "2026-03-01")).toEqual([]);
    expect(seasonOrderLeads(sales, SEASON_EVENTS, TZ, "2026-02-01", "2026-02-13")).toEqual([]);
  });
});
