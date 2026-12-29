import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import {
  agedRecordId,
  agedRecordSides,
  answerQuestion,
  buildDailyBrief,
  FEED_IDS,
  routeQuestion,
  asksOpenToBuy,
  briefOpenToBuy,
  buildOpenToBuy,
  firstOpenDayOfMonth,
  lastYearDay,
  otbAnswerText,
  otbFacts,
  otbForMoneyList,
  otbMonthOf,
  otbMonthsFor,
  otbSettings,
  otbSummary,
  otbWindows,
  purchaseOrderLeadDays,
  stockToSalesRatios,
  storeHours,
  type OpenToBuy,
} from "../src/index.js";
import { at, counted, ev, NOW, otbEvents, otbInput, partnersOut, received, restock, sale, season, TZ } from "./open-to-buy-fixture.js";
import { read } from "./product-fixture.js";

const cat = (r: OpenToBuy, c: string) => r.categories.find((x) => x.category === c)!;
const otbs = (r: OpenToBuy, c: string) => cat(r, c).months.map((m) => m.otbCents);

describe("open to buy, worked by hand", () => {
  const r = buildOpenToBuy(otbInput());

  it("plans January to March from last year's same months × the pace", () => {
    expect(r.status).toBe("ok");
    expect(r.today).toBe("2027-01-01");
    expect(r.months).toEqual(["2027-01", "2027-02", "2027-03"]);
    expect(r.pace.share).toBe(1.25);
    expect(r.pace.currentCents).toBe(250_000);
    expect(r.pace.lastYearCents).toBe(200_000);
    const ring = cat(r, "ring");
    expect(ring.costRatio).toMatchObject({ ratio: 0.4, from: "category", units: 17 });
    expect(cat(r, "earrings").costRatio).toMatchObject({ ratio: 0.5, from: "category", units: 18 });
    expect(cat(r, "pendant").costRatio).toMatchObject({ ratio: 0.44, from: "store" });
    expect(cat(r, "necklace").costRatio).toMatchObject({ ratio: 0.44, from: "store", units: 36 });
    expect(ring.months.map((m) => m.lastYearCents)).toEqual([100_000, 300_000, 100_000]);
    expect(ring.months.map((m) => m.plannedSalesRetailCents)).toEqual([125_000, 375_000, 125_000]);
    expect(ring.months.map((m) => m.plannedSalesCents)).toEqual([50_000, 150_000, 50_000]);
    expect(ring.months.map((m) => m.plannedEndCents)).toEqual([450_000, 150_000, 450_000]);
    expect(ring.months.map((m) => m.beginningCents)).toEqual([80_000, 450_000, 150_000]);
    expect(ring.months.map((m) => m.onOrderCents)).toEqual([40_000, 0, 0]);
    expect(cat(r, "pendant").months.map((m) => m.plannedSalesCents)).toEqual([0, 33_000, 16_500]);
    expect(cat(r, "earrings").months.map((m) => m.plannedEndCents)).toEqual([375_000, 187_500, 187_500]);
  });

  it("moves Mother's Day to this year's dates and leaves Valentine's Day, on a fixed date, alone", () => {
    const feb = cat(r, "ring").months[1]!;
    expect(feb.peaks.map((p) => [p.id, p.adjustmentCents])).toEqual([["valentines", 0]]);
    expect(cat(r, "ring").months[0]!.peaks.map((p) => [p.id, p.daysInMonth, p.adjustmentCents])).toEqual([["valentines", 14, 0]]);
    // April (only for March's end): $2,000 + $1,000 of Mother's Day moved, × 1.25 × 0.4 = $1,500, × 3 = $4,500.
    expect(cat(r, "ring").months[2]!.plannedEndCents).toBe(450_000);
    expect(cat(r, "earrings").months[2]!.plannedEndCents).toBe(187_500);
  });

  it("works out each category's open to buy, positive room and negative overbought", () => {
    expect(otbs(r, "ring")).toEqual([380_000, -150_000, 350_000]);
    expect(otbs(r, "earrings")).toEqual([362_500, -62_500, 62_500]);
    expect(otbs(r, "pendant")).toEqual([-8_800, -16_500, 16_500]);
    expect(otbs(r, "necklace")).toEqual([-100_000, 0, 0]);
    expect(cat(r, "ring").months.map((m) => m.status)).toEqual(["room", "overbought", "room"]);
    expect(cat(r, "necklace").months[1]!.status).toBe("even");
    expect(r.totals.map((t) => t.otbCents)).toEqual([633_700, -289_000, 399_000]);
    expect(r.totals.map((t) => t.onOrderCents)).toEqual([40_000, 60_000, 30_000]);
    expect(r.overbought).toEqual(
      expect.arrayContaining([
        { category: "ring", month: "2027-02", otbCents: -150_000 },
        { category: "earrings", month: "2027-02", otbCents: -62_500 },
        { category: "pendant", month: "2027-01", otbCents: -8_800 },
        { category: "pendant", month: "2027-02", otbCents: -16_500 },
        { category: "necklace", month: "2027-01", otbCents: -100_000 },
      ]),
    );
    expect(r.overbought).toHaveLength(5);
    expect(cat(r, "ring").months[0]!.formula).toBe(
      "planned sales ($1,000.00 last year 2026-01-01 to 2026-01-31) × 1.25 pace = $1,250.00 retail × 0.4 cost ratio = $500.00 + planned end (2027-02's $1,500.00 × 3) $4,500.00 − stock on hand now $800.00 − on order $400.00 = $3,800.00",
    );
  });

  it("values stock at known cost, else at retail × the cost ratio, labelled", () => {
    expect(cat(r, "pendant").stock).toEqual({ units: 7, knownCostCents: 55_000, knownCostUnits: 3, estimatedCents: 52_800, estimatedUnits: 4, unvaluedUnits: 0, costCents: 107_800, retailCents: 170_000 });
    expect(cat(r, "earrings").stock.knownCostCents).toBe(75_000);
    expect(r.stockKnown).toBe(true);
    expect(r.text).toContain("4 estimated at retail × 0.44");
  });

  it("adds up a location's bins and batches, each its own count", () => {
    const e = otbEvents();
    // P-1's 4 at Main, split by Cin7 Core into bin A (1), bin B (2) and bin B's batch L1 (1).
    const split = (bin: string | null, batch: string | null, onHand: number, id: string): StoredEvent => ({ ...counted("P-1", onHand), id, idempotencyKey: id, payload: { ...counted("P-1", onHand).payload, bin, batch } });
    e.catalog = [...e.catalog.filter((x) => !(x.type === "inventory.counted" && x.payload.sku === "P-1")), split("A", null, 1, "bin-a"), split("B", null, 2, "bin-b"), split("B", "L1", 1, "bin-b-l1")];
    const b = buildOpenToBuy(otbInput({}, e));
    expect(cat(b, "pendant").stock.units).toBe(7);
    expect(otbs(b, "pendant")).toEqual(otbs(r, "pendant"));
  });

  it("reads purchase orders: open ones by month, received and closed ones not, a stock system's own headers skipped", () => {
    expect(r.onOrderRead).toBe(true);
    expect(r.onOrderSystems).toEqual(["cin7", "karatos", "quickbooks"]);
    expect(r.headerOrders.map((h) => [h.id, h.month, h.totalCents])).toEqual([
      ["PO-1", "2027-02", 60_000],
      ["QB-7", "2027-03", 30_000],
    ]);
    expect(cat(r, "ring").onOrderUnits).toBe(1);
    expect(cat(r, "pendant").onOrderUnits).toBe(0);
  });

  it("gives weeks of supply, sell-through and aged stock as cash tied up", () => {
    expect(cat(r, "ring")).toMatchObject({ soldUnits90: 4, weeksOfSupply: 6.4, sellThrough90: 0.667 });
    expect(cat(r, "earrings")).toMatchObject({ soldUnits90: 3, weeksOfSupply: 12.9, sellThrough90: 0.5 });
    expect(cat(r, "pendant")).toMatchObject({ soldUnits90: 0, weeksOfSupply: null, sellThrough90: 0 });
    expect(cat(r, "pendant").aged).toEqual({ skus: 3, units: 7, costCents: 107_800 });
    expect(cat(r, "necklace").aged).toEqual({ skus: 1, units: 2, costCents: 100_000 });
    expect(cat(r, "ring").aged).toEqual({ skus: 0, units: 0, costCents: 0 });
    expect(r.agedCostCents).toBe(207_800);
  });

  it("suggests markdowns never under cost, and moving a piece when one would be", () => {
    const by = new Map(r.aged.map((a) => [a.sku, a]));
    expect(r.aged.map((a) => a.sku)).toEqual(["N-1", "P-1", "P-3", "P-2"]);
    expect(by.get("N-1")).toMatchObject({ action: "markdown", markdownPriceCents: 64_000, costCents: 100_000, lastSaleDay: "2026-05-20", daysSinceSale: 226 });
    expect(by.get("P-1")).toMatchObject({ action: "markdown", markdownPriceCents: 24_000, unitCostCents: 13_200, costFrom: "estimated" });
    expect(by.get("P-2")).toMatchObject({ action: "markdown", markdownPriceCents: 19_000, lastSaleDay: null, firstSeenDay: "2026-03-01" });
    expect(by.get("P-3")).toMatchObject({ action: "move", markdownPriceCents: null, costCents: 36_000 });
    for (const a of r.aged) if (a.markdownPriceCents !== null) expect(a.markdownPriceCents).toBeGreaterThanOrEqual(a.unitCostCents!);
    expect(by.get("P-3")!.nextStep).toContain("would put it under its $180.00 cost");
  });

  it("lists reorders by value, inside each category's budget or not", () => {
    expect(r.reorders.map((o) => [o.sku, o.reasons, o.units, o.costCents, o.retailCents, o.withinBudget])).toEqual([
      ["R-1", ["season"], 2, 80_000, 200_000, true],
      ["E-1", ["restock"], 2, 50_000, 100_000, true],
      ["P-4", ["season"], 3, 33_000, 75_000, false],
      ["E-2", ["pairing"], 1, 30_000, 60_000, true],
    ]);
    expect(r.reorderBudgetCents).toBe(160_000);
    expect(r.reorders[2]!.costFrom).toBe("estimated");
    expect(r.reorders[0]!.id).toMatch(/^otbr_/);
    expect(buildOpenToBuy(otbInput()).reorders[0]!.id).toBe(r.reorders[0]!.id);
    expect(r.reorders[0]!.formula).toBe("2 × $400.00 cost = $800.00; at retail 2 × $1,000.00 = $2,000.00");
    expect(r.reorders[2]!.nextStep).toContain("past its $0.00 open to buy");
  });

  it("gives the money list the reorders inside the budget and the largest aged category", () => {
    const m = otbForMoneyList(r)!;
    expect(m.month).toBe("2027-01");
    expect(m.reorders.map((o) => o.sku)).toEqual(["R-1", "E-1", "E-2"]);
    expect(m.aged).toMatchObject({ category: "pendant", skus: ["P-1", "P-3", "P-2"], units: 7, costCents: 107_800 });
    const id = agedRecordId(m.aged!.category, m.aged!.skus);
    expect(agedRecordSides(id)).toEqual({ category: "pendant", skus: ["P-1", "P-3", "P-2"] });
    expect(agedRecordSides("pendant")).toBeNull();
    expect(agedRecordSides("|P-1")).toBeNull();
  });

  it("is the same across a rebuild and cites its sales", () => {
    expect(buildOpenToBuy(otbInput())).toEqual(r);
    expect(r.citation.systems).toEqual(["inventory_pos"]);
    expect(r.missing).toEqual([]);
    // Three orders a year back: the pace is said to rest on few.
    expect(r.notes[0]).toBe("The pace (1.25) compares 3 orders with 3 orders a year back: with so few last year, it can swing far, so check the plan against what the store expects.");
  });
});

describe("open to buy when things aren't known", () => {
  it("says on order not read, never $0", () => {
    const e = otbEvents();
    const r = buildOpenToBuy(otbInput({ orders: read([]), catalog: read(e.catalog.map((x) => (x.type === "inventory.counted" ? { ...x, payload: { ...x.payload, onOrder: undefined } } : x))) }, e));
    expect(r.onOrderRead).toBe(false);
    expect(cat(r, "ring").months[0]!.onOrderCents).toBeNull();
    expect(cat(r, "ring").onOrderUnits).toBeNull();
    expect(cat(r, "ring").months[0]!.otbCents).toBe(420_000);
    expect(cat(r, "ring").months[0]!.formula).toContain("on order not read");
    expect(r.missing.join(" ")).toContain("On order not read");
    expect(r.totals[0]!.onOrderCents).toBeNull();
    // A connector that reads purchase orders, connected and synced, with nothing on order: a real $0.
    const synced = buildOpenToBuy(otbInput({ onOrderSynced: true, orders: read([]), catalog: read(e.catalog.map((x) => (x.type === "inventory.counted" ? { ...x, payload: { ...x.payload, onOrder: undefined } } : x))) }, e));
    expect(synced.onOrderRead).toBe(true);
    expect(cat(synced, "ring").months[0]!.onOrderCents).toBe(0);
    expect(cat(synced, "ring").onOrderUnits).toBe(0);
    expect(synced.missing.join(" ")).not.toContain("On order not read");
  });

  it("leaves stock figures null without any stock count", () => {
    const e = otbEvents();
    const r = buildOpenToBuy(otbInput({ catalog: read(e.catalog.filter((x) => x.type !== "inventory.counted").map((x) => ({ ...x, payload: { ...x.payload, quantity: undefined } }))) }, e));
    expect(r.stockKnown).toBe(false);
    expect(cat(r, "ring").months[0]!.beginningCents).toBeNull();
    expect(cat(r, "ring").months[0]!.otbCents).toBeNull();
    expect(cat(r, "ring").weeksOfSupply).toBeNull();
    expect(cat(r, "ring").sellThrough90).toBeNull();
    expect(r.agedCostCents).toBeNull();
    expect(r.missing.join(" ")).toContain("Stock isn't known");
  });

  it("makes no plan without last year's history", () => {
    const e = otbEvents();
    const recent = e.sales.filter((s) => s.occurredAt >= "2026-06-01");
    const r = buildOpenToBuy(otbInput({ sales: read(recent), firstSale: recent[0]! }, e));
    expect(r.status).toBe("no_history");
    expect(cat(r, "ring").months[0]!.plannedSalesCents).toBeNull();
    expect(cat(r, "ring").months[0]!.formula).toContain("doesn't reach 2026-01-01");
    expect(r.text).toContain("No history");
    // Aged stock reads only 180 days back, which the history does reach.
    expect(r.agedCostCents).toBe(206_600);
    expect(briefOpenToBuy(r, null, "2027-01-01")).toBeNull();
  });

  it("makes no plan without a pace", () => {
    const e = otbEvents();
    const sales = e.sales.filter((s) => !(s.occurredAt >= "2026-12-04" && s.occurredAt < "2027-01-01"));
    const r = buildOpenToBuy(otbInput({ sales: read(sales) }, e));
    expect(r.pace.share).toBeNull();
    expect(cat(r, "ring").months[0]!.lastYearCents).toBe(100_000);
    expect(cat(r, "ring").months[0]!.plannedSalesCents).toBeNull();
    expect(cat(r, "ring").months[0]!.formula).toContain("Not known:");
    expect(r.missing.join(" ")).toContain("No year-over-year pace");
  });

  it("is no_data with no sale at all", () => {
    const r = buildOpenToBuy(otbInput({ sales: read([]), firstSale: null, catalog: read([]), orders: read([]), suppliers: read([]) }));
    expect(r.status).toBe("no_data");
    expect(r.categories).toEqual([]);
    expect(otbForMoneyList(r)).toBeNull();
    expect(otbFacts(r)).toEqual([]);
    expect(r.text).toContain("no sale has synced");
    expect(r.missing).toEqual([]);
  });

  it("says partial when a read hit its cap", () => {
    const e = otbEvents();
    expect(buildOpenToBuy(otbInput({ sales: read(e.sales, true) }, e)).status).toBe("partial");
    expect(buildOpenToBuy(otbInput({ orders: read(e.orders, true) }, e)).status).toBe("partial");
  });

  it("uses keystone when no cost is known anywhere", () => {
    const e = otbEvents();
    const r = buildOpenToBuy(otbInput({ suppliers: read([]), catalog: read(e.catalog.map((x) => (x.type === "inventory.received" ? { ...x, payload: { ...x.payload, costCents: 0 } } : x))) }, e));
    expect(cat(r, "ring").costRatio).toMatchObject({ ratio: 0.5, from: "keystone" });
    expect(cat(r, "ring").months[0]!.plannedSalesCents).toBe(62_500);
  });

  it("counts a piece's on order at every place, bin and batch, its latest count at each", () => {
    const e = otbEvents();
    const extra = [
      { ...counted("R-1", 0, 2, "2026-12-30"), payload: { system: "cin7", sku: "R-1", onHand: 0, location: "Main", bin: "B2", batch: null, onOrder: 2 } },
      { ...counted("R-1", 0, 5, "2026-12-01"), payload: { system: "cin7", sku: "R-1", onHand: 0, location: "Main", bin: "B2", batch: null, onOrder: 5 } },
    ];
    const r = buildOpenToBuy(otbInput({ catalog: read([...e.catalog, ...extra]) }, e));
    expect(cat(r, "ring").onOrderUnits).toBe(3);
  });

  it("plans further when a question names a later month, and through the settings", () => {
    const r = buildOpenToBuy(otbInput({ throughMonth: "2027-05" }));
    expect(r.months).toEqual(["2027-01", "2027-02", "2027-03", "2027-04", "2027-05"]);
    expect(r.focusMonth).toBe("2027-05");
    expect(buildOpenToBuy(otbInput({ settings: { months: 1 } })).months).toEqual(["2027-01"]);
    const ssr = buildOpenToBuy(otbInput({ settings: { stockToSales: 2 } }));
    expect(cat(ssr, "ring").months[0]!.plannedEndCents).toBe(300_000);
    expect(() => buildOpenToBuy(otbInput({ throughMonth: "2027-13" }))).toThrow(RangeError);
    expect(() => buildOpenToBuy(otbInput({ now: "nope" }))).toThrow(RangeError);
    expect(() => buildOpenToBuy(otbInput({ timeZone: "Mars/Base" }))).toThrow(RangeError);
  });

  it("starts the first month from today when it's mid-month", () => {
    const r = buildOpenToBuy(otbInput({ now: "2027-01-20T15:00:00.000Z" }));
    const jan = cat(r, "ring").months[0]!;
    expect(jan).toMatchObject({ fromDay: "2027-01-20", partial: true, days: 12 });
    // Last year's 2026-01-20 to 01-31 had R-1's one sale.
    expect(jan.lastYearCents).toBe(100_000);
  });

  it("reads old events from what retention kept", () => {
    const e = otbEvents();
    const gone = (x: StoredEvent): StoredEvent => ({ ...x, payload: {}, payloadClearedAt: "2026-12-31T00:00:00.000Z" });
    const r = buildOpenToBuy(otbInput({ sales: read(e.sales.map(gone)) }, e));
    expect(r.categories.every((c) => c.months.every((m) => !m.lastYearCents))).toBe(true);
  });
});

describe("open to buy's settings and helpers", () => {
  it("checks its settings' bounds", () => {
    expect(otbSettings()).toEqual({ months: 3, stockToSales: 3 });
    expect(otbSettings({ months: 6, stockToSales: 0.5 })).toEqual({ months: 6, stockToSales: 0.5 });
    expect(otbSettings({ months: 1, stockToSales: 12 })).toEqual({ months: 1, stockToSales: 12 });
    expect(otbSettings({ stockToSales: 2.345 }).stockToSales).toBe(2.35);
    for (const months of [0, 7, 2.5]) expect(() => otbSettings({ months })).toThrow(RangeError);
    for (const stockToSales of [0.49, 12.01, Number.NaN]) expect(() => otbSettings({ stockToSales })).toThrow(RangeError);
  });

  it("knows last year's day and the months a question needs", () => {
    expect(lastYearDay("2028-02-29")).toBe("2027-02-28");
    expect(lastYearDay("2027-03-01")).toBe("2026-03-01");
    expect(otbMonthsFor("2027-01-01", 3)).toBe(3);
    expect(otbMonthsFor("2027-01-01", 3, "2027-02")).toBe(3);
    expect(otbMonthsFor("2027-01-01", 3, "2027-05")).toBe(5);
    expect(otbMonthsFor("2027-01-01", 3, "2027-12")).toBe(6);
    expect(otbMonthsFor("2026-12-01", 1, "2027-02")).toBe(3);
    const w = otbWindows(new Date(NOW));
    expect(w.sales.to).toBe("2027-01-01T15:00:00.001Z");
    expect(w.sales.from).toBe("2025-09-28T15:00:00.000Z");
    expect(w.catalog.from).toBe("2024-01-02T15:00:00.000Z");
    expect(w.orders).toEqual(w.sales);
  });

  it("finds the month a question names", () => {
    expect(otbMonthOf("How much should we buy for February?", "2026-12-29")).toBe("2027-02");
    expect(otbMonthOf("how much to buy in december", "2026-12-29")).toBe("2026-12");
    expect(otbMonthOf("open to buy for Sept", "2027-01-01")).toBe("2027-09");
    expect(otbMonthOf("open to buy for may", "2027-01-01")).toBe("2027-05");
    expect(otbMonthOf("may we see the open to buy", "2027-01-01")).toBeNull();
    expect(otbMonthOf("are we overstocked?", "2027-01-01")).toBeNull();
    expect(otbMonthOf("open to buy for mar", "2027-01-01")).toBeNull();
    expect(otbMonthOf("open to buy for march", "2027-01-01")).toBe("2027-03");
  });

  it("knows an open to buy question", () => {
    for (const q of ["How much should we buy for February?", "Are we overstocked?", "what's our OTB", "open-to-buy this month", "weeks of supply on rings", "any dead stock?", "what should we mark down", "cash tied up in inventory"])
      expect(asksOpenToBuy(q)).toBe(true);
    for (const q of ["how were sales last week", "who bought rings", "what's the season plan for valentines", "hotbox"]) expect(asksOpenToBuy(q)).toBe(false);
  });

  it("answers for the month asked about first", () => {
    const r = buildOpenToBuy(otbInput({ throughMonth: "2027-02" }));
    const text = otbAnswerText(r, "2027-02");
    expect(text.split("\n")[0]).toBe("February 2027: overbought by $2,890.00.");
    expect(text).toContain("- ring: February 2027: overbought by $1,500.00.");
    expect(otbAnswerText(r, null)).toBe(r.text);
    expect(otbAnswerText(r, "2028-02")).toContain("more than 6 months out");
    const facts = otbFacts(r, "2027-02");
    expect(facts.map((f) => [f.label, f.value])).toEqual([
      ["open to buy at cost, 2027-02", -289_000],
      ["planned sales at retail, 2027-02", 700_000],
      ["aged stock at cost", 207_800],
      ["category months overbought", 5],
    ]);
    expect(otbSummary(r)).toContain("KaratOS orders, prices and sends nothing");
    expect(r.text.split("\n")[0]).toBe(
      "Open to buy at cost: January 2027: $6,337.00 to buy; February 2027: overbought by $2,890.00; March 2027: $3,990.00 to buy. Overbought this month: pendant by $88.00, necklace by $1,000.00. $2,078.00 at cost is tied up in aged stock.",
    );
  });

  it("puts the plan in the brief on the first open day of the month, else only a new overbought category", () => {
    const r = buildOpenToBuy(otbInput());
    const monthly = briefOpenToBuy(r, null, "2027-01-01")!;
    expect(monthly.kind).toBe("monthly");
    expect(monthly.otbCents).toBe(633_700);
    expect(monthly.text).toContain("Reorder R-1 title (R-1): 2 units, $800.00 at cost.");
    // Closed on Fridays and Saturdays: the first open day is Sunday the 3rd.
    const hours = storeHours(TZ, "mon-thu 10:00-18:00; fri-sat closed; sun 12:00-17:00");
    expect(firstOpenDayOfMonth("2027-01-20", hours)).toBe("2027-01-03");
    expect(firstOpenDayOfMonth("2027-01-20", undefined)).toBe("2027-01-01");
    // The same plan the day before: nothing new is overbought, and it isn't the first open day.
    const later = buildOpenToBuy(otbInput({ now: "2027-01-05T15:00:00.000Z" }));
    expect(briefOpenToBuy(later, later, "2027-01-05")).toBeNull();
    const alert = briefOpenToBuy(later, { ...later, overbought: [] }, "2027-01-05")!;
    expect(alert.kind).toBe("alert");
    expect(alert.newlyOverbought.map((o) => o.category).sort()).toEqual(["necklace", "pendant"]);
    expect(alert.text).toContain("necklace is overbought for January 2027 by $1,000.00 at cost");
    expect(briefOpenToBuy(r, null, "2027-01-03")).toBeNull();
  });

  it("calibrates stock-to-sales from the best months' weekly stock over sales", () => {
    // One ring at $1,000 on hand all of 2026-03 and sales of $1,000 a week: 1,000 / (1,000 / 7 × 365 / 12) = 0.23.
    const catalog = [received("R-9", "ring", 100_000, 40_000, "2026-02-20"), counted("R-9", 1, 0, "2026-02-25")];
    const sales = ["2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23", "2026-03-30", "2026-04-10"].map((d) => sale(d, "R-9", 100_000));
    const out = stockToSalesRatios({ sales, catalog, timeZone: TZ, fromDay: "2026-03-01", toDay: "2026-04-30" });
    // March's weeks 1 to 4 (7 days each) and its last 3 days; April has less than March, so isn't the best.
    expect(out).toEqual([0.1, 0.23, 0.23, 0.23, 0.23]);
  });

  it("measures purchase order lead times", () => {
    const events = [
      ev("karatos", "purchase_order.created", at("2026-10-01"), { poId: "A", totalCents: 1 }),
      ev("karatos", "purchase_order.received", at("2026-10-31"), { poId: "A" }),
      // A's creation read again later (a resync): it was still created on 2026-10-01.
      ev("karatos", "purchase_order.created", at("2026-10-11"), { poId: "A", totalCents: 1 }),
      ev("karatos", "purchase_order.created", at("2026-11-01"), { poId: "B", totalCents: 1 }),
      ev("karatos", "purchase_order.created", at("2025-01-01"), { poId: "C", totalCents: 1 }),
      ev("karatos", "purchase_order.received", at("2025-02-01"), { poId: "C" }),
    ];
    expect(purchaseOrderLeadDays(events, "2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z")).toEqual([30]);
  });
});

describe("open to buy in ask", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };
  const intent = (q: string) => {
    const r = routeQuestion(q, clock);
    return r.kind === "intent" ? r.intent : r.kind;
  };

  it("routes buying-budget questions to open to buy and leaves the rest where they were", () => {
    for (const q of ["How much should we buy for February?", "Are we overstocked?", "What's our open to buy?", "what is our OTB for march", "Which categories are overbought?", "how many weeks of supply do we have", "What's our sell-through?", "How much cash is tied up in aged stock?", "how much should we order this month", "what should we mark down", "Is our open to buy on target?", "Are we on track with our buying budget?", "Are we overstocked against our goals?"]) {
      expect(intent(q), q).toBe("open_to_buy");
    }
    for (const [q, want] of [
      ["Are we ready for Valentine's?", "season_plan"],
      ["What should we stock for Mother's Day?", "season_plan"],
      ["Are we on track?", "store_goals"],
      ["Are we hitting our goals?", "store_goals"],
      ["How many quality leads this week?", "store_goals"],
      ["What's low on stock?", "stock"],
      ["Are any pieces underpriced?", "price_check"],
      ["Is Cin7 syncing?", "sync_health"],
      ["What sold in February?", "sales"],
      ["Which products should we push?", "product_performance"],
      ["What should we do today to make money?", "money_list"],
      ["What did the money list bring in?", "money_results"],
      ["What sells with this pendant?", "pairings"],
      ["What leads are overstocked with replies?", "leads"],
    ] as const) {
      expect(intent(q), q).toBe(want);
    }
    // "for February" names the month to plan, not last February to read.
    expect(routeQuestion("How much should we buy for February?", clock)).toEqual({ kind: "intent", intent: "open_to_buy" });
  });

  it("answers from the plan for the month asked about, with cited figures", () => {
    const q = "How much should we buy for February?";
    const plan = buildOpenToBuy(otbInput({ throughMonth: otbMonthOf(q, "2027-01-01")! }));
    const a = answerQuestion(q, routeQuestion(q, clock), { organizationId: "example-jewelers", timeZone: TZ, generatedAt: NOW, openToBuy: plan });
    expect([a.intent, a.status]).toEqual(["open_to_buy", "answered"]);
    expect(a.text.split("\n")[0]).toBe("February 2027: overbought by $2,890.00.");
    expect(a.facts[0]).toMatchObject({ label: "open to buy at cost, 2027-02", value: -289_000 });
    expect(a.openToBuy).toBe(plan);
    expect(answerQuestion(q, routeQuestion(q, clock), { organizationId: "example-jewelers", timeZone: TZ, generatedAt: NOW }).text).toBe("Open to buy isn't set up on this instance.");
    const none = buildOpenToBuy(otbInput({ sales: read([]), firstSale: null }));
    expect(answerQuestion(q, routeQuestion(q, clock), { organizationId: "example-jewelers", timeZone: TZ, generatedAt: NOW, openToBuy: none }).status).toBe("no_data");
    // A plan built without the month (the default months) still finds it from the question.
    const plain = buildOpenToBuy(otbInput());
    expect(answerQuestion(q, routeQuestion(q, clock), { organizationId: "example-jewelers", timeZone: TZ, generatedAt: NOW, openToBuy: plain }).text.split("\n")[0]).toBe("February 2027: overbought by $2,890.00.");
  });
});

describe("open to buy in the daily brief", () => {
  it("shows the month's section on its first open day, and says not connected when sales aren't", () => {
    const none = { events: [], truncated: false };
    const section = briefOpenToBuy(buildOpenToBuy(otbInput()), null, "2027-01-01")!;
    const base = { organizationId: "example-jewelers", date: "2027-01-01", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], openToBuy: section };
    const brief = buildDailyBrief(base);
    expect(brief.openToBuy).toBe(section);
    expect(brief.text).toContain(`\nOpen to buy for 2027-01\n${section.text}`);
    const feeds = (shown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "open_to_buy" ? shown : true, text: `${id}: not connected: Shopify, point of sale` }])) }) as never;
    expect(buildDailyBrief({ ...base, coverage: feeds(true) }).openToBuy).toBe(section);
    const off = buildDailyBrief({ ...base, coverage: feeds(false) });
    expect(off.openToBuy).toBeNull();
    expect(off.text).toContain("\nOpen to buy\nopen_to_buy: not connected: Shopify, point of sale");
    const alert = buildDailyBrief({ ...base, openToBuy: { ...section, kind: "alert" } });
    expect(alert.text).toContain("\nOpen to buy alert\n");
    const { openToBuy: _, ...without } = base;
    expect(buildDailyBrief(without).text).not.toContain("Open to buy");
  });
});

describe("open to buy at its edges", () => {
  it("leaves today's sales out of the last 90 days and the cost ratios", () => {
    const e = otbEvents();
    // 9:00 in New York, before now (10:00).
    e.sales.push({ ...sale("2027-01-01", "R-1", 100_000), occurredAt: "2027-01-01T14:00:00.000Z", receivedAt: "2027-01-01T14:00:00.000Z" });
    const b = buildOpenToBuy(otbInput({}, e));
    expect([cat(b, "ring").soldUnits90, cat(b, "ring").costRatio.units, cat(b, "ring").costRatio.ratio]).toEqual([4, 17, 0.4]);
  });

  it("puts a purchase order already past its date in this month", () => {
    const e = otbEvents();
    e.orders.push(ev("karatos", "purchase_order.created", at("2026-11-01"), { poId: "PO-9", vendorId: "vendor-1", expectedBy: "2026-12-28", totalCents: 20_000 }));
    const b = buildOpenToBuy(otbInput({}, e));
    expect(b.headerOrders.find((h) => h.id === "PO-9")).toMatchObject({ month: "2027-01", totalCents: 20_000 });
    expect(b.totals[0]!.onOrderCents).toBe(60_000);
    expect(b.totals[0]!.otbCents).toBe(613_700);
  });

  it("reads purchase orders alone as on order read", () => {
    const e = otbEvents();
    const b = buildOpenToBuy(otbInput({ catalog: read(e.catalog.map((x) => (x.type === "inventory.counted" ? { ...x, payload: { ...x.payload, onOrder: undefined } } : x))) }, e));
    expect(b.onOrderRead).toBe(true);
    expect(cat(b, "ring").months[0]!.onOrderCents).toBe(0);
    expect(cat(b, "ring").onOrderUnits).toBeNull();
    // With no on-order counts, Cin7 Core's own purchase C7-1 ($400, required by 2027-01-20) is read too.
    expect(b.totals.map((m) => m.onOrderCents)).toEqual([40_000, 60_000, 30_000]);
    expect(b.headerOrders.map((h) => h.id)).toEqual(["C7-1", "PO-1", "QB-7"]);
  });

  it("counts a negative on-order count as none", () => {
    const e = otbEvents();
    e.catalog = e.catalog.map((x) => (x.type === "inventory.counted" && x.payload.sku === "E-1" ? { ...x, payload: { ...x.payload, onOrder: -2 } } : x));
    const b = buildOpenToBuy(otbInput({}, e));
    expect([cat(b, "earrings").onOrderUnits, cat(b, "earrings").months[0]!.onOrderCents]).toEqual([0, 0]);
    expect(cat(b, "earrings").months[0]!.otbCents).toBe(362_500);
  });

  it("ages a piece only once it has sat OTB_AGED_DAYS: a sale since, or coming in since, keeps it out", () => {
    const e = otbEvents();
    // B-1 last sold 2026-08-01 (153 days back) and B-2 in on 2026-12-01, never sold: neither is aged.
    e.catalog.push(received("B-1", "bracelet", 40_000, 20_000), received("B-2", "bracelet", 30_000, 15_000, "2026-12-01"), counted("B-1", 1), counted("B-2", 1));
    e.sales.push(sale("2026-08-01", "B-1", 40_000));
    const b = buildOpenToBuy(otbInput({}, e));
    expect(b.aged.map((a) => a.sku)).toEqual(["N-1", "P-1", "P-3", "P-2"]);
    expect(cat(b, "bracelet").aged).toEqual({ skus: 0, units: 0, costCents: 0 });
    // B-1's sale moves the store's cost ratio to $12,000 / $27,200 = 0.441: P-1's four at $132.30 are $529.20.
    expect(b.agedCostCents).toBe(207_920);
  });

  it("takes what is on order off a restock and leaves a season mover whose stock isn't known", () => {
    const callout = { ...restock()[0]!, piece: "R-1", title: "R-1 title", skus: ["R-1"], units28: 3, onHand: 2 };
    const plan = { ...season(), topMovers: [{ sku: "E-2", title: "E-2 title", category: "earrings", units: 4, neededUnits: 5, onHand: null, stock: "unknown" }] } as typeof season extends () => infer T ? T : never;
    const b = buildOpenToBuy(otbInput({ restock: [callout], season: plan, partnersOut: [] }));
    // R-1: ceil(3 ÷ 28 × 30) = 4 − 2 on hand − 1 on order = 1.
    expect(b.reorders.map((o) => [o.sku, o.reasons, o.units])).toEqual([["R-1", ["restock"], 1]]);
  });

  it("reads the season plan only for a peak inside the plan, and pairings only piece by piece", () => {
    const far = { ...season(), event: { ...season().event, id: "mothers_day", name: "Mother's Day", peak: "2027-05-09" } } as ReturnType<typeof season>;
    const byCategory = partnersOut().map((p) => ({ ...p, level: "category" })) as ReturnType<typeof partnersOut>;
    const b = buildOpenToBuy(otbInput({ season: far, partnersOut: byCategory }));
    expect(b.reorders.map((o) => [o.sku, o.reasons])).toEqual([["E-1", ["restock"]]]);
  });

  it("spends each category's budget once: a reorder that would take it past is outside", () => {
    // E-1: ceil(15 ÷ 28 × 30) = 17 − 3 on hand = 14 × $250 = $3,500 inside earrings' $3,625; E-2's $300 then would not be.
    const big = [{ ...restock()[0]!, units28: 15 }];
    const b = buildOpenToBuy(otbInput({ restock: big }));
    expect(b.reorders.filter((o) => o.category === "earrings").map((o) => [o.sku, o.costCents, o.withinBudget])).toEqual([
      ["E-1", 350_000, true],
      ["E-2", 30_000, false],
    ]);
    expect(b.reorderBudgetCents).toBe(430_000);
  });

  it("gives the month's plan only on the first day the store is open", () => {
    const r = buildOpenToBuy(otbInput());
    // Closed on Fridays and Saturdays: Friday the 1st isn't the first open day, and nothing new is overbought.
    const hours = storeHours(TZ, "mon-thu 10:00-18:00; fri-sat closed; sun 12:00-17:00");
    expect(briefOpenToBuy(r, r, "2027-01-01", hours)).toBeNull();
    expect(briefOpenToBuy(r, r, "2027-01-01")!.kind).toBe("monthly");
  });

  it("takes a piece's own cost over a supplier's invoice line", () => {
    const e = otbEvents();
    e.suppliers.push(ev("csv_import", "supplier_invoice.line_imported", at("2025-09-30"), { lineId: "INV-2:1", supplier: "Example Findings", documentType: "invoice", documentNumber: "INV-2", documentDate: "2025-09-30", sku: "R-1", quantity: 1, unitCostCents: 35_000, amountCents: 35_000, diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD" }));
    const b = buildOpenToBuy(otbInput({}, e));
    expect(b.reorders.find((o) => o.sku === "R-1")).toMatchObject({ unitCostCents: 40_000, costFrom: "product" });
    expect(cat(b, "ring").stock.knownCostCents).toBe(80_000);
  });
});
