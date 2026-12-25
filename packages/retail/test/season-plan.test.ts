import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksSeasonPlan,
  briefSeasonPlan,
  buildDailyBrief,
  buildMoneyList,
  buildSalesPace,
  buildSeasonPlan,
  DURABLE_REPORT_TYPES,
  MONEY_RESULT_RULES,
  MONEY_SOURCE_GROUPS,
  nextPeaks,
  parseSeasonEvents,
  routeQuestion,
  SEASON_EVENTS,
  seasonCalendar,
  seasonEventOf,
  seasonForMoneyList,
  seasonOccurrence,
  seasonOrderLeads,
  seasonPeak,
  seasonWindows,
  storeHours,
  yearOverYearPace,
  SeasonEventsError,
  type SeasonPlanInput,
} from "../src/index.js";
import { ORG, read } from "./product-fixture.js";
import { counted, fixture, listed, NOW, received, sale, TZ } from "./season-fixture.js";

describe("the calendar", () => {
  it("computes Mother's Day and Thanksgiving weekend, and fixes the rest", () => {
    const byId = (id: string) => SEASON_EVENTS.find((e) => e.id === id)!;
    expect([2025, 2026, 2027, 2028].map((y) => seasonPeak(byId("mothers_day"), y))).toEqual(["2025-05-11", "2026-05-10", "2027-05-09", "2028-05-14"]);
    // Black Friday, the day after the fourth Thursday of November.
    expect([2025, 2026, 2027, 2028].map((y) => seasonPeak(byId("thanksgiving_weekend"), y))).toEqual(["2025-11-28", "2026-11-27", "2027-11-26", "2028-11-24"]);
    expect(seasonOccurrence(byId("thanksgiving_weekend"), 2026)).toEqual({ eventId: "thanksgiving_weekend", name: "Black Friday to Cyber Monday", peak: "2026-11-27", windowFrom: "2026-11-26", windowTo: "2026-11-30", windowDays: 5 });
    expect(seasonPeak(byId("valentines"), 2027)).toBe("2027-02-14");
    expect(seasonOccurrence(byId("valentines"), 2027)).toMatchObject({ windowFrom: "2027-01-18", windowTo: "2027-02-14", windowDays: 28 });
    expect(seasonOccurrence(byId("graduation"), 2027)).toMatchObject({ peak: "2027-06-01", windowFrom: "2027-05-12", windowTo: "2027-06-15", windowDays: 35 });
  });

  it("lists the next peaks soonest first, rolling into next year", () => {
    expect(nextPeaks(SEASON_EVENTS, "2026-12-25").map((o) => [o.eventId, o.peak, o.daysToGo])).toEqual([
      ["engagement_season", "2026-12-25", 0],
      ["valentines", "2027-02-14", 51],
      ["mothers_day", "2027-05-09", 135],
      ["graduation", "2027-06-01", 158],
      ["thanksgiving_weekend", "2027-11-26", 336],
      ["holidays", "2027-12-24", 364],
    ]);
  });

  it("reads SEASON_EVENTS: leaves out, adds, moves, and stops on what it can't read", () => {
    const changes = parseSeasonEvents(" -graduation; anniversary_sale=03-15; trunk_show=2027-04-10/14; mothers_day=05-03/10 ;");
    expect(changes.removed).toEqual(["graduation"]);
    expect(changes.added.map((e) => [e.id, e.name, e.rule, e.daysBefore, e.builtIn])).toEqual([
      ["anniversary_sale", "Anniversary sale", { kind: "fixed", month: 3, day: 15 }, 21, false],
      ["trunk_show", "Trunk show", { kind: "once", date: "2027-04-10" }, 14, false],
      ["mothers_day", "Mother's Day", { kind: "fixed", month: 5, day: 3 }, 10, true],
    ]);
    const cal = seasonCalendar(changes);
    expect(cal.map((e) => e.id)).toEqual(["valentines", "mothers_day", "thanksgiving_weekend", "holidays", "engagement_season", "anniversary_sale", "trunk_show"]);
    expect(seasonPeak(cal.find((e) => e.id === "trunk_show")!, 2026)).toBeNull();
    expect(seasonCalendar(parseSeasonEvents(""))).toEqual([...SEASON_EVENTS]);
    expect(seasonPeak({ rule: { kind: "fixed", month: 2, day: 29 } }, 2027)).toBe("2027-02-28");
    for (const [bad, words] of [
      ["-birthday", "isn't built in"],
      ["sale", "isn't an event"],
      ["Sale Day=03-15", "isn't an id"],
      ["x=03-15", "isn't an id"],
      ["sale=13-01", "isn't a day of the year"],
      ["sale=02-30", "isn't a day of the year"],
      ["sale=2027-02-30", "isn't a date"],
      ["sale=march", "isn't a date"],
      ["sale=03-15/0", "isn't a number of days"],
      ["sale=03-15/61", "isn't a number of days"],
      ["sale=03-15/x", "isn't a number of days"],
      ["sale=03-15; sale=04-01", "more than once"],
      ["-graduation; -graduation", "more than once"],
    ] as const) {
      expect(() => parseSeasonEvents(bad), bad).toThrow(SeasonEventsError);
      expect(() => parseSeasonEvents(bad), bad).toThrow(words);
    }
    expect(() => parseSeasonEvents(Array.from({ length: 21 }, (_, i) => `e${String.fromCharCode(97 + i)}=03-15`).join(";"))).toThrow("at most 20");
    expect(parseSeasonEvents(Array.from({ length: 20 }, (_, i) => `e${String.fromCharCode(97 + i)}=03-15`).join(";")).added).toHaveLength(20);
  });
});

describe("the year-over-year pace", () => {
  it("is the last 28 days against the same weekdays a year back, or null with why", () => {
    const { sales, first } = fixture();
    const p = yearOverYearPace(sales, TZ, "2027-01-25", "2025-11-01");
    expect([p.fromDay, p.toDay, p.lastYearFromDay, p.lastYearToDay, p.currentCents, p.currentOrders, p.lastYearCents, p.lastYearOrders, p.share, p.reason]).toEqual(["2026-12-28", "2027-01-24", "2025-12-29", "2026-01-25", 150_000, 1, 120_000, 2, 1.25, null]);
    expect(p.citation.systems).toEqual(["inventory_pos", "shopify"]);
    const short = yearOverYearPace(sales, TZ, "2027-01-25", "2026-01-01");
    expect([short.share, short.reason]).toEqual([null, "the store's sales history doesn't reach back to 2025-12-29, so there is no year-over-year pace yet"]);
    expect(yearOverYearPace(sales, TZ, "2027-01-25", null).share).toBeNull();
    const quiet = yearOverYearPace([first], TZ, "2027-01-25", "2025-11-01");
    expect([quiet.share, quiet.reason]).toEqual([null, "there were no sales from 2025-12-29 to 2026-01-25 to compare with"]);
    // The same sale twice is counted once.
    expect(yearOverYearPace([...sales, ...sales], TZ, "2027-01-25", "2025-11-01").currentCents).toBe(150_000);
  });

  it("leaves sales pace's own report as it was", () => {
    const { sales, first } = fixture();
    const r = buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-25", asOf: NOW, recent: read(sales), lastYear: read([]), history: read([]), firstSale: first, orders: read([]), checkouts: read([]), stock: read([]), intent: read([]) });
    expect(r.status).toBe("ok");
  });
});

describe("the plan", () => {
  it("plans Valentine's Day from last season, by the hand-worked figures", () => {
    const plan = buildSeasonPlan(fixture().input);
    expect(plan.status).toBe("ok");
    expect(plan.event).toMatchObject({ id: "valentines", peak: "2027-02-14", windowFrom: "2027-01-18", windowTo: "2027-02-14", windowDays: 28, daysToGo: 20, inLeadWindow: true, leadWindowFrom: "2026-12-31", lastShipBy: "2027-02-09", deliverBy: true, categories: null });
    const l = plan.lastSeason!;
    expect([l.peak, l.fromDay, l.toDay, l.days, l.revenueCents, l.orders, l.units, l.onlineRevenueCents, l.onlineOrders, l.lift]).toEqual(["2026-02-14", "2026-01-18", "2026-02-14", 28, 440_000, 8, 12, 360_000, 4, 12.57]);
    expect([l.baseline.fromDay, l.baseline.toDay, l.baseline.days, l.baseline.revenueCents, l.baseline.orders, l.baseline.complete]).toEqual(["2025-11-23", "2026-01-17", 56, 70_000, 2, true]);
    expect(l.byCategory).toEqual([
      { category: "ring", units: 6, revenueCents: 300_000, baselineRevenueCents: 50_000, lift: 12 },
      { category: "pendant", units: 4, revenueCents: 80_000, baselineRevenueCents: 20_000, lift: 8 },
      { category: "earrings", units: 2, revenueCents: 60_000, baselineRevenueCents: 0, lift: null },
    ]);
    expect(plan.pace.share).toBe(1.25);
    expect(plan.plan).toEqual({
      revenueCents: 550_000,
      onlineRevenueCents: 450_000,
      formula: "$4,400.00 last season (2026-01-18 to 2026-02-14) × 1.25 year-over-year pace ($1,500.00 from 2026-12-28 to 2027-01-24 against $1,200.00 from 2025-12-29 to 2026-01-25) = $5,500.00",
    });
    expect(plan.topMovers.map((m) => [m.sku, m.title, m.category, m.units, m.onlineUnits, m.revenueCents, m.lift, m.unitPriceCents, m.neededUnits, m.onHand, m.daysOfCover, m.stock, m.live, m.listingStatus, m.gaps])).toEqual([
      ["RING-1", "RING-1 title", "ring", 6, 6, 300_000, 12, 50_000, 8, 3, 14, "short", true, "active", ["short_cover"]],
      ["PEND-2", "PEND-2 title", "pendant", 4, 0, 80_000, 8, 20_000, 5, 0, 0, "out", false, null, ["out_of_stock"]],
      ["EAR-3", "EAR-3 title", "earrings", 2, 2, 60_000, null, 30_000, 3, 5, 70, "enough", false, "draft", ["unlisted"]],
    ]);
    expect(plan.gaps.map((g) => [g.kind, g.sku, g.valueCents, g.formula, g.dueDay])).toEqual([
      ["short_cover", "RING-1", 250_000, "5 short × $500.00 last season's price = $2,500.00", "2027-01-04"],
      ["out_of_stock", "PEND-2", 100_000, "5 short × $200.00 last season's price = $1,000.00", "2027-01-04"],
      ["unlisted", "EAR-3", 61_364, "$600.00 last season × 1.25 year-over-year pace × 81.8% of last season's sales online = $613.64", "2027-01-11"],
    ]);
    expect(plan.gaps[0]!.id).toMatch(/^sg_/);
    expect(plan.marketing).toMatchObject({
      lastSeason: { fromDay: "2026-01-18", toDay: "2026-02-14", spendCents: 40_000, paidOrders: 3, paidRevenueCents: 300_000, paidRoas: 7.5, onlineRevenueCents: 360_000, emailRevenueCents: 60_000 },
      now: { fromDay: "2026-12-28", toDay: "2027-01-24", spendCents: 10_000, paidRevenueCents: 0, onlineRevenueCents: 0 },
      paidShare: 0.833,
      emailShare: 0.167,
    });
    expect(plan.actions.map((a) => [a.id, a.dueDay, a.daysLeft, a.status, a.valueCents])).toEqual([
      ["season_valentines_2027_reorder_by", "2027-01-04", -21, "overdue", 350_000],
      ["season_valentines_2027_list_by", "2027-01-11", -14, "overdue", 61_364],
      ["season_valentines_2027_ads_by", "2027-01-18", -7, "overdue", 374_850],
      ["season_valentines_2027_campaign_by", "2027-02-02", 8, "upcoming", 75_150],
      ["season_valentines_2027_last_ship_by", "2027-02-09", 15, "upcoming", 450_000],
    ]);
    const byKind = Object.fromEntries(plan.actions.map((a) => [a.kind, a]));
    expect(byKind.reorder_by!.formula).toBe("the units short × last season's price: $2,500.00 (RING-1) + $1,000.00 (PEND-2) = $3,500.00");
    expect(byKind.reorder_by!.skus).toEqual(["RING-1", "PEND-2"]);
    expect(byKind.ads_by!.formula).toBe("$3,600.00 online last season × 1.25 year-over-year pace = $4,500.00 × 83.3% of last season's online sales traced to paid ads ($3,000.00 on $400.00 of spend) = $3,748.50");
    expect(byKind.campaign_by!.audiences.map((a) => [a.id, a.exportPath])).toEqual([
      ["occasions_next_30_days", "/v1/audiences/occasions_next_30_days/export.csv"],
      ["lapsed_best_customers", "/v1/audiences/lapsed_best_customers/export.csv"],
      ["second_purchase", "/v1/audiences/second_purchase/export.csv"],
      ["viewed_not_bought", "/v1/audiences/viewed_not_bought/export.csv"],
    ]);
    expect(byKind.last_ship_by!.nextStep).toContain("by 2027-02-09 (5 days before 2027-02-14, SEASON_SHIP_DAYS)");
    expect(plan.upcoming.map((u) => u.id)).toEqual(["mothers_day", "graduation", "thanksgiving_weekend", "holidays", "engagement_season"]);
    expect(plan.text).toContain("Valentine's Day is in 20 days (2027-02-14). Plan: $5,500.00");
    expect(plan.text).toContain("3 gaps among last season's top movers, worth about $4,113.64.");
    expect(plan.missing).toEqual([]);
  });

  it("is the same built twice, and the same with every sale sent twice", () => {
    const { input } = fixture();
    const a = buildSeasonPlan(input);
    expect(buildSeasonPlan(input)).toEqual(a);
    expect(buildSeasonPlan({ ...input, sales: read([...input.sales.events, ...input.sales.events.map((e) => ({ ...e, id: `${e.id}-again` }))]) }).lastSeason).toEqual(a.lastSeason);
  });

  it("moves a date off a day the store is closed, and takes SEASON_SHIP_DAYS and SEASON_LEAD_DAYS", () => {
    const { input } = fixture();
    // 2027-02-07 is a Sunday: the last day to ship moves to Saturday 02-06, the campaign to Saturday 01-30.
    const plan = buildSeasonPlan({ ...input, settings: { shipDays: 7 } });
    expect([plan.event!.lastShipBy, plan.actions.find((a) => a.kind === "campaign_by")!.dueDay]).toEqual(["2027-02-06", "2027-01-30"]);
    expect(buildSeasonPlan({ ...input, storeHours: storeHours(TZ, "mon-sat 10:00-18:00", "2027-02-09, 2027-02-08") }).event!.lastShipBy).toBe("2027-02-06");
    // Without hours, every day is open.
    const { storeHours: _h, ...open } = input;
    expect(buildSeasonPlan({ ...open, settings: { shipDays: 7 } }).event!.lastShipBy).toBe("2027-02-07");
    const short = buildSeasonPlan({ ...input, settings: { leadDays: 19 } });
    expect([short.event!.inLeadWindow, short.event!.leadWindowFrom]).toEqual([false, "2027-01-26"]);
    expect(buildSeasonPlan({ ...input, settings: { leadDays: 20 } }).event!.inLeadWindow).toBe(true);
    for (const bad of [{ leadDays: 13 }, { leadDays: 121 }, { shipDays: 0 }, { shipDays: 22 }, { shipDays: 2.5 }]) expect(() => buildSeasonPlan({ ...input, settings: bad }), JSON.stringify(bad)).toThrow(RangeError);
    expect(() => buildSeasonPlan({ ...input, eventId: "easter" })).toThrow("eventId must be one of");
    expect(() => buildSeasonPlan({ ...input, now: "soon" })).toThrow("now must be a time");
    expect(() => buildSeasonPlan({ ...input, timeZone: "Mountain" })).toThrow("timeZone");
  });

  it("plans the peak asked for", () => {
    const { input } = fixture();
    const plan = buildSeasonPlan({ ...input, eventId: "mothers_day" });
    expect(plan.event).toMatchObject({ id: "mothers_day", peak: "2027-05-09", daysToGo: 104, inLeadWindow: false, windowFrom: "2027-04-19" });
    expect(plan.lastSeason).toMatchObject({ peak: "2026-05-10", fromDay: "2026-04-20", toDay: "2026-05-10", revenueCents: 0, orders: 0, lift: null });
    expect(plan.plan.revenueCents).toBe(0);
    expect(plan.topMovers).toEqual([]);
    expect(plan.upcoming[0]!.id).toBe("valentines");
  });

  it("says plainly there is no history, and makes up no plan", () => {
    const { input, sales } = fixture();
    const late = sales.find((s) => s.occurredAt.startsWith("2027-01-10"))!;
    const plan = buildSeasonPlan({ ...input, sales: read([late]), firstSale: late });
    expect(plan.status).toBe("no_history");
    expect([plan.lastSeason, plan.plan.revenueCents, plan.plan.onlineRevenueCents]).toEqual([null, null, null]);
    expect(plan.plan.formula).toBe("No plan: the store's sales history doesn't reach last season (2026-01-18 to 2026-02-14), and KaratOS doesn't make up a forecast.");
    expect(plan.actions.map((a) => a.valueCents)).toEqual([null, null, null, null, null]);
    expect(plan.actions.every((a) => a.formula === "no last season to work it out from")).toBe(true);
    expect(plan.missing[0]).toBe("No history: the store's sales history starts on 2027-01-10, after last Valentine's Day's window (2026-01-18 to 2026-02-14), so there is no plan. KaratOS doesn't make up a forecast.");
    expect(plan.text).not.toMatch(/\$0\.00/);
    // Nothing synced at all.
    const none = buildSeasonPlan({ ...input, sales: read([]), firstSale: null, catalog: read([]), marketing: null });
    expect([none.status, none.lastSeason, none.plan.revenueCents]).toEqual(["no_data", null, null]);
    expect(none.missing.some((x) => x.startsWith("Ad spend"))).toBe(false);
    // A one-time event has no last season.
    const once = seasonCalendar(parseSeasonEvents("trunk_show=2027-02-01/14"));
    const show = buildSeasonPlan({ ...input, calendar: once, eventId: "trunk_show" });
    expect([show.status, show.lastSeason, show.event?.daysToGo]).toEqual(["no_history", null, 7]);
    expect(show.notes[0]).toContain("one-time event");
    expect(show.missing[0]).toBe("No history: Trunk show is a one-time event, so there is no last season and no plan.");
  });

  it("with no year-over-year pace, there is no plan, and values rest on last season as it was", () => {
    const { input, sales } = fixture();
    // The history starts on 2026-01-05, after the year-back days begin (2025-12-29).
    const kept = [sale("2026-01-05", "OLD-0", 1, 10_000, "store"), ...sales.filter((s) => s.occurredAt >= "2026-01-01" && !s.occurredAt.startsWith("2027"))];
    const plan = buildSeasonPlan({ ...input, sales: read(kept), firstSale: kept[0]! });
    expect(plan.pace.share).toBeNull();
    expect(plan.plan.revenueCents).toBeNull();
    expect(plan.plan.formula).toBe("No plan: the store's sales history doesn't reach back to 2025-12-29, so there is no year-over-year pace yet. Last season brought in $4,400.00; KaratOS doesn't make up a forecast, so nothing is multiplied.");
    // RING-1 needs last season's 6: 3 short; PEND-2 4.
    expect(plan.gaps.map((g) => [g.sku, g.valueCents])).toEqual([["RING-1", 150_000], ["PEND-2", 80_000], ["EAR-3", 49_091]]);
    expect(plan.gaps[2]!.formula).toBe("$600.00 last season at last season's level (no year-over-year pace yet) × 81.8% of last season's sales online = $490.91");
    expect(plan.missing).toContain("No year-over-year pace: the store's sales history doesn't reach back to 2025-12-29, so there is no year-over-year pace yet. Values rest on last season's figures as they were.");
  });

  it("doesn't read a quiet last 28 days as a pace of 0, and leaves $0 steps out of the brief", () => {
    const { input, sales } = fixture();
    const quiet = sales.filter((s) => !s.occurredAt.startsWith("2027"));
    const p = yearOverYearPace(quiet, TZ, "2027-01-25", "2025-11-01");
    expect([p.share, p.reason]).toEqual([null, "there were no sales from 2026-12-28 to 2027-01-24 to set a pace from, and KaratOS doesn't read that as a pace of 0"]);
    expect(buildSeasonPlan({ ...input, sales: read(quiet) }).plan.revenueCents).toBeNull();
    // The holidays: plural. Nothing to close: no reorder or listing line in the brief.
    const holidays = buildSeasonPlan({ ...input, now: "2026-12-20T15:00:00.000Z", catalog: read([]), marketing: null });
    expect(holidays.text).toMatch(/^The holidays are in 4 days \(2026-12-24\)\./);
    const noGaps = buildSeasonPlan({ ...input, catalog: read(input.catalog.events.filter((e) => e.type !== "inventory.counted" || e.payload.sku === "EAR-3").concat([counted("RING-1", 50), counted("PEND-2", 50), listed("PEND-2", "ACTIVE", 20_000), listed("EAR-3", "ACTIVE", 30_000)])) });
    expect(noGaps.gaps).toEqual([]);
    expect(noGaps.actions.filter((a) => a.valueCents === 0).map((a) => a.kind)).toEqual(["reorder_by", "list_by"]);
    const b = briefSeasonPlan(noGaps, "2027-01-25")!;
    expect(b.text).not.toContain("reorder_by");
    expect(b.text).toContain("{season_valentines_2027_ads_by}");
  });

  it("says stock, listings and ads aren't known when nothing sent them, never 0", () => {
    const { input } = fixture();
    const plan = buildSeasonPlan({ ...input, catalog: read([]), marketing: null });
    expect([plan.stockKnown, plan.listingKnown]).toEqual([false, false]);
    expect(plan.topMovers.map((m) => [m.onHand, m.daysOfCover, m.stock, m.live, m.category])).toEqual([
      [null, null, "unknown", null, "other"],
      [null, null, "unknown", null, "other"],
      [null, null, "unknown", null, "other"],
    ]);
    expect(plan.gaps).toEqual([]);
    expect(plan.marketing).toBeNull();
    expect(plan.actions.map((a) => [a.kind, a.valueCents])).toEqual([
      ["reorder_by", null],
      ["list_by", null],
      ["ads_by", null],
      ["campaign_by", null],
      ["last_ship_by", 450_000],
    ]);
    expect(plan.missing).toEqual([
      "No point of sale or inventory system has sent stock counts, so whether the top movers are in stock isn't known: connect one to see it, not 0.",
      "No website catalog (Shopify, WooCommerce, BigCommerce, Wix or Squarespace) has synced, so whether the top movers are online isn't known.",
      "Ad spend and email campaigns weren't read, so the ads and campaign dates carry no value.",
    ]);
    // A store with only the website: the stock is the website's quantity? No: the website isn't the store's count.
    const webOnly = buildSeasonPlan({ ...input, catalog: read(input.catalog.events.filter((e) => e.source === "shopify")) });
    expect([webOnly.stockKnown, webOnly.listingKnown, webOnly.topMovers[2]!.live, webOnly.topMovers[1]!.live]).toEqual([false, true, false, false]);
  });

  it("counts only engagement rings for the engagement season", () => {
    const first = sale("2025-01-01", "OLD", 1, 1_000, "store");
    const events = [first, sale("2025-12-01", "ENG-1", 1, 400_000), sale("2025-12-02", "PEND-2", 1, 20_000), sale("2025-12-20", "ENG-1", 1, 400_000)];
    const catalog = [received("ENG-1", "engagement_ring", 400_000), received("PEND-2", "pendant", 20_000), counted("ENG-1", 0, "2026-11-19")];
    const plan = buildSeasonPlan({ organizationId: ORG, timeZone: TZ, now: "2026-11-20T15:00:00.000Z", calendar: SEASON_EVENTS, eventId: "engagement_season", sales: read(events), firstSale: first, catalog: read(catalog) });
    expect(plan.event).toMatchObject({ id: "engagement_season", peak: "2026-12-25", windowFrom: "2026-11-14", categories: ["engagement_ring"] });
    expect([plan.lastSeason!.revenueCents, plan.lastSeason!.orders, plan.lastSeason!.byCategory.map((c) => c.category)]).toEqual([800_000, 2, ["engagement_ring"]]);
    expect(plan.topMovers.map((m) => [m.sku, m.stock])).toEqual([["ENG-1", "out"]]);
    expect(plan.notes.at(-1)).toBe("Engagement season counts only engagement_ring lines, by the category the store's systems (or the piece's words) give.");
    // Black Friday isn't a delivery date: no last day to ship, and the campaign goes out when the window opens.
    const bf = buildSeasonPlan({ organizationId: ORG, timeZone: TZ, now: "2026-11-20T15:00:00.000Z", calendar: SEASON_EVENTS, eventId: "thanksgiving_weekend", sales: read(events), firstSale: first, catalog: read(catalog) });
    expect([bf.event!.lastShipBy, bf.actions.map((a) => a.kind), bf.actions.find((a) => a.kind === "campaign_by")!.dueDay]).toEqual([null, ["reorder_by", "list_by", "ads_by", "campaign_by"], "2026-11-26"]);
  });

  it("says the baseline is short when the history starts inside it", () => {
    const { input, sales } = fixture();
    const kept = sales.filter((s) => s.occurredAt >= "2025-12-05");
    const plan = buildSeasonPlan({ ...input, sales: read(kept), firstSale: kept[0]! });
    expect(plan.lastSeason!.baseline).toMatchObject({ fromDay: "2025-12-10", days: 39, complete: false, revenueCents: 20_000 });
    expect(plan.lastSeason!.lift).toBe(Math.round((440_000 / 28 / (20_000 / 39)) * 100) / 100);
    expect(plan.notes.some((x) => x.includes("starts on 2025-12-10, inside last season's 56-day baseline"))).toBe(true);
  });

  it("marks a truncated read partial", () => {
    const { input } = fixture();
    expect(buildSeasonPlan({ ...input, sales: { ...input.sales, truncated: true } }).status).toBe("partial");
  });

  it("reads the days the server needs", () => {
    const w = seasonWindows({ now: new Date(NOW), timeZone: TZ, calendar: SEASON_EVENTS });
    expect(w.sales.map((s) => [s.from, s.to])).toEqual([
      ["2025-12-28T05:00:00.000Z", "2027-01-25T15:00:00.001Z"],
      ["2025-11-23T05:00:00.000Z", "2026-02-15T05:00:00.000Z"],
    ]);
    expect(w.catalog.from).toBe("2025-11-23T05:00:00.000Z");
    expect(w.marketing.length).toBe(2);
    const once = seasonWindows({ now: new Date(NOW), timeZone: TZ, calendar: seasonCalendar(parseSeasonEvents("-valentines;-mothers_day;-graduation;-thanksgiving_weekend;-holidays;-engagement_season;show=2027-02-01")) });
    expect(once.sales.length).toBe(1);
  });
});

describe("the brief, the money list, ask and calibration", () => {
  it("shows the brief's section daily from the lead window to the peak", () => {
    const { input } = fixture();
    const plan = buildSeasonPlan(input);
    const b = briefSeasonPlan(plan, "2027-01-25")!;
    expect([b.eventId, b.daysToGo, b.planCents, b.gaps]).toEqual(["valentines", 20, 550_000, 3]);
    expect(b.text.split("\n")[0]).toBe(plan.text.split("\n")[0]);
    expect(b.text).toContain("- Overdue: Reorder the top movers that are out or short, about $3,500.00. {season_valentines_2027_reorder_by}");
    expect(b.text).not.toContain("last_ship_by");
    expect(briefSeasonPlan(plan, "2027-01-26")).not.toBeNull();
    expect(briefSeasonPlan(plan, "2027-01-24")).toBeNull();
    expect(briefSeasonPlan(plan, "2027-01-27")).toBeNull();
    expect(briefSeasonPlan(buildSeasonPlan({ ...input, settings: { leadDays: 19 } }), "2027-01-25")).toBeNull();
    // On the peak itself it is still shown: 0 days to go.
    const peak = buildSeasonPlan({ ...input, now: "2027-02-14T15:00:00.000Z" });
    expect([peak.event!.daysToGo, briefSeasonPlan(peak, "2027-02-14")?.daysToGo]).toEqual([0, 0]);
    expect(peak.text).toContain("Valentine's Day is today (2027-02-14).");
    const brief = buildDailyBrief({ organizationId: ORG, date: "2027-01-24", timeZone: TZ, generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], season: b });
    expect(brief.text).toContain("Season plan\nValentine's Day is in 20 days");
  });

  it("gives the money list its top gaps, keyed by peak and piece, valued at half the risk", () => {
    const { input } = fixture();
    const plan = buildSeasonPlan(input);
    const season = seasonForMoneyList(plan, 2)!;
    expect(season.gaps.map((g) => g.sku)).toEqual(["RING-1", "PEND-2"]);
    expect(seasonForMoneyList(buildSeasonPlan({ ...input, settings: { leadDays: 19 } }), 10)).toBeNull();
    expect(seasonForMoneyList(buildSeasonPlan({ ...input, catalog: read([]) }), 10)).toBeNull();
    const pace = buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-25", asOf: NOW, recent: read([]), lastYear: read([]), history: read([]), firstSale: null, orders: read([]), checkouts: read([]), stock: read([]), intent: read([]) });
    const base = { organizationId: ORG, timeZone: TZ, now: NOW, pace, sales: [], products: read([]), deals: read([]), signals: [], leads: null, limit: 100 };
    const list = buildMoneyList({ ...base, season: seasonForMoneyList(plan, 10) });
    const opps = list.items.flatMap((i) => i.opportunities).filter((o) => o.source === "season_prep");
    expect(opps.map((o) => [o.record.id, o.baseCents, o.rate, o.valueCents, o.urgency.level])).toEqual([
      ["RING-1", 250_000, 0.5, 125_000, "overdue"],
      ["PEND-2", 100_000, 0.5, 50_000, "overdue"],
      ["EAR-3", 61_364, 0.5, 30_682, "overdue"],
    ]);
    expect(opps[0]!.urgency.reason).toBe("reorder was due by 2027-01-04");
    expect(opps[2]!.urgency.reason).toBe("listing was due by 2027-01-11");
    expect(opps[0]!.why).toBe("Valentine's Day (2027-02-14): RING-1 title (RING-1) sold 6 units last Valentine's Day; 3 on hand is 14 days of cover at that pace, short of the 28 days window (8 needed (6 last season × 1.25 pace, rounded up)).");
    expect(opps[0]!.formula).toContain("× 50%");
    // Stable: worked out again, the same ids.
    expect(buildMoneyList({ ...base, season: seasonForMoneyList(buildSeasonPlan(input), 10) }).items.flatMap((i) => i.opportunities).filter((o) => o.source === "season_prep").map((o) => o.id)).toEqual(opps.map((o) => o.id));
    expect(list.sources.find((s) => s.source === "season_prep")).toMatchObject({ available: true, opportunities: 3, valueCents: 205_682 });
    expect(buildMoneyList({ ...base, season: null }).sources.find((s) => s.source === "season_prep")).toMatchObject({ available: true, opportunities: 0 });
    expect(buildMoneyList(base).sources.find((s) => s.source === "season_prep")).toMatchObject({ available: false });
    // Marked done, it is followed: a restock or a live listing of the piece.
    expect(MONEY_RESULT_RULES.season_prep).toEqual({ outcomes: ["stock_received", "listing_live"], match: "sku" });
    expect(MONEY_SOURCE_GROUPS.season_prep).toEqual(["store", "pos"]);
  });

  it("routes getting-ready questions to the plan and leaves the rest where they were", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const intent = (q: string) => {
      const r = routeQuestion(q, clock);
      return r.kind === "intent" ? r.intent : r.kind;
    };
    for (const q of ["Are we ready for Valentine's?", "What should we stock for Mother's Day?", "what should we stock for mothers day", "Are we ready for Black Friday?", "What's the season plan?", "When's the last day to ship for Christmas?", "Are we ready for engagement season?", "how many days until valentines", "What do we need for graduation?", "What's our next peak?"]) {
      expect(intent(q), q).toBe("season_plan");
    }
    for (const [q, want] of [
      ["What sold on Valentine's Day?", "sales"],
      ["What's low on stock?", "stock"],
      ["Who should we email?", "audiences"],
      ["Is Shopify syncing for the holidays prep?", "sync_health"],
      ["What leads came in for Valentine's?", "leads"],
      ["Is our advertising working?", "marketing_return"],
      ["What's not on the website?", "catalog_gaps"],
      ["What should we do today to make money?", "money_list"],
      ["How are online sales today?", "pace"],
      ["What did the money list bring in?", "money_results"],
    ] as const) {
      expect(intent(q), q).toBe(want);
    }
    expect(asksSeasonPlan("Christmas was busy")).toBe(false);
    expect(seasonEventOf("Are we ready for Mother's Day?")).toBe("mothers_day");
    expect(seasonEventOf("ready for black friday?")).toBe("thanksgiving_weekend");
    expect(seasonEventOf("ready for the trunk show?", seasonCalendar(parseSeasonEvents("trunk_show=03-01")))).toBe("trunk_show");
    expect(seasonEventOf("ready for valentines?", seasonCalendar(parseSeasonEvents("-valentines")))).toBeNull();
    expect(seasonEventOf("what is the season plan")).toBeNull();
  });

  it("answers from the plan, with cited figures", () => {
    const { input } = fixture();
    const plan = buildSeasonPlan(input);
    const route = routeQuestion("Are we ready for Valentine's?", { now: new Date(NOW), timeZone: TZ });
    const a = answerQuestion("Are we ready for Valentine's?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, seasonPlan: plan });
    expect([a.intent, a.status]).toEqual(["season_plan", "answered"]);
    expect(a.facts.map((f) => [f.label, f.value])).toEqual([
      ["last season's revenue (2026-01-18 to 2026-02-14)", 440_000],
      ["last season's orders (2026-01-18 to 2026-02-14)", 8],
      ["planned revenue", 550_000],
    ]);
    expect(a.text).toBe(plan.text);
    expect(answerQuestion("Are we ready for Valentine's?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW }).text).toBe("The season plan isn't set up on this instance.");
    const none = buildSeasonPlan({ ...input, sales: read([]), firstSale: null });
    expect(answerQuestion("Are we ready for Valentine's?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, seasonPlan: none }).status).toBe("no_data");
    const weekly = routeQuestion("Are we ready for Valentine's this week?", { now: new Date(NOW), timeZone: TZ });
    expect(answerQuestion("q", weekly, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, seasonPlan: plan }).notes[0]).toContain("doesn't narrow it");
    // No history: no facts, the plain words.
    const { sales } = fixture();
    const late = sales.find((s) => s.occurredAt.startsWith("2027-01-10"))!;
    const empty = buildSeasonPlan({ ...input, sales: read([late]), firstSale: late });
    expect(answerQuestion("q", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, seasonPlan: empty }).facts).toEqual([]);
  });

  it("measures how far ahead of each peak season orders come in", () => {
    const { sales } = fixture();
    // Valentine's 2026: 01-20 (25 days before), 01-25 (20), 01-30 (15), 02-01 (13), 02-05 (9), 02-10 (4), 02-12 (2), 02-13 (1).
    expect(seasonOrderLeads(sales, SEASON_EVENTS, TZ, "2026-01-01", "2026-03-01").sort((a, b) => a - b)).toEqual([1, 2, 4, 9, 13, 15, 20, 25]);
    // The holidays of 2025 and the engagement season: the baseline's December sales.
    expect(seasonOrderLeads(sales, SEASON_EVENTS, TZ, "2025-12-01", "2025-12-31").sort((a, b) => a - b)).toEqual([14, 15, 23, 24]);
    expect(seasonOrderLeads(sales, SEASON_EVENTS, TZ, "2026-03-01", "2026-04-01")).toEqual([]);
  });

  it("keeps everything it reads through retention", () => {
    for (const t of ["sale.completed", "product.updated", "inventory.counted", "inventory.received", "ads.campaign_reported", "campaign.sent", "marketing.campaign_metrics_reported"]) expect(DURABLE_REPORT_TYPES).toContain(t);
  });
});
