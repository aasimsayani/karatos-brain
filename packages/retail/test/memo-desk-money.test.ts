import { describe, expect, it } from "vitest";
import type { MoneyListAction, MoneyResultRecord, StoredEvent } from "@karatos/core";
import { buildMemoDesk, buildMoneyList, buildSalesPace, memoForMoneyList, MONEY_RESULT_RULES, opportunityId, readMoneyOutcomes, resultNeeds, resultNeedsAny, settleMoneyResults } from "../src/index.js";
import { memoInput, NOW, ORG, otbPlan, productsRead, TZ } from "./memo-desk-fixture.js";

/** The memo desk on the money list, and money list results following its entries. Figures from memo-desk-fixture.ts. */

const none = { events: [], truncated: false };
const DAY = 86_400_000;
const T0 = Date.parse(NOW);
const iso = (ms: number) => new Date(ms).toISOString();
const pace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2027-01-01", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });
const list = (over: Partial<Parameters<typeof buildMoneyList>[0]> = {}) =>
  buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: pace(), sales: [], products: none, deals: none, signals: [], leads: null, limit: 100, ...over });
const memo = (over: Parameters<typeof memoInput>[0] = {}) => memoForMoneyList(buildMemoDesk(memoInput(over)));

describe("the memo desk on the money list", () => {
  it("lists each overdue return at its memo cost and each top conversion at its margin, overdue first", () => {
    const l = list({ memo: memo() });
    const ops = l.items.flatMap((i) => i.opportunities).filter((o) => o.source === "memo_action");
    expect(ops.map((o) => [o.record.id, o.baseCents, o.rate, o.valueCents, o.urgency.level])).toEqual([
      ["M-2|", 40_000, 1, 40_000, "overdue"],
      ["M-1|", 150_000, 0.5, 75_000, "this_week"],
    ]);
    const [ret, buy] = ops;
    expect(ret!.record).toEqual({ kind: "memo_piece", id: "M-2|", system: null });
    expect(ret!.why).toBe("M-2 (M-2 piece) is on memo from Example Memo Co and was due back on 2026-12-14 (estimated), with no sales, appointments or quotes since it came in on 2026-10-15.");
    expect(ret!.nextStep).toBe("Send M-2 back to Example Memo Co by 2026-12-14. KaratOS sends nothing back itself.");
    expect(ret!.formula).toBe("$400.00 at memo cost (1 × $400.00 at cost = $400.00) × 100% (of the memo cost, not spent once the piece goes back) = $400.00");
    expect(buy!.why).toBe("M-1 (M-1 piece) is on memo from Example Gem House and sells: 1 unit sold while on memo; 1 unit of it sold in the last 28 days.");
    expect(buy!.nextStep).toContain("KaratOS buys nothing itself.");
    expect(buy!.formula).toContain("margin gained (1 × ($2,500.00 − $1,000.00) = $1,500.00, a 60% margin)");
    const d = buildMemoDesk(memoInput());
    expect(ret!.id).toBe(opportunityId("memo_action", `return:${d.pieces[0]!.id}`));
    expect(buy!.id).toBe(opportunityId("memo_action", `convert:${d.pieces[1]!.id}`));
    expect(l.sources.find((s) => s.source === "memo_action")).toMatchObject({ available: true, opportunities: 2, valueCents: 115_000 });
  });

  it("names a conversion's draw on open to buy, and leaves one past the budget out", () => {
    const inside = list({ memo: memo({ products: productsRead([], { ring: 3 }), openToBuy: otbPlan({ ring: 200_000 }) }) });
    const ops = inside.items.flatMap((i) => i.opportunities).filter((o) => o.source === "memo_action");
    expect(ops.map((o) => [o.record.id, o.valueCents])).toEqual([
      ["M-2|", 40_000],
      ["M-1|", 75_000],
      ["M-4|", 45_000],
    ]);
    expect(ops[1]!.why).toContain(", inside 2027-01's ring open to buy ($1,000.00 left after it).");
    const past = memo({ products: productsRead([], { ring: 3 }), openToBuy: otbPlan({ ring: 120_000 }) });
    expect(past.conversions.map((p) => p.sku)).toEqual(["M-1"]);
  });

  it("keeps an entry marked done out while the piece is on memo", () => {
    const m = memo();
    const first = list({ memo: m });
    const ret = first.items.flatMap((i) => i.opportunities).find((o) => o.source === "memo_action")!;
    const done: MoneyListAction = { organizationId: ORG, opportunityId: ret.id, itemId: first.items.find((i) => i.opportunities.includes(ret))!.id, state: "done", until: null, actor: "Store", note: null, recordedAt: NOW };
    const again = list({ memo: m, actions: [done] });
    expect(again.items.flatMap((i) => i.opportunities).filter((o) => o.source === "memo_action").map((o) => o.record.id)).toEqual(["M-1|"]);
  });

  it("says the source wasn't read when the desk isn't wired, and read with nothing when there is no memo", () => {
    const by = (l: ReturnType<typeof list>) => Object.fromEntries(l.sources.map((s) => [s.source, s.available]));
    expect(by(list()).memo_action).toBe(false);
    expect(by(list({ memo: null })).memo_action).toBe(true);
    expect(by(list({ memo: { today: "2027-01-01", returns: [], conversions: [] } })).memo_action).toBe(true);
  });
});

describe("money list results for the memo desk", () => {
  let n = 0;
  const ev = (source: string, type: string, at: number, payload: Record<string, unknown>): StoredEvent => ({ id: `r${++n}`, organizationId: ORG, source, type, occurredAt: iso(at), receivedAt: iso(at), idempotencyKey: `k${n}`, payload, payloadClearedAt: null }) as StoredEvent;
  const record = (recordId: string, recordKind = "memo_piece"): MoneyResultRecord =>
    ({ organizationId: ORG, opportunityId: `mop_${recordId}`, itemId: `ml_${recordId}`, source: "memo_action", recordKind, recordId, recordSystem: null, customerRef: null, baseCents: 40_000, valueCents: 40_000, firstShownAt: iso(T0), lastShownAt: iso(T0), doneAt: iso(T0), status: "open", outcome: null, settledAt: null }) as MoneyResultRecord;
  const done = (r: MoneyResultRecord): MoneyListAction => ({ organizationId: ORG, opportunityId: r.opportunityId, itemId: r.itemId, state: "done", until: null, actor: "Store", note: null, recordedAt: r.doneAt! });

  it("follows an entry by the piece leaving memo, by its SKU or its memo number", () => {
    expect(MONEY_RESULT_RULES.memo_action).toEqual({ outcomes: ["memo_left"], match: "memo" });
    expect(resultNeeds(record("M-3|MEMO-9"), (x) => x)).toEqual(["sku:M-3"]);
    expect(resultNeedsAny(record("M-3|MEMO-9"), (x) => x)).toEqual([["sku:M-3"], ["memo:MEMO-9"]]);
    expect(resultNeedsAny(record("M-2|"), (x) => x)).toEqual([["sku:M-2"]]);
    expect(resultNeeds(record("M-2|", "product"), (x) => x)).toBeNull();
    expect(resultNeedsAny(record("M-2", "memo_piece"), (x) => x)).toBeNull();
    const events = [
      ev("supplier_invoices", "memo.settled", T0 + DAY, { memoId: "MEMO-9", outcome: "returned" }),
      ev("supplier_invoices", "memo.settled", T0 + DAY, { outcome: "returned" }),
      ev("inventory_pos", "inventory.received", T0 + 2 * DAY, { sku: "M-1", onMemo: false }),
      ev("inventory_pos", "inventory.received", T0 + 2 * DAY, { sku: "M-7", onMemo: true }),
      ev("inventory_pos", "inventory.adjusted", T0 + 3 * DAY, { sku: "M-2", delta: -1, reason: "returned_to_vendor" }),
      ev("inventory_pos", "inventory.adjusted", T0 + 3 * DAY, { sku: "M-4", delta: 1, reason: "returned_to_vendor" }),
      ev("inventory_pos", "inventory.adjusted", T0 + 3 * DAY, { sku: "M-4", delta: -1, reason: "damaged" }),
    ];
    const outcomes = readMoneyOutcomes({ sales: [], signals: [], events }).filter((o) => o.kind === "memo_left");
    expect(outcomes.map((o) => o.keys)).toEqual([["memo:MEMO-9"], ["sku:M-1"], ["sku:M-2"]]);
    const records = [record("M-3|MEMO-9"), record("M-1|"), record("M-2|"), record("M-4|")];
    const settled = settleMoneyResults({ now: iso(T0 + 5 * DAY), records, actions: records.map(done), outcomes, windowDays: 30 }).records;
    expect(settled.map((r) => [r.recordId, r.status, r.outcome?.kind ?? null, r.outcome?.cents ?? null])).toEqual([
      ["M-3|MEMO-9", "converted", "memo_left", 0],
      ["M-1|", "converted", "memo_left", 0],
      ["M-2|", "converted", "memo_left", 0],
      ["M-4|", "open", null, null],
    ]);
  });

  it("doesn't count the piece leaving memo before the entry was marked done", () => {
    const events = [ev("inventory_pos", "inventory.adjusted", T0 - DAY, { sku: "M-2", delta: -1, reason: "returned_to_vendor" })];
    const outcomes = readMoneyOutcomes({ sales: [], signals: [], events });
    const r = record("M-2|");
    expect(settleMoneyResults({ now: iso(T0 + 5 * DAY), records: [r], actions: [done(r)], outcomes, windowDays: 30 }).records[0]).toMatchObject({ status: "open", outcome: null });
  });
});
