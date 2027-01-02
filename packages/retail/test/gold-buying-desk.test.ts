import { describe, expect, it } from "vitest";
import { keptFor, type StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksGoldBuying,
  asksPriceCheck,
  briefGoldBuying,
  buildDailyBrief,
  buildGoldBuyingDesk,
  buildMoneyList,
  buildSalesPace,
  DURABLE_FIELDS,
  DURABLE_REPORT_TYPES,
  FEED_IDS,
  FEEDS,
  GOLD_HOLD_DAYS_RANGE,
  GOLD_RULES,
  goldBuyingAnswerText,
  goldBuyingFacts,
  goldBuyingSettings,
  goldFocus,
  goldForMoneyList,
  goldHoldSample,
  MONEY_OUTCOME_MONEY,
  MONEY_RESULT_RULES,
  MONEY_SOURCE_GROUPS,
  readGoldPurchases,
  readGoldSettlements,
  readMoneyOutcomes,
  routeQuestion,
  type GoldBuyingInput,
} from "../src/index.js";
import { goldEvents, NOW, ORG, read, TZ } from "./gold-buying-fixture.js";
import { stored } from "./product-fixture.js";

/** Every figure here is worked out by hand in gold-buying-fixture.ts. */

const desk = (over: Partial<GoldBuyingInput> = {}) => {
  const { records, metals } = goldEvents();
  return buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(records), metals: read(metals), ...over });
};
const none = { events: [], truncated: false };
const emptyPace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-01", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });
const intent = (q: string) => {
  const r = routeQuestion(q, { now: new Date(NOW), timeZone: TZ });
  return r.kind === "intent" ? r.intent : r.kind;
};

describe("the gold buying desk: purchases", () => {
  it("counts grams by metal and karat with their fine grams, the buy margin against that day's melt and the payment mix", () => {
    const d = desk();
    expect(d.status).toBe("ok");
    const p = d.purchases.last30;
    // From 2026-12-04: GP-1, GP-2, GP-3 and GP-5; $300 + $290 + $50 + $100.
    expect(p).toMatchObject({ days: 30, fromDay: "2026-12-04", toDay: "2027-01-02", purchases: 4, paidCents: 74_000 });
    expect(p.byKarat.map((k) => [k.metal, k.karat, k.items, k.grams, k.fineGrams])).toEqual([
      ["gold", 24, 1, 5, 5],
      ["gold", 18, 1, 4, 3],
      ["gold", 14, 1, 10, 5.83],
      ["gold", null, 1, 3, null],
      ["silver", null, 1, 100, 92.5],
    ]);
    expect(p.byMetal).toEqual([
      { metal: "gold", items: 4, grams: 22, fineGrams: 13.83, fineUnknown: 1 },
      { metal: "silver", items: 1, grams: 100, fineGrams: 92.5, fineUnknown: 0 },
    ]);
    // GP-1 $568.00 + GP-2 $321.51 = $889.51 melt; $590.00 paid; (889.51 − 590) ÷ 889.51 = 33.7%. GP-3 (silver spot 8
    // days old) and GP-5 (no karat) aren't valued.
    expect(p.melt).toEqual({ valued: 2, notValued: 2, meltCents: 88_951, paidCents: 59_000, marginCents: 29_951, marginShare: 0.337, formula: "($889.51 melt at each day's spot − $590.00 paid) ÷ $889.51 = 33.7%, over 2 of 4 purchases" });
    expect(p.thin).toMatchObject({ count: 1, overCents: 1_672 });
    expect(p.thin.items[0]).toMatchObject({ purchaseRef: "GP-2", day: "2026-12-22", paidCents: 29_000, meltCents: 32_151, paidShare: 0.902, overCents: 1_672, formula: "$290.00 paid − $321.51 melt × 85% ($273.28) = $16.72 over" });
    expect(p.paymentMix).toEqual([
      { method: "cash", purchases: 2, paidCents: 35_000, share: 0.473 },
      { method: "check", purchases: 1, paidCents: 29_000, share: 0.392 },
      { method: "transfer", purchases: 1, paidCents: 10_000, share: 0.135 },
    ]);
    // 90 and 365 days add GP-4: $12,860.30 melt, $10,500 paid, not thin.
    for (const y of [d.purchases.last90, d.purchases.last365]) {
      expect(y).toMatchObject({ purchases: 5, paidCents: 1_124_000 });
      expect(y.melt).toMatchObject({ valued: 3, meltCents: 1_374_981, paidCents: 1_109_000, marginCents: 265_981, marginShare: 0.193 });
      expect(y.thin.count).toBe(1);
    }
    expect(d.purchases.last365.fromDay).toBe("2026-01-03");
  });

  it("reads each purchase once, at its latest version, and never its seller", () => {
    const { records } = goldEvents();
    const gp2 = records.find((e) => e.payload.purchaseId === "GP-2")!;
    const again = stored("evt_gb_v2", "gold_purchase.completed", "2026-12-23T16:00:00.000Z", { ...gp2.payload, paidCents: 28_000 }, "counter");
    const purchases = readGoldPurchases([...records, again], TZ);
    const p = purchases.find((x) => x.purchaseRef === "GP-2")!;
    expect(p).toMatchObject({ paidCents: 28_000, day: "2026-12-22", eventIds: [gp2.id, "evt_gb_v2"] });
    expect(purchases).toHaveLength(5);
    const text = JSON.stringify(desk());
    expect(text).not.toContain("seller-GP");
    expect(text).not.toContain("sellerId");
    // Malformed records are skipped: no id, no items, a bad time, a cleared payload with nothing kept.
    const bad = [
      stored("b1", "gold_purchase.completed", NOW, { paidCents: 100, items: [{ metal: "gold", karat: 14, weightGrams: 1 }] }),
      stored("b2", "gold_purchase.completed", NOW, { purchaseId: "X", paidCents: 100, items: [{ metal: "tin", weightGrams: 1 }] }),
      stored("b3", "gold_purchase.completed", "not a time", { purchaseId: "Y", paidCents: 100, items: [{ metal: "gold", karat: 14, weightGrams: 1 }] }),
      { ...stored("b4", "gold_purchase.completed", NOW, {}), payloadClearedAt: NOW },
      stored("b5", "gold_purchase.completed", NOW, { purchaseId: "Z", paidCents: 0, items: [{ metal: "gold", karat: 14, weightGrams: 1 }] }),
      stored("b6", "gold_purchase.completed", NOW, { purchaseId: "W", paidCents: 100, items: "none" }),
    ];
    expect(readGoldPurchases(bad, TZ)).toEqual([]);
    const odd = readGoldPurchases([stored("o1", "gold_purchase.completed", NOW, { purchaseId: "O", paidCents: 100, paymentMethod: "barter", items: [{ metal: "gold", karat: 30, weightGrams: 2 }, { metal: "platinum", weightGrams: 1 }] })], TZ)[0]!;
    // A karat over 24 isn't a karat; platinum is 95% fine; a payment method not in the list and an ID not said are not recorded.
    expect(odd.items).toEqual([
      { metal: "gold", karat: null, weightGrams: 2, fineGrams: null },
      { metal: "platinum", karat: null, weightGrams: 1, fineGrams: 0.95 },
    ]);
    expect([odd.paymentMethod, odd.sellerIdVerified, odd.lot]).toEqual([null, null, null]);
  });
});

describe("the gold buying desk: metal on hand", () => {
  it("values what no settlement has yet at today's spot and the refiners' payable, with the oldest and what is past the hold", () => {
    const d = desk();
    expect(d.onHand.items.map((i) => [i.purchaseRef, i.metal, i.lot, i.ageDays, i.fineGrams, i.costCents, i.pastHold, i.sendableOn, i.allocation])).toEqual([
      ["GP-1", "gold", "L-100", 12, 8.83, 30_000, true, "2026-12-31", "lot"],
      // R-7's 4 g settle GP-2 first: 1 of its 5 g, and a fifth of its $290, wait.
      ["GP-2", "gold", null, 11, 1, 5_800, true, "2027-01-01", "oldest_first"],
      ["GP-3", "silver", null, 5, 92.5, 5_000, false, "2027-01-07", "no_lot"],
      ["GP-5", "gold", null, 2, null, null, false, "2027-01-10", "no_lot"],
    ]);
    expect(d.onHand.byMetal).toEqual([
      {
        metal: "gold",
        purchases: 3,
        fineGrams: 9.83,
        fineTroyOunces: 0.316,
        fineUnknown: 1,
        spotCents: 220_000,
        valueAtSpotCents: 69_553,
        payableShare: 0.9,
        payableFrom: "refiners",
        expectedPayableCents: 62_598,
        costCents: 35_800,
        costUnknown: 1,
        estimated: true,
        formula: "9.83 g fine ÷ 31.1034768 = 0.316 oz × $2,200.00 spot = $695.53; × 90% payable (the store's refiners over 365 days) = $625.98",
      },
      {
        metal: "silver",
        purchases: 1,
        fineGrams: 92.5,
        fineTroyOunces: 2.974,
        fineUnknown: 0,
        spotCents: 2_500,
        valueAtSpotCents: 7_435,
        payableShare: 0.97,
        payableFrom: "planning",
        expectedPayableCents: 7_212,
        costCents: 5_000,
        costUnknown: 0,
        estimated: false,
        formula: "92.50 g fine ÷ 31.1034768 = 2.974 oz × $25.00 spot = $74.35; × 97% payable (a planning rate: no settlement to judge by) = $72.12",
      },
    ]);
    expect(d.onHand).toMatchObject({ purchases: 4, valueAtSpotCents: 76_988, expectedPayableCents: 69_810, oldest: { purchaseRef: "GP-1", lot: "L-100", day: "2026-12-21", ageDays: 12 }, estimated: true });
    expect(d.onHand.pastHold).toEqual({ purchases: 2, byMetal: [{ metal: "gold", fineGrams: 9.83 }], valueAtSpotCents: 69_553, expectedPayableCents: 62_598 });
  });

  it("moves the hold with GOLD_HOLD_DAYS, and keeps it in its bounds", () => {
    expect(desk({ settings: { holdDays: 12 } }).onHand.items.filter((i) => i.pastHold).map((i) => i.purchaseRef)).toEqual(["GP-1"]);
    expect(desk({ settings: { holdDays: 0 } }).onHand.pastHold.purchases).toBe(4);
    expect(desk({ settings: { holdDays: 13 } }).onHand.pastHold).toEqual({ purchases: 0, byMetal: [], valueAtSpotCents: 0, expectedPayableCents: 0 });
    expect(goldBuyingSettings()).toEqual({ holdDays: 10 });
    expect(GOLD_HOLD_DAYS_RANGE).toEqual({ min: 0, max: 60 });
    for (const bad of [-1, 61, 2.5, Number.NaN]) expect(() => goldBuyingSettings({ holdDays: bad }), String(bad)).toThrow(RangeError);
    expect(goldBuyingSettings({ holdDays: 60 }).holdDays).toBe(60);
    expect(() => buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: "never", records: none, metals: none })).toThrow(RangeError);
  });

  it("says metal isn't valued, not $0, when no spot reading is recent", () => {
    const { records, metals } = goldEvents();
    const d = buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: "2027-01-20T17:00:00.000Z", records: read(records), metals: read(metals) });
    expect(d.onHand.byMetal.map((r) => [r.metal, r.spotCents, r.valueAtSpotCents, r.expectedPayableCents, r.formula])).toEqual([
      ["gold", null, null, null, null],
      ["silver", null, null, null, null],
    ]);
    expect(d.onHand.valueAtSpotCents).toBeNull();
    expect(d.spot.find((s) => s.metal === "gold")).toMatchObject({ current: false, ageDays: 21 });
    expect(d.missing).toContain("No gold spot reading from the last 7 days, so gold on hand isn't valued: not known, not $0.");
    // No current spot: no send action, whatever the move.
    expect(d.actions.some((a) => a.rule === GOLD_RULES.send)).toBe(false);
  });
});

describe("the gold buying desk: settlements", () => {
  it("gives each lot's realized margin by its purchases or an average cost, the payable and fine-weight checks, by refiner", () => {
    const d = desk();
    expect(d.settlements).toMatchObject({ days: 365, fromDay: "2026-01-03", lines: 2, feeCents: 20_000, feeUnknown: 1, differs: 1, shortFineGrams: 1 });
    expect(d.settlements.averageCost).toEqual([
      { metal: "gold", centsPerFineGram: 5_186.28, fineGrams: 213.83, paidCents: 1_109_000 },
      { metal: "silver", centsPerFineGram: 54.05, fineGrams: 92.5, paidCents: 5_000 },
    ]);
    const [r7, l90] = d.settlements.lots;
    expect(l90).toMatchObject({ refiner: "Example Refining", lot: "L-90", settledOn: "2026-11-25", metals: ["gold"], lines: 1, fineGrams: 199, creditCents: 1_150_000, feeCents: 20_000, netCents: 1_130_000, costCents: 1_050_000, costFrom: "lot", purchases: 1, marginCents: 80_000, marginShare: 0.076, payableShare: 0.899, lowPayable: true, fineWeight: "differs", shortFineGrams: 1 });
    expect(l90!.formula).toBe("$11,300.00 net received − $10,500.00 paid for 1 purchase naming lot L-90 = $800.00 (7.6% of cost)");
    // R-7: 4 g × $51.8628 = $207.45, an estimate; no fees or net on record, so no margin.
    expect(r7).toMatchObject({ refiner: "Second Refining", lot: "R-7", creditCents: 27_500, feeCents: null, netCents: null, costCents: 20_745, costFrom: "average_estimate", purchases: 0, marginCents: null, marginShare: null, payableShare: 0.972, lowPayable: false, fineWeight: "not_checked", formula: null });
    expect(d.settlements.byRefiner.map((r) => [r.refiner, r.lots, r.creditCents, r.feeCents, r.feeUnknown, r.netCents, r.netUnknown, r.costCents, r.marginCents, r.marginShare, r.payableShare, r.lowPayable, r.spotValueCents, r.differs, r.shortFineGrams])).toEqual([
      ["Example Refining", 1, 1_150_000, 20_000, 0, 1_130_000, 0, 1_050_000, 80_000, 0.076, 0.899, true, 1_279_600, 1, 1],
      ["Second Refining", 1, 27_500, 0, 1, null, 1, null, null, null, 0.972, false, 28_293, 0, 0],
    ]);
    expect(d.settlements.byRefiner[1]!.formula).toBe("payable $275.00 credited ÷ $282.93 at spot = 97.2%");
  });

  it("costs a lot with no matching purchase at the average and says so, and credit less fees stands in for a missing net", () => {
    const { records, metals } = goldEvents();
    const withFee = records.map((e) => (e.payload.lineId === "rl-2" ? { ...e, payload: { ...e.payload, feeCents: 500 } } : e));
    const d = buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(withFee), metals: read(metals) });
    const r7 = d.settlements.lots.find((l) => l.lot === "R-7")!;
    // $275 − $5 = $270 net; $270 − $207.45 = $62.55.
    expect(r7).toMatchObject({ netCents: 27_000, marginCents: 6_255, marginShare: 0.302 });
    expect(r7.formula).toBe("$270.00 net received − an estimate: 4.00 g fine gold × $51.86/g average paid = $207.45 = $62.55 (30.2% of cost)");
    expect(d.settlements.byRefiner[1]!.formula).toBe("$270.00 net received − $207.45 paid for the metal in 1 lot (1 costed at the average paid per fine gram: an estimate) = $62.55; payable $275.00 credited ÷ $282.93 at spot = 97.2%");
    expect(d.missing).toContain("1 lot matches no purchase by its lot, so its cost is the average paid per fine gram: an estimate.");
    const lines = readGoldSettlements(withFee);
    expect(lines.map((l) => [l.lineId, l.netKnownCents])).toEqual([
      ["rl-1", 1_130_000],
      ["rl-2", 27_000],
    ]);
    expect(readGoldSettlements([stored("x", "refining.settlement_line_imported", NOW, { lineId: "x", refiner: "R", lot: "L", settledOn: "2026-13-45", metal: "gold", fineGrams: 1 })])).toEqual([]);
  });
});

describe("the gold buying desk: compliance and actions", () => {
  it("states the compliance facts by purchase reference only, never as advice", () => {
    const d = desk();
    expect(d.compliance.last365).toEqual({ days: 365, purchases: 5, unverifiedId: { count: 1, purchaseRefs: ["GP-2"], notRecorded: 0 }, cash: { count: 3, paidCents: 1_085_000, atOrOverLine: 1, purchaseRefs: ["GP-4"] } });
    expect(d.compliance.last30.cash).toEqual({ count: 2, paidCents: 35_000, atOrOverLine: 0, purchaseRefs: [] });
    expect(d.compliance.cashLineCents).toBe(1_000_000);
    expect(d.compliance.note).toMatch(/^Facts from the records, not legal advice\./);
    // Exactly $10,000 counts at the line.
    const { records, metals } = goldEvents();
    const at = records.map((e) => (e.payload.purchaseId === "GP-3" ? { ...e, payload: { ...e.payload, paidCents: 1_000_000 } } : e));
    expect(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(at), metals: read(metals) }).compliance.last30.cash.atOrOverLine).toBe(1);
    const under = records.map((e) => (e.payload.purchaseId === "GP-3" ? { ...e, payload: { ...e.payload, paidCents: 999_999 } } : e));
    expect(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(under), metals: read(metals) }).compliance.last30.cash.atOrOverLine).toBe(0);
  });

  it("names each action's rule, evidence and value with its formula", () => {
    const d = desk();
    expect(d.actions.map((a) => [a.rule, a.metal, a.refiner, a.valueCents, a.riseCents, a.purchaseRefs])).toEqual([
      [GOLD_RULES.send, "gold", null, 62_598, 5_691, ["GP-1", "GP-2"]],
      [GOLD_RULES.quote, null, "Example Refining", 90_852, null, []],
      [GOLD_RULES.buyPrice, null, null, 1_672, null, ["GP-2"]],
      [GOLD_RULES.sellerId, null, null, null, null, ["GP-2"]],
    ]);
    const [send, quote, buy, id] = d.actions;
    expect(send!.evidence).toEqual([
      "2 purchases of gold have been held 10 days or more (GOLD_HOLD_DAYS) and no settlement has them.",
      "Gold is up 10% ($2,000.00 to $2,200.00 an ounce) between its two latest readings, 5% or more (METAL_PRICE_MOVE).",
    ]);
    expect(send!.riseFormula).toBe("0.316 oz × ($2,200.00 − $2,000.00) × 90% payable = $56.91");
    expect(quote!.formula).toBe("(97% planning payable − 89.9%) × $12,796.00 at spot over the year's lines = $908.52");
    expect(buy!.formula).toBe("$16.72 paid above 85% of melt = $16.72, saved on the next purchases like them");
    expect(id!.nextStep).toContain("not legal advice");
    expect(id!.nextStep).toContain("your state's hold period for secondhand goods");
    // Spot flat: no send. Gold down: no send.
    const { records, metals } = goldEvents();
    const flat = metals.map((e) => (e.payload.metal === "gold" && e.occurredAt.startsWith("2026-12-30") ? { ...e, payload: { ...e.payload, spotPerTroyOunceCents: 209_000 } } : e));
    expect(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(records), metals: read(flat) }).actions.map((a) => a.rule)).not.toContain(GOLD_RULES.send);
    const down = metals.map((e) => (e.payload.metal === "gold" && e.occurredAt.startsWith("2026-12-30") ? { ...e, payload: { ...e.payload, spotPerTroyOunceCents: 180_000 } } : e));
    expect(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(records), metals: read(down) }).actions.map((a) => a.rule)).not.toContain(GOLD_RULES.send);
    // Just 5% up is a move.
    const five = metals.map((e) => (e.payload.metal === "gold" && e.occurredAt.startsWith("2026-12-30") ? { ...e, payload: { ...e.payload, spotPerTroyOunceCents: 210_000 } } : e));
    expect(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(records), metals: read(five) }).actions[0]!.rule).toBe(GOLD_RULES.send);
  });

  it("is not known, never 0, with nothing on record, and reads the same from what retention keeps", () => {
    const empty = buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: none, metals: none });
    expect(empty.status).toBe("no_data");
    expect(empty.purchases.last30.melt).toMatchObject({ meltCents: null, marginCents: null, marginShare: null, formula: null });
    expect(empty.onHand).toMatchObject({ valueAtSpotCents: null, expectedPayableCents: null, oldest: null });
    expect(empty.text).toBe("No gold purchase or refiner settlement has come in yet, so there is nothing to read gold buying from.");
    expect(empty.missing.slice(0, 2)).toEqual([
      "No gold purchase has come in (gold_purchase.completed, sent to POST /v1/events), so purchases, the buy margin and metal on hand are not known.",
      "No refiner settlement has come in (refiner statements, or refining.settlement_line_imported sent to POST /v1/events), so the realized margin and payable are not known.",
    ]);
    const truncated = buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: { events: [], truncated: true }, metals: { events: [], truncated: true } });
    expect(truncated.missing.slice(0, 2)).toEqual(["More than 50000 purchase and settlement records were found and only the first were read, so the oldest may be missing.", "More than 50000 spot readings were found and only the first were read."]);
    const { records, metals } = goldEvents();
    const kept = (e: StoredEvent): StoredEvent => ({ ...e, payload: {}, payloadClearedAt: NOW, kept: keptFor(DURABLE_FIELDS, e.type, e.payload)! });
    const after = buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(records.map(kept)), metals: read(metals.map(kept)) });
    const before = desk();
    expect(after.text).toBe(before.text);
    expect(after.actions).toEqual(before.actions);
    expect(after.settlements).toEqual(before.settlements);
    // What is kept names no seller and no item description.
    const gp = keptFor(DURABLE_FIELDS, "gold_purchase.completed", records[0]!.payload)!;
    expect(Object.keys(gp).sort()).toEqual(["items", "lot", "paidCents", "paymentMethod", "purchaseId", "sellerIdVerified"]);
    expect(gp.items).toEqual([{ metal: "gold", karat: 24, weightGrams: 200 }]);
    for (const t of ["gold_purchase.completed", "refining.settlement_line_imported", "metal.price_updated"]) expect(DURABLE_REPORT_TYPES).toContain(t);
  });
});

describe("the gold buying desk: brief, money list, results and calibration", () => {
  it("gives the brief a Gold buying section with something to do, only when its feed is shown", () => {
    const d = desk();
    const b = briefGoldBuying(d)!;
    expect(b).toMatchObject({ actions: 4, pastHold: 2, valueAtSpotCents: 76_988 });
    expect(b.text.split("\n")[0]).toBe("4 things to do; on hand $769.88 at spot, 2 purchases past the 10-day hold.");
    expect(b.text).not.toContain("seller-");
    const base = { organizationId: ORG, date: "2027-01-01", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], goldBuying: b } as never;
    const brief = buildDailyBrief(base);
    expect(brief.goldBuying).toBe(b);
    expect(brief.text).toContain("\nGold buying\n4 things to do");
    const feeds = (shown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "gold_buying" ? shown : true, text: `${id}: connected` }])) }) as never;
    expect(buildDailyBrief({ ...(base as object), coverage: feeds(true) } as never).goldBuying).toBe(b);
    expect(buildDailyBrief({ ...(base as object), coverage: feeds(false) } as never).goldBuying).toBeUndefined();
    expect(briefGoldBuying(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: none, metals: none }))).toBeNull();
    // Nothing to do: no section.
    const { records, metals } = goldEvents();
    const calm = records.filter((e) => ["GP-3", "GP-5"].includes(String(e.payload.purchaseId)));
    expect(briefGoldBuying(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read(calm), metals: read(metals) }))).toBeNull();
  });

  it("lists metal past the hold to send as a gold_send entry, keyed by metal and spot day, followed by a settlement", () => {
    const m = goldForMoneyList(desk())!;
    expect(m.sends).toEqual([{ metal: "gold", fineGrams: 9.83, purchases: 2, riseCents: 5_691, riseFormula: "0.316 oz × ($2,200.00 − $2,000.00) × 90% payable = $56.91", spotDay: "2026-12-30", movePercent: 10, eventIds: desk().actions[0]!.eventIds }]);
    expect(goldForMoneyList(buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: none, metals: none }))).toBeNull();
    const list = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, goldBuying: m, limit: 100 });
    const opps = list.items.flatMap((i) => i.opportunities).filter((o) => o.source === "gold_send");
    expect(opps.map((o) => [o.record.kind, o.record.id, o.baseCents, o.rate, o.valueCents, o.customerRef])).toEqual([["gold_metal", "gold", 5_691, 0.5, 2_846, null]]);
    expect(opps[0]!.why).toBe("9.83 g of fine gold from 2 purchases is past the hold (GOLD_HOLD_DAYS) and not yet sent, and gold spot is up 10%.");
    expect(list.sources.find((s) => s.source === "gold_send")).toMatchObject({ opportunities: 1, valueCents: 2_846 });
    const empty = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, goldBuying: null, limit: 100 });
    expect(empty.sources.find((s) => s.source === "gold_send")).toMatchObject({ opportunities: 0 });
    expect(MONEY_RESULT_RULES.gold_send).toEqual({ outcomes: ["metal_settled"], match: "record" });
    expect(MONEY_OUTCOME_MONEY.metal_settled).toBe("collected");
    expect(MONEY_SOURCE_GROUPS.gold_send).toEqual(["refiner"]);
    // A settlement line is an outcome by its metal, at its net, else its credit.
    const out = readMoneyOutcomes({ sales: [], signals: [], events: goldEvents().records }).filter((o) => o.kind === "metal_settled");
    expect(out.map((o) => [o.ref, o.cents, o.keys])).toEqual([
      ["refined:rl-1", 1_130_000, ["gold_metal:gold"]],
      ["refined:rl-2", 27_500, ["gold_metal:gold"]],
    ]);
  });

  it("is a coverage feed of its own, read from the refiner statements and purchases sent in", () => {
    expect(FEEDS.gold_buying).toEqual({ id: "gold_buying", label: "Gold buying", groups: ["refiner"], eventTypes: ["gold_purchase.completed", "refining.settlement_line_imported"] });
    expect(FEEDS.money_list.groups).toContain("refiner");
    expect(FEEDS.money_list.eventTypes).toContain("refining.settlement_line_imported");
  });

  it("samples how long each purchase naming its lot was held until settled, for GOLD_HOLD_DAYS", () => {
    const { records } = goldEvents();
    // GP-4 bought 2026-11-10, its lot settled 11-25: 15 days. GP-1's lot isn't settled; the others name none.
    expect(goldHoldSample(records, TZ, "2026-01-01T00:00:00.000Z", NOW)).toEqual([15]);
    expect(goldHoldSample(records, TZ, "2026-11-11T00:00:00.000Z", NOW)).toEqual([]);
    const early = [...records, stored("e1", "refining.settlement_line_imported", "2026-11-20T00:00:00.000Z", { lineId: "rl-0", refiner: "Example Refining", lot: "L-90", settledOn: "2026-11-20", metal: "gold", fineGrams: 1 }, "refiner_statements")];
    expect(goldHoldSample(early, TZ, "2026-01-01T00:00:00.000Z", NOW)).toEqual([10]);
    const before = [...records, stored("e2", "refining.settlement_line_imported", "2026-11-01T00:00:00.000Z", { lineId: "rl-b", refiner: "Example Refining", lot: "L-90", settledOn: "2026-11-01", metal: "gold", fineGrams: 1 }, "refiner_statements")];
    expect(goldHoldSample(before, TZ, "2026-01-01T00:00:00.000Z", NOW)).toEqual([]);
  });
});

describe("asking about gold buying", () => {
  it("routes gold buying, scrap and refiner questions to the desk", () => {
    for (const q of ["What's our margin on gold buying?", "Are we paying too much for scrap gold?", "How did the refiner settlement go?", "How much gold have we bought?", "What's our buy margin?", "How much metal on hand is waiting for the refiner?", "Which purchases are missing a seller ID?", "Is our refinery payable low?"]) {
      expect(asksGoldBuying(q), q).toBe(true);
      expect(intent(q), q).toBe("gold_buying");
    }
  });

  it("keeps the metals department's other questions, and the rest, where they were", () => {
    const stays: [string, string][] = [
      ["What's the gold price?", "unsupported"],
      ["Any metal findings?", "open_recommendations"],
      ["Is the metals sync working?", "sync_health"],
      ["Is the refiner statements import syncing?", "sync_health"],
      ["What gold pieces sold yesterday?", "sales"],
      ["Which gold pieces are low on stock?", "stock"],
      ["Any recommendations for metals?", "open_recommendations"],
      ["Do we need to reprice for gold?", "price_check"],
      ["Which memo pieces should we buy?", "memo"],
      ["Any new leads about scrap gold?", "leads"],
    ];
    for (const [q, want] of stays) expect(intent(q), q).toBe(want);
    expect(asksGoldBuying("How is the weather?")).toBe(false);
    expect(asksGoldBuying("Which gold pieces should we buy for February?")).toBe(false);
    expect(asksPriceCheck("What's our margin on gold buying?")).toBe(false);
    expect([goldFocus("how did the refiner settlement go?"), goldFocus("which purchases have no seller id?"), goldFocus("what gold is on hand?"), goldFocus("what's our margin on gold buying?"), goldFocus("any cash purchases?")]).toEqual(["refiner", "compliance", "on_hand", "all", "compliance"]);
  });

  it("answers with the desk's cited facts, leading with what was asked, and never a seller", () => {
    const d = desk();
    expect(goldBuyingFacts(d).map((f) => [f.label, f.value, f.unit])).toEqual([
      ["gold and silver purchases, last 30 days", 4, "count"],
      ["paid for metal bought, last 30 days", 74_000, "cents"],
      ["buy margin against melt, last 30 days", 29_951, "cents"],
      ["purchases with metal not yet settled", 4, "count"],
      ["metal on hand at today's spot", 76_988, "cents"],
      ["net received from refiners, last 365 days", 1_130_000, "cents"],
    ]);
    expect(goldBuyingAnswerText(d, "how did the refiner settlement go?").split("\n")[0]).toBe("Example Refining: 1 lot, payable 89.9% (under 90%: get a second quote), fees $200.00, margin $800.00 ($11,300.00 net received − $10,500.00 paid for the metal in 1 lot = $800.00; payable $11,500.00 credited ÷ $12,796.00 at spot = 89.9%).");
    expect(goldBuyingAnswerText(d, "any purchases without seller id?").split("\n")[0]).toBe("Last 365 days: 1 purchase without a verified seller ID (GP-2); 3 cash purchases, 1 at $10,000.00 or more.");
    expect(goldBuyingAnswerText(d, "what gold is on hand?").split("\n")[0]).toBe("gold on hand: 9.83 g fine ÷ 31.1034768 = 0.316 oz × $2,200.00 spot = $695.53; × 90% payable (the store's refiners over 365 days) = $625.98.");
    expect(goldBuyingAnswerText(d, "what's our margin on gold buying?")).toContain("Based on [");
    const route = routeQuestion("What's our margin on gold buying?", { now: new Date(NOW), timeZone: TZ });
    const answer = answerQuestion("What's our margin on gold buying?", route, { organizationId: ORG, timeZone: TZ, now: new Date(NOW), goldBuying: d } as never);
    expect(answer).toMatchObject({ intent: "gold_buying", status: "answered" });
    expect(JSON.stringify(answer)).not.toContain("seller-GP");
    expect(answerQuestion("What's our margin on gold buying?", route, { organizationId: ORG, timeZone: TZ, now: new Date(NOW) } as never)).toMatchObject({ status: "no_data", text: "The gold buying desk isn't set up on this instance." });
    const empty = answerQuestion("What's our margin on gold buying?", route, { organizationId: ORG, timeZone: TZ, now: new Date(NOW), goldBuying: buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: none, metals: none }) } as never);
    expect(empty.status).toBe("no_data");
    const weekly = routeQuestion("What's our margin on gold buying this week?", { now: new Date(NOW), timeZone: TZ });
    const noted = answerQuestion("What's our margin on gold buying this week?", weekly, { organizationId: ORG, timeZone: TZ, now: new Date(NOW), goldBuying: d } as never);
    expect(noted.text).toContain("doesn't narrow it");
  });
});

describe("the gold buying desk: the edges", () => {
  const { records, metals } = goldEvents();
  const buy = (id: string, day: string, items: Record<string, unknown>[], paidCents: number, extra: Record<string, unknown> = { paymentMethod: "check", sellerIdVerified: true }) =>
    stored(`evt_edge_${id}`, "gold_purchase.completed", `${day}T16:00:00.000Z`, { purchaseId: id, items, paidCents, ...extra }, "counter");
  const line = (id: string, payload: Record<string, unknown>) => stored(`evt_edge_${id}`, "refining.settlement_line_imported", `${payload.settledOn as string}T00:00:00.000Z`, { lineId: id, metal: "gold", fineWeightCheck: "not_checked", ...payload }, "refiner_statements");
  const with_ = (...extra: StoredEvent[]) => buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read([...records, ...extra]), metals: read(metals) });

  it("keeps a revised purchase at its first time", () => {
    const gp2 = records.find((e) => e.payload.purchaseId === "GP-2")!;
    const again = stored("evt_gb_v3", "gold_purchase.completed", "2026-12-24T16:00:00.000Z", { ...gp2.payload, paidCents: 28_000 }, "counter");
    expect(readGoldPurchases([...records, again], TZ).find((x) => x.purchaseRef === "GP-2")!.at).toBe(Date.parse("2026-12-22T16:00:00.000Z"));
  });

  it("takes a line's net over its credit less fees, reads no negative fee and no day that isn't YYYY-MM-DD", () => {
    const lines = readGoldSettlements([
      line("n1", { refiner: "R", lot: "L", settledOn: "2026-12-01", fineGrams: 1, creditCents: 1_000, feeCents: 100, netCents: 850 }),
      line("n2", { refiner: "R", lot: "L", settledOn: "2026-12-01", fineGrams: 1, creditCents: 1_000, feeCents: -1 }),
      line("n3", { refiner: "R", lot: "L", settledOn: "+002026-11-25", fineGrams: 1, creditCents: 1_000 }),
    ]);
    expect(lines.map((l) => [l.lineId, l.feeCents, l.netKnownCents])).toEqual([
      ["n1", 100, 850],
      ["n2", null, null],
    ]);
  });

  it("leaves a purchase out of the buy margin when any of its gold has no karat, or its melt rounds to nothing", () => {
    const mixed = buy("GP-8", "2026-12-22", [{ metal: "gold", karat: 14, weightGrams: 10 }, { metal: "gold", weightGrams: 2 }], 20_000);
    const tiny = buy("GP-9", "2026-12-22", [{ metal: "gold", karat: 24, weightGrams: 0.00005 }], 1);
    const m = with_(mixed, tiny).purchases.last30.melt;
    expect([m.valued, m.notValued, m.meltCents, m.paidCents]).toEqual([2, 4, 88_951, 59_000]);
  });

  it("lists the thin purchases largest over first", () => {
    // GP-7 2026-12-31: 2 g 24k at 12-30's $2,200 = $141.46; 85% is $120.24; $140 paid is $19.76 over, more than GP-2's $16.72.
    const d = with_(buy("GP-7", "2026-12-31", [{ metal: "gold", karat: 24, weightGrams: 2 }], 14_000));
    expect(d.purchases.last30.thin.items.map((t) => [t.purchaseRef, t.overCents])).toEqual([
      ["GP-7", 1_976],
      ["GP-2", 1_672],
    ]);
  });

  it("counts a seller ID not on record apart from one not verified", () => {
    const d = with_(buy("GP-10", "2026-12-30", [{ metal: "silver", weightGrams: 10 }], 500, { paymentMethod: "cash" }));
    expect(d.compliance.last30.unverifiedId).toEqual({ count: 1, purchaseRefs: ["GP-2"], notRecorded: 1 });
  });

  it("settles purchases naming no lot oldest first, and no more than each one holds", () => {
    // Unmatched gold: R-7's 4 g and X-1's 3 g = 7 g. GP-2's 5 g go first, then 2 g of GP-6's 3 g: 1 g of GP-6 is left.
    const d = with_(buy("GP-6", "2026-12-26", [{ metal: "gold", karat: 24, weightGrams: 3 }], 15_000), line("x1", { refiner: "Second Refining", lot: "X-1", settledOn: "2026-12-31", fineGrams: 3, creditCents: 20_000 }));
    expect(d.onHand.items.filter((i) => i.metal === "gold").map((i) => [i.purchaseRef, i.fineGrams, i.allocation])).toEqual([
      ["GP-1", 8.83, "lot"],
      ["GP-6", 1, "oldest_first"],
      // Nothing unmatched is left by GP-5, so nothing can have settled it.
      ["GP-5", null, "no_lot"],
    ]);
  });

  it("reads settlements over the last 365 days only, and a lot's fees only when every line has them", () => {
    const old = line("o1", { refiner: "Example Refining", lot: "L-1", settledOn: "2025-12-01", fineGrams: 10, creditCents: 60_000, feeCents: 500, netCents: 59_500 });
    const split = [line("s1", { refiner: "Second Refining", lot: "R-8", settledOn: "2026-12-31", fineGrams: 1, creditCents: 6_000, feeCents: 100 }), line("s2", { refiner: "Second Refining", lot: "R-8", settledOn: "2026-12-31", fineGrams: 1, creditCents: 6_000 })];
    const d = with_(old, ...split);
    expect(d.settlements.lines).toBe(4);
    expect(d.settlements.lots.map((l) => l.lot)).not.toContain("L-1");
    expect(d.settlements.lots.find((l) => l.lot === "R-8")).toMatchObject({ lines: 2, feeCents: null, netCents: null });
  });

  it("judges a refiner's payable only on lines with a credit, and 90% exactly is not low", () => {
    const noCredit = line("c1", { refiner: "Example Refining", lot: "L-91", settledOn: "2026-11-25", fineGrams: 10 });
    expect(with_(noCredit).settlements.byRefiner.find((r) => r.refiner === "Example Refining")).toMatchObject({ payableShare: 0.899, lowPayable: true, lines: 2 });
    // 1 troy ounce at 11-24's $2,000, credited $1,800: 90.0%.
    const even = line("e1", { refiner: "Third Refining", lot: "T-1", settledOn: "2026-11-25", fineGrams: 31.1034768, creditCents: 180_000 });
    const third = with_(even);
    expect(third.settlements.byRefiner.find((r) => r.refiner === "Third Refining")).toMatchObject({ payableShare: 0.9, lowPayable: false });
    expect(third.settlements.lots.find((l) => l.lot === "T-1")).toMatchObject({ payableShare: 0.9, lowPayable: false });
  });

  it("puts no entry on the money list for a rise that rounds to nothing", () => {
    // 0.01 g of sterling (0.00925 g fine) past the hold, silver up 5%: 0.000297 oz × $1.25 × 97% is under half a cent.
    const bit = stored("evt_edge_s", "gold_purchase.completed", "2026-12-15T16:00:00.000Z", { purchaseId: "GP-S", items: [{ metal: "silver", weightGrams: 0.01 }], paidCents: 1, paymentMethod: "cash", sellerIdVerified: true }, "counter");
    const silver = [stored("evt_edge_p1", "metal.price_updated", "2026-12-29T15:00:00.000Z", { metal: "silver", spotPerTroyOunceCents: 2_500 }, "metals_api"), stored("evt_edge_p2", "metal.price_updated", "2026-12-31T15:00:00.000Z", { metal: "silver", spotPerTroyOunceCents: 2_625 }, "metals_api")];
    const d = buildGoldBuyingDesk({ organizationId: ORG, timeZone: TZ, now: NOW, records: read([bit]), metals: read(silver) });
    expect(d.actions.find((a) => a.rule === GOLD_RULES.send)).toMatchObject({ metal: "silver", riseCents: 0 });
    expect(goldForMoneyList(d)).toEqual({ sends: [] });
  });

  it("leaves stock and pieces questions where they were, and leads with the refiner when one is named", () => {
    expect(asksGoldBuying("What's the buy price on the gold pieces in stock?")).toBe(false);
    expect(asksGoldBuying("What's our buy price on scrap?")).toBe(true);
    expect(goldFocus("Which refiner pays best?")).toBe("refiner");
    expect(intent("Did the refiner statements sync fail?")).toBe("sync_health");
    expect(intent("Any new leads from people buying gold?")).toBe("leads");
  });
});
