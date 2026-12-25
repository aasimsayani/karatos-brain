import { describe, expect, it } from "vitest";
import { keptFor, returnReasonCode, type Signal, type StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksReturns,
  asksWhyReturned,
  briefReturns,
  buildDailyBrief,
  buildMoneyList,
  buildReturnsDesk,
  DURABLE_FIELDS,
  DURABLE_REPORT_TYPES,
  FEEDS,
  FEED_IDS,
  MONEY_RESULT_RULES,
  RETURN_CAUSES,
  RETURN_RATE_ALERT_PERCENT,
  RETURN_RATES,
  RETURN_SAVE_RULES,
  returnRateExcessSample,
  returnsDeskLine,
  returnsDeskSettings,
  returnsFacts,
  returnsForMoneyList,
  returnsWithoutCustomers,
  routeQuestion,
  type ReturnsDesk,
} from "../src/index.js";
import { buildSalesPace } from "../src/index.js";
import { store } from "./harness.js";
import { daysAgo, NOW, ORG, product, returned, returnEvents, returnSignals, sale, TZ } from "./returns-fixture.js";

const none = { events: [], truncated: false };
const DAY_MS = 86_400_000;
const emptyPace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2026-12-26", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });
const list = (over: Record<string, unknown> = {}) =>
  buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, returns: returnsForMoneyList(buildReturnsDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events: returnEvents(), signals: returnSignals() })), limit: 100, ...over });

const desk = (over: { events?: StoredEvent[]; signals?: Signal[]; alertPercent?: number; now?: string } = {}): ReturnsDesk =>
  buildReturnsDesk({ organizationId: ORG, timeZone: TZ, now: over.now ?? NOW, events: over.events ?? returnEvents(), signals: over.signals ?? returnSignals(), ...(over.alertPercent !== undefined ? { settings: { alertPercent: over.alertPercent } } : {}) });

describe("return reasons as codes", () => {
  it("reads the platforms' words and enums into the closed set, and nothing into none", () => {
    expect(returnReasonCode("Too small, needs a 7")).toBe("size");
    expect(returnReasonCode("SIZE_TOO_LARGE")).toBe("size");
    expect(returnReasonCode("Didn't like the look")).toBe("didnt_like");
    expect(returnReasonCode("did not like it")).toBe("didnt_like");
    expect(returnReasonCode("Changed my mind")).toBe("changed_mind");
    expect(returnReasonCode("UNWANTED")).toBe("changed_mind");
    expect(returnReasonCode("It was a gift")).toBe("gift");
    expect(returnReasonCode("Clasp broken on arrival")).toBe("damaged");
    expect(returnReasonCode("DEFECTIVE")).toBe("damaged");
    expect(returnReasonCode("Wrong item sent")).toBe("wrong_item");
    expect(returnReasonCode("Customer request")).toBe("other");
    for (const none of ["", "   ", null, undefined, 42, "!!!"]) expect(returnReasonCode(none)).toBeNull();
  });

  it("looks for damage before size, so a broken clasp on a ring that fit is a repair", () => {
    expect(returnReasonCode("fits fine but the clasp snapped")).toBe("damaged");
    expect(returnReasonCode("a gift, wrong size")).toBe("size");
  });
});

describe("the returns desk", () => {
  it("lists each open return with its best save, the refund at risk and the save's value, worked out by hand", () => {
    const d = desk();
    expect(d.status).toBe("ok");
    expect(d.open.items.map((o) => [o.returnId, o.reasonWords, o.save, o.valueAtRiskCents, o.rateName, o.valueCents])).toEqual([
      ["shopify:refund:r2", "size", "resize", 50_000, "returnResize", 25_000],
      ["square:return:ret6:u1", "damaged", "repair", 20_000, "returnRepair", 12_000],
      ["shopify:refund:r3", "reason not given", "exchange", 50_000, "returnUnknown", 10_000],
      ["shopify:refund:r7", "changed mind", "exchange", 10_000, "returnExchange", 3_000],
    ]);
    expect(d.open).toMatchObject({ count: 4, valueAtRiskCents: 130_000, valueCents: 50_000 });
    expect(d.open.byReason).toMatchObject({ size: 1, damaged: 1, none: 1, changed_mind: 1, gift: 0 });
    const r2 = d.open.items[0]!;
    expect(r2.formula).toBe("$500.00 refund at risk × 50% (of size returns offered a free resize keep the piece) = $250.00");
    expect(r2.customerRef).toBe("shopify:customer:c2");
    expect(r2.id).toMatch(/^ret_[0-9a-f]{16}$/);
    expect(r2.dueAt).toBe(daysAgo(9 - 30));
    expect(r2.why).toContain("RING-1 came back 9 days ago (size): $500.00 refunded. Best save: a free resize.");
  });

  it("gives the same ids every time it is read", () => {
    expect(desk().open.items.map((o) => o.id)).toEqual(desk().open.items.map((o) => o.id));
  });

  it("measures what came of each return: resized, exchanged, credited, refunded, open, and the revenue kept", () => {
    const d = desk();
    expect(d.outcomes.last30).toMatchObject({ returns: 7, counts: { open: 4, refunded: 0, exchanged: 1, resized: 1, credited: 1, repaired: 0 }, atRiskCents: 250_000, refundedCents: 0, keptCents: 115_000, savedShare: 1 });
    expect(d.outcomes.last90).toMatchObject({ returns: 8, counts: { open: 4, refunded: 1, exchanged: 1, resized: 1, credited: 1 }, atRiskCents: 300_000, refundedCents: 50_000, keptCents: 115_000, savedShare: 0.75 });
  });

  it("never counts the original sale as an exchange, and credits one purchase to one return only", () => {
    // c2 buys again only on the sale the ring came from: nothing saves r2.
    expect(desk().open.items.some((o) => o.returnId === "shopify:refund:r2")).toBe(true);
    // A second return by c4 the same day can't take r4's exchange as well.
    const events = [...returnEvents(), sale("shopify", "shopify:order:s40", daysAgo(5), "shopify:customer:c4", "online", [{ sku: "RING-1", quantity: 1, unitPriceCents: 50_000 }]), returned("shopify", "shopify:refund:r8", daysAgo(4), "shopify:order:s40", [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }], { reason: "size" })];
    const d = desk({ events });
    const open = d.open.items.map((o) => o.returnId).filter((id) => id === "shopify:refund:r4" || id === "shopify:refund:r8");
    expect(open).toHaveLength(1);
    expect(d.outcomes.last30.counts.exchanged).toBe(1);
  });

  it("counts a purchase from the same visit, never the returned sale itself, and nothing after now or past the window", () => {
    const back = daysAgo(10);
    const backMs = Date.parse(back);
    const at = (minutes: number) => new Date(backMs + minutes * 60_000).toISOString();
    const one = (extra: StoredEvent[], now = NOW) => {
      const d = desk({
        now,
        events: [
          product("PIN-1", "Pin", "Pins", 30_000),
          // The returned sale rings up an hour before the return: a counter return the same visit, still no save.
          sale("square", "square:order:x0", at(-60), "square:customer:x", "store", [{ sku: "PIN-1", quantity: 1, unitPriceCents: 30_000 }]),
          returned("square", "square:return:x0", back, "square:order:x0", [{ sku: "PIN-1", quantity: 1, refundCents: 30_000 }], { reason: "changed_mind" }),
          ...extra,
        ],
      });
      return d.outcomes.last90.counts;
    };
    expect(one([])).toMatchObject({ open: 1, exchanged: 0 });
    // Another piece rung up 90 minutes before the return, in the same visit: an exchange. Three hours before: not one.
    expect(one([sale("square", "square:order:x1", at(-90), "square:customer:x", "store", [{ sku: "PIN-1", quantity: 1, unitPriceCents: 30_000 }])])).toMatchObject({ open: 0, exchanged: 1 });
    expect(one([sale("square", "square:order:x1", at(-180), "square:customer:x", "store", [{ sku: "PIN-1", quantity: 1, unitPriceCents: 30_000 }])])).toMatchObject({ open: 1, exchanged: 0 });
    // A purchase 5 days after the return, read 3 days after it: not yet, so still open.
    const later = [sale("square", "square:order:x2", daysAgo(5), "square:customer:x", "store", [{ sku: "PIN-1", quantity: 1, unitPriceCents: 30_000 }])];
    expect(one(later, daysAgo(7))).toMatchObject({ open: 1, exchanged: 0 });
    expect(one(later)).toMatchObject({ open: 0, exchanged: 1 });
    // 31 days after the return is past its window: refunded, the purchase isn't its save.
    expect(one([sale("square", "square:order:x3", new Date(backMs + 31 * DAY_MS).toISOString(), "square:customer:x", "store", [{ sku: "PIN-1", quantity: 1, unitPriceCents: 30_000 }])], new Date(backMs + 40 * DAY_MS).toISOString())).toMatchObject({ refunded: 1, exchanged: 0 });
  });

  it("counts store credit once however often its signal is read, and skips a return with no piece", () => {
    const twice = [...returnSignals(), ...returnSignals().filter((s) => s.kind === "sale.credit_redeemed")];
    // r5's credit is $150 against a $200 refund: read twice it would be $300, and keep the whole $200.
    expect(desk({ signals: twice }).outcomes.last30.keptCents).toBe(115_000);
    const empty = [...returnEvents(), returned("shopify", "shopify:refund:r9", daysAgo(1), "shopify:order:s9", [{ sku: "RING-1", quantity: 0, refundCents: 0 }])];
    expect(desk({ events: empty }).open.items.map((o) => o.returnId)).not.toContain("shopify:refund:r9");
    expect(desk({ events: empty }).open.count).toBe(4);
  });

  it("works out return rates by product, category, channel and reason against the period before", () => {
    const p = desk().patterns.last30;
    expect(p.store).toMatchObject({ sold: 32, returned: 7, rate: 0.2188, refundCents: 250_000, previous: { sold: 11, returned: 1, rate: 0.0909 }, changePoints: 12.8 });
    expect(p.byProduct.map((r) => [r.key, r.sold, r.returned, r.rate])).toEqual([
      ["RING-1", 10, 4, 0.4],
      ["NECK-1", 10, 2, 0.2],
      ["EAR-1", 10, 1, 0.1],
    ]);
    expect(p.byCategory.map((r) => [r.key, r.sold, r.returned, r.rate])).toEqual([
      ["rings", 11, 4, 0.3636],
      ["necklaces", 11, 2, 0.1818],
      ["earrings", 10, 1, 0.1],
    ]);
    expect(p.byChannel.map((r) => [r.key, r.sold, r.returned, r.rate])).toEqual([
      ["online", 21, 5, 0.2381],
      ["store", 11, 2, 0.1818],
    ]);
    expect(p.byReason.map((r) => [r.key, r.returned, r.rate, r.shareOfReturns])).toEqual([
      ["size", 3, 0.0938, 0.4286],
      ["none", 1, 0.0313, 0.1429],
      ["damaged", 1, 0.0313, 0.1429],
      ["gift", 1, 0.0313, 0.1429],
      ["changed_mind", 1, 0.0313, 0.1429],
    ]);
    const p90 = desk().patterns.last90;
    expect(p90.store).toMatchObject({ sold: 43, returned: 8 });
    expect(p90.byReason.find((r) => r.key === "size")).toMatchObject({ returned: 4, previous: { sold: 0, returned: 0, rate: null }, changePoints: null });
  });

  it("flags the SKU well above the store's own rate with its likely cause and a listing fix", () => {
    const d = desk();
    expect(d.hotspots).toHaveLength(1);
    const h = d.hotspots[0]!;
    expect(h).toMatchObject({ sku: "RING-1", title: "Solitaire ring", category: "rings", sold: 11, returned: 5, rate: 0.4545, abovePercent: 144.3, refundCents: 250_000, valueCents: 62_500 });
    expect(h.reasons.map((r) => [r.words, r.returned])).toEqual([
      ["size", 4],
      ["reason not given", 1],
    ]);
    expect(h.cause).toBe("size: add a ring sizer or size guide to the listing");
    // A stated reason leads one not given as often: r2 with no reason and r4 damaged leave size 2, not given 2.
    const ring = [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }];
    const tied = [...returnEvents().filter((e) => e.id !== "ret_shopify:refund:r2" && e.id !== "ret_shopify:refund:r4"), returned("shopify", "shopify:refund:r2x", daysAgo(9), "shopify:order:s2", ring), returned("shopify", "shopify:refund:r4x", daysAgo(4), "shopify:order:s4", ring, { reason: "damaged" })];
    const t = desk({ events: tied }).hotspots[0]!;
    expect(t.reasons.map((r) => [r.words, r.returned])).toEqual([["size", 2], ["reason not given", 2], ["damaged", 1]]);
    expect(t.cause).toBe("size: add a ring sizer or size guide to the listing");
    expect(h.nextStep).toBe("Fix the listing for RING-1: add a ring sizer or size guide to the listing.");
    expect(h.formula).toBe("$2,500.00 refunded in 90 days × 25% (of a hotspot's refunds are avoided once its listing says what its returns do) = $625.00");
  });

  it("takes RETURN_RATE_ALERT_PERCENT, bounded, and needs 5 sold", () => {
    expect(desk({ alertPercent: 145 }).hotspots).toEqual([]);
    expect(desk({ alertPercent: 144 }).hotspots.map((h) => h.sku)).toEqual(["RING-1"]);
    expect(returnsDeskSettings().alertPercent).toBe(RETURN_RATE_ALERT_PERCENT);
    for (const bad of [24, 401, 2.5]) expect(() => returnsDeskSettings({ alertPercent: bad })).toThrow(/RETURN_RATE_ALERT_PERCENT/);
    // Four sold is too few, however often it comes back.
    const few = [
      ...returnEvents(),
      ...[1, 2, 3, 4].map((i) => sale("shopify", `shopify:order:x${i}`, daysAgo(10), `shopify:customer:x${i}`, "online", [{ sku: "PIN-9", quantity: 1, unitPriceCents: 5_000 }])),
      ...[1, 2, 3].map((i) => returned("shopify", `shopify:refund:x${i}`, daysAgo(8), `shopify:order:x${i}`, [{ sku: "PIN-9", quantity: 1, refundCents: 5_000 }], { reason: "damaged" })),
    ];
    // PIN-9 comes back 3 of 4 (75%), but four sold is too few to judge; RING-1, at 94% above the store's, still is.
    expect(desk({ events: few, alertPercent: 50 }).hotspots.map((h) => h.sku)).toEqual(["RING-1"]);
    // Five sold is enough: PIN-9 at 3 of 5 (60%) is well above the store's.
    const five = [...few, sale("shopify", "shopify:order:x5", daysAgo(10), "shopify:customer:x5", "online", [{ sku: "PIN-9", quantity: 1, unitPriceCents: 5_000 }])];
    expect(desk({ events: five, alertPercent: 50 }).hotspots.map((h) => h.sku).sort()).toEqual(["PIN-9", "RING-1"]);
    // Once back is no pattern, however far above the store's rate one return puts it: with 200 more units sold, the
    // store's rate is 9 of 248 (3.6%), and PIN-8's 1 of 5 (20%) is over 400% above it.
    const once = [
      ...returnEvents(),
      sale("shopify", "shopify:order:bulk", daysAgo(10), "shopify:customer:bulk", "online", [{ sku: "BULK-1", quantity: 200, unitPriceCents: 1_000 }]),
      ...[1, 2, 3, 4, 5].map((i) => sale("shopify", `shopify:order:y${i}`, daysAgo(10), `shopify:customer:y${i}`, "online", [{ sku: "PIN-8", quantity: 1, unitPriceCents: 5_000 }])),
      returned("shopify", "shopify:refund:y1", daysAgo(8), "shopify:order:y1", [{ sku: "PIN-8", quantity: 1, refundCents: 5_000 }], { reason: "damaged" }),
    ];
    const pin8 = desk({ events: once, alertPercent: 25 });
    expect(pin8.hotspots.map((h) => h.sku)).not.toContain("PIN-8");
    expect(pin8.hotspots.map((h) => h.sku)).toContain("RING-1");
    expect(returnRateExcessSample(once, returnSignals(), daysAgo(90), NOW, NOW).length).toBeGreaterThan(1);
  });

  it("names every likely cause and save rule", () => {
    for (const k of Object.keys(RETURN_SAVE_RULES)) expect(RETURN_CAUSES[k as keyof typeof RETURN_CAUSES]).toMatch(/: /);
    expect(RETURN_SAVE_RULES).toMatchObject({ size: { save: "resize" }, didnt_like: { save: "exchange" }, changed_mind: { save: "exchange" }, gift: { save: "store_credit" }, damaged: { save: "repair" }, none: { rateName: "returnUnknown" } });
  });

  it("says no data with nothing in, and reads a reason given as text by an older export as a code", () => {
    const none = desk({ events: [] });
    expect(none.status).toBe("no_data");
    expect(briefReturns(none)).toBeNull();
    expect(returnsForMoneyList(none)).toBeNull();
    const text = [...returnEvents().filter((e) => e.id !== "ret_shopify:refund:r3"), returned("shopify", "shopify:refund:r3", daysAgo(5), "shopify:order:s3", [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }], { reason: "ring was too big" })];
    expect(desk({ events: text }).open.items.find((o) => o.returnId === "shopify:refund:r3")).toMatchObject({ reason: "size", save: "resize", valueCents: 25_000 });
  });

  it("reads the same desk after retention clears the payloads, from the fields it keeps", () => {
    const events = returnEvents().map((e) => ({ ...e, payload: {}, payloadClearedAt: NOW, kept: keptFor(DURABLE_FIELDS, e.type, e.payload) ?? {} }) as StoredEvent);
    const { generatedAt: _a, ...before } = desk();
    const { generatedAt: _b, ...after } = desk({ events });
    expect(after).toEqual(before);
    // No reason is kept on a payload: it lasts only as the code its signal carries.
    expect(events.filter((e) => Object.hasOwn(e.kept ?? {}, "reason"))).toEqual([]);
    const withoutCodes = desk({ events, signals: returnSignals().filter((s) => !s.kind.endsWith("_reason")) });
    expect(withoutCodes.open.items.map((o) => o.reason)).toEqual([null, null, null, null]);
    for (const t of ["sale.returned", "payment.refund_updated", "sale.completed", "product.updated"]) expect(DURABLE_REPORT_TYPES).toContain(t);
  });
});

describe("the sales department's return signals", () => {
  it("gives store credit spent and each reason's code as signals, never the reason's text", async () => {
    const { memory, send } = store();
    await send("sale.completed", { saleId: "test:order:1", customerId: "test:customer:1", channel: "store", lines: [{ sku: "RING-1", quantity: 1, unitPriceCents: 50_000 }], totalCents: 50_000, payments: [{ method: "card", amountCents: 30_000 }, { method: "gift_card", amountCents: 20_000 }] });
    await send("sale.returned", { saleId: "test:order:1", returnId: "test:return:1", lines: [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }], reason: "Too small for Example Person" });
    await send("sale.returned", { saleId: "test:order:1", returnId: "test:return:2", lines: [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }], reason: "gift" });
    await send("sale.returned", { saleId: "test:order:1", returnId: "test:return:3", lines: [{ sku: "RING-1", quantity: 1, refundCents: 50_000 }] });
    await send("payment.refund_updated", { refundId: "test:refund:1", orderId: "test:order:9", status: "completed", reason: "damaged" });
    await send("payment.refund_updated", { refundId: "test:refund:2", saleId: "test:order:8", status: "completed", reason: "Scratched on arrival" });
    await send("payment.refund_updated", { refundId: "test:refund:3", status: "completed", reason: "damaged" });
    await send("payment.refund_updated", { refundId: "test:refund:4", orderId: "test:order:7", status: "completed" });
    const kinds = ["sale.credit_redeemed", "sale.return_reason", "payment.refund_reason"];
    const got = memory.signals.filter((x) => kinds.includes(x.kind)).map((x) => [x.kind, x.subject.id, x.value]);
    expect(got).toEqual([
      ["sale.credit_redeemed", "test:order:1#credit0", { saleId: "test:order:1", customerId: "test:customer:1", amountCents: 20_000 }],
      ["sale.return_reason", "test:return:1", { returnId: "test:return:1", saleId: "test:order:1", reason: "size" }],
      ["sale.return_reason", "test:return:2", { returnId: "test:return:2", saleId: "test:order:1", reason: "gift" }],
      ["payment.refund_reason", "test:order:9", { orderId: "test:order:9", saleId: null, reason: "damaged" }],
      ["payment.refund_reason", "test:order:8", { orderId: null, saleId: "test:order:8", reason: "damaged" }],
    ]);
    expect(JSON.stringify(got)).not.toContain("Example Person");
  });
});

describe("the returns desk in the brief, the money list, ask and coverage", () => {
  it("gives the brief a Returns section only with an open return or a hotspot", () => {
    const b = briefReturns(desk())!;
    expect(b).toMatchObject({ open: 4, valueAtRiskCents: 130_000, valueCents: 50_000, hotspots: 1, worstSku: "RING-1" });
    expect(b.text).toContain("Hotspot: Solitaire ring (RING-1)");
    const base = { organizationId: ORG, date: "2026-12-25", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], returns: b };
    const brief = buildDailyBrief(base);
    expect(brief.returns).toBe(b);
    expect(brief.text).toContain("\nReturns\nReturns: 4 open returns");
    // Not shown when the store and point of sale aren't connected or synced.
    const feeds = (shown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "returns" ? shown : true, text: `${id}: connected` }])) }) as never;
    expect(buildDailyBrief({ ...base, coverage: feeds(true) }).returns).toBe(b);
    expect(buildDailyBrief({ ...base, coverage: feeds(false) }).returns).toBeUndefined();
    // Nothing open and no hotspot: no section.
    const quiet = desk({ now: daysAgo(-60), alertPercent: 400 });
    expect(quiet.open.count).toBe(0);
    expect(briefReturns(quiet)).toBeNull();
  });

  it("lists each open return once on the money list with a stable id, and the worst hotspot", () => {
    const d = desk();
    const first = list({ returns: returnsForMoneyList(d) });
    const opps = first.items.flatMap((i) => i.opportunities);
    const saves = opps.filter((o) => o.source === "return_save");
    expect(saves.map((o) => [o.record.id, o.baseCents, o.rate, o.valueCents]).sort()).toEqual(
      [
        ["shopify:refund:r2", 50_000, 0.5, 25_000],
        ["square:return:ret6:u1", 20_000, 0.6, 12_000],
        ["shopify:refund:r3", 50_000, 0.2, 10_000],
        ["shopify:refund:r7", 10_000, 0.3, 3_000],
      ].sort(),
    );
    expect(saves[0]!.formula).toMatch(/refund at risk × /);
    const hot = opps.find((o) => o.source === "return_hotspot")!;
    expect(hot).toMatchObject({ record: { kind: "product", id: "RING-1" }, baseCents: 250_000, valueCents: 62_500, customerRef: null });
    const again = list();
    expect(again.items.flatMap((i) => i.opportunities).map((o) => o.id).sort()).toEqual(opps.map((o) => o.id).sort());
    // Marking one done hides it, and its results rule follows an exchange, store credit or a repair, never a refund.
    const marked = list({ actions: [{ organizationId: ORG, opportunityId: saves[0]!.id, itemId: "ml_0", state: "done", until: null, actor: "staff", note: null, recordedAt: NOW }] });
    expect(marked.hidden.done).toBe(1);
    expect(MONEY_RESULT_RULES.return_save).toEqual({ outcomes: ["sale", "credit_redeemed", "resize_repair", "repair_received"], match: "customer" });
    expect(MONEY_RESULT_RULES.return_hotspot).toEqual({ outcomes: ["listing_live"], match: "sku" });
    expect(first.rates.returnResize).toEqual(RETURN_RATES.returnResize);
    // The hotspot keeps its id all week (Saturday the 26th and the Monday before it), and gets a new one the next.
    const at = (now: string) => buildMoneyList({ organizationId: ORG, timeZone: TZ, now, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, returns: returnsForMoneyList(buildReturnsDesk({ organizationId: ORG, timeZone: TZ, now, events: returnEvents(), signals: returnSignals() })), limit: 100 }).items.flatMap((i) => i.opportunities).find((o) => o.source === "return_hotspot")?.id;
    expect(at(daysAgo(5))).toBe(hot.id);
    expect(at(daysAgo(-3))).not.toBe(hot.id);
    // Read with nothing open and no hotspot, both sources are available with nothing to do; not read, neither is.
    const quiet = list({ returns: { open: [], hotspot: null, rates: RETURN_RATES } });
    expect(quiet.sources.filter((s) => s.source.startsWith("return_")).map((s) => [s.source, s.available, s.opportunities])).toEqual([
      ["return_save", true, 0],
      ["return_hotspot", true, 0],
    ]);
    expect(list({ returns: undefined }).sources.filter((s) => s.source.startsWith("return_")).map((s) => s.available)).toEqual([false, false]);
  });

  it("routes returns questions to the desk and keeps the existing order", () => {
    const intent = (q: string) => {
      const r = routeQuestion(q, { timeZone: TZ, now: new Date(NOW) });
      return r.kind === "intent" ? r.intent : r.kind;
    };
    expect(intent("how are returns?")).toBe("returns");
    expect(intent("Why is this ring coming back?")).toBe("returns");
    expect(intent("what's our return rate?")).toBe("returns");
    expect(intent("which returns can we save?")).toBe("returns");
    // A refund count over a period stays sales; return on ad spend stays marketing; syncing stays sync health.
    expect(intent("any refunds today?")).toBe("sales");
    expect(intent("how many returns last week?")).toBe("sales");
    expect(intent("what's our return on ad spend?")).toBe("marketing_return");
    expect(intent("is the returns sync working?")).toBe("sync_health");
    expect(intent("what should we do today to make money?")).toBe("money_list");
    expect(asksReturns("returning customers this month")).toBe(false);
    for (const q of ["what's our return on ad spend?", "how is our marketing return?", "what is the roas on meta?"]) expect(asksReturns(q), q).toBe(false);
    expect(asksWhyReturned("why is this ring coming back?")).toBe(true);
  });

  it("answers from the desk without customer references, each fact cited", () => {
    const d = desk();
    const a = answerQuestion("how are returns?", { kind: "intent", intent: "returns" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, returns: d } as never);
    expect(a.status).toBe("answered");
    expect(a.returns!.open.items.every((o) => o.customerRef === null)).toBe(true);
    expect(a.facts.find((f) => f.label === "open returns")).toMatchObject({ value: 4, unit: "count" });
    expect(a.facts.find((f) => f.label === "revenue kept by saves, last 30 days")).toMatchObject({ value: 115_000, unit: "cents" });
    const why = answerQuestion("why is this ring coming back?", { kind: "intent", intent: "returns" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, returns: d } as never);
    expect(why.text.split("\n")[0]).toBe("Pieces coming back well above the store's own return rate (last 90 days):");
    expect(why.text).toContain("size: add a ring sizer");
    const missing = answerQuestion("how are returns?", { kind: "intent", intent: "returns" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW } as never);
    expect(missing.status).toBe("no_data");
    expect(returnsFacts(desk({ events: [] }))).toEqual([]);
    expect(returnsWithoutCustomers(d).open.items[0]!.customerRef).toBeNull();
    expect(d.open.items[0]!.customerRef).not.toBeNull();
  });

  it("is fed by the store and the point of sale, so it reads not connected rather than 0", () => {
    expect(FEEDS.returns).toMatchObject({ groups: ["store", "pos"], eventTypes: ["sale.completed", "sale.returned"] });
  });

  it("puts counts and dollars in its line", () => {
    expect(returnsDeskLine(desk())).toBe("Returns: 4 open returns with $1,300.00 at risk and about $500.00 to save; return rate 21.9% (7 of 32) in 30 days; 3 saved and 0 refunded, $1,150.00 kept; 1 hotspot.");
  });

  it("gives calibration each SKU's distance above the store's rate", () => {
    const sample = returnRateExcessSample(returnEvents(), returnSignals(), daysAgo(90), NOW, NOW);
    expect(sample).toEqual([144.3]);
  });
});
