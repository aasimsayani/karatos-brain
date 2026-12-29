import { describe, expect, it } from "vitest";
import type { MoneyListAction, MoneyResultRecord, StoredEvent } from "@karatos/core";
import { agedRecordId, buildMoneyList, buildOpenToBuy, buildSalesPace, MONEY_RESULT_RULES, opportunityId, otbForMoneyList, readMoneyOutcomes, resultNeedsAny, settleMoneyResults, type MoneyOutcome, type ProductCallout } from "../src/index.js";
import { NOW, ORG, otbInput, TZ } from "./open-to-buy-fixture.js";

/** Open to buy on the money list, and money list results following its entries. Figures from open-to-buy-fixture.ts. */

const none = { events: [], truncated: false };
const DAY = 86_400_000;
const T0 = Date.parse(NOW);
const iso = (ms: number) => new Date(ms).toISOString();
const pace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-01", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });
const otb = () => otbForMoneyList(buildOpenToBuy(otbInput()));
const list = (over: Partial<Parameters<typeof buildMoneyList>[0]> = {}) =>
  buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: pace(), sales: [], products: none, deals: none, signals: [], leads: null, limit: 100, ...over });

describe("open to buy on the money list", () => {
  it("lists the reorders inside the budget at their retail value, and the largest aged category at its cost", () => {
    const l = list({ openToBuy: otb() });
    const ops = l.items.flatMap((i) => i.opportunities);
    const reorders = ops.filter((o) => o.source === "otb_reorder");
    expect(reorders.map((o) => [o.record.id, o.baseCents, o.rate, o.valueCents])).toEqual([
      ["R-1", 200_000, 0.5, 100_000],
      ["E-1", 100_000, 0.5, 50_000],
      ["E-2", 60_000, 0.5, 30_000],
    ]);
    const aged = ops.find((o) => o.source === "aged_stock")!;
    expect(aged.record).toEqual({ kind: "aged_stock", id: "pendant|P-1|P-3|P-2", system: null });
    expect([aged.baseCents, aged.rate, aged.valueCents]).toEqual([107_800, 0.25, 26_950]);
    expect(aged.why).toContain("$1,078.00 at cost is tied up in 3 aged pendant pieces (7 units)");
    expect(aged.nextStep).toContain("KaratOS changes no price.");
    expect(aged.id).toBe(opportunityId("aged_stock", "pendant:2027-01"));
    expect(reorders[0]!.formula).toBe("$2,000.00 at retail (2 × $400.00 cost = $800.00; at retail 2 × $1,000.00 = $2,000.00) × 50% (of a reorder's retail value is sold once it is back in stock) = $1,000.00");
    const by = Object.fromEntries(l.sources.map((s) => [s.source, s]));
    expect(by.otb_reorder).toMatchObject({ available: true, opportunities: 3, valueCents: 180_000 });
    expect(by.aged_stock).toMatchObject({ available: true, opportunities: 1, valueCents: 26_950 });
  });

  it("leaves a piece product performance or the season plan already lists to theirs", () => {
    const restock = { id: "ppc_e1", kind: "restock", piece: "E-1", title: "E-1", skus: ["E-1"], why: "w", nextStep: "n", baseCents: 10_000, baseLabel: "b", rate: 0.5, rateName: "productRestock", rateLabel: "r", valueCents: 5_000, formula: "f", daysOfCover: 3, onHand: 3, units28: 4, priceCents: 50_000, alsoRaisedBy: [], eventIds: [] } as unknown as ProductCallout;
    const l = list({ openToBuy: otb(), productPerformance: { push: [], restock: [restock] } });
    const ops = l.items.flatMap((i) => i.opportunities);
    expect(ops.filter((o) => o.source === "otb_reorder").map((o) => o.record.id)).toEqual(["R-1", "E-2"]);
    expect(ops.filter((o) => o.source === "product_restock").map((o) => o.record.id)).toEqual(["E-1"]);
  });

  it("stays done for the month once marked", () => {
    const first = list({ openToBuy: otb() });
    const item = first.items.find((i) => i.opportunities.some((o) => o.record.id === "R-1"))!;
    const r1 = item.opportunities.find((o) => o.record.id === "R-1")!;
    const actions: MoneyListAction[] = [{ organizationId: ORG, opportunityId: r1.id, itemId: item.id, state: "done", until: null, actor: "Store", note: null, recordedAt: NOW }];
    const again = list({ openToBuy: otb(), actions });
    expect(again.items.flatMap((i) => i.opportunities).map((o) => o.record.id)).not.toContain("R-1");
    expect(again.hidden.done).toBe(1);
  });

  it("isn't read when absent, and reads nothing when null", () => {
    const by = (l: ReturnType<typeof list>) => Object.fromEntries(l.sources.map((s) => [s.source, s.available]));
    expect(by(list()).otb_reorder).toBe(false);
    expect(by(list({ openToBuy: null })).otb_reorder).toBe(true);
    expect(by(list({ openToBuy: null })).aged_stock).toBe(true);
  });
});

describe("money list results for open to buy", () => {
  let n = 0;
  const ev = (source: string, type: string, at: number, payload: Record<string, unknown>): StoredEvent => ({ id: `m${++n}`, organizationId: ORG, source, type, occurredAt: iso(at), receivedAt: iso(at), idempotencyKey: `k${n}`, payload, payloadClearedAt: null }) as StoredEvent;
  const record = (source: string, recordKind: string, recordId: string, over: Partial<MoneyResultRecord> = {}): MoneyResultRecord =>
    ({ organizationId: ORG, opportunityId: `mop_${recordId}`, itemId: `ml_${recordId}`, source, recordKind, recordId, recordSystem: null, customerRef: null, baseCents: 0, valueCents: 0, firstShownAt: iso(T0), lastShownAt: iso(T0), doneAt: iso(T0), status: "open", outcome: null, settledAt: null, ...over }) as MoneyResultRecord;
  const done = (r: MoneyResultRecord): MoneyListAction => ({ organizationId: ORG, opportunityId: r.opportunityId, itemId: r.itemId, state: "done", until: null, actor: "Store", note: null, recordedAt: r.doneAt! });

  it("follows a reorder by stock received: a stock system's count going up at a place", () => {
    expect(MONEY_RESULT_RULES.otb_reorder).toEqual({ outcomes: ["stock_received"], match: "sku" });
    const count = (at: number, onHand: number, bin: string | null = null) => ev("cin7", "inventory.counted", at, { sku: "R-1", onHand, location: "Main", bin, batch: null });
    const events = [count(T0 - DAY, 2), count(T0 + DAY, 2), count(T0 + DAY, 4, "B2"), count(T0 + 2 * DAY, 1), count(T0 + 3 * DAY, 5)];
    const outcomes = readMoneyOutcomes({ sales: [], signals: [], events }).filter((o) => o.kind === "stock_received");
    // The new bin's first count is its own first reading; the count falling is no receipt; back up to 5 is.
    expect(outcomes.map((o) => [o.at, o.keys])).toEqual([[T0 + 3 * DAY, ["sku:R-1"]]]);
    const r = record("otb_reorder", "product", "R-1");
    const { records } = settleMoneyResults({ now: iso(T0 + 4 * DAY), records: [r], actions: [done(r)], outcomes, windowDays: 30 });
    expect(records[0]).toMatchObject({ status: "converted", outcome: { kind: "stock_received", cents: 0 } });
  });

  it("follows aged stock by a sale of any piece it names, credited with those pieces' lines", () => {
    expect(MONEY_RESULT_RULES.aged_stock).toEqual({ outcomes: ["sale"], match: "any_sku" });
    const id = agedRecordId("pendant", ["P-1", "P-3", "P-2"]);
    const r = record("aged_stock", "aged_stock", id);
    expect(resultNeedsAny(r, (x) => x)).toEqual([["sku:P-1"], ["sku:P-3"], ["sku:P-2"]]);
    expect(resultNeedsAny(record("aged_stock", "product", id), (x) => x)).toBeNull();
    expect(resultNeedsAny(record("aged_stock", "aged_stock", "pendant"), (x) => x)).toBeNull();
    const sold = (at: number, sku: string, cents: number, other = 0): MoneyOutcome => ({ kind: "sale", ref: `sale:${at}`, at, cents: cents + other, skuCents: { [sku]: cents, "R-1": other }, skuUnits: { [sku]: 1 }, keys: [`sku:${sku}`, ...(other ? ["sku:R-1"] : [])], customers: [] });
    const { records } = settleMoneyResults({ now: iso(T0 + 5 * DAY), records: [r], actions: [done(r)], outcomes: [sold(T0 - DAY, "P-1", 24_000), sold(T0 + DAY, "R-1", 100_000), sold(T0 + 2 * DAY, "P-3", 15_000, 100_000)], windowDays: 30 });
    // The sale before the mark and the one of another piece don't count; P-3's line is credited, not R-1's.
    expect(records[0]).toMatchObject({ status: "converted", outcome: { kind: "sale", cents: 15_000 } });
  });
});
