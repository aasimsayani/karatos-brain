import { describe, expect, it } from "vitest";
import type { Signal, StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksPairings,
  briefPairings,
  buildAudiences,
  buildMoneyList,
  buildPairings,
  buildSalesPace,
  followOnDue,
  followOnPairs,
  pairingCategories,
  pairingCoincidences,
  pairingFacts,
  pairingsLine,
  instanceCoverage,
  pairingSettings,
  pairingsForMoneyList,
  pairRecordSides,
  PAIRING_CROSS_SELLS_SHOWN,
  PAIRING_MAX_EVENTS,
  PAIRING_MONEY_CROSS_SELLS,
  PAIRING_MONEY_FOLLOW_ONS,
  PAIRING_SHOWN,
  PAIRING_VISIT_ITEMS_MAX,
  readMoneyOutcomes,
  routeQuestion,
  visitsFromSales,
  visitsFromSignals,
  type PairingInput,
  type PairingSegment,
} from "../src/index.js";
import { C, fixture, NOW, ORG, read, sale, signalsOf, TZ } from "./pairing-fixture.js";
import { stored } from "./product-fixture.js";

/** Pairings' edges: every rule at its boundary, the caps, the orderings and the payloads it must not trust. */

const input = (over: Partial<PairingInput> = {}): PairingInput => {
  const f = fixture();
  return { organizationId: ORG, timeZone: TZ, now: NOW, sales: read(f.sales), catalog: read(f.catalog), ...over };
};
let k = 0;
/** A completed sale with exactly these lines, for payloads the fixture's helper doesn't write. */
const raw = (day: string, lines: unknown, extra: Record<string, unknown> = {}, id = `edge${++k}`, hour = 15) => stored(id, "sale.completed", `${day}T${String(hour).padStart(2, "0")}:00:00.000Z`, { saleId: `pos:order:${id}`, channel: "store", totalCents: 0, lines, ...extra }, "inventory_pos");
const line = (sku: string, unitPriceCents: unknown = 10_000, quantity: unknown = 1, more: Record<string, unknown> = {}) => ({ sku, quantity, unitPriceCents, discountCents: 0, ...more });
const cat = (k: string) => (k.startsWith("PEND") ? "pendant" : k.startsWith("EAR") ? "earrings" : k.startsWith("ER") ? "engagement_ring" : k.startsWith("WB") ? "wedding_band" : k.startsWith("RING") ? "ring" : "other");
const seg = (size: number, valueCents = 107_100): PairingSegment => ({ id: "ready_for_next_piece", name: "Ready for the next piece", size, baseCents: 150_000, valueCents, formula: "f", exportPath: "/v1/audiences/ready_for_next_piece/export.csv" });

describe("pairings edges: the payloads it reads", () => {
  it("reads quantities, prices and discounts as whole non-negative cents, and leaves out lines it can't trust", () => {
    const visits = visitsFromSales(
      [
        raw("2026-06-01", [line("A-1", 40_000, 2, { discountCents: 5_000 })]),
        raw("2026-06-02", [line("B-1", 1_000, 1, { discountCents: 5_000 })]),
        raw("2026-06-03", [{ sku: "C-1", quantity: 1 }]),
        raw("2026-06-04", [line("D-1", "400"), line("E-1", 1.5), line("F-1", -5)]),
        raw("2026-06-05", [null, "junk", 7, [line("G-1")], line("H-1", 10_000, 0), line("I-1", 10_000, -1), line("J-1", 10_000, 1.5), line("", 10_000), line("-", 10_000), { quantity: 1, unitPriceCents: 1 }]),
      ],
      TZ,
      () => "other",
    );
    expect(visits.map((v) => [v.day, v.lines.map((l) => [l.sku, l.units, l.cents])])).toEqual([
      // 2 × $400 less $50.
      ["2026-06-01", [["A-1", 2, 75_000]]],
      // A discount larger than the line is $0, never less.
      ["2026-06-02", [["B-1", 1, 0]]],
      // No price, no discount: $0.
      ["2026-06-03", [["C-1", 1, 0]]],
      // A price that isn't a whole, non-negative number of cents is $0.
      ["2026-06-04", [["D-1", 1, 0], ["E-1", 1, 0], ["F-1", 1, 0]]],
    ]);
  });

  it("reads only completed sales with a time and their payload, and counts a resend once at its first time", () => {
    const first = raw("2026-06-01", [line("A-1")], {}, "first", 14);
    const again = { ...raw("2026-06-01", [line("A-1"), line("B-1")], {}, "again", 18), payload: { ...first.payload, lines: [line("A-1"), line("B-1")] } };
    const other = stored("ord1", "order.updated", "2026-06-02T15:00:00.000Z", { saleId: "pos:order:x", lines: [line("A-1")] }, "inventory_pos");
    const late = { ...raw("2026-06-03", [line("A-1")]), occurredAt: "soon" };
    const gone = { ...raw("2026-06-04", [line("A-1")]), payload: { _gone: true } };
    const visits = visitsFromSales([again, first, other, late, gone], TZ, () => "other");
    // The later version's lines, at the first version's time, under the first version's id.
    expect(visits.map((v) => [v.id, v.at, v.lines.map((l) => l.sku)])).toEqual([["first", Date.parse(first.occurredAt), ["A-1", "B-1"]]]);
  });

  it("joins a customer's orders on one day into one visit, earliest first, and leaves out an order with nothing to count", () => {
    const late = raw("2026-06-01", [line("A-1")], { customerId: C("v") }, "a-late", 18);
    const early = raw("2026-06-01", [line("B-1")], { customerId: C("v") }, "z-early", 14);
    const empty = raw("2026-06-01", [line("H-1", 1, 0)], { customerId: C("v") }, "m-empty", 16);
    const next = raw("2026-06-02", [line("C-1")], { customerId: C("v") }, "0-next", 14);
    const anon = raw("2026-06-01", [line("D-1")], {}, "b-anon", 16);
    const visits = visitsFromSales([next, late, empty, anon, early], TZ, () => "other");
    expect(visits.map((v) => [v.id, v.eventIds, v.customer])).toEqual([
      ["z-early", ["z-early", "a-late"], C("v")],
      ["b-anon", ["b-anon"], null],
      ["0-next", ["0-next"], C("v")],
    ]);
  });

  it("reads the purchase signals the same way, for audiences", () => {
    const sig = (id: string, kind: string, observedAt: string, value: Record<string, unknown>, event: string, subject = C("s")): Signal => ({ id, organizationId: ORG, kind, subject: { kind: "customer", id: subject }, value, confidence: 1, derivedFromEventIds: [event], observedAt });
    const signals = [
      sig("p2", "sale.customer_purchase", "2026-06-01T18:00:00.000Z", { saleId: "s1", totalCents: 1 }, "e2"),
      sig("p1", "sale.customer_purchase", "2026-06-01T14:00:00.000Z", { saleId: "s1", totalCents: 1 }, "e1"),
      sig("l1", "sale.line", "2026-06-01T14:00:00.000Z", { sku: "A-1", quantity: 2, revenueCents: 500 }, "e1"),
      sig("l2", "sale.line", "2026-06-01T18:00:00.000Z", { sku: "A-1", quantity: 1 }, "e2"),
      sig("l3", "sale.line", "2026-06-01T18:00:00.000Z", { quantity: 1, revenueCents: 9 }, "e2"),
      sig("l4", "sale.line", "2026-06-01T18:00:00.000Z", { sku: "B-1", quantity: 0, revenueCents: 9 }, "e2"),
      sig("p3", "sale.customer_purchase", "soon", { saleId: "s3", totalCents: 1 }, "e3"),
    ];
    const v = visitsFromSignals(signals, TZ, () => "other");
    // The later purchase's lines (no revenue: $0), at the earlier time, under the earlier event; never online.
    expect(v.map((x) => [x.id, x.at, x.online, x.lines.map((l) => [l.sku, l.units, l.cents])])).toEqual([["e1", Date.parse("2026-06-01T14:00:00.000Z"), false, [["A-1", 1, 0]]]]);
  });

  it("leaves a gift card sold out of the pieces, in sales and in the purchase signals, and an order of only gift cards out of the visits", () => {
    const both = raw("2026-06-01", [line("PEND-1"), line("GIFT-100", 10_000, 1, { giftCard: true })], { customerId: C("g") }, "gc-both");
    const only = raw("2026-06-02", [line("GIFT-50", 5_000, 1, { giftCard: true })], { customerId: C("h") }, "gc-only");
    expect(visitsFromSales([both, only], TZ, () => "other").map((v) => [v.id, v.lines.map((l) => l.sku)])).toEqual([["gc-both", ["PEND-1"]]]);
    const sig = (id: string, kind: string, value: Record<string, unknown>, event: string): Signal => ({ id, organizationId: ORG, kind, subject: { kind: "customer", id: C("g") }, value, confidence: 1, derivedFromEventIds: [event], observedAt: "2026-06-01T15:00:00.000Z" });
    const signals = [
      sig("p1", "sale.customer_purchase", { saleId: "s1", totalCents: 1 }, "e1"),
      sig("l1", "sale.line", { sku: "PEND-1", quantity: 1, revenueCents: 10_000 }, "e1"),
      sig("l2", "sale.line", { sku: "GIFT-100", quantity: 1, revenueCents: 10_000, giftCard: true }, "e1"),
    ];
    expect(visitsFromSignals(signals, TZ, () => "other").map((v) => v.lines.map((l) => l.sku))).toEqual([["PEND-1"]]);
  });
});

describe("pairings edges: the rules at their boundaries", () => {
  it("counts the window's first and last days, and nothing outside them", () => {
    const f = fixture();
    const extra = [sale("2026-01-25", ["PEND-1", "EAR-1"]), sale("2026-01-24", ["PEND-1", "EAR-1"]), sale("2027-01-25", ["PEND-1", "EAR-1"]), sale("2027-01-26", ["PEND-1", "EAR-1"])];
    const r = buildPairings(input({ sales: read([...f.sales, ...extra]) }));
    expect([r.visits, r.orders, r.basket.products[0]!.together]).toEqual([46, 46, 8]);
  });

  it("shows a basket pair at exactly the minimum and exactly 1.5 lift, and hides it a visit short", () => {
    // 8 visits: A + B in 3, A alone, B alone, and 3 others. Lift 3 × 8 / (4 × 4) = 1.5.
    const s = [...["01", "02", "03"].map((d) => sale(`2026-06-${d}`, ["PEND-1", "EAR-1"])), sale("2026-06-04", ["PEND-1"]), sale("2026-06-05", ["EAR-1"]), ...["06", "07", "08"].map((d) => sale(`2026-06-${d}`, ["RING-1"]))];
    const r = buildPairings(input({ sales: read(s), settings: { minOrders: 3 } }));
    expect(r.basket.products.map((p) => [p.together, p.lift])).toEqual([[3, 1.5]]);
    expect(buildPairings(input({ sales: read(s), settings: { minOrders: 4 } })).basket.products).toEqual([]);
  });

  it("orders pairs by visits together, then lift, and caps what it shows", () => {
    // 25 pairs of pieces of no known category, pair i bought together 2 + (i % 3) times, and a few visits alone.
    const s: StoredEvent[] = [];
    for (let i = 0; i < 25; i++) {
      for (let n = 0; n < 2 + (i % 3); n++) s.push(raw(`2026-0${3 + (n % 6)}-1${i % 9}`, [line(`X${i}-A`, 10_000 + i * 100), line(`X${i}-B`, 20_000)], { channel: "online" }));
      if (i % 2) s.push(raw("2026-09-01", [line(`X${i}-A`, 10_000 + i * 100)]));
    }
    // No website catalog: every piece's page is suggested.
    const r = buildPairings(input({ sales: read(s), catalog: read([]), settings: { minOrders: 2 } }));
    expect(r.basket.products).toHaveLength(PAIRING_SHOWN);
    expect(r.basket.categories).toEqual([]);
    const order = r.basket.products.map((p) => [p.together, p.lift]);
    for (let i = 1; i < order.length; i++) {
      const [t0, l0] = order[i - 1]!;
      const [t1, l1] = order[i]!;
      expect(t0! > t1! || (t0 === t1 && l0! >= l1!), JSON.stringify([order[i - 1], order[i]])).toBe(true);
    }
    expect(order[0]![0]).toBe(4);
    expect(r.crossSells).toHaveLength(PAIRING_CROSS_SELLS_SHOWN);
    const values = r.crossSells.map((c) => c.valueCents);
    expect(values).toEqual([...values].sort((a, b) => b - a));
    // The money list takes the top 5 cross-sells.
    expect(pairingsForMoneyList(r, [])!.crossSells.map((c) => c.id)).toEqual(r.crossSells.slice(0, PAIRING_MONEY_CROSS_SELLS).map((c) => c.id));
    // The text lists five of each kind.
    expect(r.text.split("\n").filter((l) => l.startsWith("- Show "))).toHaveLength(5);
    expect(r.text.split("\n").filter((l) => l.startsWith("- ") && l.includes("visits together"))).toHaveLength(5);
    expect(r.text.split("\n")[2]).toContain(`- ${r.basket.products[0]!.a.name} + ${r.basket.products[0]!.b.name}`);
    // With no category pair, the headline and the facts take the top piece pair.
    expect(r.text.split("\n")[0]).toContain(`Sells together: ${r.basket.products[0]!.a.name} + `);
    expect(pairingFacts(r)[0]!.value).toBe(r.basket.products[0]!.together);
    expect(briefPairings(r, "2027-01-25")!.topPair!.id).toBe(r.basket.products[0]!.id);
    expect([PAIRING_SHOWN, PAIRING_CROSS_SELLS_SHOWN, PAIRING_MONEY_CROSS_SELLS, PAIRING_MONEY_FOLLOW_ONS, PAIRING_VISIT_ITEMS_MAX, PAIRING_MAX_EVENTS]).toEqual([20, 10, 5, 10, 25, 50_000]);
  });

  it("counts at most 25 pieces of a visit, and cites at most 20 sales", () => {
    const big = Array.from({ length: 30 }, (_, i) => line(`P${String(i).padStart(2, "0")}-1`));
    const others = Array.from({ length: 20 }, (_, i) => raw(`2026-07-${String(i + 1).padStart(2, "0")}`, [line("RING-1")]));
    const r = buildPairings(input({ sales: read([...Array.from({ length: 5 }, (_, i) => raw(`2026-06-0${i + 1}`, big)), ...others]), settings: { minOrders: 5 } }));
    // The first 25 by SKU: 25 × 24 / 2 pairs, every one bought together 5 times.
    expect([r.basket.products.length, r.basket.hidden.belowMinimum]).toEqual([PAIRING_SHOWN, 0]);
    expect(r.basket.products.every((p) => p.a.key < "P25" && p.b.key < "P25")).toBe(true);
    // A customer's visit of three orders cites all three; a pair together in eight such visits cites 20 of the 24.
    const s: StoredEvent[] = [];
    for (let d = 1; d <= 8; d++) for (const h of [13, 14, 15]) s.push(raw(`2026-06-0${d}`, [line("PEND-1"), line("EAR-1")], { customerId: C(`t${d}`) }, `cite${d}${h}`, h));
    const cited = buildPairings(input({ sales: read([...s, ...others]), settings: { minOrders: 2 } }));
    expect(cited.basket.products[0]!.citation.eventIds).toEqual(s.slice(0, 20).map((e) => e.id));
  });

  it("measures follow-ons at their boundaries: a first purchase on the window's first day, a buyer exactly old enough, the first later purchase only", () => {
    const f = fixture();
    // x70 bought a ring exactly 70 days ago and nothing since: eligible, not converted. e1 buys a second band later: its
    // lag stays 30. Five band-only customers: a first visit with a band isn't a follow-on from anything.
    const extra = [sale("2026-11-16", ["ER-1"], "store", C("x70")), sale("2026-12-20", ["WB-1"], "store", C("e1")), ...["b1", "b2", "b3", "b4", "b5"].map((id) => sale("2026-02-05", ["WB-1"], "store", C(id)))];
    const r = buildPairings(input({ sales: read([...f.sales, ...extra]) }));
    const p = r.followOn.pairs.find((x) => x.from === "engagement_ring")!;
    // Base: the 19, x70 and the 5 band buyers (25), 5 of them a band within 70 days of their first visit... and the
    // five band buyers' first visit is the band itself, which isn't later: still 5. 5 / 25 = 20%.
    expect([p.followers, p.medianDays, p.fromDays, p.toDays, p.eligible, p.converted, p.rate, p.baseRate, p.lift]).toEqual([6, 50, 40, 70, 8, 5, 0.625, 0.2, 3.13]);
    expect(p.citation.eventIds[0]).toBe(f.sales.find((e) => e.occurredAt.startsWith("2026-03-31") && (e.payload as { customerId?: string }).customerId === C("e1"))!.id);
  });

  it("shows a follow-on at exactly the minimum, with the lowest lag a quarter in from a short list", () => {
    const s: StoredEvent[] = [];
    // Two customers: a ring, then a band 10 and 20 days later; 20 who bought a pendant once.
    for (const [id, lag] of [["q1", 10], ["q2", 20]] as const) {
      s.push(sale("2026-03-01", ["ER-1"], "store", C(id)));
      s.push(sale(`2026-03-${String(1 + lag).padStart(2, "0")}`, ["WB-1"], "store", C(id)));
    }
    for (let i = 0; i < 20; i++) s.push(sale("2026-04-01", ["PEND-1"], "store", C(`o${i}`)));
    const visits = visitsFromSales(s, TZ, cat);
    const f2 = followOnPairs(visits, "2027-01-25", pairingSettings({ minOrders: 2 }));
    expect(f2.pairs.map((p) => [p.followers, p.medianDays, p.fromDays, p.toDays])).toEqual([[2, 10, 10, 20]]);
    expect(followOnPairs(visits, "2027-01-25", pairingSettings({ minOrders: 3 })).pairs).toEqual([]);
  });

  it("gives no lift when no customer of the base bought the next piece in time, and never divides by zero", () => {
    // Five customers first bought a ring stack band long ago, then an engagement ring, then a band 30 days later.
    const s: StoredEvent[] = [];
    for (let i = 0; i < 5; i++) {
      s.push(sale("2026-02-01", ["RING-1"], "store", C(`z${i}`)));
      s.push(sale("2026-08-01", ["ER-1"], "store", C(`z${i}`)));
      s.push(sale("2026-08-31", ["WB-1"], "store", C(`z${i}`)));
    }
    const f = followOnPairs(visitsFromSales(s, TZ, cat), "2027-01-25", pairingSettings());
    const p = f.pairs.find((x) => x.from === "engagement_ring" && x.to === "wedding_band")!;
    expect([p.rate, p.baseRate, p.lift]).toEqual([1, 0, null]);
  });

  it("orders follow-on pairs by customers, then rate", () => {
    const s: StoredEvent[] = [];
    // ER → WB for 6 customers; PEND → EAR for 7; 30 customers who bought a ring once.
    for (let i = 0; i < 6; i++) s.push(sale("2026-03-01", ["ER-1"], "store", C(`f${i}`)), sale("2026-04-01", ["WB-1"], "store", C(`f${i}`)));
    for (let i = 0; i < 7; i++) s.push(sale("2026-03-01", ["PEND-1"], "store", C(`g${i}`)), sale("2026-04-01", ["EAR-1"], "store", C(`g${i}`)));
    for (let i = 0; i < 30; i++) s.push(sale("2026-03-01", ["RING-1"], "store", C(`h${i}`)));
    const f = followOnPairs(visitsFromSales(s, TZ, cat), "2027-01-25", pairingSettings());
    expect(f.pairs.map((p) => [p.from, p.followers])).toEqual([["pendant", 7], ["engagement_ring", 6]]);
    // Two more pendant buyers who never came back: both pairs have the same followers... no: the rate sets them apart.
    const t: StoredEvent[] = [...s.filter((e) => !(e.payload as { customerId?: string }).customerId?.startsWith("pos_customer:g6"))];
    t.push(sale("2026-03-01", ["PEND-1"], "store", C("g7")));
    const g = followOnPairs(visitsFromSales(t, TZ, cat), "2027-01-25", pairingSettings());
    expect(g.pairs.map((p) => [p.from, p.followers, p.rate])).toEqual([["engagement_ring", 6, 1], ["pendant", 6, 0.857]]);
    // The other way round: a ring buyer who never came back, and the pendant buyers all did.
    const u: StoredEvent[] = [...s.filter((e) => !(e.payload as { customerId?: string }).customerId?.startsWith("pos_customer:g6")), sale("2026-03-01", ["ER-1"], "store", C("f9"))];
    const h = followOnPairs(visitsFromSales(u, TZ, cat), "2027-01-25", pairingSettings());
    expect(h.pairs.map((p) => [p.from, p.followers, p.rate])).toEqual([["pendant", 6, 1], ["engagement_ring", 6, 0.857]]);
  });

  it("lists customers due by value, then by reference, and the ring buyer's first visit when it is theirs", () => {
    const f = fixture();
    const visits = visitsFromSales(read(f.sales).events, TZ, cat);
    const pairs = followOnPairs(visits, "2027-01-25", pairingSettings()).pairs;
    const due = followOnDue(visits, pairs, "2027-01-25", 365);
    // e7 (60 days) and e10 (56 days): the same value, by reference.
    expect(due.map((d) => [d.customer, d.daysSince, d.eventIds])).toEqual([
      [C("e10"), 56, [f.sales.find((e) => (e.payload as { customerId?: string }).customerId === C("e10"))!.id]],
      [C("e7"), 60, [f.sales.find((e) => (e.payload as { customerId?: string }).customerId === C("e7"))!.id]],
    ]);
    // On the window's first day still due; a day before it, not.
    expect(followOnDue(visits, pairs, "2027-01-05", 365).map((d) => d.customer)).toEqual([C("e7")]);
    expect(followOnDue(visits, pairs, "2027-01-03", 365).map((d) => d.customer)).toEqual([]);
    // A band in the same visit as a ring: not due for one.
    const same = visitsFromSales([...read(f.sales).events, sale("2026-11-26", ["WB-1"], "store", C("e7"))], TZ, cat);
    expect(followOnDue(same, pairs, "2027-01-25", 365).map((d) => d.customer)).toEqual([C("e10")]);
    // A pair worth nothing, or with a rate of 0, has no one due.
    expect(followOnDue(visits, pairs.map((p) => ({ ...p, rate: 0 })), "2027-01-25", 365)).toEqual([]);
    expect(followOnDue(visits, pairs.map((p) => ({ ...p, averagePriceCents: 1 })), "2027-01-25", 365)).toHaveLength(2);
    // Sorted by value: a pricier pair first.
    const two = followOnDue(visits, [pairs[0]!, { ...pairs[0]!, id: "pf_cheap", averagePriceCents: 100, rate: 0.9 }], "2027-01-25", 365);
    expect(two.map((d) => [d.customer, d.pairId])).toEqual([
      [C("e10"), pairs[0]!.id],
      [C("e7"), pairs[0]!.id],
      [C("e10"), "pf_cheap"],
      [C("e7"), "pf_cheap"],
    ]);
  });
});

describe("pairings edges: actions", () => {
  it("skips a piece's page when the website is known and the piece isn't live on it, or isn't listed", () => {
    const f = fixture();
    const draft = stored("draft-pend", "product.updated", "2027-01-21T15:00:00.000Z", { productId: "p:PEND-1", title: "PEND-1 title", status: "DRAFT", variants: [{ variantId: "v:PEND-1", sku: "PEND-1", priceCents: 40_000, inventoryQuantity: 1 }] }, "shopify");
    const r = buildPairings(input({ catalog: read([...f.catalog, draft]) }));
    expect(r.crossSells.filter((c) => c.level === "product").map((c) => [c.from.key, c.fromLive])).toEqual([["EAR1", true]]);
    const unlisted = buildPairings(input({ catalog: read(f.catalog.filter((e) => !(e.type === "product.updated" && (e.payload as { productId: string }).productId === "p:PEND-1"))) }));
    expect(unlisted.crossSells.filter((c) => c.level === "product").map((c) => c.from.key)).toEqual(["EAR1"]);
    // With no website at all, both pages are suggested, their live state unknown.
    const noSite = buildPairings(input({ catalog: read(f.catalog.filter((e) => e.type !== "product.updated")) }));
    expect(noSite.crossSells.filter((c) => c.level === "product").map((c) => c.fromLive)).toEqual([null, null]);
  });

  it("flags the partner out only when its stock is counted at 0, citing the count", () => {
    const f = fixture();
    const r = buildPairings(input());
    const standing = pairingCategories(read(f.catalog), new Date(NOW).toISOString()).standing;
    const product = r.stock.find((x) => x.level === "product")!;
    const category = r.stock.find((x) => x.level === "category")!;
    expect(product.eventIds).toEqual(standing.get("EAR1")!.eventIds.slice(0, 20));
    expect(product.eventIds.length).toBeGreaterThan(0);
    expect(category.eventIds).toEqual([]);
    // EAR-1 never counted (the pendant still is): its stock isn't known, so nothing is flagged, not "0".
    const uncounted = buildPairings(input({ catalog: read(f.catalog.filter((e) => !(e.type === "inventory.counted" && (e.payload as { sku: string }).sku === "EAR-1"))) }));
    expect([uncounted.stockKnown, uncounted.stock]).toEqual([true, []]);
    // Flags are worth the most first.
    expect(r.stock.map((x) => x.valueCents)).toEqual([180_000, 180_000]);
  });

  it("says partial when either read reached its cap, and whether audiences are set up", () => {
    const f = fixture();
    expect(buildPairings(input({ catalog: read(f.catalog, true) })).status).toBe("partial");
    expect(buildPairings(input({ sales: read(f.sales, true) })).status).toBe("partial");
    expect(buildPairings(input()).status).toBe("ok");
    const audiences = "Audiences aren't set up here, so the customers ready for the next piece aren't counted.";
    expect(buildPairings(input({ segment: seg(1) })).missing).not.toContain(audiences);
    expect(buildPairings(input({ segment: null })).missing).toContain(audiences);
    expect(buildPairings(input()).missing).toContain(audiences);
  });

  it("narrows to a category on either side of a pair, for pairs, cross-sells and stock", () => {
    const pend = buildPairings(input({ question: "What sells with this pendant?" }));
    expect([pend.basket.products.length, pend.basket.categories.length, pend.stock.map((x) => [x.level, x.piece.key]).sort()]).toEqual([1, 1, [["category", "pendant"], ["product", "PEND1"]]]);
    const ear = buildPairings(input({ question: "What goes with these earrings?" }));
    // The flags are about the earrings as the partner.
    expect(ear.stock.map((x) => [x.level, x.partner.key]).sort()).toEqual([["category", "earrings"], ["product", "EAR1"]]);
    expect(ear.basket.products).toHaveLength(1);
    const band = buildPairings(input({ question: "What do people buy with a wedding band?" }));
    expect([band.basket.products.length, band.crossSells.length, band.stock.length, band.followOn.pairs.length]).toEqual([0, 0, 0, 1]);
  });

  it("says the headline, the brief and the facts with what there is", () => {
    const r = buildPairings(input({ segment: seg(1) }));
    expect(r.text.split("\n")[0]).toBe(`Sells together: earrings + pendant: 6 of 44 visits together, lift 3.3. Next piece: engagement ring → wedding band: 6 customers, a median 50 days later (40 to 70), 71.4% of buyers. Top cross-sell: show ${r.crossSells[0]!.to.name} on ${r.crossSells[0]!.from.name}${r.crossSells[0]!.level === "product" ? "'s page" : " pages"}, about $1,200.00. Ready for the next piece: 1 customer, about $1,071.00.`);
    expect(r.text.split("\n").filter((l) => l.startsWith("- ") && l.includes(" is out of stock"))).toHaveLength(2);
    const empty = buildPairings(input({ segment: seg(0, 0) }));
    expect(empty.text.split("\n")[0]).not.toContain("Ready for the next piece");
    expect(briefPairings(empty, "2027-01-25")!.segment).toBeNull();
    expect(briefPairings(r, "2027-01-25")!.text).toContain("\nNext piece: engagement ring → wedding band: 6 customers, a median 50 days later (40 to 70), 71.4% of buyers.\n");
    // Only a pair: still a section. Only a follow-on: still a section. Neither: none.
    const pairOnly = buildPairings(input({ sales: read(fixture().sales.filter((e) => !/:[ec]\d/.test((e.payload as { customerId?: string }).customerId ?? ""))) }));
    expect([pairOnly.followOn.pairs.length, briefPairings(pairOnly, "2027-01-25")?.topPair?.lift]).toEqual([0, 1.8]);
    const followOnly = buildPairings(input({ sales: read(fixture().sales.filter((e) => !!(e.payload as { customerId?: string }).customerId)) }));
    expect([followOnly.basket.categories.length, briefPairings(followOnly, "2027-01-25")?.text.split("\n")[0]]).toEqual([0, "No pair sells together often enough to show yet."]);
    const segOnly = buildPairings(input({ sales: read([sale("2026-06-01", ["PEND-1"])]), segment: seg(2, 200_000) }));
    expect(briefPairings(segOnly, "2027-01-25")?.segment).toEqual({ size: 2, valueCents: 200_000 });
    expect(briefPairings(buildPairings(input({ sales: read([sale("2026-06-01", ["PEND-1"])]) })), "2027-01-25")).toBeNull();
    expect(pairingFacts(buildPairings(input({ sales: read([sale("2026-06-01", ["PEND-1"])]) })))).toEqual([]);
  });

  it("names the brief for a Monday within a week either side of a Sunday report", () => {
    const sunday = buildPairings(input({ now: "2027-01-24T15:00:00.000Z" }));
    expect(["2027-01-17", "2027-01-18", "2027-01-25", "2027-02-01"].map((d) => briefPairings(sunday, d) !== null)).toEqual([false, true, true, false]);
  });

  it("gives the money list follow-ons by value even with no cross-sell, and only cross-sells worth something", () => {
    const storeOnly = buildPairings(input({ sales: read(fixture().sales.map((e) => ({ ...e, payload: { ...e.payload, channel: "store" } }))) }));
    expect(storeOnly.crossSells.every((c) => c.valueCents === 0)).toBe(true);
    expect(pairingsForMoneyList(storeOnly, [])).toBeNull();
    const a = { customer: C("a"), from: "engagement_ring", to: "wedding_band", boughtOn: "2026-12-01", dueTo: "2027-02-01", baseCents: 100_000, rate: 0.9, why: "w", eventIds: [] };
    const b = { ...a, customer: C("b"), baseCents: 120_000, rate: 0.5 };
    const c = { ...a, customer: C("0c") };
    const many = Array.from({ length: 12 }, (_, i) => ({ ...a, customer: C(`m${String(i).padStart(2, "0")}`), baseCents: 1_000 + i }));
    const m = pairingsForMoneyList(storeOnly, [b, a, c, ...many])!;
    expect(m.crossSells).toEqual([]);
    expect(m.followOns.map((x) => x.customer)).toEqual([C("0c"), C("a"), C("b"), ...many.slice(-7).reverse().map((x) => x.customer)]);
    expect(m.followOns).toHaveLength(PAIRING_MONEY_FOLLOW_ONS);
  });

  it("words a follow-on of another of the same on the money list", () => {
    const pace = buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-25", asOf: NOW, recent: read([]), lastYear: read([]), history: read([]), firstSale: null, orders: read([]), checkouts: read([]), stock: read([]), intent: read([]) });
    const list = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace, sales: [], products: read([]), deals: read([]), signals: [], leads: null, pairings: { crossSells: [], followOns: [{ customer: C("a"), from: "ring", to: "ring", boughtOn: "2026-12-01", dueTo: "2027-02-01", baseCents: 25_000, rate: 0.5, why: "w", eventIds: [] }], segment: null } });
    const o = list.items.flatMap((i) => i.opportunities).find((x) => x.source === "pairing")!;
    expect(o.nextStep).toContain("Reach out about another ring that goes with their ring, by 2027-02-01.");
  });

  it("reads a pair record's sides with one-letter SKUs", () => {
    expect(pairRecordSides("sku:A>sku:B")).toEqual(["sku:A", "sku:B"]);
    expect(pairRecordSides("category:a>category:b")).toEqual(["category:a", "category:b"]);
  });

  it("asks about pairings in any case and with punctuation", () => {
    expect(["PAIRINGS?", "Show me pairings", "what's selling with the ring?", "Which pieces sell with RING-1?"].map(asksPairings)).toEqual([true, true, true, true]);
    // A sync or a lead question keeps its route even with a pairing phrase in it.
    const clock = { now: new Date(NOW), timeZone: TZ };
    const intent = (q: string) => {
      const r = routeQuestion(q, clock);
      return r.kind === "intent" ? r.intent : r.kind;
    };
    expect(intent("Did the Shopify sync pick up what sells with the pendant?")).toBe("sync_health");
    expect(intent("Which leads asked what goes with this ring?")).toBe("leads");
    expect(intent("Which pieces are bought together with payouts?")).toBe("pairings");
  });
});

describe("pairings edges: audiences and outcomes", () => {
  it("keeps one reason per customer, the most valuable, and the segment's own rate only with members", () => {
    const f = fixture();
    // e7 is also due another ring... no: a second pair from the same ring, an engagement ring then a pendant.
    const { sales, signals } = signalsOf([...f.sales, ...f.profiles]);
    const a = buildAudiences({ organizationId: ORG, timeZone: TZ, now: NOW, sales, signals, products: read(f.catalog) });
    const s = a.segments.find((x) => x.id === "ready_for_next_piece")!;
    expect(s.sendWindow.from).toBe("store");
    const none = buildAudiences({ organizationId: ORG, timeZone: TZ, now: NOW, sales: [], signals: [], products: read(f.catalog) }).segments.find((x) => x.id === "ready_for_next_piece")!;
    expect([none.size, none.rate, none.rateFrom]).toEqual([0, 0.1, "default"]);
  });

  it("sets out the segment's value pair by pair, the most valuable first", () => {
    const f = fixture();
    // Pendant then earrings 20 to 45 days later for six customers (middle half 25 to 40 days), and five who bought a
    // pendant 30 days ago, all agreeing to marketing: 5 × 83.3% × $300 = $1,250 before 1 × 71.4% × $1,500 = $1,071.
    const extra: StoredEvent[] = [];
    [20, 25, 30, 35, 40, 45].forEach((lag, i) => {
      extra.push(sale("2026-03-01", ["PEND-1"], "store", C(`pe${i}`)));
      extra.push(sale(new Date(Date.parse("2026-03-01T15:00:00.000Z") + lag * 86_400_000).toISOString().slice(0, 10), ["EAR-1"], "store", C(`pe${i}`)));
    });
    const due = ["d1", "d2", "d3", "d4", "d5"];
    for (const id of due) extra.push(sale("2026-12-26", ["PEND-1"], "store", C(id)));
    const profiles = due.map((id) => stored(`prof-${id}`, "customer.profile_updated", "2026-12-26T15:00:00.000Z", { customerId: C(id), name: "Example", email: `${id}@example.test`, marketingConsent: true }, "inventory_pos"));
    const { sales, signals } = signalsOf([...f.sales, ...extra, ...f.profiles, ...profiles]);
    const segment = buildAudiences({ organizationId: ORG, timeZone: TZ, now: NOW, sales, signals, products: read(f.catalog) }).segments.find((x) => x.id === "ready_for_next_piece")!;
    expect(segment.size).toBe(6);
    expect(segment.formula.split(" = ")[0]).toMatch(/^5 × 83\.3% × \$\d[\d,]*\.\d\d \(pendant → earrings\) \+ 1 × 71\.4% × \$1,500\.00 \(engagement ring → wedding band\)$/);
  });

  it("places a sale's pieces in categories only from what the catalog says, never other or a word it doesn't know", () => {
    const sig = (id: string, kind: string, subject: string, value: Record<string, unknown>, event: string): Signal => ({ id, organizationId: ORG, kind, subject: { kind: kind.startsWith("sale.customer") ? "customer" : "product", id: subject }, value, confidence: 1, derivedFromEventIds: [event], observedAt: "2027-01-26T15:00:00.000Z" });
    const sales = [
      sig("l1", "sale.line", "A-1", { sku: "A-1", quantity: 1, revenueCents: 100 }, "e1"),
      sig("l2", "sale.line", "B-1", { sku: "B-1", quantity: 1, revenueCents: 200 }, "e1"),
      sig("l3", "sale.line", "C-1", { sku: "C-1", quantity: 1, revenueCents: 300 }, "e1"),
      sig("l4", "sale.line", "D-1", { sku: "D-1", quantity: 1, revenueCents: 400 }, "e1"),
      sig("l5", "sale.line", "X-1", { sku: "X-1", quantity: 1, revenueCents: 500 }, "e2"),
      sig("p3", "sale.customer_purchase", C("n"), { saleId: "s3", totalCents: 700 }, "e3"),
    ];
    const signals = [
      sig("r1", "inventory.received", "A-1", { sku: "A-1", category: "pendant" }, "ra"),
      sig("r2", "inventory.received", "B-1", { sku: "B-1", category: "spaceship" }, "rb"),
      sig("r3", "inventory.received", "C-1", { sku: "C-1", category: "other" }, "rc"),
      sig("r4", "inventory.received", "D-1", { category: "earrings" }, "rd"),
    ];
    const events = [stored("pu1", "product.updated", "2027-01-20T15:00:00.000Z", { productId: "p:X", title: "Gift card", variants: [{ sku: "X-1" }] }, "shopify"), stored("pu2", "product.updated", "2027-01-20T15:00:00.000Z", { productId: "p:Y", title: "Diamond stud earrings", variants: [{ sku: "C-1" }, "junk"] }, "shopify")];
    const out = readMoneyOutcomes({ sales, signals, events });
    const e1 = out.find((o) => o.ref === "sale:e1")!;
    // C-1's listing says earrings; the receipt's "other" doesn't take it away... the later reading stands: other is never a category.
    expect([e1.categoryCents, e1.keys.filter((x) => x.startsWith("category:")).sort()]).toEqual([{ pendant: 100, earrings: 700 }, ["category:earrings", "category:pendant"]]);
    const e2 = out.find((o) => o.ref === "sale:e2")!;
    expect([e2.categoryCents, e2.keys]).toEqual([undefined, ["sku:X-1"]]);
    const e3 = out.find((o) => o.ref === "order:s3")!;
    expect([e3.categoryCents, e3.skuCents]).toEqual([undefined, undefined]);
  });
});

describe("pairings edges: more boundaries", () => {
  it("takes a line's price without a discount whole, and a visit of pieces of no category doesn't count for categories", () => {
    const v = visitsFromSales([raw("2026-06-01", [{ sku: "K-1", quantity: 2, unitPriceCents: 10_000 }])], TZ, () => "other");
    expect(v[0]!.lines.map((l) => l.cents)).toEqual([20_000]);
    const f = fixture();
    const r = buildPairings(input({ sales: read([...f.sales, raw("2026-06-01", [line("MYSTERY-1")])]) }));
    expect([r.visits, r.basket.products[0]!.visits, r.basket.categories[0]!.visits]).toEqual([45, 45, 44]);
  });

  it("orders purchase signals by time, and leaves out one with no time", () => {
    const sig = (id: string, kind: string, observedAt: string, value: Record<string, unknown>, event: string): Signal => ({ id, organizationId: ORG, kind, subject: { kind: "customer", id: C("s") }, value, confidence: 1, derivedFromEventIds: [event], observedAt });
    const v = visitsFromSignals(
      [
        sig("a-late", "sale.customer_purchase", "2026-06-01T18:00:00.000Z", { saleId: "s1" }, "e-late"),
        sig("z-early", "sale.customer_purchase", "2026-06-01T14:00:00.000Z", { saleId: "s1" }, "e-early"),
        sig("l1", "sale.line", "2026-06-01T14:00:00.000Z", { sku: "A-1", quantity: 1, revenueCents: 1 }, "e-late"),
        sig("n1", "sale.customer_purchase", "soon", { saleId: "s9" }, "e-none"),
        sig("l2", "sale.line", "2026-06-01T14:00:00.000Z", { sku: "B-1", quantity: 1, revenueCents: 1 }, "e-none"),
      ],
      TZ,
      () => "other",
    );
    expect(v.map((x) => [x.id, x.lines.map((l) => l.sku)])).toEqual([["e-early", ["A-1"]]]);
  });

  it("counts follow-ons and the next piece's price only inside the window, from its first day to today", () => {
    const s: StoredEvent[] = [];
    // Lags 60, 50, 40, 30, 20, 10 days, in that order: median 30, 20 to 50.
    [60, 50, 40, 30, 20, 10].forEach((lag, i) => {
      s.push(sale("2026-03-01", ["ER-1"], "store", C(`w${i}`)));
      s.push(sale(new Date(Date.parse("2026-03-01T15:00:00.000Z") + lag * 86_400_000).toISOString().slice(0, 10), ["WB-1"], "store", C(`w${i}`)));
    });
    for (let i = 0; i < 20; i++) s.push(sale("2026-04-01", ["PEND-1"], "store", C(`o${i}`)));
    const visits = visitsFromSales(s, TZ, cat);
    const today = "2027-01-25";
    const base = followOnPairs(visits, today, pairingSettings()).pairs[0]!;
    expect([base.medianDays, base.fromDays, base.toDays, base.averagePriceCents]).toEqual([30, 20, 50, 150_000]);
    // A band sold at $500 before the window, and a ring then band customer whose ring is on the window's first day and
    // band today; a ring and band after today don't count.
    const more = [raw("2026-01-24", [line("WB-1", 50_000)]), raw("2026-01-25", [line("WB-1", 70_000)]), sale("2026-01-25", ["ER-1"], "store", C("first")), { ...sale("2027-01-25", ["WB-1"], "store", C("first")), payload: { ...sale("2027-01-25", ["WB-1"], "store", C("first")).payload, lines: [line("WB-1", 30_000)] } }, sale("2027-01-26", ["ER-1"], "store", C("later")), sale("2027-01-27", ["WB-1"], "store", C("later"))];
    const p = followOnPairs(visitsFromSales([...s, ...more], TZ, cat), today, pairingSettings()).pairs[0]!;
    // 7 followers (the first-day customer's lag 365); bands $1,500 × 6, $700 on the first day and $300 today: $1,250.
    expect([p.followers, p.averagePriceCents, p.toDays]).toEqual([7, 125_000, 60]);
  });

  it("shows a follow-on at exactly 1.5 lift", () => {
    // 4 ring buyers, 3 of them a band 10, 20 and 30 days later; 2 who bought a pendant. Rate 3 / 4; base 3 / 6: 1.5.
    const s: StoredEvent[] = [];
    [10, 20, 30, null].forEach((lag, i) => {
      s.push(sale("2026-03-01", ["ER-1"], "store", C(`u${i}`)));
      if (lag !== null) s.push(sale(`2026-03-${String(1 + lag).padStart(2, "0")}`, ["WB-1"], "store", C(`u${i}`)));
    });
    s.push(sale("2026-04-01", ["PEND-1"], "store", C("p1")), sale("2026-04-01", ["PEND-1"], "store", C("p2")));
    const f = followOnPairs(visitsFromSales(s, TZ, cat), "2027-01-25", pairingSettings({ minOrders: 3 }));
    expect(f.pairs.map((p) => [p.rate, p.baseRate, p.lift])).toEqual([[0.75, 0.5, 1.5]]);
  });

  it("finds the piece a question names by its SKU, with a full stop after it, three characters or more, and never a number alone", () => {
    const s = [...["01", "02", "03", "04", "05"].map((d) => raw(`2026-06-${d}`, [line("PN1"), line("ER2")])), ...Array.from({ length: 10 }, (_, i) => raw(`2026-07-${String(i + 1).padStart(2, "0")}`, [line("RING-1")]))];
    const q = (question: string) => buildPairings(input({ sales: read(s), catalog: read([]), question })).focus;
    expect(q("What goes with PN1?")).toEqual({ level: "product", key: "PN1", name: "PN1" });
    expect(q("What sells with PN1.")).toEqual({ level: "product", key: "PN1", name: "PN1" });
    expect(q("What sold with 2027 pieces?")).toBeNull();
    const f = buildPairings(input({ question: "What goes with PEND-1." }));
    expect(f.focus).toEqual({ level: "product", key: "PEND1", name: "PEND-1 title" });
  });

  it("suggests no page for a piece the website doesn't have at all", () => {
    const s = ["01", "02", "03", "04", "05"].map((d) => raw(`2026-06-${d}`, [line("NEW-1"), line("NEW-2")], { channel: "online" }));
    const r = buildPairings(input({ sales: read([...fixture().sales, ...s]) }));
    expect(r.basket.products.some((p) => p.a.key === "NEW1")).toBe(true);
    expect(r.crossSells.some((c) => c.from.key === "NEW1" || c.from.key === "NEW2")).toBe(false);
  });

  it("flags nothing for a category none of whose pieces has a stock reading", () => {
    const f = fixture();
    // Earrings are only on the website: their stock isn't read anywhere.
    const catalog = f.catalog
      .filter((e) => !((e.type === "inventory.counted" || e.type === "inventory.received") && (e.payload as { sku: string }).sku === "EAR-1"))
      .map((e) => (e.type === "product.updated" && (e.payload as { productId: string }).productId === "p:EAR-1" ? { ...e, payload: { ...e.payload, title: "Diamond stud earrings" } } : e));
    const r = buildPairings(input({ catalog: read(catalog) }));
    // The earrings are still a category, from the listing's words, with the pendant: only their stock is unknown.
    expect([r.stockKnown, r.basket.categories.map((c) => c.a.key), r.stock]).toEqual([true, ["earrings"], []]);
  });

  it("puts the bigger stock flag first", () => {
    const f = fixture();
    // A second pair of earrings, $100, sold alone twice and out too: the earrings category's average price drops.
    const extra = [sale("2026-06-20", ["EAR-1"]), raw("2026-07-01", [line("EAR-2", 10_000)]), raw("2026-07-02", [line("EAR-2", 10_000)])];
    const catalog = [...f.catalog, stored("r-ear2", "inventory.received", "2026-02-01T15:00:00.000Z", { sku: "EAR-2", title: "EAR-2 title", category: "earrings", retailPriceCents: 10_000, costCents: 0, quantity: 2 }, "inventory_pos"), stored("c-ear2", "inventory.counted", "2027-01-24T15:00:00.000Z", { sku: "EAR-2", onHand: 0 }, "inventory_pos")];
    // The pendant is out too: four flags, three different values.
    catalog.push(stored("c-pend0", "inventory.counted", "2027-01-24T16:00:00.000Z", { sku: "PEND-1", onHand: 0 }, "inventory_pos"));
    const r = buildPairings(input({ sales: read([...f.sales, ...extra]), catalog: read(catalog) }));
    const values = r.stock.map((x) => x.valueCents);
    expect(values.length).toBe(4);
    expect(new Set(values).size).toBe(3);
    expect(values).toEqual([...values].sort((a, b) => b - a));
  });

  it("says the headline, the brief and the facts from the first of each when there is only one", () => {
    const r = buildPairings(input());
    const one = { ...r, crossSells: r.crossSells.slice(0, 1), basket: { ...r.basket, categories: [] } };
    expect(pairingsLine(one)).toContain(`Sells together: ${r.basket.products[0]!.a.name} + `);
    expect(pairingsLine(one)).toContain("Top cross-sell: show ");
    expect(briefPairings(one, "2027-01-25")!.topCrossSell).toEqual({ id: r.crossSells[0]!.id, valueCents: r.crossSells[0]!.valueCents });
    expect(pairingFacts(one).map((x) => x.value)).toEqual([6, r.crossSells[0]!.valueCents, 6]);
    // The text lists the top category pair and the top follow-on.
    expect(r.text).toContain("\n- earrings + pendant: 6 of 44 visits together, lift 3.3 (");
    expect(r.text).toContain("\n- engagement ring → wedding band: 6 customers");
  });

  it("answers a pairings question with a real 0 when sales are connected and none came in", () => {
    const facts = { now: NOW, enabled: ["inventory_pos"], scheduled: ["inventory_pos"], skipped: [], webhooks: [], runs: [{ id: "inventory_pos", outcome: "succeeded" as const, finishedAt: NOW }], imported: { inventory_pos: NOW } };
    const coverage = instanceCoverage(facts).feeds.sales;
    const q = "What sells with this pendant?";
    const clock = { now: new Date(NOW), timeZone: TZ };
    const a = answerQuestion(q, routeQuestion(q, clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, coverage, pairings: buildPairings(input({ sales: read([]) })) });
    expect([a.status, a.text.split("\n")[0]]).toEqual(["answered", "0 sales have come in, so nothing is known to sell together yet."]);
  });

  it("judges coincidences across the halves, from the first day to the last", () => {
    const v = (day: string, skus: string[], id: string) => raw(day, skus.map((x) => line(x)), {}, id);
    const filler = Array.from({ length: 20 }, (_, i) => v(`2026-0${3 + (i % 6)}-0${1 + (i % 9)}`, [`F${i}`], `fill${i}`));
    // 2026-01-01 to 2026-12-31: halves split at 2026-07-02. A + B twice from the first day, again on the split day;
    // C + D twice in the first half, never again; E + G together once in the first half: under 2, not judged.
    // P + Q twice in the first half and once more only on the last day.
    const s = [v("2026-01-01", ["A-1", "B-1"], "ab1"), v("2026-02-01", ["A-1", "B-1"], "ab2"), v("2026-07-02", ["A-1", "B-1"], "ab3"), v("2026-02-02", ["P-1", "Q-1"], "pq1"), v("2026-02-03", ["P-1", "Q-1"], "pq2"), v("2026-12-31", ["P-1", "Q-1"], "pq3"), v("2026-03-01", ["C-1", "D-1"], "cd1"), v("2026-03-02", ["C-1", "D-1"], "cd2"), v("2026-03-03", ["E-1", "G-1"], "eg1"), ...filler];
    const visits = visitsFromSales(s, TZ, () => "other");
    const c = pairingCoincidences(visits, "2026-01-01", "2026-12-31");
    expect(c.judged.sort((x, y) => Number(x.held) - Number(y.held))).toEqual([{ count: 2, held: false }, { count: 2, held: true }, { count: 2, held: true }]);
    expect(c.coincidences).toEqual([2]);
    // Exactly 1.5 is above chance, in both halves: 6 visits each, A + B twice, B alone twice, two others.
    const half = (m: string, other: string) => [v(`2026-${m}-01`, ["A-1", "B-1"], `x${m}1`), v(`2026-${m}-02`, ["A-1", "B-1"], `x${m}2`), v(`2026-${m}-03`, ["B-1"], `x${m}3`), v(`2026-${m}-04`, ["B-1"], `x${m}4`), v(`2026-${m}-05`, [`${other}-1`], `x${m}5`), v(`2026-${m}-06`, [`${other}-2`], `x${m}6`)];
    const exact = pairingCoincidences(visitsFromSales([...half("02", "X"), ...half("09", "Y")], TZ, () => "other"), "2026-01-01", "2026-12-31");
    expect(exact.judged).toEqual([{ count: 2, held: true }]);
    // Under it in the first half (A alone 8 more times), the pair isn't judged at all.
    const under = [...half("02", "X"), ...Array.from({ length: 8 }, (_, i) => v(`2026-03-0${i + 1}`, ["A-1"], `u${i}`))];
    expect(pairingCoincidences(visitsFromSales(under, TZ, () => "other"), "2026-01-01", "2026-12-31").judged).toEqual([]);
  });
});
