import { describe, expect, it } from "vitest";
import type { MoneyResultRecord, Signal } from "@karatos/core";
import {
  answerQuestion,
  ASK_QUESTIONS,
  buildAudiences,
  buildMoneyList,
  buildPairings,
  buildSalesPace,
  MONEY_RESULT_RULES,
  MONEY_SOURCE_GROUPS,
  AUDIENCE_SEGMENT_GROUPS,
  pairingCoincidences,
  pairingReturnLags,
  pairingsForMoneyList,
  readMoneyOutcomes,
  resultNeeds,
  routeQuestion,
  settleMoneyResults,
  visitsFromSales,
  type AskData,
  type PairingInput,
} from "../src/index.js";
import { C, fixture, NOW, ORG, read, sale, signalsOf, TZ } from "./pairing-fixture.js";

/** Pairings on the money list, followed to their outcomes, and asked about. Figures from pairing-fixture.ts. */

const input = (over: Partial<PairingInput> = {}): PairingInput => {
  const f = fixture();
  return { organizationId: ORG, timeZone: TZ, now: NOW, sales: read(f.sales), catalog: read(f.catalog), ...over };
};
const pace = buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-25", asOf: NOW, recent: read([]), lastYear: read([]), history: read([]), firstSale: null, orders: read([]), checkouts: read([]), stock: read([]), intent: read([]) });
const base = { organizationId: ORG, timeZone: TZ, now: NOW, pace, sales: [], products: read([]), deals: read([]), signals: [], leads: null, limit: 100 };

function followOns() {
  const f = fixture();
  const { sales, signals } = signalsOf([...f.sales, ...f.profiles]);
  const seg = buildAudiences({ organizationId: ORG, timeZone: TZ, now: NOW, sales, signals, products: read(f.catalog) }).segments.find((s) => s.id === "ready_for_next_piece")!;
  return seg.members.map((m) => ({ customer: m.customer, from: m.next!.from, to: m.next!.to, boughtOn: m.next!.boughtOn, dueTo: m.next!.dueTo, baseCents: m.baseCents, rate: m.next!.rate, why: m.why, eventIds: m.eventIds }));
}

const pairingOpps = (pairings: ReturnType<typeof pairingsForMoneyList>) =>
  buildMoneyList({ ...base, pairings })
    .items.flatMap((i) => i.opportunities)
    .filter((o) => o.source === "pairing");

describe("pairings on the money list", () => {
  it("lists each cross-sell and each customer ready for the next piece, valued at its own measured rate, with stable ids", () => {
    const opps = pairingOpps(pairingsForMoneyList(buildPairings(input()), followOns()));
    expect(opps.map((o) => [o.record.kind, o.record.id, o.baseCents, o.rate, o.valueCents, o.rateFrom])).toEqual([
      ["pair", "category:earrings>category:pendant", 160_000, 0.75, 120_000, "store"],
      ["pair", "sku:EAR-1>sku:PEND-1", 160_000, 0.75, 120_000, "store"],
      ["pair", "sku:PEND-1>sku:EAR-1", 180_000, 0.6, 108_000, "store"],
      ["pair", "category:pendant>category:earrings", 180_000, 0.6, 108_000, "store"],
      ["pair", "category:engagement_ring>category:wedding_band", 150_000, 0.714, 107_100, "store"],
    ]);
    const follow = opps[4]!;
    expect(follow.customerRef).toBe(C("e7"));
    expect(follow.urgency.reason).toContain("2027-02-04");
    expect(follow.why).toContain("Bought an engagement ring on 2026-11-26");
    expect(opps[0]!.customerRef).toBeNull();
    expect(opps[0]!.why).toBe("pendant sells with earrings: 6 of 8 visits with earrings also had pendant. Whether earrings pages already show it is not read.");
    const again = pairingOpps(pairingsForMoneyList(buildPairings(input()), followOns()));
    expect(again.map((o) => o.id)).toEqual(opps.map((o) => o.id));
    expect(new Set(opps.map((o) => o.id)).size).toBe(5);
    // Not set up: unavailable; set up with nothing: available, nothing listed.
    expect(buildMoneyList(base).sources.find((s) => s.source === "pairing")).toMatchObject({ available: false });
    expect(buildMoneyList({ ...base, pairings: null }).sources.find((s) => s.source === "pairing")).toMatchObject({ available: true, opportunities: 0 });
    expect(MONEY_SOURCE_GROUPS.pairing).toEqual(["store", "pos"]);
    expect(AUDIENCE_SEGMENT_GROUPS.ready_for_next_piece).toEqual(["store", "pos"]);
  });
});

describe("pairings, followed to their outcome", () => {
  const sig = (kind: string, id: string, value: Record<string, unknown>, eventId: string, observedAt: string): Signal => ({ id: `sig_${kind}_${eventId}_${id}`, organizationId: ORG, kind, subject: { kind: "product", id }, value, confidence: 1, derivedFromEventIds: [eventId], observedAt });
  const categories: Signal[] = [
    sig("inventory.received", "PEND-1", { sku: "PEND-1", category: "pendant" }, "evt_cat_1", "2026-02-01T15:00:00.000Z"),
    sig("inventory.received", "EAR-1", { sku: "EAR-1", category: "earrings" }, "evt_cat_2", "2026-02-01T15:00:00.000Z"),
    sig("inventory.received", "WB-1", { sku: "WB-1", category: "wedding_band" }, "evt_cat_3", "2026-02-01T15:00:00.000Z"),
  ];
  const record = (recordId: string, customerRef: string | null, over: Partial<MoneyResultRecord> = {}): MoneyResultRecord => ({
    organizationId: ORG,
    opportunityId: `mop_${recordId.length.toString(16).padStart(8, "0")}${customerRef ? "1" : "0"}`,
    itemId: `ml_${recordId}`,
    source: "pairing",
    recordKind: "pair",
    recordId,
    recordSystem: null,
    customerRef,
    baseCents: 150_000,
    valueCents: 107_100,
    firstShownAt: "2027-01-25T15:00:00.000Z",
    lastShownAt: "2027-01-25T15:00:00.000Z",
    doneAt: null,
    status: "open",
    outcome: null,
    settledAt: null,
    ...over,
  });
  const outcomesOf = (events: ReturnType<typeof sale>[]) => {
    const { sales } = signalsOf(events);
    return readMoneyOutcomes({ sales, signals: categories, events: [] });
  };

  it("needs one order with both pieces for a cross-sell, and the customer's own next piece for a follow-on", () => {
    const of = (r: string) => r;
    expect(MONEY_RESULT_RULES.pairing).toEqual({ outcomes: ["sale"], match: "pair" });
    expect(resultNeeds({ source: "pairing", recordKind: "pair", recordId: "sku:PEND-1>sku:EAR-1", customerRef: null }, of)).toEqual(["sku:PEND-1", "sku:EAR-1"]);
    expect(resultNeeds({ source: "pairing", recordKind: "pair", recordId: "category:engagement_ring>category:wedding_band", customerRef: C("e7") }, of)).toEqual([`customer:${C("e7")}`, "category:wedding_band"]);
    expect(resultNeeds({ source: "pairing", recordKind: "pair", recordId: "nonsense", customerRef: null }, of)).toBeNull();
    expect(resultNeeds({ source: "pairing", recordKind: "product", recordId: "sku:A>sku:B", customerRef: null }, of)).toBeNull();
  });

  it("credits an order with both pieces, the partner's line only, and not an order with one", () => {
    const both = sale("2027-01-26", ["PEND-1", "EAR-1"], "online");
    const one = sale("2027-01-26", ["PEND-1"], "online");
    const outcomes = outcomesOf([one, both]);
    // An anonymous sale is known by its event; both of its pieces and both of their categories are its keys.
    const pend = outcomes.find((o) => o.ref === `sale:${both.id}`);
    expect(pend?.categoryCents).toEqual({ earrings: 30_000, pendant: 40_000 });
    expect(pend?.keys).toEqual(expect.arrayContaining(["sku:PEND-1", "sku:EAR-1", "category:pendant", "category:earrings"]));
    const r = [record("sku:PEND-1>sku:EAR-1", null, { doneAt: null }), record("category:earrings>category:pendant", null, { opportunityId: "mop_00000002" })];
    const done = [{ organizationId: ORG, opportunityId: r[0]!.opportunityId, itemId: r[0]!.itemId, state: "done" as const, until: null, actor: "Sam", note: null, recordedAt: "2027-01-25T16:00:00.000Z" }];
    const { records } = settleMoneyResults({ records: r, actions: done, outcomes, now: "2027-01-27T15:00:00.000Z", windowDays: 14 });
    expect(records.map((x) => [x.status, x.outcome?.cents ?? null])).toEqual([
      ["converted", 30_000],
      // The same order is credited once: to the entry marked done.
      ["open", null],
    ]);
    // An order with only PEND-1 never settles the cross-sell.
    expect(settleMoneyResults({ records: [r[0]!], actions: done, outcomes: outcomesOf([one]), now: "2027-02-20T15:00:00.000Z", windowDays: 14 }).records[0]!.status).toBe("no_outcome");
  });

  it("credits the customer's own wedding band to their follow-on, and not someone else's", () => {
    const mine = sale("2027-01-26", ["WB-1"], "store", C("e7"));
    const theirs = sale("2027-01-26", ["WB-1"], "store", C("e8"));
    const r = record("category:engagement_ring>category:wedding_band", C("e7"));
    const done = [{ organizationId: ORG, opportunityId: r.opportunityId, itemId: r.itemId, state: "done" as const, until: null, actor: "Sam", note: null, recordedAt: "2027-01-25T16:00:00.000Z" }];
    const won = settleMoneyResults({ records: [r], actions: done, outcomes: outcomesOf([theirs, mine]), now: "2027-01-27T15:00:00.000Z", windowDays: 14 }).records[0]!;
    expect([won.status, won.outcome?.cents, won.outcome?.ref]).toEqual(["converted", 150_000, `order:${(mine.payload as { saleId: string }).saleId}`]);
    const not = settleMoneyResults({ records: [r], actions: done, outcomes: outcomesOf([theirs]), now: "2027-02-20T15:00:00.000Z", windowDays: 14 }).records[0]!;
    expect(not.status).toBe("no_outcome");
  });
});

describe("pairings in ask", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };
  const intent = (q: string) => {
    const r = routeQuestion(q, clock);
    return r.kind === "intent" ? r.intent : r.kind;
  };

  it("routes pairing questions to pairings and keeps the questions before and after it where they were", () => {
    for (const q of ["What sells with this pendant?", "What should we cross-sell?", "What goes with the PEND-1?", "Which pieces are bought together?", "What do engagement ring buyers buy next?"]) expect(intent(q), q).toBe("pairings");
    expect(intent("What sold yesterday?")).toBe("sales");
    expect(intent("Who should we email?")).toBe("audiences");
    expect(intent("What's in stock?")).toBe("stock");
    expect(intent("What should I do today to make money?")).toBe("money_list");
    expect(intent("What do we need for Valentine's Day?")).toBe("season_plan");
    expect(intent("Which products are selling best online?")).toBe("product_performance");
    expect(intent("Is the Shopify sync working?")).toBe("sync_health");
    expect(ASK_QUESTIONS.find((q) => q.intent === "pairings")?.example).toBe("What sells with this pendant?");
  });

  it("answers from the report, narrowed to the piece named, with figures and no customer", () => {
    const pairings = buildPairings(input({ question: "What sells with this pendant?" }));
    const q = "What sells with this pendant?";
    const data: AskData = { organizationId: ORG, timeZone: TZ, generatedAt: NOW, pairings };
    const a = answerQuestion(q, routeQuestion(q, clock), data);
    expect([a.intent, a.status]).toEqual(["pairings", "answered"]);
    expect(a.text).toContain("earrings + pendant");
    expect(a.text).not.toContain("pos_customer");
    expect(a.facts?.[0]).toMatchObject({ value: 6 });
    const none = answerQuestion(q, routeQuestion(q, clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW });
    expect(none.status).not.toBe("answered");
  });
});

describe("pairings calibration", () => {
  it("finds pairs in the first half that didn't hold in the second, and each customer's days to their next purchase", () => {
    const f = fixture();
    const visits = visitsFromSales(read(f.sales).events, TZ, (k) => ({ PEND1: "pendant", EAR1: "earrings", CHAIN1: "necklace", BR1: "bracelet", ER1: "engagement_ring", WB1: "wedding_band", RING1: "ring", WATCH1: "watch" })[k] ?? "other");
    const c = pairingCoincidences(visits, "2026-01-25", "2027-01-25");
    // Halves split at 2026-07-26. First: PEND+EAR 3 (03-05, 04-09, 06-12), CHAIN+BR 1. Second: PEND+EAR 3; CHAIN+BR 1.
    expect(c.judged).toEqual([
      { count: 3, held: true },
      { count: 3, held: true },
    ]);
    expect(c.coincidences).toEqual([]);
    // A pair twice in the first half and never in the second is a coincidence.
    const extra = visitsFromSales([...read(f.sales).events, sale("2026-02-01", ["RING-1", "WATCH-1"]), sale("2026-02-02", ["RING-1", "WATCH-1"])], TZ, () => "x");
    expect(pairingCoincidences(extra, "2026-01-25", "2027-01-25").coincidences).toContain(2);
    const lags = pairingReturnLags(visits, "2026-01-25", "2027-01-25").sort((a, b) => a - b);
    // e1..e6 (30 to 80) and c1, c2 (31).
    expect(lags).toEqual([30, 31, 31, 40, 50, 60, 70, 80]);
  });
});
