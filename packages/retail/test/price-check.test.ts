import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import { keptFor } from "@karatos/core";
import {
  asksPriceCheck,
  briefPriceCheck,
  buildPriceCheck,
  DURABLE_FIELDS,
  metalPriceMove,
  metalValue,
  METAL_PRICE_MOVE,
  priceCheckFacts,
  priceCheckForMoneyList,
  priceCheckSettings,
  priceCheckSummary,
  priceFixRecordId,
  priceFixRecordSides,
  pricePieceId,
  routeQuestion,
  soldMargins,
  targetPrice,
  type PriceCheck,
} from "../src/index.js";
import { NOW, ORG, TZ, read, store, stullerInvoice } from "./price-check-fixture.js";
import { stored } from "./product-fixture.js";

type Store = ReturnType<typeof store>;
const build = (now = NOW, settings = {}, edit: (s: Store) => Store = (s) => s): PriceCheck => {
  const s = edit(store());
  return buildPriceCheck({ organizationId: ORG, timeZone: TZ, now, catalog: read(s.catalog), suppliers: read(s.suppliers), sales: read(s.sales), metals: read(s.metals), settings });
};
const piece = (r: PriceCheck, sku: string) => r.pieces.find((p) => p.sku === sku)!;
const DAY_BEFORE = "2027-01-31T15:00:00.000Z";

describe("the price check, worked by hand", () => {
  const r = build();

  it("works out each piece's metal value, cost, margin and target price", () => {
    expect(r.status).toBe("ok");
    expect(r.pieces.map((p) => [p.sku, p.metalValueCents, p.costCents, p.costSource, p.priceCents, p.priceSystem, p.marginPercent, p.targetPriceCents])).toEqual([
      ["CHAIN-PT", 61_086, 80_000, "stuller", 110_000, "shopify", 27.3, 160_000],
      ["PEND-18", 42_941, 70_000, "product", 100_000, "inventory_pos", 30, 140_000],
      ["COIN-24", 107_351, null, null, 90_000, "inventory_pos", null, null],
      ["RING-14", 41_748, 40_000, "product", 90_000, "shopify", 55.6, 80_000],
      ["BR-G", null, 50_000, "product", 120_000, "inventory_pos", 58.3, 100_000],
      ["RING-OLD", null, 30_000, "product", 200_000, "inventory_pos", 85, 60_000],
      ["WATCH-1", null, 200_000, "product", 500_000, "shopify", 60, 400_000],
    ]);
    expect(piece(r, "RING-14").metalValueFormula).toBe("10 g × 14k gold (0.5833) ÷ 31.1035 g an ounce × $2,226.00 an ounce = $417.48");
    expect(piece(r, "CHAIN-PT").metalValueFormula).toBe("20 g × platinum (0.95) ÷ 31.1035 g an ounce × $1,000.00 an ounce = $610.86");
    expect(piece(r, "RING-14")).toMatchObject({ purity: 14 / 24, spotPerTroyOunceCents: 222_600, spotDay: "2027-02-01", karat: 14, weightGrams: 10, metal: "gold", category: "ring", onHand: 3 });
  });

  it("flags each piece with the price that clears it, and values it at the forecast units", () => {
    const flagged = r.pieces.filter((p) => p.flags.length).map((p) => [p.sku, p.flags.map((f) => [f.kind, f.clearsAtCents]), p.correctedPriceCents, p.units28, p.forecastUnits, p.valueCents]);
    expect(flagged).toEqual([
      ["CHAIN-PT", [["below_target_margin", 160_000]], 160_000, 1, 3.2, 160_000],
      ["PEND-18", [["below_target_margin", 140_000]], 140_000, 1, 2, 80_000],
      ["COIN-24", [["below_metal", 134_200]], 134_200, 1, 1, 44_200],
      ["RING-14", [["metal_rose", 94_300]], 94_300, 2, 3, 12_900],
    ]);
    expect(r.counts).toEqual({ pieces: 7, checked: 7, flagged: 4, belowMetal: 1, belowTargetMargin: 2, metalRose: 1, notKnown: { metal: 1, weight: 2, karat: 1, spot: 0, cost: 1, price_history: 6 }, madeKnown: { metal: 0, karat: 0, weight: 0, metalValue: 0 }, details: { read: 0, found: 0 } });
    expect(r.value.valueCents).toBe(297_100);
    expect(r.value.formula).toContain("$1,600.00 + $800.00 + $442.00 + $129.00 = $2,971.00");
    expect(piece(r, "RING-14").formula).toBe("2 sold in the last 28 days ÷ 28 × 90 days = 6.4 units, no more than the 3 on hand: 3 × ($943.00 − $900.00) = $129.00");
    expect(piece(r, "CHAIN-PT").formula).toBe("1 sold in the last 28 days ÷ 28 × 90 days = 3.2 units × ($1,600.00 − $1,100.00) = $1,600.00");
    expect(piece(r, "RING-14").priceHistory).toEqual({ known: true, lastChangedAt: "2026-12-01T15:00:00.000Z", previousPriceCents: 80_000, metalValueThenCents: 37_509, metalRisePercent: 11.3 });
    expect(piece(r, "RING-14").flags[0]!.why).toBe("Its metal value rose 11.3% ($375.09 to $417.48) since its price last changed on 2026-12-01; $943.00 passes the $42.39 rise on.");
    expect(piece(r, "COIN-24").flags[0]!.why).toContain("under its metal value of $1,073.51 × 1.25 ($1,342.00)");
    expect(piece(r, "PEND-18").flags[0]!.why).toBe("A 30% margin on its $700.00 cost, under the 50% target (PRICE_TARGET_MARGIN_PERCENT): $1,400.00 leaves 50%.");
    for (const p of r.pieces.filter((x) => !x.flags.length)) expect([p.correctedPriceCents, p.valueCents, p.formula]).toEqual([null, 0, "Not flagged: nothing to correct."]);
  });

  it("says not known for each piece's missing facts, never guessing a weight", () => {
    expect(r.pieces.map((p) => [p.sku, p.notKnown])).toEqual([
      ["CHAIN-PT", ["price_history"]],
      ["PEND-18", ["price_history"]],
      ["COIN-24", ["cost", "price_history"]],
      ["RING-14", []],
      ["BR-G", ["karat", "price_history"]],
      ["RING-OLD", ["weight", "price_history"]],
      ["WATCH-1", ["metal", "weight", "price_history"]],
    ]);
    expect(piece(r, "RING-OLD").weightGrams).toBeNull();
    expect(piece(r, "BR-G").purity).toBeNull();
    expect(r.text).toContain("Not known: 1 metal not known, 2 weight not known, 1 karat not known, 1 cost not known.");
    expect(r.text).toContain("COIN-24 title (COIN-24): price $900.00 (inventory_pos), metal value $1,073.51, cost not known, margin not known, at target not known; cost not known.");
  });

  it("lists pieces that sell well with room, and unsold pieces priced well above similar ones, never under cost", () => {
    expect(r.sellingWell.map((p) => [p.sku, p.units90, p.marginPercent, p.roomPoints])).toEqual([["WATCH-1", 4, 60, 10]]);
    expect(r.review).toHaveLength(1);
    expect(r.review[0]).toMatchObject({ sku: "RING-OLD", similar: "14k gold rings", similarSales: 4, similarMedianCents: 85_000, timesSimilar: 2.35, reviewPriceCents: 85_000, floorCents: 60_000, onHand: 1, lastSoldAt: null });
    expect(r.review[0]!.why).toBe("RING-OLD title at $2,000.00 is 2.35× the $850.00 median of 4 sales of 14k gold rings in the last 365 days, and has sold 0 in the last 90 days (not sold in the last 365 days, 1 on hand) since it was first for sale on 2026-06-01.");
    // A higher cost puts the floor at or over the price: no lower price.
    const dear = build(NOW, {}, (s) => ({ ...s, catalog: s.catalog.map((e) => (e.type === "inventory.received" && e.payload.sku === "RING-OLD" ? { ...e, payload: { ...e.payload, costCents: 100_000 } } : e)) }));
    expect(dear.review[0]).toMatchObject({ reviewPriceCents: null, floorCents: 200_000 });
    expect(dear.review[0]!.nextStep).toContain("no lower price is suggested");
    // The floor sits over the median: the review price is the floor.
    const mid = build(NOW, {}, (s) => ({ ...s, catalog: s.catalog.map((e) => (e.type === "inventory.received" && e.payload.sku === "RING-OLD" ? { ...e, payload: { ...e.payload, costCents: 50_000 } } : e)) }));
    expect(mid.review[0]).toMatchObject({ reviewPriceCents: 100_000, floorCents: 100_000 });
    // No cost: no price suggested at all.
    const blind = build(NOW, {}, (s) => ({ ...s, catalog: s.catalog.map((e) => (e.type === "inventory.received" && e.payload.sku === "RING-OLD" ? { ...e, payload: { ...e.payload, costCents: 0 } } : e)) }));
    expect(blind.review[0]).toMatchObject({ reviewPriceCents: null, floorCents: null });
    expect(blind.review[0]!.nextStep).toContain("its cost is not known, so no price is suggested");
  });

  it("names the spot prices and the move, as the metals rule reads one", () => {
    expect(r.spot.map((s) => [s.metal, s.spotPerTroyOunceCents, s.previousPerTroyOunceCents, s.movePercent, s.current])).toEqual([
      ["gold", 222_600, 205_000, 8.6, true],
      ["platinum", 100_000, 100_000, null, true],
    ]);
    expect(metalPriceMove(205_000, 222_600)).toBeCloseTo(0.0859, 3);
    expect(metalPriceMove(200_000, 209_999)).toBeNull();
    expect(metalPriceMove(200_000, 210_000)).toBe(0.05);
    expect(metalPriceMove(200_000, 190_000)).toBe(-0.05);
    expect(metalPriceMove(0, 1)).toBeNull();
    expect(metalPriceMove(1, 0)).toBeNull();
    expect(METAL_PRICE_MOVE).toBe(0.05);
  });

  it("gives ask its cited facts and the agents its text", () => {
    expect(priceCheckFacts(r).map((f) => [f.label, f.value, f.unit])).toEqual([
      ["pieces to reprice", 4, "count"],
      ["margin recovered on the forecast units at the corrected prices", 297_100, "cents"],
    ]);
    expect(priceCheckSummary(r)).toMatch(/^Price check as of 2027-02-01T15:00:00.000Z .*KaratOS changes no price\)\.\nPrice check: 4 pieces of 7 to reprice/);
    expect(r.text.split("\n")[0]).toBe("Price check: 4 pieces of 7 to reprice (1 under metal value × 1.25, 2 under the 50% target margin, 1 with metal up 5% or more since last priced), about $2,971.00 of margin over the next 90 days at the current pace. Not known: 1 metal not known, 2 weight not known, 1 karat not known, 1 cost not known.");
  });
});

describe("the price check's brief section and money list entries", () => {
  it("shows the move and the piece newly flagged since a day earlier", () => {
    const before = build(DAY_BEFORE);
    expect(before.pieces.filter((p) => p.flags.length).map((p) => p.sku).sort()).toEqual(["CHAIN-PT", "COIN-24", "PEND-18"]);
    expect(piece(before, "RING-14").priceHistory.metalRisePercent).toBe(2.5);
    const b = briefPriceCheck(build(), before)!;
    expect(b.moves).toEqual([{ metal: "gold", movePercent: 8.6, fromCents: 205_000, toCents: 222_600 }]);
    expect(b.newlyFlagged.map((n) => [n.sku, n.kinds, n.correctedPriceCents, n.valueCents])).toEqual([["RING-14", ["metal_rose"], 94_300, 12_900]]);
    expect(b.text).toBe(
      [
        "Gold rose 8.6% ($2,050.00 to $2,226.00 an ounce), the move the metals department raises (metals.price-move).",
        `Newly flagged: RING-14 title (RING-14) metal up since last priced: $900.00 to $943.00, about $129.00. {${pricePieceId("RING-14")}}`,
        "4 pieces to reprice in all, about $2,971.00. See GET /v1/prices for every piece and its formula. KaratOS changes no price.",
      ].join("\n"),
    );
  });

  it("has no section without a move or a new flag", () => {
    const later = "2027-02-02T16:00:00.000Z";
    expect(briefPriceCheck(build(later), build("2027-02-01T16:00:00.000Z"))).toBeNull();
    const empty = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read([]), suppliers: read([]), sales: read([]), metals: read([]) });
    expect(briefPriceCheck(empty, null)).toBeNull();
    // With nothing the day before, every flagged piece is new.
    expect(briefPriceCheck(build(later), null)!.newlyFlagged).toHaveLength(4);
  });

  it("gives the money list the flagged pieces worth something, with a record id that carries the price suggested", () => {
    const m = priceCheckForMoneyList(build())!;
    expect(m.fixes.map((f) => [f.sku, f.priceCents, f.correctedPriceCents, f.valueCents, f.priceSystem])).toEqual([
      ["CHAIN-PT", 110_000, 160_000, 160_000, "shopify"],
      ["PEND-18", 100_000, 140_000, 80_000, "inventory_pos"],
      ["COIN-24", 90_000, 134_200, 44_200, "inventory_pos"],
      ["RING-14", 90_000, 94_300, 12_900, "shopify"],
    ]);
    const id = priceFixRecordId("RING-14", 90_000, 94_300);
    expect(id).toBe("RING-14|90000|94300");
    expect(priceFixRecordSides(id)).toEqual({ sku: "RING-14", fromCents: 90_000, toCents: 94_300 });
    expect(priceFixRecordSides("A|B|0|100")).toEqual({ sku: "A|B", fromCents: 0, toCents: 100 });
    for (const bad of ["RING-14", "RING-14|90000", "|1|2", "X|-1|2", "X|1|0", "X|1.5|2", "X|1|two"]) expect(priceFixRecordSides(bad), bad).toBeNull();
    const none = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read([]), suppliers: read([]), sales: read([]), metals: read([]) });
    expect(priceCheckForMoneyList(none)).toBeNull();
    // Flagged but with no pace: not on the list.
    const still = build("2027-04-15T15:00:00.000Z");
    expect(still.counts.flagged).toBeGreaterThan(0);
    expect(priceCheckForMoneyList(still)).toBeNull();
  });
});

describe("the price check without some of its data", () => {
  it("with no metal prices, leaves every metal value unknown and still checks margins", () => {
    const r = build(NOW, {}, (s) => ({ ...s, metals: [] }));
    expect(r.metalsKnown).toBe(false);
    expect(r.spot).toEqual([]);
    expect(r.pieces.every((p) => p.metalValueCents === null)).toBe(true);
    expect(r.counts.notKnown.spot).toBe(6);
    expect(r.pieces.filter((p) => p.flags.length).map((p) => p.sku)).toEqual(["CHAIN-PT", "PEND-18"]);
    expect(r.text).toContain("6 spot price not known");
  });

  it("treats a spot price older than 7 days as not known", () => {
    const r = build("2027-02-12T15:00:00.000Z");
    expect(r.spot.find((s) => s.metal === "platinum")).toMatchObject({ current: false });
    expect(piece(r, "CHAIN-PT").notKnown).toContain("spot");
    expect(r.text).toContain("older than 7 days, so no metal value uses it");
  });

  it("with no piece, has no data and says so", () => {
    const r = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read([]), suppliers: read([]), sales: read([]), metals: read(store().metals) });
    expect(r.status).toBe("no_data");
    expect(r.text).toBe("Price check: no piece for sale with a price has come in, so nothing can be checked yet.");
    expect(priceCheckFacts(r)).toEqual([]);
  });

  it("says when a read hit its cap", () => {
    const s = store();
    const r = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read(s.catalog), suppliers: read(s.suppliers), sales: read(s.sales, true), metals: read(s.metals) });
    expect(r.status).toBe("partial");
    expect(r.notes.at(-1)).toMatch(/More events were found than were read/);
  });

  it("reads only the organization's own events and nothing after now", () => {
    const s = store();
    const other = (e: StoredEvent) => ({ ...e, id: `x${e.id}`, organizationId: "someone-else" });
    const late = stored("late1", "product.updated", "2027-02-02T15:00:00.000Z", { productId: "p:RING-14", status: "ACTIVE", variants: [{ sku: "RING-14", priceCents: 99_000 }] });
    const r = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read([...s.catalog, ...s.catalog.map(other), late]), suppliers: read(s.suppliers.map(other)), sales: read(s.sales), metals: read(s.metals) });
    expect(piece(r, "RING-14").priceCents).toBe(90_000);
    expect(piece(r, "CHAIN-PT")).toMatchObject({ costCents: null, notKnown: ["cost", "price_history"] });
  });
});

describe("where the cost comes from", () => {
  const withSuppliers = (lines: StoredEvent[]) => build(NOW, {}, (s) => ({ ...s, suppliers: [...s.suppliers, ...lines] }));
  const line = (id: string, payload: Record<string, unknown>) => stored(id, "supplier_invoice.line_imported", "2026-10-01T12:00:00.000Z", { lineId: id, supplier: "Example Supply", documentNumber: "D1", documentDate: "2026-10-01", diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD", amountCents: 0, ...payload }, "supplier_invoices");

  it("takes a supplier invoice line's cost for a piece without its own, and the product's own cost first", () => {
    const r = withSuppliers([line("l1", { documentType: "invoice", sku: "COIN-24", unitCostCents: 100_000, quantity: 1, amountCents: 100_000 }), line("l2", { documentType: "invoice", sku: "PEND-18", unitCostCents: 1_000, quantity: 1, amountCents: 1_000 })]);
    expect(piece(r, "COIN-24")).toMatchObject({ costCents: 100_000, costSource: "supplier_invoice", marginPercent: -11.1 });
    expect(piece(r, "COIN-24").citation.systems).toEqual(["inventory_pos", "supplier_invoices"]);
    expect(piece(r, "PEND-18")).toMatchObject({ costCents: 70_000, costSource: "product" });
  });

  it("reads a line's amount over its units, and leaves a memo line out", () => {
    const r = withSuppliers([line("l3", { documentType: "invoice", sku: "COIN-24", quantity: 4, amountCents: 300_000 })]);
    expect(piece(r, "COIN-24")).toMatchObject({ costCents: 75_000, costSource: "supplier_invoice" });
    const memo = withSuppliers([line("l4", { documentType: "memo", sku: "COIN-24", unitCostCents: 50_000 })]);
    expect(piece(memo, "COIN-24").costCents).toBeNull();
  });

  it("reads a Stuller line by its item number only from Stuller, and only with units shipped", () => {
    const s = stullerInvoice();
    const notStuller = { ...s, id: "ns1", payload: { ...s.payload, vendor: "Someone" } };
    const unshipped = { ...s, id: "ns2", payload: { ...s.payload, lines: [{ itemNumber: "COIN-24", shipQuantity: 0, lineTotalCents: 10_000 }] } };
    const r = build(NOW, {}, (x) => ({ ...x, suppliers: [notStuller, unshipped] }));
    expect(piece(r, "CHAIN-PT").costCents).toBeNull();
    expect(piece(r, "COIN-24").costCents).toBeNull();
  });
});

describe("the price check's settings and pieces", () => {
  it("takes PRICE_TARGET_MARGIN_PERCENT and checks its bounds", () => {
    const r = build(NOW, { targetMarginPercent: 30 });
    expect(r.settings.targetMarginPercent).toBe(30);
    expect(piece(r, "PEND-18").flags).toEqual([]);
    expect(piece(r, "CHAIN-PT")).toMatchObject({ targetPriceCents: 114_300, correctedPriceCents: 114_300 });
    expect(priceCheckSettings({})).toEqual({ targetMarginPercent: 50, useShippingWeight: false });
    expect(() => priceCheckSettings({ useShippingWeight: "on" as never })).toThrow(RangeError);
    for (const bad of [9, 81, 50.5, Number.NaN]) expect(() => priceCheckSettings({ targetMarginPercent: bad })).toThrow(RangeError);
    expect(priceCheckSettings({ targetMarginPercent: 10 }).targetMarginPercent).toBe(10);
    expect(priceCheckSettings({ targetMarginPercent: 80 }).targetMarginPercent).toBe(80);
    expect(() => build("not a time")).toThrow(RangeError);
    expect(() => buildPriceCheck({ organizationId: ORG, timeZone: "Nowhere/Else", now: NOW, catalog: read([]), suppliers: read([]), sales: read([]), metals: read([]) })).toThrow(RangeError);
  });

  it("rounds the target price up to the dollar and works out metal value only with every fact", () => {
    expect(targetPrice(70_000, 50)).toBe(140_000);
    expect(targetPrice(80_000, 30)).toBe(114_300);
    expect(targetPrice(10_001, 50)).toBe(20_100);
    expect(metalValue({ metal: "gold", karat: null, weightGrams: 10, spotPerTroyOunceCents: 200_000 })).toBeNull();
    expect(metalValue({ metal: null, karat: 14, weightGrams: 10, spotPerTroyOunceCents: 200_000 })).toBeNull();
    expect(metalValue({ metal: "silver", karat: null, weightGrams: 31.1034768, spotPerTroyOunceCents: 3_000 })).toMatchObject({ cents: 2_775, purity: 0.925 });
    expect(metalValue({ metal: "palladium", karat: null, weightGrams: null, spotPerTroyOunceCents: 3_000 })).toBeNull();
    expect(metalValue({ metal: "platinum", karat: null, weightGrams: 1, spotPerTroyOunceCents: null })).toBeNull();
  });

  it("leaves out a piece not for sale, and keeps a piece live on the website with no stock count", () => {
    const r = build();
    expect(r.pieces.some((p) => p.sku === "RING-S1")).toBe(false);
    const live = build(NOW, {}, (s) => ({ ...s, catalog: s.catalog.filter((e) => !(e.type === "inventory.counted" && e.payload.sku === "WATCH-1")) }));
    // Its stock is the receipt less the sales since (3 − 4, so 0), but it is live online, so it is still checked.
    expect(piece(live, "WATCH-1")).toMatchObject({ onHand: 0, forecastUnits: 0 });
  });

  it("reads the price history only on the current price's system, and a price set back is a change", () => {
    const back = build(NOW, {}, (s) => ({ ...s, catalog: [...s.catalog, stored("pb1", "product.updated", "2027-01-05T15:00:00.000Z", { productId: "p:RING-14", status: "ACTIVE", variants: [{ sku: "RING-14", priceCents: 95_000 }] }), stored("pb2", "product.updated", "2027-01-06T15:00:00.000Z", { productId: "p:RING-14", status: "ACTIVE", variants: [{ sku: "RING-14", priceCents: 90_000 }] })] }));
    expect(piece(back, "RING-14").priceHistory).toMatchObject({ known: true, lastChangedAt: "2027-01-06T15:00:00.000Z", previousPriceCents: 95_000, metalRisePercent: 8.6 });
    // The same price seen again isn't a change.
    const same = build(NOW, {}, (s) => ({ ...s, catalog: [...s.catalog, stored("pb3", "product.updated", "2027-01-20T15:00:00.000Z", { productId: "p:RING-14", status: "ACTIVE", variants: [{ sku: "RING-14", priceCents: 90_000 }] })] }));
    expect(piece(same, "RING-14").priceHistory.lastChangedAt).toBe("2026-12-01T15:00:00.000Z");
  });

  it("measures the store's own sold margins for calibration", () => {
    const s = store();
    const margins = soldMargins({ catalog: s.catalog, suppliers: s.suppliers, sales: s.sales, timeZone: TZ, from: "2026-08-01T00:00:00.000Z", to: NOW });
    // RING-14 50% and 55.6% twice, PEND-18 30%, CHAIN-PT 27.3%, WATCH-1 60% four times, RING-S1 58.3%; COIN-24 has no cost.
    expect(margins).toEqual([27.3, 30, 50, 55.6, 55.6, 58.3, 60, 60, 60, 60]);
    expect(soldMargins({ catalog: s.catalog, suppliers: s.suppliers, sales: s.sales, timeZone: TZ, from: "2027-01-01T00:00:00.000Z", to: "2027-01-16T00:00:00.000Z" })).toEqual([30, 55.6, 60]);
  });

  it("reads the same from what retention keeps", () => {
    const s = store();
    const before = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read(s.catalog), suppliers: read(s.suppliers), sales: read(s.sales), metals: read(s.metals) });
    const kept = (e: StoredEvent): StoredEvent => ({ ...e, payload: {}, payloadClearedAt: NOW, kept: keptFor(DURABLE_FIELDS, e.type, e.payload)! });
    const after = buildPriceCheck({ organizationId: ORG, timeZone: TZ, now: NOW, catalog: read(s.catalog.map(kept)), suppliers: read(s.suppliers.map(kept)), sales: read(s.sales.map(kept)), metals: read(s.metals.map(kept)) });
    expect(after.text).toBe(before.text);
    expect(after.pieces).toEqual(before.pieces);
    expect(after.review).toEqual(before.review);
  });
});

describe("asking for the price check", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };
  const intent = (q: string) => {
    const r = routeQuestion(q, clock);
    return r.kind === "intent" ? r.intent : r.kind;
  };

  it("routes price questions to it", () => {
    for (const q of ["Are any pieces underpriced?", "Do we need to reprice for gold?", "Which pieces are priced below cost?", "Which pieces are overpriced?", "Run a price check", "How are our margins?", "Should we raise prices?", "Are we keeping up with gold?", "Which pieces sell under melt?"]) expect(intent(q), q).toBe("price_check");
    expect(asksPriceCheck("Is anything below metal value?")).toBe(true);
  });

  it("keeps the metals department's questions and the others where they were", () => {
    expect(
      ["What's the gold price?", "Any metal findings?", "Is the metals sync working?", "Is the Metals-API connector syncing?", "How did the refiner settlement go?", "What gold pieces sold yesterday?", "Which gold pieces are low on stock?", "Any recommendations for metals?", "What's our margin on gold buying?", "Are we paying too much for scrap gold?", "What should we do today to make money?", "What sells with this pendant?", "Is the price check syncing?", "Any underpriced leads?"].map(intent),
    ).toEqual(["unsupported", "open_recommendations", "sync_health", "sync_health", "gold_buying", "sales", "stock", "open_recommendations", "gold_buying", "gold_buying", "money_list", "pairings", "sync_health", "leads"]);
  });
});
