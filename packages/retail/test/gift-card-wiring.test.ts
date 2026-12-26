import { describe, expect, it } from "vitest";
import type { MoneyListAction, MoneyResultRecord, Signal } from "@karatos/core";
import {
  AUDIENCE_SEGMENT_IDS,
  FEED_IDS,
  MONEY_RESULT_RULES,
  MONEY_SOURCES,
  answerQuestion,
  audienceExport,
  briefGiftCards,
  buildAudiences,
  buildDailyBrief,
  buildGiftCardDesk,
  buildMoneyList,
  buildSalesPace,
  giftCardHoldings,
  giftCardsForMoneyList,
  readMoneyOutcomes,
  resultNeedsAny,
  routeQuestion,
  settleMoneyResults,
} from "../src/index.js";
import { ORG as STORE_ORG, store } from "./harness.js";
import { CARD_A, NOW, ORG, TZ, giftCardEvents, giftCardSignals, giftSale, redeemed } from "./gift-card-fixture.js";

const none = { events: [], truncated: false };
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const desk = () => buildGiftCardDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events: giftCardEvents(), signals: giftCardSignals() });
const emptyPace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2026-12-26", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });
const list = (giftCards: ReturnType<typeof giftCardsForMoneyList> | undefined) =>
  buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, ...(giftCards !== undefined ? { giftCards } : {}), limit: 100 });

describe("gift card holders yet to visit: the audience", () => {
  const sig = (kind: string, subject: string, v: Record<string, unknown>, at: string): Signal => ({ id: `sig_${kind}_${subject}_${at}`, organizationId: ORG, kind, subject: { kind: "customer", id: subject }, value: v, confidence: 1, derivedFromEventIds: [`ev_${subject}`], observedAt: at });
  const consent = (customer: string, agreed: boolean, at = ago(60)) => sig("customer.profile", customer, { name: "x", marketingConsent: agreed }, at);
  const purchase = (customer: string, at: string): Signal => sig("sale.customer_purchase", customer, { saleId: `shopify:order:${customer}`, totalCents: 5_000 }, at);
  // Five cards with known recipients, sold 40 days ago: yes (consented), no (declined), unknown (no consent on record),
  // been (consented, but has bought since), spent (consented, spent the card).
  const recipients = ["yes", "no", "unknown", "been", "spent"];
  const events = recipients.map((r, i) => giftSale("shopify", `shopify:order:g${i}`, ago(40).slice(0, 10), "shopify:customer:buyer", "online", [{ sku: "GIFT", quantity: 1, unitPriceCents: 10_000, giftCard: true, recipientId: `shopify:customer:${r}` }]));
  events.push(giftSale("shopify", "shopify:order:spend", ago(10).slice(0, 10), "shopify:customer:spent", "online", [{ sku: "RING", quantity: 1, unitPriceCents: 10_000 }], [{ method: "gift_card", amountCents: 10_000 }]));
  const cardSignals = [redeemed("shopify:order:spend", ago(10).slice(0, 10), "shopify:customer:spent", 10_000)];
  const holdings = giftCardHoldings({ events, signals: cardSignals, now: NOW, timeZone: TZ });
  const signals = [consent("shopify:customer:yes", true), consent("shopify:customer:no", false), consent("shopify:customer:been", true), consent("shopify:customer:spent", true), purchase("shopify:customer:been", ago(5))];
  const build = (over: { now?: string; giftCards?: typeof holdings } = {}) =>
    buildAudiences({ organizationId: ORG, timeZone: TZ, now: over.now ?? NOW, sales: signals.filter((s) => s.kind === "sale.customer_purchase"), signals, products: none, giftCards: over.giftCards ?? holdings });

  it("lists only recipients with consent on record, who haven't spent the card or been in since", () => {
    expect(AUDIENCE_SEGMENT_IDS).toContain("gift_card_holders_yet_to_visit");
    const r = build();
    const seg = r.segments.find((s) => s.id === "gift_card_holders_yet_to_visit")!;
    expect(seg.name).toBe("Gift card holders yet to visit");
    expect(seg.members.map((m) => [m.customer, m.reason, m.baseCents])).toEqual([["shopify:customer:yes", "gift_card_unspent", 14_000]]);
    // 14,000 × the 25% reminder rate.
    expect(seg.members[0]!.valueCents).toBe(3_500);
    expect(seg.members[0]!.why).toContain("$100.00 gift card");
    // Read as of before the spend, "spent" is in too.
    const before = build({ now: ago(11) });
    expect(before.segments.find((s) => s.id === "gift_card_holders_yet_to_visit")!.members.map((m) => m.customer).sort()).toEqual(["shopify:customer:been", "shopify:customer:spent", "shopify:customer:yes"]);
    // With no holdings the segment is empty, never invented.
    expect(build({ giftCards: [] }).segments.find((s) => s.id === "gift_card_holders_yet_to_visit")!.size).toBe(0);
  });

  it("exports emails only where email consent isn't withdrawn, and phones only with text consent", () => {
    const seg = build().segments.find((s) => s.id === "gift_card_holders_yet_to_visit")!;
    const contacts = new Map([["shopify:customer:yes", { email: "yes@example.test", phone: "212-555-0101", firstName: "Yes" }]]);
    const out = audienceExport(seg, contacts);
    // Consent from a profile says email yes, text unknown: no phone.
    expect(out.csv.split("\r\n")[1]).toBe("yes@example.test,,Yes,gift_card_holders_yet_to_visit,gift_card_unspent");
  });
});

describe("the money list's gift card source and its results", () => {
  const d = desk();

  it("lists each card past the nudge age with a stable id, valued by the desk's rate", () => {
    expect(MONEY_SOURCES).toContain("gift_card_nudge");
    const a = list(giftCardsForMoneyList(d));
    // Both cards are b3's: one entry for the customer, two opportunities in it.
    const ops = a.items.flatMap((i) => i.opportunities).filter((o) => o.source === "gift_card_nudge");
    expect(ops.map((o) => [o.baseCents, o.valueCents, o.rate, o.record.kind, o.customerRef])).toEqual([
      [7_000, 1_750, 0.25, "gift_card", "shopify:customer:b3"],
      [7_000, 1_750, 0.25, "gift_card", "shopify:customer:b3"],
    ]);
    expect(a.items).toHaveLength(1);
    expect(a.items[0]!.valueCents).toBe(3_500);
    expect(ops.map((o) => o.record.id).sort()).toEqual(d.unredeemed.items.map((i) => i.id).sort());
    expect(new Set(ops.map((o) => o.id)).size).toBe(2);
    expect(ops.every((o) => /^mop_[0-9a-f]+$/.test(o.id))).toBe(true);
    const again = list(giftCardsForMoneyList(desk())).items.flatMap((i) => i.opportunities).filter((o) => o.source === "gift_card_nudge");
    expect(again.map((o) => o.id)).toEqual(ops.map((o) => o.id));
    expect(a.sources.find((s) => s.source === "gift_card_nudge")!.available).toBe(true);
    expect(list(undefined).sources.find((s) => s.source === "gift_card_nudge")!.available).toBe(false);
    expect(list(null).items).toEqual([]);
  });

  it("keys a card the store's system names by that reference, so its redemption by anyone credits it", () => {
    const ref = "pos:generic:gift_card:9f8e7d6c5b4a3f2e";
    const events = [giftSale("inventory_pos", "pos:sale:named", ago(40).slice(0, 10), "pos:customer:buyer", "store", [{ sku: "GIFT", quantity: 1, unitPriceCents: 10_000, giftCard: true, giftCardRef: ref, recipientId: "pos:customer:holder" }])];
    const named = buildGiftCardDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events, signals: [] });
    const ops = list(giftCardsForMoneyList(named)).items.flatMap((i) => i.opportunities).filter((o) => o.source === "gift_card_nudge");
    expect(ops.map((o) => [o.record.id, o.record.system, o.customerRef])).toEqual([[ref, "inventory_pos", "pos:customer:holder"]]);
  });

  it("credits a redemption by that card or that customer with the card and the spend over it", () => {
    expect(MONEY_RESULT_RULES.gift_card_nudge).toEqual({ outcomes: ["gift_card_redeemed"], match: "record_or_customer" });
    const rec = (recordId: string, customerRef: string | null, n: number): MoneyResultRecord => ({
      organizationId: ORG,
      opportunityId: `mop_gcresult${n}`,
      itemId: `ml_gcresult${n}`,
      source: "gift_card_nudge",
      recordKind: "gift_card",
      recordId,
      recordSystem: "inventory_pos",
      customerRef,
      baseCents: 28_000,
      valueCents: 7_000,
      firstShownAt: ago(10),
      lastShownAt: ago(10),
      doneAt: null,
      status: "open",
      outcome: null,
      settledAt: null,
    });
    const done = (r: MoneyResultRecord): MoneyListAction => ({ organizationId: ORG, opportunityId: r.opportunityId, itemId: r.itemId, state: "done", until: null, actor: "Sam", note: null, recordedAt: ago(9) });
    // By the card: someone else spends CARD-A; by the customer: c:holder spends some other card.
    const byCard = rec(CARD_A, "shopify:customer:holder", 1);
    const byCustomer = rec("gc_a1b2c3d4e5f6a7b1", "shopify:customer:holder2", 2);
    const neither = rec("gc_a1b2c3d4e5f6a7b2", "shopify:customer:nobody", 3);
    expect(resultNeedsAny(byCard, (x) => x)).toEqual([[`gift_card:${CARD_A}`], ["customer:shopify:customer:holder"]]);
    const day = ago(3).slice(0, 10);
    const sales: Signal[] = [
      { id: "p1", organizationId: ORG, kind: "sale.customer_purchase", subject: { kind: "customer", id: "pos:customer:other" }, value: { saleId: "pos:sale:x1", totalCents: 35_000 }, confidence: 1, derivedFromEventIds: ["sale_pos:sale:x1"], observedAt: `${day}T15:00:00.000Z` },
      { id: "p2", organizationId: ORG, kind: "sale.customer_purchase", subject: { kind: "customer", id: "shopify:customer:holder2" }, value: { saleId: "shopify:order:x2", totalCents: 12_000 }, confidence: 1, derivedFromEventIds: ["sale_shopify:order:x2"], observedAt: `${day}T15:00:00.000Z` },
    ];
    const outcomes = readMoneyOutcomes({ sales, events: [], signals: [redeemed("pos:sale:x1", day, "pos:customer:other", 20_000, CARD_A), redeemed("shopify:order:x2", day, "shopify:customer:holder2", 5_000), redeemed("shopify:order:x3", day, null, 3_000)] });
    const gc = outcomes.filter((o) => o.kind === "gift_card_redeemed");
    // One per sale: the whole sale where it was read (the card and the spend over it), else the card alone.
    expect(gc.map((o) => [o.ref, o.cents, o.keys])).toEqual([
      ["order:pos:sale:x1", 35_000, ["order:pos:sale:x1", `gift_card:${CARD_A}`]],
      ["order:shopify:order:x2", 12_000, ["order:shopify:order:x2"]],
      ["order:shopify:order:x3", 3_000, ["order:shopify:order:x3"]],
    ]);
    const { records } = settleMoneyResults({ records: [byCard, byCustomer, neither], actions: [byCard, byCustomer, neither].map(done), outcomes, now: NOW, windowDays: 14 });
    expect(records.map((r) => [r.recordId, r.status, r.outcome?.kind ?? null, r.outcome?.cents ?? null])).toEqual([
      [CARD_A, "converted", "gift_card_redeemed", 35_000],
      ["gc_a1b2c3d4e5f6a7b1", "converted", "gift_card_redeemed", 12_000],
      ["gc_a1b2c3d4e5f6a7b2", "open", null, null],
    ]);
  });
});

describe("the gift card desk in the brief and ask", () => {
  const d = desk();

  it("gives the brief a Gift cards section only when it has one, and only where gift cards are connected", () => {
    const b = briefGiftCards(d)!;
    const base = { organizationId: ORG, date: "2026-12-26", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], giftCards: b };
    const brief = buildDailyBrief(base);
    expect(brief.giftCards).toBe(b);
    expect(brief.text).toContain(`\nGift cards\n${b.text}`);
    const feeds = (shown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "gift_cards" ? shown : true, text: `${id}: connected` }])) }) as never;
    expect(buildDailyBrief({ ...base, coverage: feeds(true) }).giftCards).toBe(b);
    expect(buildDailyBrief({ ...base, coverage: feeds(false) }).giftCards).toBeUndefined();
    const { giftCards: _, ...without } = base;
    expect(buildDailyBrief(without).text).not.toContain("\nGift cards\n");
  });

  it("routes gift card questions to the desk and keeps the existing order", () => {
    const intent = (q: string) => {
      const r = routeQuestion(q, { timeZone: TZ, now: new Date(NOW) });
      return r.kind === "intent" ? r.intent : r.kind;
    };
    expect(intent("How are gift cards doing?")).toBe("gift_cards");
    expect(intent("how much gift card balance is outstanding?")).toBe("gift_cards");
    expect(intent("how many gift certificates did we sell last month?")).toBe("gift_cards");
    // The ones before it keep theirs; the ones after it keep theirs where no gift card is named.
    expect(intent("is the gift card sync working?")).toBe("sync_health");
    expect(intent("did the gift card campaign make money?")).not.toBe("sync_health");
    expect(intent("store credit redeemed after returns")).toBe("returns");
    expect(intent("any refunds today?")).toBe("sales");
    expect(intent("what should we do today to make money?")).toBe("money_list");
    expect(intent("which customers should we email this week?")).toBe("audiences");
  });

  it("answers without holder references, each fact cited, and says when nothing has synced", () => {
    const a = answerQuestion("how much gift card balance is outstanding?", { kind: "intent", intent: "gift_cards" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, giftCards: d } as never);
    expect(a.status).toBe("answered");
    expect(a.text.split("\n")[0]).toBe("$335.00 of gift card balance is outstanding on 5 cards ($175.00 of it on holiday cards).");
    expect(a.giftCards!.unredeemed.items.every((i) => i.holderRef === null && i.cardRef === null)).toBe(true);
    expect(a.facts.find((f) => f.label === "gift card balance outstanding")).toMatchObject({ value: 33_500, unit: "cents" });
    const missing = answerQuestion("how are gift cards doing?", { kind: "intent", intent: "gift_cards" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW } as never);
    expect(missing.status).toBe("no_data");
    const empty = buildGiftCardDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events: [], signals: [] });
    expect(answerQuestion("how are gift cards doing?", { kind: "intent", intent: "gift_cards" }, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, giftCards: empty } as never).status).toBe("no_data");
  });
});

describe("the sales department keeps a gift card's keyed reference on its redemption", () => {
  it("writes the reference, never the number, on sale.credit_redeemed", async () => {
    const s = store();
    await s.send("sale.completed", {
      saleId: "pos:sale:1",
      customerId: "pos:customer:9",
      channel: "store",
      lines: [{ sku: "RING", quantity: 1, unitPriceCents: 35_000, discountCents: 0 }],
      totalCents: 35_000,
      payments: [
        { method: "gift_card", amountCents: 20_000, giftCardRef: CARD_A },
        { method: "gift_card", amountCents: 5_000 },
        { method: "card", amountCents: 10_000 },
      ],
    });
    const signals = await s.memory.recentSignals(STORE_ORG, 50, ["sale.credit_redeemed"]);
    expect(signals.map((x) => x.value).sort((a, b) => Number((b as { amountCents: number }).amountCents) - Number((a as { amountCents: number }).amountCents))).toEqual([
      { saleId: "pos:sale:1", customerId: "pos:customer:9", amountCents: 20_000, giftCardRef: CARD_A },
      { saleId: "pos:sale:1", customerId: "pos:customer:9", amountCents: 5_000 },
    ]);
  });
});
