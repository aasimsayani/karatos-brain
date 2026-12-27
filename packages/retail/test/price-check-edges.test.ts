import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@karatos/core";
import { asksPriceCheck, briefPriceCheck, buildPriceCheck, priceCheckFacts, priceCheckForMoneyList, priceCheckWindows, PRICE_MAX_EVENTS, PRICE_MONEY_ENTRIES, PRICE_OTHERS_SHOWN, PRICE_PIECES_SHOWN, soldMargins, type PriceCheck } from "../src/index.js";
import { NOW, ORG, TZ, read } from "./price-check-fixture.js";
import { stored } from "./product-fixture.js";

/**
 * The price check at its edges: the windows to the millisecond, readings at the very moment of the report, payloads a
 * connector should never send but a bad import might, and the caps on what is shown. Every SKU and amount is made up.
 */

const DAY = 86_400_000;
const NOW_MS = Date.parse(NOW);
const iso = (ms: number) => new Date(ms).toISOString();
let n = 0;
const ev = (source: string, type: string, at: string, payload: Record<string, unknown>): StoredEvent => stored(`edge${++n}`, type, at, payload, source);
const gold = (at: string, dollars: number) => ev("metals_api", "metal.price_updated", at, { metal: "gold", spotPerTroyOunceCents: dollars * 100, quote: "daily", priceDate: at.slice(0, 10) });
const receipt = (sku: string, payload: Record<string, unknown>, at = "2026-09-01T15:00:00.000Z") => ev("inventory_pos", "inventory.received", at, { sku, title: `${sku} title`, quantity: 3, category: "ring", ...payload });
const count = (sku: string, onHand: number) => ev("inventory_pos", "inventory.counted", "2027-01-31T15:00:00.000Z", { sku, onHand });
const listing = (sku: string, cents: number, at: string, extra: Record<string, unknown> = {}, source = "shopify") =>
  ev(source, "product.updated", at, { productId: `p:${sku}`, title: `${sku} title`, status: "ACTIVE", ...extra, variants: [{ variantId: `v:${sku}`, sku, priceCents: cents, inventoryQuantity: 1 }] });
const sold = (at: string, sku: string, cents: number, units = 1) =>
  ev("inventory_pos", "sale.completed", at, { saleId: `pos:order:edge${++n}`, channel: "store", totalCents: cents * units, lines: [{ sku, quantity: units, unitPriceCents: cents, discountCents: 0 }], payments: [{ method: "card", amountCents: cents * units }] });

const check = (e: { catalog?: StoredEvent[]; sales?: StoredEvent[]; suppliers?: StoredEvent[]; metals?: StoredEvent[] }, now = NOW): PriceCheck =>
  buildPriceCheck({ organizationId: ORG, timeZone: TZ, now, catalog: read(e.catalog ?? []), sales: read(e.sales ?? []), suppliers: read(e.suppliers ?? []), metals: read(e.metals ?? []) });
const piece = (r: PriceCheck, sku: string) => r.pieces.find((p) => p.sku === sku);

describe("the windows", () => {
  it("read a year and a day of the catalog and sales and a year and a week of metal prices, to the millisecond after now", () => {
    expect(priceCheckWindows(new Date(NOW))).toEqual({
      catalog: { from: iso(NOW_MS - 366 * DAY), to: iso(NOW_MS + 1) },
      sales: { from: iso(NOW_MS - 366 * DAY), to: iso(NOW_MS + 1) },
      metals: { from: iso(NOW_MS - 373 * DAY), to: iso(NOW_MS + 1) },
    });
  });

  it("counts a reading and a sale at the very moment of the report, and a spot exactly a week old as current", () => {
    const r = check({ catalog: [receipt("R1", { metal: "gold", karat: 24, weightGrams: 31.1034768, costCents: 100_000, retailPriceCents: 300_000 })], sales: [sold(NOW, "R1", 300_000)], metals: [gold(iso(NOW_MS - 7 * DAY), 2_000)] });
    expect(piece(r, "R1")).toMatchObject({ units28: 1, metalValueCents: 200_000, spotPerTroyOunceCents: 200_000 });
    expect(r.spot[0]!.current).toBe(true);
    const later = check({ catalog: [receipt("R1", { metal: "gold", karat: 24, weightGrams: 31.1034768, costCents: 100_000, retailPriceCents: 300_000 })], metals: [gold(iso(NOW_MS - 7 * DAY - 1), 2_000)] });
    expect([piece(later, "R1")!.metalValueCents, later.spot[0]!.current]).toEqual([null, false]);
    // A quote at the very moment is today's spot, over an older one.
    const now = check({ catalog: [receipt("R1", { metal: "gold", karat: 24, weightGrams: 31.1034768, retailPriceCents: 300_000 })], metals: [gold(iso(NOW_MS - DAY), 2_000), gold(NOW, 2_100)] });
    expect(piece(now, "R1")!.metalValueCents).toBe(210_000);
    // Anything after now is not read.
    const future = check({ catalog: [receipt("R1", { retailPriceCents: 300_000 }), receipt("R1", { retailPriceCents: 999_900 }, iso(NOW_MS + 1))] });
    expect(piece(future, "R1")!.priceCents).toBe(300_000);
  });
});

describe("payloads a bad import might send", () => {
  it("skips readings with no metal it knows, no price or no time", () => {
    const r = check({
      metals: [gold("2027-01-30T15:00:00.000Z", 2_000), ev("metals_api", "metal.price_updated", "2027-01-31T15:00:00.000Z", { metal: "copper", spotPerTroyOunceCents: 400 }), ev("metals_api", "metal.price_updated", "2027-01-31T15:00:00.000Z", { metal: "gold" }), ev("metals_api", "metal.price_updated", "not a time", { metal: "gold", spotPerTroyOunceCents: 300_000 })],
    });
    expect(r.spot.map((s) => [s.metal, s.spotPerTroyOunceCents, s.previousPerTroyOunceCents])).toEqual([["gold", 200_000, null]]);
  });

  it("skips receipts and listings with no SKU, no time or a variant that isn't one, and reads only what each fact can be", () => {
    const r = check({
      catalog: [
        ev("inventory_pos", "inventory.received", "not a time", { sku: "BAD", retailPriceCents: 100 }),
        ev("inventory_pos", "inventory.received", "2026-09-01T15:00:00.000Z", { sku: 7, retailPriceCents: 100 }),
        ev("inventory_pos", "inventory.received", "2026-09-01T15:00:00.000Z", { sku: " ", retailPriceCents: 100 }),
        ev("shopify", "product.updated", "2026-09-01T15:00:00.000Z", { productId: "p:x", title: "x", status: "ACTIVE", variants: [null, 5, ["a"], { sku: 9, priceCents: 100 }, { sku: "OK", priceCents: 50_000 }] }),
        // Copper isn't a metal the purity tables know; a 25k karat isn't a karat; half a gram is a weight.
        receipt("METAL", { metal: "copper", karat: 25, weightGrams: 0.5, retailPriceCents: 10_000 }),
        receipt("TINY", { metal: "gold", karat: 24, weightGrams: 0.5, costCents: 1, retailPriceCents: 10_000 }),
      ],
      metals: [gold("2027-01-31T15:00:00.000Z", 2_000)],
    });
    expect(r.pieces.map((p) => p.sku).sort()).toEqual(["METAL", "OK", "TINY"]);
    expect(piece(r, "METAL")).toMatchObject({ metal: null, karat: null, weightGrams: 0.5, metalValueCents: null });
    expect(piece(r, "METAL")!.notKnown).toContain("metal");
    expect(piece(r, "TINY")).toMatchObject({ karat: 24, costCents: 1, metalValueCents: 3_215 });
  });

  it("reads a supplier line's amount over its units only when both are there, and the later line on the same day", () => {
    const line = (id: string, payload: Record<string, unknown>) => ev("supplier_invoices", "supplier_invoice.line_imported", "2026-10-01T12:00:00.000Z", { lineId: id, supplier: "example-supply", documentType: "invoice", documentNumber: "D1", documentDate: "2026-10-01", diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD", ...payload });
    const r = check({
      catalog: [listing("NOQ", 50_000, "2026-09-01T15:00:00.000Z"), listing("SAME", 50_000, "2026-09-01T15:00:00.000Z")],
      suppliers: [line("a", { sku: "NOQ", amountCents: 20_000 }), line("b", { sku: "SAME", quantity: 1, unitCostCents: 10_000, amountCents: 10_000 }), line("c", { sku: "SAME", quantity: 1, unitCostCents: 12_000, amountCents: 12_000 })],
    });
    expect([piece(r, "NOQ")!.costCents, piece(r, "SAME")!.costCents]).toEqual([null, 12_000]);
  });

  it("skips a Stuller line that isn't one, and a vendor that isn't Stuller", () => {
    const invoice = (vendor: string, lines: unknown[]) => ev("stuller", "vendor_invoice.received", "2026-08-20T12:00:00.000Z", { vendor, invoiceNumber: "I-1", lines });
    const r = check({
      catalog: [listing("ST-1", 50_000, "2026-09-01T15:00:00.000Z"), listing("ST-2", 50_000, "2026-09-01T15:00:00.000Z")],
      suppliers: [invoice("Stuller", [null, "x", { itemNumber: "ST-1", shipQuantity: 2, lineTotalCents: 30_000 }]), invoice("Other Supply", [{ itemNumber: "ST-2", shipQuantity: 1, lineTotalCents: 10_000 }])],
    });
    expect([piece(r, "ST-1")!.costCents, piece(r, "ST-1")!.costSource, piece(r, "ST-2")!.costCents]).toEqual([15_000, "stuller", null]);
  });
});

describe("what is for sale, and at what price", () => {
  it("reads a listing as live only on a website, active, visible and published", () => {
    const at = "2026-09-01T15:00:00.000Z";
    const r = check({
      catalog: [
        // Shopify says what is published to its online store, so a listing that says it isn't is not live.
        listing("LIVE", 50_000, at, { published: true }),
        listing("ARCHIVED", 50_000, at, { status: "ARCHIVED" }),
        listing("HIDDEN", 50_000, at, { visible: false }),
        listing("UNPUBLISHED", 50_000, at, { published: false }),
        listing("POS", 50_000, at, {}, "square"),
        ...["LIVE", "ARCHIVED", "HIDDEN", "UNPUBLISHED", "POS"].map((s) => count(s, 0)),
      ],
    });
    // None in the store: only the live website listing is for sale.
    expect(r.pieces.map((p) => p.sku)).toEqual(["LIVE"]);
  });

  it("takes the latest of the prices not live on a website, whichever system it is on, and skips a piece with no price", () => {
    const r = check({
      catalog: [
        receipt("POS-LATER", { retailPriceCents: 45_000 }, "2026-10-01T15:00:00.000Z"),
        listing("POS-LATER", 48_000, "2026-09-01T15:00:00.000Z", {}, "square"),
        receipt("SQ-LATER", { retailPriceCents: 45_000 }, "2026-09-01T15:00:00.000Z"),
        listing("SQ-LATER", 48_000, "2026-10-01T15:00:00.000Z", {}, "square"),
        listing("WEB", 60_000, "2026-09-01T15:00:00.000Z"),
        listing("WEB", 61_000, "2026-10-01T15:00:00.000Z", {}, "woocommerce"),
        receipt("NO-PRICE", { costCents: 10_000 }),
      ],
    });
    expect(["POS-LATER", "SQ-LATER", "WEB"].map((k) => [piece(r, k)!.priceCents, piece(r, k)!.priceSystem])).toEqual([[45_000, "inventory_pos"], [48_000, "square"], [61_000, "woocommerce"]]);
    expect(piece(r, "NO-PRICE")).toBeUndefined();
  });

  it("cites the price, the cost, the spot, the last two catalog events and the last three sales", () => {
    const receipts = ["2026-09-01", "2026-09-10", "2026-09-20"].map((d) => receipt("CITE", { metal: "gold", karat: 24, weightGrams: 1, costCents: 20_000, retailPriceCents: 50_000 }, `${d}T15:00:00.000Z`));
    const sales = ["2026-12-01", "2026-12-10", "2026-12-20", "2027-01-05"].map((d) => sold(`${d}T15:00:00.000Z`, "CITE", 50_000));
    const spot = gold("2027-01-31T15:00:00.000Z", 2_000);
    const r = check({ catalog: [...receipts, count("CITE", 2)], sales, metals: [spot] });
    expect(piece(r, "CITE")!.citation).toEqual({ eventIds: [receipts[2]!.id, spot.id, receipts[1]!.id, ...sales.slice(-3).map((e) => e.id)], systems: ["inventory_pos"] });
  });

  it("takes the live website price over a newer point of sale price, and cites the sale it read", () => {
    const r = check({ catalog: [listing("BOTH", 50_000, "2026-09-01T15:00:00.000Z"), receipt("BOTH", { retailPriceCents: 45_000, costCents: 20_000 }, "2026-10-01T15:00:00.000Z")], sales: [sold("2027-01-20T15:00:00.000Z", "BOTH", 50_000)] });
    expect([piece(r, "BOTH")!.priceCents, piece(r, "BOTH")!.priceSystem]).toEqual([50_000, "shopify"]);
    const sale = r.pieces[0]!.citation.eventIds;
    expect(sale.some((id) => id.startsWith("edge") && Number(id.slice(4)) === n)).toBe(true);
  });
});

describe("the lists' thresholds and caps", () => {
  const at = "2026-09-01T15:00:00.000Z";

  it("lists a piece that sold exactly 3 in 90 days with room, and reviews against exactly 3 similar sales", () => {
    const r = check({
      catalog: [receipt("THREE", { costCents: 20_000, retailPriceCents: 50_000 }), count("THREE", 2), receipt("TWO", { costCents: 20_000, retailPriceCents: 50_000 }), count("TWO", 2), receipt("HIGH", { costCents: 20_000, retailPriceCents: 200_000 }, "2026-06-01T15:00:00.000Z"), count("HIGH", 1)],
      sales: [...["2026-12-01", "2026-12-15", "2027-01-05"].map((d) => sold(`${d}T15:00:00.000Z`, "THREE", 50_000)), ...["2026-12-02", "2026-12-16"].map((d) => sold(`${d}T15:00:00.000Z`, "TWO", 50_000))],
    });
    expect(r.sellingWell.map((p) => p.sku)).toEqual(["THREE"]);
    // THREE and TWO sold 5 rings between them at $500: HIGH, at $2,000, is 4× them.
    expect(r.review.map((p) => [p.sku, p.similarSales])).toEqual([["HIGH", 5]]);
    const few = check({ catalog: [receipt("TWO", { costCents: 20_000, retailPriceCents: 50_000 }), count("TWO", 2), receipt("HIGH", { costCents: 20_000, retailPriceCents: 200_000 }, "2026-06-01T15:00:00.000Z"), count("HIGH", 1), receipt("ONE", { costCents: 20_000, retailPriceCents: 50_000 }), count("ONE", 1)], sales: [...["2026-12-02", "2026-12-16"].map((d) => sold(`${d}T15:00:00.000Z`, "TWO", 50_000)), sold("2027-01-02T15:00:00.000Z", "ONE", 50_000)] });
    expect(few.review.map((p) => [p.sku, p.similarSales])).toEqual([["HIGH", 3]]);
    const short = check({ catalog: [receipt("TWO", { costCents: 20_000, retailPriceCents: 50_000 }), count("TWO", 2), receipt("HIGH", { costCents: 20_000, retailPriceCents: 200_000 }, "2026-06-01T15:00:00.000Z"), count("HIGH", 1)], sales: ["2026-12-02", "2026-12-16"].map((d) => sold(`${d}T15:00:00.000Z`, "TWO", 50_000)) });
    expect(short.review).toEqual([]);
  });

  it("shows at most PRICE_PIECES_SHOWN pieces and PRICE_OTHERS_SHOWN of each list, counting them all, and cites at most 10 events", () => {
    const skus = Array.from({ length: PRICE_PIECES_SHOWN + 1 }, (_, i) => `P${String(i).padStart(3, "0")}`);
    const r = check({
      catalog: skus.flatMap((s) => [receipt(s, { costCents: 40_000, retailPriceCents: 50_000 }, at), count(s, 5)]),
      sales: skus.flatMap((s) => [sold("2027-01-20T15:00:00.000Z", s, 50_000)]),
    });
    expect([r.counts.pieces, r.counts.flagged, r.pieces.length]).toEqual([PRICE_PIECES_SHOWN + 1, PRICE_PIECES_SHOWN + 1, PRICE_PIECES_SHOWN]);
    expect(r.citation.eventIds).toHaveLength(10);
    expect(priceCheckForMoneyList(r)!.fixes).toHaveLength(PRICE_MONEY_ENTRIES);
    const well = Array.from({ length: PRICE_OTHERS_SHOWN + 1 }, (_, i) => `W${String(i).padStart(2, "0")}`);
    const w = check({
      catalog: well.flatMap((s) => [receipt(s, { costCents: 10_000, retailPriceCents: 50_000 }, at), count(s, 5)]),
      sales: well.flatMap((s) => ["2026-12-01", "2026-12-15", "2027-01-05"].map((d) => sold(`${d}T15:00:00.000Z`, s, 50_000))),
    });
    expect(w.sellingWell).toHaveLength(PRICE_OTHERS_SHOWN);
  });
});

describe("the flags at their thresholds", () => {
  // 24k gold, one troy ounce: at $2,000 its metal value is exactly $2,000.00, and its floor × 1.25 $2,500.00.
  const ounce = (sku: string, retail: number, extra: Record<string, unknown> = {}) => receipt(sku, { metal: "gold", karat: 24, weightGrams: 31.1034768, retailPriceCents: retail, ...extra });

  it("flags under the metal floor, not at it", () => {
    const r = check({ catalog: [ounce("AT", 250_000), ounce("UNDER", 249_900)], metals: [gold("2027-01-31T15:00:00.000Z", 2_000)] });
    expect([piece(r, "AT")!.flags.length, piece(r, "UNDER")!.flags.map((f) => [f.kind, f.clearsAtCents])]).toEqual([0, [["below_metal", 250_000]]]);
  });

  it("flags a metal rise of exactly 5% since the price last changed", () => {
    const r = check({
      catalog: [ounce("ROSE", 300_000, {}), listing("ROSE", 290_000, "2026-11-01T15:00:00.000Z"), listing("ROSE", 300_000, "2026-12-01T15:00:00.000Z")],
      metals: [gold("2026-11-28T15:00:00.000Z", 2_000), gold("2027-01-31T15:00:00.000Z", 2_100)],
    });
    expect(piece(r, "ROSE")!.priceHistory).toMatchObject({ metalValueThenCents: 200_000, metalRisePercent: 5 });
    expect(piece(r, "ROSE")!.flags.map((f) => [f.kind, f.clearsAtCents])).toEqual([["metal_rose", 310_000]]);
  });

  it("counts a sale exactly 28 days back in the pace, and one exactly a year back in what similar pieces sell for", () => {
    const r = check({ catalog: [receipt("PACE", { costCents: 20_000, retailPriceCents: 50_000 }), count("PACE", 9)], sales: [sold(iso(NOW_MS - 28 * DAY), "PACE", 50_000), sold(iso(NOW_MS - 28 * DAY - 1), "PACE", 50_000), sold(iso(NOW_MS - 365 * DAY), "PACE", 50_000)] });
    expect([piece(r, "PACE")!.units28, piece(r, "PACE")!.units365, piece(r, "PACE")!.lastSoldAt]).toEqual([1, 3, iso(NOW_MS - 28 * DAY)]);
  });
});

describe("the lists at their thresholds, and their order", () => {
  const ring = (sku: string, cost: number, retail: number, at = "2026-09-01T15:00:00.000Z") => [receipt(sku, { costCents: cost, retailPriceCents: retail }, at), count(sku, 2)];
  const threeSales = (sku: string, cents: number) => ["2026-12-01", "2026-12-15", "2027-01-05"].map((d) => sold(`${d}T15:00:00.000Z`, sku, cents));

  it("lists those that sell well at exactly 10 points of room, by units, then margin, then SKU", () => {
    const r = check({
      catalog: [...ring("ROOM", 20_000, 50_000), ...ring("THIN", 27_500, 50_000), ...ring("FOUR", 10_000, 50_000), ...ring("B-SAME", 10_000, 50_000), ...ring("A-SAME", 10_000, 50_000), ...ring("RICH", 5_000, 50_000)],
      // ROOM sells at 60% (10 points over 50%), THIN at 45%: under target, flagged, so not listed.
      sales: [...threeSales("ROOM", 50_000), ...threeSales("THIN", 50_000), ...threeSales("FOUR", 50_000), sold("2027-01-10T15:00:00.000Z", "FOUR", 50_000), ...threeSales("B-SAME", 50_000), ...threeSales("A-SAME", 50_000), ...threeSales("RICH", 50_000)],
    });
    expect(r.sellingWell.map((p) => [p.sku, p.units90, p.marginPercent])).toEqual([["FOUR", 4, 80], ["RICH", 3, 90], ["A-SAME", 3, 80], ["B-SAME", 3, 80], ["ROOM", 3, 60]]);
    // A 45% piece isn't listed with room under a 50% target, even when it sells: it is flagged instead.
    const lean = check({ catalog: ring("LEAN", 22_500, 50_000), sales: threeSales("LEAN", 50_000) }).sellingWell;
    expect(lean).toEqual([]);
    const near = check({ catalog: ring("NEAR", 20_500, 50_000), sales: threeSales("NEAR", 50_000) }).sellingWell;
    expect(near).toEqual([]);
  });

  it("reviews a piece at exactly 1.5× similar sales and 90 days for sale, and none sooner, cheaper, sold out or of no category", () => {
    const comps = [...ring("C1", 20_000, 40_000), ...ring("C2", 20_000, 40_000)];
    const compSales = [...threeSales("C1", 40_000), sold("2026-12-20T15:00:00.000Z", "C2", 40_000)];
    const day90 = iso(NOW_MS - 90 * DAY);
    const r = check({
      catalog: [...comps, ...ring("EDGE", 20_000, 60_000, day90), ...ring("SOON", 20_000, 80_000, iso(NOW_MS - 90 * DAY + 1)), ...ring("CHEAP", 20_000, 59_900, day90), receipt("GONE", { costCents: 20_000, retailPriceCents: 80_000 }, day90), count("GONE", 0), ev("inventory_pos", "inventory.received", day90, { sku: "ODD", title: "ODD", quantity: 1, category: "other", costCents: 20_000, retailPriceCents: 900_000 })],
      sales: compSales,
    });
    expect(r.review.map((p) => [p.sku, p.timesSimilar, p.similarSales])).toEqual([["EDGE", 1.5, 4]]);
    // The review cites the last three similar sales it read, not the one before them.
    for (const e of compSales.slice(-3)) expect(r.review[0]!.citation.eventIds).toContain(e.id);
    expect(r.review[0]!.citation.eventIds).not.toContain(compSales[0]!.id);
    // And the piece's own price first.
    expect(r.review[0]!.citation.eventIds[0]).toBe(piece(r, "EDGE")!.citation.eventIds[0]);
    // A similar sale a year back to the millisecond counts; one before it doesn't.
    const year = (ms: number) => check({ catalog: [...comps, ...ring("EDGE", 20_000, 60_000, day90)], sales: [...compSales.slice(1), sold(iso(ms), "C1", 40_000)] }).review.map((p) => p.similarSales);
    expect([year(NOW_MS - 365 * DAY), year(NOW_MS - 365 * DAY - 1)]).toEqual([[4], [3]]);
  });

  it("puts the review's floor at the metal value × 1.25 when that is over the target margin's price, and orders reviews by how far over", () => {
    const comps = [...ring("C1", 20_000, 40_000), ...ring("C2", 20_000, 40_000)];
    const compSales = ["2026-12-01", "2026-12-15", "2027-01-05", "2027-01-06"].map((d, i) => sold(`${d}T15:00:00.000Z`, i % 2 ? "C2" : "C1", 40_000));
    const old = iso(NOW_MS - 200 * DAY);
    const r = check({
      catalog: [...comps, receipt("HEAVY", { metal: "gold", karat: 24, weightGrams: 31.1034768, costCents: 20_000, retailPriceCents: 400_000 }, old), count("HEAVY", 1), ...ring("A-TWICE", 20_000, 80_000, old), ...ring("THRICE", 20_000, 120_000, old), ...ring("B-THRICE", 20_000, 120_000, old)],
      sales: compSales,
      metals: [gold("2027-01-31T15:00:00.000Z", 2_000)],
    });
    // HEAVY is gold, so it is compared with gold rings: none have sold, so it isn't reviewed; the plain rings are.
    expect(r.review.map((p) => [p.sku, p.timesSimilar, p.floorCents])).toEqual([["B-THRICE", 3, 40_000], ["THRICE", 3, 40_000], ["A-TWICE", 2, 40_000]]);
    const g = check({
      catalog: [...["G1", "G2"].flatMap((s) => [receipt(s, { metal: "gold", karat: 24, weightGrams: 1, costCents: 20_000, retailPriceCents: 40_000 }), count(s, 2)]), receipt("HEAVY", { metal: "gold", karat: 24, weightGrams: 31.1034768, costCents: 20_000, retailPriceCents: 400_000 }, old), count("HEAVY", 1)],
      sales: ["2026-12-01", "2026-12-15", "2027-01-05"].map((d, i) => sold(`${d}T15:00:00.000Z`, i % 2 ? "G2" : "G1", 40_000)),
      metals: [gold("2027-01-31T15:00:00.000Z", 2_000)],
    });
    // Its target price is $400 (50% on $200), its metal floor $2,500: the floor is the metal's, and over the median.
    expect(g.review.map((p) => [p.sku, p.floorCents, p.reviewPriceCents])).toEqual([["HEAVY", 250_000, 250_000]]);
  });

  it("orders pieces flagged first, worth the most first, then by SKU, and says when a read was cut short", () => {
    const r = check({ catalog: [...ring("Z-OK", 10_000, 50_000), ...ring("A-OK", 10_000, 50_000), ...ring("Y-LOW", 40_000, 50_000), ...ring("B-LOW", 40_000, 50_000), ...ring("A-LOW", 40_000, 50_000), ...ring("C-MORE", 45_000, 50_000)], sales: [sold("2027-01-20T15:00:00.000Z", "C-MORE", 50_000), sold("2027-01-20T15:00:00.000Z", "A-LOW", 50_000), sold("2027-01-20T15:00:00.000Z", "B-LOW", 50_000)] });
    // Y-LOW is flagged but hasn't sold, so it is worth nothing yet: still ahead of the pieces not flagged.
    expect(r.pieces.map((p) => [p.sku, p.valueCents > 0])).toEqual([["C-MORE", true], ["A-LOW", true], ["B-LOW", true], ["Y-LOW", false], ["A-OK", false], ["Z-OK", false]]);
    for (const part of ["catalog", "sales", "suppliers", "metals"] as const) {
      const input = { organizationId: ORG, timeZone: TZ, now: NOW, catalog: read(ring("A", 1, 2)), sales: read([]), suppliers: read([]), metals: read([]) };
      expect(buildPriceCheck({ ...input, [part]: read(part === "catalog" ? ring("A", 1, 2) : [], true) }).status, part).toBe("partial");
    }
  });
});

describe("the limits as documented", () => {
  it("reads at most 50,000 events a read, shows 100 pieces, 20 of each list and 10 money list entries", () => {
    expect([PRICE_MAX_EVENTS, PRICE_PIECES_SHOWN, PRICE_OTHERS_SHOWN, PRICE_MONEY_ENTRIES]).toEqual([50_000, 100, 20, 10]);
  });
});

describe("the words", () => {
  it("says a fall in the spot, and shows at most 10 flagged pieces, 5 that sell well and 5 to review", () => {
    const fell = check({ metals: [gold("2027-01-30T15:00:00.000Z", 2_200), gold("2027-01-31T15:00:00.000Z", 2_000)], catalog: [receipt("X", { retailPriceCents: 1_000 })] });
    expect(fell.text).toContain("Spot gold: $2,000.00 an ounce on 2027-01-31, down 9.1% from $2,200.00.");
    expect(fell.metalsKnown).toBe(true);
    const many = Array.from({ length: 12 }, (_, i) => `M${String(i).padStart(2, "0")}`);
    const r = check({
      catalog: many.flatMap((s, i) => [receipt(s, { costCents: i < 6 ? 40_000 : 10_000, retailPriceCents: 50_000 }), count(s, 5)]),
      sales: many.flatMap((s, i) => (i < 6 ? [sold("2027-01-20T15:00:00.000Z", s, 50_000)] : ["2026-12-01", "2026-12-15", "2027-01-05"].map((d) => sold(`${d}T15:00:00.000Z`, s, 50_000)))),
    });
    const lines = r.text.split("\n");
    expect([lines.filter((l) => l.startsWith("- M")).length, lines.filter((l) => l.startsWith("- Sells well:")).length]).toEqual([6, 5]);
    const flagged = Array.from({ length: 11 }, (_, i) => `F${String(i).padStart(2, "0")}`);
    const f = check({ catalog: flagged.flatMap((s) => [receipt(s, { costCents: 40_000, retailPriceCents: 50_000 }), count(s, 5)]) });
    expect(f.text.split("\n").filter((l) => l.startsWith("- F")).length).toBe(10);
    const pricey = Array.from({ length: 6 }, (_, i) => `HI${i}`);
    const old = iso(NOW_MS - 200 * DAY);
    const rv = check({
      catalog: [...["C1", "C2", "C3"].flatMap((c) => [receipt(c, { costCents: 20_000, retailPriceCents: 40_000 }), count(c, 2)]), ...pricey.flatMap((h) => [receipt(h, { costCents: 20_000, retailPriceCents: 200_000 }, old), count(h, 1)])],
      sales: ["C1", "C2", "C3"].map((c) => sold("2027-01-05T15:00:00.000Z", c, 40_000)),
    });
    expect([rv.review.length, rv.text.split("\n").filter((l) => l.startsWith("- Review:")).length]).toEqual([6, 5]);
  });

  it("names a move in the brief only within the day, and five newly flagged pieces with a count of the rest", () => {
    const skus = Array.from({ length: 6 }, (_, i) => `N${i}`);
    const r = check({ catalog: skus.flatMap((s) => [receipt(s, { costCents: 40_000, retailPriceCents: 50_000 }), count(s, 5)]), metals: [gold(iso(NOW_MS - 2 * DAY), 2_000), gold(iso(NOW_MS - DAY), 2_200)] });
    const b = briefPriceCheck(r, null)!;
    expect(b.moves).toEqual([{ metal: "gold", movePercent: 10, fromCents: 200_000, toCents: 220_000 }]);
    expect(b.newlyFlagged).toHaveLength(6);
    expect(b.text.split("\n").filter((l) => l.startsWith("Newly flagged:")).length).toBe(5);
    expect(b.text).toContain("\nAnd 1 more newly flagged.\n");
    const older = check({ catalog: [receipt("X", { retailPriceCents: 1_000 })], metals: [gold(iso(NOW_MS - 2 * DAY), 2_000), gold(iso(NOW_MS - DAY - 1), 2_200)] });
    expect(briefPriceCheck(older, null)).toBeNull();
    const five = check({ catalog: skus.slice(0, 5).flatMap((s) => [receipt(s, { costCents: 40_000, retailPriceCents: 50_000 }), count(s, 5)]) });
    expect(briefPriceCheck(five, null)!.text).not.toContain("more newly flagged");
  });

  it("asks only about prices: a phrase is matched whole, letters and digits only", () => {
    expect(asksPriceCheck("What's our target margin?")).toBe(true);
    for (const q of ["zreprice", "9reprice", "0reprice", "areprice"]) expect(asksPriceCheck(q), q).toBe(false);
    // Only the first 2,000 characters are read: " underpriced" is 12 of them.
    expect(asksPriceCheck(`${"x".repeat(1_989)} underpriced`)).toBe(false);
    expect(asksPriceCheck(`${"x".repeat(1_988)} underpriced`)).toBe(true);
  });

  it("gives ask no figures without data or a citation, and the value only when there is one", () => {
    expect(priceCheckFacts(check({}))).toEqual([]);
    const thin = check({ catalog: [receipt("T", { costCents: 40_000, retailPriceCents: 50_000 }), count("T", 5)] });
    expect(priceCheckFacts(thin).map((f) => [f.label, f.value])).toEqual([["pieces to reprice", 1]]);
    expect(priceCheckFacts({ ...thin, citation: { eventIds: [], systems: [] } })).toEqual([]);
  });
});

describe("the margins the store sold at", () => {
  it("reads units sold from the period's start up to, not at, its end, with a cost and a price", () => {
    const from = "2026-12-01T05:00:00.000Z";
    const to = "2027-01-01T05:00:00.000Z";
    const catalog = [receipt("S", { costCents: 20_000, retailPriceCents: 50_000 })];
    const sales = [sold(from, "S", 50_000), sold(iso(Date.parse(from) - 1), "S", 50_000), sold(to, "S", 50_000), sold(iso(Date.parse(to) - 1), "S", 40_000, 2), sold("2026-12-10T15:00:00.000Z", "S", 0), sold("2026-12-10T15:00:00.000Z", "NOCOST", 50_000)];
    expect(soldMargins({ catalog, suppliers: [], sales, timeZone: TZ, from, to })).toEqual([50, 50, 60]);
  });
});
