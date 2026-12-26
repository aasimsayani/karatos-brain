import { describe, expect, it } from "vitest";
import {
  anotherPiece,
  asksPairings,
  briefPairings,
  buildAudiences,
  buildPairings,
  followOnDue,
  followOnPairs,
  pairingFacts,
  onePiece,
  pairingFocusOf,
  pairingSettings,
  pairingsForMoneyList,
  pairRecordId,
  pairRecordSides,
  PAIRING_MIN_LIFT,
  visitsFromSales,
  visitsFromSignals,
  type PairingInput,
} from "../src/index.js";
import { C, fixture, NOW, ORG, read, sale, signalsOf, TZ } from "./pairing-fixture.js";

/** Pairings, the pure report: the store worked out by hand in pairing-fixture.ts, then each rule's edges. */

const input = (over: Partial<PairingInput> = {}): PairingInput => {
  const f = fixture();
  return { organizationId: ORG, timeZone: TZ, now: NOW, sales: read(f.sales), catalog: read(f.catalog), ...over };
};

describe("pairings: the store worked by hand", () => {
  it("finds the pendant and earrings bought together, with support, confidence and lift, and hides the coincidence", () => {
    const r = buildPairings(input());
    expect([r.status, r.orders, r.visits, r.settings.fromDay, r.settings.toDay]).toEqual(["ok", 44, 44, "2026-01-25", "2027-01-25"]);
    const p = r.basket.products;
    expect(p.map((x) => [x.a.sku, x.b.sku, x.together, x.visits, x.support, x.confidence, x.lift])).toEqual([["EAR-1", "PEND-1", 6, 44, 0.136, { aToB: 0.75, bToA: 0.6 }, 3.3]]);
    expect(p[0]!.formula).toBe("support 6 visits with both / 44 visits = 13.6%; confidence EAR-1 title → PEND-1 title 6 / 8 = 75%, PEND-1 title → EAR-1 title 6 / 10 = 60%; lift 6 × 44 / (8 × 10) = 3.3");
    expect(r.basket.categories.map((x) => [x.a.key, x.b.key, x.together, x.lift])).toEqual([["earrings", "pendant", 6, 3.3]]);
    // CHAIN-1 + BR-1 and necklace + bracelet, twice each: under the minimum, counted and not shown.
    expect(r.basket.hidden).toEqual({ belowMinimum: 2, belowLift: 0 });
    expect(r.formula).toContain("lift = confidence X → Y ÷ (visits with Y ÷ all visits)");
    expect(p[0]!.citation.eventIds).toHaveLength(6);
  });

  it("measures the engagement ring to wedding band follow-on: median 50 days, 40 to 70, 71.4%, lift 2.71", () => {
    const r = buildPairings(input());
    expect(r.followOn.pairs.map((f) => [f.from, f.to, f.buyers, f.followers, f.medianDays, f.fromDays, f.toDays, f.eligible, f.converted, f.rate, f.baseRate, f.lift, f.averagePriceCents])).toEqual([
      ["engagement_ring", "wedding_band", 10, 6, 50, 40, 70, 7, 5, 0.714, 0.263, 2.71, 150_000],
    ]);
    expect(r.followOn.hidden).toEqual({ belowMinimum: 1, belowLift: 0 });
    expect(r.followOn.customers).toBe(22);
    expect(r.followOn.pairs[0]!.formula).toBe("5 of the 7 engagement ring buyers whose first engagement ring was 70 or more days ago bought wedding band within 70 days = 71.4%; a median 50 days later (middle half 40 to 70); 2.71× the 26.3% of all customers who did");
  });

  it("values each cross-sell at the online orders × the attach rate × the partner's price, says the listing link isn't read, and flags the partner out", () => {
    const r = buildPairings(input());
    const cs = r.crossSells.map((c) => [c.level, c.from.key, c.to.key, c.attachRate, c.from.onlineVisits, c.to.averagePriceCents, c.valueCents, c.listing, c.fromLive]);
    expect(cs).toEqual(
      expect.arrayContaining([
        ["product", "PEND1", "EAR1", 0.6, 6, 30_000, 108_000, "not_read", true],
        ["product", "EAR1", "PEND1", 0.75, 4, 40_000, 120_000, "not_read", true],
        ["category", "pendant", "earrings", 0.6, 6, 30_000, 108_000, "not_read", null],
        ["category", "earrings", "pendant", 0.75, 4, 40_000, 120_000, "not_read", null],
      ]),
    );
    expect(cs).toHaveLength(4);
    expect(r.crossSells.map((c) => c.valueCents)).toEqual([120_000, 120_000, 108_000, 108_000]);
    const top = r.crossSells.find((c) => c.level === "product" && c.from.key === "PEND1")!;
    expect(top.formula).toBe("6 online orders with PEND-1 title × 60% attach rate (6 of 10 visits with PEND-1 title also had EAR-1 title) × $300.00 EAR-1 title's average price = $1,080.00");
    expect(top.listingWhy).toContain("not read");
    expect(top.nextStep).toContain("Show EAR-1 title on PEND-1 title's page");
    expect(r.stock.map((x) => [x.level, x.piece.key, x.partner.key, x.onHand, x.valueCents])).toEqual(
      expect.arrayContaining([
        ["product", "PEND1", "EAR1", 0, 180_000],
        ["category", "pendant", "earrings", 0, 180_000],
      ]),
    );
    expect(r.stock).toHaveLength(2);
    // The same ids every time it is worked out.
    expect(buildPairings(input()).crossSells.map((c) => c.id)).toEqual(r.crossSells.map((c) => c.id));
  });

  it("puts e7 in the ready-for-the-next-piece audience, keeps e10 out for consent, and values it members × rate × price", () => {
    const f = fixture();
    const { sales, signals } = signalsOf([...f.sales, ...f.profiles]);
    const a = buildAudiences({ organizationId: ORG, timeZone: TZ, now: NOW, sales, signals, products: read(f.catalog) });
    const seg = a.segments.find((s) => s.id === "ready_for_next_piece")!;
    expect([seg.size, seg.baseCents, seg.valueCents, seg.rate, seg.rateFrom, seg.excluded.no_consent]).toEqual([1, 150_000, 107_100, 0.714, "store", 1]);
    expect(seg.members.map((m) => [m.customer, m.reason, m.baseCents, m.valueCents, m.next])).toEqual([[C("e7"), "follow_on_due", 150_000, 107_100, { from: "engagement_ring", to: "wedding_band", rate: 0.714, boughtOn: "2026-11-26", dueFrom: "2027-01-05", dueTo: "2027-02-04" }]]);
    expect(seg.formula).toBe("1 × 71.4% × $1,500.00 (engagement ring → wedding band) = $1,071.00: members × their pair's measured follow-on rate × the next piece's average price");
    expect(seg.members[0]!.why).toBe("Bought an engagement ring on 2026-11-26, 60 days ago, and no wedding band since; the store's engagement ring buyers buy wedding band a median 50 days later (40 to 70), 71.4% of them.");
    // The pairings report carries the segment's size and value, never its members.
    const r = buildPairings(input({ segment: { id: "ready_for_next_piece", name: seg.name, size: seg.size, baseCents: seg.baseCents, valueCents: seg.valueCents, formula: seg.formula, exportPath: "/v1/audiences/ready_for_next_piece/export.csv" } }));
    expect(r.text).toContain("Ready for the next piece: 1 customer, about $1,071.00");
    expect(r.text).not.toContain("pos_customer");
    // The signals and the events read the same follow-on.
    expect(followOnPairs(visitsFromSignals(sales, TZ, () => "x"), "2027-01-25", pairingSettings()).pairs).toEqual([]);
  });
});

describe("pairings: the brief, the money list and ask", () => {
  it("names the top pair and the segment on Mondays only", () => {
    const r = buildPairings(input({ segment: { id: "ready_for_next_piece", name: "Ready for the next piece", size: 1, baseCents: 150_000, valueCents: 107_100, formula: "f", exportPath: "/v1/audiences/ready_for_next_piece/export.csv" } }));
    const b = briefPairings(r, "2027-01-25")!;
    expect(b.topPair).toMatchObject({ a: "earrings", b: "pendant", together: 6, lift: 3.3 });
    expect(b.segment).toEqual({ size: 1, valueCents: 107_100 });
    expect(b.text.split("\n")[0]).toBe("Top pair: earrings + pendant: 6 of 44 visits together, lift 3.3.");
    expect(b.text).toContain("Ready for the next piece: 1 customer, about $1,071.00.");
    expect(briefPairings(r, "2027-01-26")).toBeNull();
    expect(briefPairings(r, "2027-02-08")).toBeNull();
    // Read this week or next: a week ahead still names it, a week behind doesn't.
    expect(briefPairings(r, "2027-02-01")).not.toBeNull();
    expect(briefPairings(r, "2027-01-18")).toBeNull();
    expect(briefPairings(buildPairings(input({ sales: read([]) })), "2027-01-25")).toBeNull();
  });

  it("gives the money list the cross-sells worth something and the follow-on customers, the most valuable first", () => {
    const r = buildPairings(input());
    const follow = { customer: C("e7"), from: "engagement_ring", to: "wedding_band", boughtOn: "2026-11-26", dueTo: "2027-02-04", baseCents: 150_000, rate: 0.714, why: "w", eventIds: [] };
    const m = pairingsForMoneyList(r, [follow])!;
    expect(m.crossSells.map((c) => c.valueCents)).toEqual([120_000, 120_000, 108_000, 108_000]);
    expect(m.followOns).toEqual([follow]);
    expect(pairingsForMoneyList(buildPairings(input({ sales: read([]) })), [])).toBeNull();
    expect(pairRecordId("product", { key: "EAR1", sku: "EAR-1" }, { key: "PEND1", sku: "PEND-1" })).toBe("sku:EAR-1>sku:PEND-1");
    expect(pairRecordSides("sku:EAR-1>sku:PEND-1")).toEqual(["sku:EAR-1", "sku:PEND-1"]);
    expect(pairRecordSides("category:pendant>category:earrings")).toEqual(["category:pendant", "category:earrings"]);
    expect(pairRecordSides("sku:A>B>sku:C")).toEqual(["sku:A>B", "sku:C"]);
    for (const bad of ["", "sku:A", "x:A>sku:B", "sku:>sku:B", "sku:A>sku:", ">sku:B"]) expect(pairRecordSides(bad), bad).toBeNull();
  });

  it("asks what sells together, and narrows to the piece or category named", () => {
    for (const q of ["What sells with this pendant?", "What should we cross-sell?", "What goes with the PEND-1?", "Which pieces are bought together?", "What do ring buyers buy next?", "Any upsells for earrings?", "What else do customers buy with a chain?"]) expect(asksPairings(q), q).toBe(true);
    for (const q of ["How were sales yesterday?", "What's selling online?", "Should we go with Klaviyo?", "What else do I need to set up?", "Who should we email?"]) expect(asksPairings(q), q).toBe(false);
    const pend = buildPairings(input({ question: "What sells with this pendant?" }));
    expect(pend.focus).toEqual({ level: "category", key: "pendant", name: "pendant" });
    expect(pend.crossSells.map((c) => [c.level, c.from.key])).toEqual(expect.arrayContaining([["category", "pendant"], ["product", "PEND1"]]));
    expect(pend.crossSells).toHaveLength(2);
    expect(pend.followOn.pairs).toEqual([]);
    expect(pend.text.split("\n")[0]).toContain("Sells together with pendant: earrings + pendant");
    const sku = buildPairings(input({ question: "what goes with PEND-1?" }));
    expect(sku.focus).toEqual({ level: "product", key: "PEND1", name: "PEND-1 title" });
    expect(sku.crossSells.map((c) => [c.level, c.from.key])).toEqual(expect.arrayContaining([["product", "PEND1"], ["category", "pendant"]]));
    const ring = buildPairings(input({ question: "What do engagement ring buyers buy next?" }));
    expect(ring.followOn.pairs.map((f) => f.to)).toEqual(["wedding_band"]);
    expect(ring.basket.products).toEqual([]);
    expect(pairingFocusOf("what sells with nothing in particular", new Map())).toBeNull();
    expect(pairingFacts(buildPairings(input())).map((f) => [f.label, f.value])).toEqual([
      ["visits with earrings and pendant (of 44)", 6],
      [expect.stringMatching(/^show .* expected value$/), 120_000],
      ["customers who bought wedding band after engagement ring", 6],
    ]);
  });
});

describe("pairings: edges", () => {
  it("says plainly when nothing has synced, and when nothing pairs", () => {
    const empty = buildPairings(input({ sales: read([]), catalog: read([]) }));
    expect([empty.status, empty.text]).toEqual(["no_data", "Pairings: no sales have synced, so nothing is known to sell together yet."]);
    expect(empty.missing).toEqual(expect.arrayContaining([expect.stringContaining("No point of sale or inventory system"), expect.stringContaining("No website catalog"), expect.stringContaining("Audiences aren't set up")]));
    const lone = buildPairings(input({ sales: read([sale("2026-06-01", ["PEND-1"])]) }));
    expect(lone.text.split("\n")[0]).toBe("Nothing sells together often enough to show: no pair has 5 or more of the 1 visit in the last 365 days with a lift of 1.5 or more.");
    expect(lone.crossSells).toEqual([]);
  });

  it("takes PAIRING_MIN_ORDERS and PAIRING_WINDOW_DAYS, within their bounds", () => {
    expect(buildPairings(input({ settings: { minOrders: 7 } })).basket.products).toEqual([]);
    expect(buildPairings(input({ settings: { minOrders: 7 } })).followOn.pairs).toEqual([]);
    expect(buildPairings(input({ settings: { minOrders: 6 } })).basket.products).toHaveLength(1);
    expect(buildPairings(input({ settings: { minOrders: 2 } })).basket.products.map((p) => p.a.sku)).toEqual(["EAR-1", "BR-1"]);
    // 120 days: from 2026-09-27, only the last two pendant-and-earrings visits.
    const short = buildPairings(input({ settings: { windowDays: 120, minOrders: 2 } }));
    expect([short.settings.fromDay, short.basket.products.map((p) => [p.a.sku, p.together])]).toEqual(["2026-09-27", [["EAR-1", 2]]]);
    for (const bad of [{ minOrders: 1 }, { minOrders: 101 }, { minOrders: 2.5 }, { windowDays: 29 }, { windowDays: 1097 }]) expect(() => pairingSettings(bad), JSON.stringify(bad)).toThrow(RangeError);
    expect(pairingSettings({ minOrders: 2, windowDays: 30 })).toEqual({ minOrders: 2, windowDays: 30 });
    expect(pairingSettings({ minOrders: 100, windowDays: 1096 })).toEqual({ minOrders: 100, windowDays: 1096 });
    expect(() => buildPairings(input({ now: "soon" }))).toThrow(RangeError);
    expect(() => buildPairings(input({ timeZone: "Mars/Base" }))).toThrow(RangeError);
  });

  it("hides a pair bought together often that is no likelier than chance", () => {
    // RING-1 in 9 of 10 visits, PEND-1 in 6: together 5, lift 5 × 10 / (9 × 6) = 0.93.
    const s = [...Array.from({ length: 5 }, (_, i) => sale(`2026-06-0${i + 1}`, ["RING-1", "PEND-1"])), ...Array.from({ length: 4 }, (_, i) => sale(`2026-07-0${i + 1}`, ["RING-1"])), sale("2026-08-01", ["PEND-1"])];
    const r = buildPairings(input({ sales: read(s) }));
    expect(r.basket.products).toEqual([]);
    expect(r.basket.hidden).toEqual({ belowMinimum: 0, belowLift: 2 });
    expect(PAIRING_MIN_LIFT).toBe(1.5);
  });

  it("reads a visit as a known customer's orders on one day, and an order sent twice once", () => {
    const one = sale("2026-06-01", ["PEND-1"], "store", C("v"));
    const two = sale("2026-06-01", ["EAR-1"], "online", C("v"));
    const visits = visitsFromSales([one, two, { ...two, id: "zz-again" }], TZ, () => "x");
    expect(visits).toHaveLength(1);
    expect([visits[0]!.online, visits[0]!.lines.map((l) => [l.sku, l.units]), visits[0]!.eventIds]).toEqual([true, [["EAR-1", 1], ["PEND-1", 1]], [one.id, two.id]]);
    // Without a customer, each order is its own visit; a line without a SKU or units, or a sale without lines, is left out.
    const anon = visitsFromSales([sale("2026-06-01", ["PEND-1"]), sale("2026-06-01", ["EAR-1"]), { ...sale("2026-06-01", ["EAR-1"]), payload: { saleId: "x", channel: "store", totalCents: 1, lines: [{ sku: "", quantity: 1 }, { sku: "A", quantity: 0 }, "junk"] } }], TZ, () => "x");
    expect(anon).toHaveLength(2);
    // Identity matching joins two references of one customer.
    const linked = visitsFromSales([sale("2026-06-01", ["PEND-1"], "store", "a:1"), sale("2026-06-01", ["EAR-1"], "store", "b:2")], TZ, () => "x", () => "same");
    expect(linked).toHaveLength(1);
  });

  it("counts follow-ons only on a later day, counts another of the same category, and leaves out those not due", () => {
    const s = [];
    // Six customers buy a ring, then another ring 10 to 60 days later: a second stack ring.
    for (let i = 0; i < 6; i++) {
      s.push(sale("2026-03-01", ["RING-1"], "store", C(`s${i}`)));
      s.push(sale(new Date(Date.parse("2026-03-01T00:00:00Z") + (10 + 10 * i) * 86_400_000).toISOString().slice(0, 10), ["RING-1"], "store", C(`s${i}`)));
    }
    // A ring and earrings on the same day isn't a follow-on.
    s.push(sale("2026-03-01", ["RING-1", "EAR-1"], "store", C("same")));
    // Twenty who bought earrings once: the base rate to measure against.
    for (let i = 0; i < 20; i++) s.push(sale("2026-04-01", ["EAR-1"], "store", C(`b${i}`)));
    const visits = visitsFromSales(s, TZ, (k) => (k.startsWith("RING") ? "ring" : "earrings"));
    const f = followOnPairs(visits, "2027-01-25", pairingSettings());
    // Lags 10 to 60: median 30, middle half 20 to 50; 5 of the 7 ring buyers bought another within 50 days.
    expect(f.pairs.map((p) => [p.from, p.to, p.followers, p.medianDays, p.fromDays, p.toDays, p.rate])).toEqual([["ring", "ring", 6, 30, 20, 50, 0.714]]);
    // Nobody is due: every ring buyer's latest ring is long past the window. One with a ring 30 days ago is due.
    expect(followOnDue(visits, f.pairs, "2027-01-25", 365)).toEqual([]);
    const recent = visitsFromSales([...s, sale("2026-12-26", ["RING-1"], "store", C("new"))], TZ, (k) => (k.startsWith("RING") ? "ring" : "earrings"));
    const due = followOnDue(recent, f.pairs, "2027-01-25", 365);
    expect(due.map((d) => [d.customer, d.daysSince, d.dueFrom, d.dueTo])).toEqual([[C("new"), 30, "2027-01-15", "2027-02-14"]]);
    expect(due[0]!.why).toContain("and no other ring since; the store's ring buyers buy another ring a median 30 days later");
    // On the window's last day still due; a day past, not.
    expect(followOnDue(recent, f.pairs, "2027-02-14", 365)).toHaveLength(1);
    expect(followOnDue(recent, f.pairs, "2027-02-15", 365)).toHaveLength(0);
    expect(followOnDue(recent, f.pairs, "2027-01-14", 365)).toHaveLength(0);
    // A pair without a rate, or worth nothing, has no one due.
    expect(followOnDue(recent, [{ ...f.pairs[0]!, rate: null }], "2027-01-25", 365)).toEqual([]);
    expect(followOnDue(recent, [{ ...f.pairs[0]!, averagePriceCents: 0 }], "2027-01-25", 365)).toEqual([]);
  });
});

describe("pairings: words", () => {
  it("names one piece and one more of a category in plain English", () => {
    expect([onePiece("pendant"), onePiece("engagement ring"), onePiece("earrings"), onePiece("")]).toEqual(["a pendant", "an engagement ring", "earrings", "a "]);
    expect([anotherPiece("ring"), anotherPiece("earrings")]).toEqual(["another ring", "more earrings"]);
  });
});
