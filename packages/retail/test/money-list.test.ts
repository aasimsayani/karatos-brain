import { describe, expect, it } from "vitest";
import { sha256Json, type Lead, type MoneyListAction, type Signal, type StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksMoneyList,
  backInStockAt,
  briefMoneyList,
  buildDailyBrief,
  buildMoneyList,
  buildSiteFunnel,
  buildCatalogGaps,
  MONEY_CATALOG_TOP,
  buildSalesPace,
  hasWord,
  BRIDAL_WORDS,
  buildAppointmentDesk,
  buildCustomFunnel,
  customFunnelRates,
  customOrders,
  detectCustomDeals,
  LEAD_RATE_MIN_LEADS,
  MONEY_LIST_BRIEF_SHOWN,
  MONEY_RATES,
  MONEY_SOURCES,
  moneyItemId,
  nextDate,
  opportunityId,
  routeQuestion,
  urgencyOf,
  URGENCY_FACTORS,
  type CustomFollowUp,
  type MoneyListInput,
  type MoneyListItem,
  type PaceRead,
} from "../src/index.js";
import { fixture as funnelFixture, reads as funnelReads } from "./site-funnel-fixture.js";
import { counted as catalogCounted, days as catalogDays, listing as catalogListing, received as catalogReceived } from "./catalog-fixture.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY = 86_400_000;
const ago = (days: number, hours = 0) => new Date(NOW_MS - days * DAY - hours * 3_600_000).toISOString();

function stored(id: string, type: string, occurredAt: string, payload: Record<string, unknown>, source = "shopify"): StoredEvent {
  return {
    id,
    organizationId: ORG,
    source,
    type,
    occurredAt,
    receivedAt: occurredAt,
    idempotencyKey: `${source}:${id}`,
    payload,
    sourceRef: { system: source, recordId: id },
    payloadSha256: sha256Json(payload),
    payloadClearedAt: null,
  };
}

const sale = (id: string, when: string, cents: number, customer: string | null, sku = "SKU-RING", source = "shopify") =>
  stored(id, "sale.completed", when, {
    saleId: `${source}:order:${id}`,
    channel: "online",
    ...(customer ? { customerId: customer } : {}),
    lines: [{ sku, quantity: 1, unitPriceCents: cents, discountCents: 0 }],
    totalCents: cents,
    payments: [{ method: "card", amountCents: cents }],
  }, source);

function signal(id: string, kind: string, subject: { kind: string; id: string }, value: Record<string, unknown>, observedAt: string): Signal {
  return { id, organizationId: ORG, kind, subject, value, confidence: 1, derivedFromEventIds: [`ev_${id}`], observedAt };
}

/** The signals the sales department keeps for a sale: its purchase, when it names a customer, and its lines. */
function saleSignals(events: readonly StoredEvent[]): Signal[] {
  return events.flatMap((e) => {
    const p = e.payload as { saleId: string; customerId?: string; totalCents: number; lines: { sku: string; quantity: number; unitPriceCents: number; discountCents: number }[] };
    const lines = p.lines.map((l, part) => ({ id: `sig_line_${e.id}_${part}`, organizationId: ORG, kind: "sale.line", subject: { kind: "product", id: l.sku }, value: { sku: l.sku, quantity: l.quantity, revenueCents: l.unitPriceCents * l.quantity - l.discountCents }, confidence: 1, derivedFromEventIds: [e.id], observedAt: e.occurredAt }));
    const purchase = p.customerId ? [{ id: `sig_purchase_${e.id}`, organizationId: ORG, kind: "sale.customer_purchase", subject: { kind: "customer", id: p.customerId }, value: { saleId: p.saleId, totalCents: p.totalCents }, confidence: 1, derivedFromEventIds: [e.id], observedAt: e.occurredAt }] : [];
    return [...lines, ...purchase];
  });
}

const read = (events: StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)), truncated });
const none: PaceRead = { events: [], truncated: false };

function lead(id: string, over: Partial<Lead> = {}): Lead {
  return {
    id: `lead_${id.padStart(16, "a")}`,
    organizationId: ORG,
    customerRef: `form_customer:${id}`,
    knownCustomer: true,
    priorSpendCents: 0,
    source: "web form",
    channel: "web_form",
    sources: ["web form"],
    kind: "custom_design",
    kindReason: "test",
    status: "waiting",
    statusReason: "test",
    firstSeenAt: ago(1),
    inquiries: 1,
    replyDueAt: ago(0, 20),
    firstReplyAt: null,
    firstReplyBusinessHours: null,
    pastDue: true,
    waitingBusinessHours: 4,
    lastCustomerAt: ago(1),
    lastStoreAt: null,
    awaitingAnswerSince: null,
    followUp: null,
    won: null,
    closedAt: null,
    closedBy: null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: [`ev_form_${id}`],
    updatedAt: NOW,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// A realistic store: one of every kind of opportunity, with the expected values worked out by hand.

const SALES = [
  // Ana: two sales, $2,000 and $3,000: an average of $2,500, before the checkout she left.
  sale("s_ana_1", ago(200), 200_000, "shopify:customer:ana"),
  sale("s_ana_2", ago(100), 300_000, "shopify:customer:ana"),
  // Finn: $6,000 over 2 orders, last 400 days ago: a lapsed best customer with an average of $3,000.
  sale("s_finn_1", ago(500), 250_000, "shopify:customer:finn"),
  sale("s_finn_2", ago(400), 350_000, "shopify:customer:finn"),
  // Gia: one $800 sale; her birthday is in 4 days.
  sale("s_gia_1", ago(180), 80_000, "shopify:customer:gia"),
  // Hal bought an engagement ring on 2025-12-28: one year on 2026-12-28, in 10 days.
  sale("s_hal_1", "2025-12-28T17:00:00.000Z", 500_000, "shopify:customer:hal", "ENG-1"),
];
const PRODUCTS = [
  stored("p_eng", "product.updated", ago(300), { productId: "shopify:product:1", title: "Oval Engagement Ring", productType: "Rings", tags: [], variants: [{ sku: "ENG-1", priceCents: 500_000, inventoryQuantity: 1 }] }),
  // The pendant Ivy wished for: out of stock on 2026-12-01, back with 2 on 2026-12-12.
  stored("p_pend_out", "product.updated", "2026-12-01T15:00:00.000Z", { productId: "shopify:product:2", title: "Pearl Pendant", tags: ["necklace"], variants: [{ sku: "PEND-2", priceCents: 90_000, inventoryQuantity: 0 }] }),
  stored("p_pend_back", "product.updated", "2026-12-12T15:00:00.000Z", { productId: "shopify:product:2", title: "Pearl Pendant", tags: ["necklace"], variants: [{ sku: "PEND-2", priceCents: 90_000, inventoryQuantity: 2 }] }),
];
const CHECKOUTS = [
  stored("ck_ana", "checkout.abandoned", ago(2), { checkoutId: "shopify:checkout:1", createdAt: ago(2), customerId: "shopify:customer:ana", totalCents: 400_000, lines: [{ sku: "SKU-BAND", quantity: 2, unitPriceCents: 200_000 }] }),
  // No customer record: nobody to follow up with in person.
  stored("ck_guest", "checkout.abandoned", ago(1), { checkoutId: "shopify:checkout:2", createdAt: ago(1), totalCents: 90_000, lines: [] }),
];
const ORDERS = [
  stored("o_ben", "order.updated", ago(1), { orderId: "shopify:order:77", name: "#1077", createdAt: ago(1), customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PENDING", channel: "online" }),
  // Etsy collects its own payments: there is no one to chase.
  stored("o_etsy", "order.updated", ago(1), { orderId: "etsy:receipt:5", createdAt: ago(1), customerId: "etsy:buyer:5", totalCents: 50_000, paid: false }, "etsy"),
];
const DEALS = [
  stored("d_kai", "crm.deal_updated", ago(3), { dealId: "hubspot:deal:9", name: "Custom tennis bracelet", stage: "contractsent", amountCents: 700_000, currency: "USD", closeDate: "2026-12-20", contactIds: ["hubspot:contact:kai"] }, "hubspot"),
  // Won already: not something to chase.
  stored("d_won", "crm.deal_updated", ago(3), { dealId: "hubspot:deal:10", name: "Studs", stage: "closedwon", amountCents: 90_000, closeDate: "2026-12-19", contactIds: ["hubspot:contact:won"] }, "hubspot"),
];
const SIGNALS: Signal[] = [
  // Cara's repair has been ready for 38 days.
  signal("rt_100", "repair.ticket", { kind: "repair_ticket", id: "R-100" }, { ticketId: "R-100", customerId: "pos_customer:cara", itemDescription: "Gold chain", work: "Solder clasp", promisedBy: "2026-11-08", estimateCents: 24_000 }, ago(45)),
  signal("rs_100", "repair.status", { kind: "repair_ticket", id: "R-100" }, { status: "ready" }, ago(38)),
  // Dev's custom order: ready 3 days, $6,000 quoted, $2,000 paid.
  signal("co_7", "custom.order", { kind: "custom_order", id: "CO-7" }, { orderId: "CO-7", customerId: "pos_customer:dev", description: "Sapphire ring", quotedCents: 600_000, dueBy: "2026-12-20" }, ago(40)),
  signal("cs_7", "custom.stage", { kind: "custom_order", id: "CO-7" }, { stage: "ready" }, ago(3)),
  signal("cp_7", "custom.payment", { kind: "custom_order", id: "CO-7" }, { amountCents: 200_000 }, ago(40)),
  // Eli's invoice: $1,200 owed, due 2026-12-10.
  signal("inv_1", "receivable.invoice", { kind: "invoice", id: "quickbooks:Invoice:1" }, { invoiceId: "quickbooks:Invoice:1", number: "1001", customerId: "quickbooks:Customer:eli", dueDate: "2026-12-10", totalCents: 150_000, balanceCents: 120_000, currency: "USD" }, ago(20)),
  // Gia agreed to hear from the store; her birthday is 2026-12-22.
  signal("prof_gia", "customer.profile", { kind: "customer", id: "shopify:customer:gia" }, { name: "Gia", marketingConsent: true }, ago(100)),
  signal("occ_gia", "customer.occasion", { kind: "customer", id: "shopify:customer:gia" }, { customerId: "shopify:customer:gia", occasion: "birthday", month: 12, day: 22 }, ago(90)),
  // Omar didn't agree: his anniversary isn't listed.
  signal("prof_omar", "customer.profile", { kind: "customer", id: "shopify:customer:omar" }, { name: "Omar", marketingConsent: false }, ago(100)),
  signal("occ_omar", "customer.occasion", { kind: "customer", id: "shopify:customer:omar" }, { customerId: "shopify:customer:omar", occasion: "anniversary", month: 12, day: 21 }, ago(90)),
  // Ivy wished for the pendant that came back.
  signal("wish_ivy", "customer.wishlist", { kind: "customer", id: "shopify:customer:ivy" }, { customerId: "shopify:customer:ivy", sku: "PEND-2" }, ago(30)),
  // Jo's insurance appraisal is four years old.
  signal("apr_1", "appraisal.completed", { kind: "appraisal", id: "A-1" }, { appraisalId: "A-1", customerId: "pos_customer:jo", itemDescription: "Diamond studs", appraisedValueCents: 800_000, purpose: "insurance" }, "2022-11-01T15:00:00.000Z"),
];
const LINKS: Record<string, string> = { "form_customer:ana": "shopify:customer:ana" };
const customerOf = (ref: string) => LINKS[ref] ?? ref;

function pace(sales = SALES, orders = ORDERS, checkouts = CHECKOUTS) {
  return buildSalesPace({
    organizationId: ORG,
    timeZone: TZ,
    generatedAt: NOW,
    date: "2026-12-18",
    asOf: NOW,
    recent: none,
    lastYear: none,
    history: read(sales),
    firstSale: read(sales).events[0] ?? null,
    orders: read(orders),
    checkouts: read(checkouts),
    stock: none,
    intent: none,
    customerOf,
    recoverableShown: Number.MAX_SAFE_INTEGER,
  });
}

function input(over: Partial<MoneyListInput> = {}): MoneyListInput {
  return {
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    pace: pace(),
    sales: saleSignals(SALES),
    products: read(PRODUCTS),
    deals: read(DEALS),
    signals: SIGNALS,
    leads: [lead("ana")],
    customerOf,
    ...over,
  };
}

const byCustomer = (items: MoneyListItem[], id: string) => items.find((i) => i.customer?.id === id);

describe("the money list: a realistic store", () => {
  const list = buildMoneyList(input());

  it("ranks every kind of opportunity by expected value times urgency, worked out by hand", () => {
    expect(list.status).toBe("ok");
    expect(list.date).toBe("2026-12-18");
    const rows = list.items.map((i) => [i.customer?.id ?? null, i.opportunities.map((o) => o.source), i.valueCents, i.urgency.level, i.score]);
    expect(rows).toEqual([
      // $4,000 balance × 90% = $3,600; ready 3 days, due for pickup in 27: open, 1×.
      ["pos_customer:dev", ["custom_order_ready"], 360_000, "open", 360_000],
      // $7,000 deal × 30% = $2,100; closes in 2 days: this week, 1.5×.
      ["hubspot:contact:kai", ["deal_closing"], 210_000, "this_week", 315_000],
      // $1,200 owed × 80% = $960; due 2026-12-10: overdue, 3×.
      ["quickbooks:Customer:eli", ["invoice_due"], 96_000, "overdue", 288_000],
      // Ana, once: the past-due inquiry ($2,500 average × 20% = $500, 3×) and the checkout ($4,000 × 15% = $600, 1.5×).
      ["shopify:customer:ana", ["lead_reply", "abandoned_checkout"], 110_000, "overdue", 240_000],
      // $1,800 pending order × 50% = $900; payment usually lapses by day 7: this week, 1.5×.
      ["shopify:customer:ben", ["unpaid_order"], 90_000, "this_week", 135_000],
      // $240 estimate × 90% = $216; ready 38 days, past the 30-day reminder: overdue, 3×.
      ["pos_customer:cara", ["repair_ready"], 21_600, "overdue", 64_800],
      // Hal's ring anniversary in 10 days: $5,000 average × 10% = $500, open.
      ["shopify:customer:hal", ["purchase_anniversary"], 50_000, "open", 50_000],
      // Finn: $3,000 average × 10% = $300, no due date.
      ["shopify:customer:finn", ["lapsed_customer"], 30_000, "open", 30_000],
      // Ivy: the $900 pendant × 25% = $225; tell her within 14 days of 2026-12-12: 8 days left, open.
      ["shopify:customer:ivy", ["back_in_stock"], 22_500, "open", 22_500],
      // Gia: $800 average × 10% = $80; birthday in 4 days: this week, 1.5×.
      ["shopify:customer:gia", ["occasion"], 8_000, "this_week", 12_000],
      // Jo: a $100 update fee × 30% = $30.
      ["pos_customer:jo", ["appraisal_update"], 3_000, "open", 3_000],
    ]);
    expect(list.items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(list.count).toBe(11);
    expect(list.totalValueCents).toBe(360_000 + 210_000 + 96_000 + 110_000 + 90_000 + 21_600 + 50_000 + 30_000 + 22_500 + 8_000 + 3_000);
  });

  it("leaves out what nobody can act on or shouldn't: no customer record, a marketplace order, a closed deal, no consent", () => {
    const sources = list.items.flatMap((i) => i.opportunities.map((o) => o.record.id));
    expect(sources).not.toContain("shopify:checkout:2");
    expect(sources).not.toContain("etsy:receipt:5");
    expect(sources).not.toContain("hubspot:deal:10");
    expect(byCustomer(list.items, "shopify:customer:omar")).toBeUndefined();
  });

  it("explains each value with a formula, cites its evidence and says what to do", () => {
    const dev = list.items[0]!.opportunities[0]!;
    expect(dev.formula).toBe("$4,000.00 the balance ($6,000.00 quoted, $2,000.00 paid) × 90% (of finished work is collected and paid for once the customer is told it is ready) = $3,600.00");
    expect(dev.evidence).toEqual({ eventIds: ["ev_co_7", "ev_cs_7", "ev_cp_7"], signalIds: ["co_7", "cs_7", "cp_7"] });
    expect(dev.nextStep).toContain("$4,000.00 balance");
    expect(dev.rateFrom).toBe("default");
    const ana = byCustomer(list.items, "shopify:customer:ana")!;
    expect(ana.customer).toEqual({ id: "shopify:customer:ana", refs: ["form_customer:ana", "shopify:customer:ana"], name: null, marketingConsent: null });
    expect(ana.opportunities[0]!.formula).toBe("$2,500.00 their average order ($2,500.00 over 2 orders) × 20% (of new inquiries become a sale) = $500.00");
    expect(ana.opportunities[1]!.formula).toBe("$4,000.00 the checkout total × 15% (of abandoned checkouts followed up in person are recovered) = $600.00");
    expect(ana.why).toContain("Also: an abandoned checkout.");
    expect(ana.nextStep).toContain("While you're in touch:");
    expect(ana.evidence.eventIds).toEqual(["ev_form_ana", "ck_ana"]);
    expect(ana.urgency.reason).toBe("reply was due 2026-12-17");
    const gia = byCustomer(list.items, "shopify:customer:gia")!;
    expect(gia.customer?.name).toBe("Gia");
    expect(gia.customer?.marketingConsent).toBe(true);
    expect(gia.why).toBe("Their birthday is on 2026-12-22, in 4 days.");
    const hal = byCustomer(list.items, "shopify:customer:hal")!;
    expect(hal.why).toBe("One year on 2026-12-28 since they bought Oval Engagement Ring (2025-12-28), in 10 days.");
    expect(hal.nextStep).toContain("only if they agreed to hear from the store");
    const ivy = byCustomer(list.items, "shopify:customer:ivy")!;
    expect(ivy.opportunities[0]!.evidence.eventIds).toEqual(["ev_wish_ivy", "p_pend_out", "p_pend_back"]);
  });

  it("gives every entry and opportunity a stable id", () => {
    const again = buildMoneyList(input());
    expect(again.items.map((i) => i.id)).toEqual(list.items.map((i) => i.id));
    expect(list.items[0]!.id).toBe(moneyItemId("customer:pos_customer:dev"));
    expect(list.items[0]!.opportunities[0]!.id).toBe(opportunityId("custom_order_ready", "CO-7"));
    for (const item of list.items) {
      expect(item.id).toMatch(/^ml_[0-9a-f]{16}$/);
      for (const o of item.opportunities) expect(o.id).toMatch(/^mop_[0-9a-f]{16}$/);
    }
  });

  it("says which sources it read and what each came to", () => {
    const by = Object.fromEntries(list.sources.map((s) => [s.source, s]));
    expect(list.sources.map((s) => s.source)).toEqual([...MONEY_SOURCES]);
    expect(by.abandoned_checkout).toMatchObject({ available: true, opportunities: 1, valueCents: 60_000 });
    expect(by.lead_follow_up).toMatchObject({ available: true, opportunities: 0, valueCents: 0 });
    // Every source but the custom deal funnel's, which this store doesn't hand in.
    expect(list.sources.filter((s) => !s.available).map((s) => s.source)).toEqual(["quote_follow_up", "quote_expiring", "deposit_due", "custom_lead_no_quote", "review_ask", "review_reply", "product_push", "product_restock", "catalog_unlisted", "catalog_sold_out_online", "consult_rebook", "consult_follow_up", "audience_campaign", "season_prep", "pairing", "funnel_fix", "price_fix", "otb_reorder", "aged_stock", "memo_action", "channel_value", "return_save", "return_hotspot", "gift_card_nudge", "repair_pickup", "repair_late", "gold_send", "vendor_action"]);
    expect(list.text.split("\n")[0]).toBe("Money list for 2026-12-18: 11 actions worth about $10,011.00 in expected value.");
    expect(list.text).toContain("1. customer pos_customer:dev: about $3,600.00 (pickup reminder due 2027-01-14).");
  });

  it("shows the top entries in the brief, with the value at stake", () => {
    const brief = briefMoneyList(list)!;
    expect(brief.top).toHaveLength(MONEY_LIST_BRIEF_SHOWN);
    expect(brief.totalValueCents).toBe(list.totalValueCents);
    expect(brief.text.split("\n")[0]).toBe("11 actions worth about $10,011.00 in expected value today. The top 5:");
    const daily = buildDailyBrief({ organizationId: ORG, date: "2026-12-17", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], moneyList: brief });
    expect(daily.hasData).toBe(true);
    expect(daily.moneyList).toEqual(brief);
    expect(daily.text).toContain("Money list for 2026-12-18: about $10,011.00 at stake\n11 actions");
    expect(briefMoneyList(buildMoneyList(input({ pace: pace([], [], []), sales: [], products: none, deals: none, signals: [], leads: [] })))).toBeNull();
  });
});

describe("the money list: marks, limits and rates", () => {
  it("hides what was marked done, and what is snoozed until its time", () => {
    const list = buildMoneyList(input());
    const ben = byCustomer(list.items, "shopify:customer:ben")!;
    const ana = byCustomer(list.items, "shopify:customer:ana")!;
    const action = (o: string, state: "done" | "snoozed", until: string | null): MoneyListAction => ({ organizationId: ORG, opportunityId: o, itemId: "ml_abcdefabcdefabcd", state, until, actor: "Sam", note: null, recordedAt: NOW });
    const marked = buildMoneyList(
      input({
        actions: [
          action(ben.opportunities[0]!.id, "done", null),
          action(ana.opportunities[1]!.id, "snoozed", ago(-1)),
          // A snooze that is over hides nothing.
          action(list.items[0]!.opportunities[0]!.id, "snoozed", ago(0, 1)),
        ],
      }),
    );
    expect(marked.hidden).toEqual({ done: 1, snoozed: 1 });
    expect(byCustomer(marked.items, "shopify:customer:ben")).toBeUndefined();
    expect(byCustomer(marked.items, "shopify:customer:ana")!.opportunities.map((o) => o.source)).toEqual(["lead_reply"]);
    expect(byCustomer(marked.items, "shopify:customer:ana")!.id).toBe(ana.id);
    expect(marked.items[0]!.customer?.id).toBe("pos_customer:dev");
    expect(marked.count).toBe(10);
    expect(marked.text).toContain("1 marked done and 1 snoozed are left out.");
  });

  it("shows only as many as asked, counting the rest", () => {
    const list = buildMoneyList(input({ limit: 3 }));
    expect(list.items).toHaveLength(3);
    expect(list.count).toBe(11);
    expect(list.text).toContain("and 8 more actions.");
    expect(buildMoneyList(input({ limit: 0 })).items).toHaveLength(1);
  });

  it("learns the store's own lead win rate once enough leads have had time to be won", () => {
    const old = (i: number, won: boolean) => lead(`old${i}`, { firstSeenAt: ago(20), status: won ? "won" : "closed", pastDue: false });
    const settled = Array.from({ length: LEAD_RATE_MIN_LEADS }, (_, i) => old(i, i < 4));
    const list = buildMoneyList(input({ leads: [lead("ana"), ...settled] }));
    expect(list.rates.leadWin).toEqual({ rate: 0.4, label: "of this store's inquiries became a sale (4 of 10 first seen 14 or more days ago)", from: "store" });
    const ana = byCustomer(list.items, "shopify:customer:ana")!;
    expect(ana.opportunities.find((o) => o.source === "lead_reply")).toMatchObject({ valueCents: 100_000, rate: 0.4, rateFrom: "store" });
    // One short of enough: the default stands.
    expect(buildMoneyList(input({ leads: [lead("ana"), ...settled.slice(1)] })).rates.leadWin).toEqual(MONEY_RATES.leadWin);
  });

  it("values a repair inquiry by the store's repair estimates and an appraisal one by the fee", () => {
    const list = buildMoneyList(input({ leads: [lead("rep", { kind: "repair" }), lead("apr", { kind: "appraisal" })] }));
    expect(byCustomer(list.items, "form_customer:rep")!.opportunities[0]).toMatchObject({ baseCents: 24_000, valueCents: 4_800 });
    expect(byCustomer(list.items, "form_customer:apr")!.opportunities[0]).toMatchObject({ baseCents: 10_000, valueCents: 2_000 });
    const noTickets = buildMoneyList(input({ signals: [], leads: [lead("rep", { kind: "repair" })] }));
    expect(byCustomer(noTickets.items, "form_customer:rep")!.opportunities[0]).toMatchObject({ baseCents: 15_000, valueCents: 3_000 });
  });

  it("falls back to the store's average order, then to a typical one", () => {
    const stranger = lead("new", { kind: "purchase_question" });
    const list = buildMoneyList(input({ leads: [stranger] }));
    // The last year's sales: Ana's two, Gia's and Hal's: $10,800 over 4.
    expect(byCustomer(list.items, "form_customer:new")!.opportunities[0]).toMatchObject({ baseCents: 270_000, baseLabel: "the store's average order over the last year ($2,700.00 over 4 sales)" });
    const bare = buildMoneyList(input({ sales: [], leads: [stranger] }));
    expect(byCustomer(bare.items, "form_customer:new")!.opportunities[0]).toMatchObject({ baseCents: 150_000, baseLabel: "a typical jewelry order ($1,500.00), as no sales have synced" });
  });
});

describe("the money list: leads", () => {
  it("lists a lead not yet due, gone quiet, or written to again, and leaves out answered, won and closed ones", () => {
    const leads = [
      lead("soon", { pastDue: false, replyDueAt: ago(-0.5) }),
      lead("quiet", { status: "gone_quiet", pastDue: false, followUp: { dueAt: ago(1), suggestion: "Send a short follow-up." }, lastCustomerAt: ago(6) }),
      lead("again", { status: "replied", pastDue: false, awaitingAnswerSince: ago(2), sources: ["web form", "Instagram"] }),
      lead("answered", { status: "replied", pastDue: false }),
      lead("won", { status: "won", pastDue: false }),
      lead("closed", { status: "closed", pastDue: false }),
      lead("quietNoFollowUp", { status: "gone_quiet", pastDue: false }),
    ];
    const list = buildMoneyList(input({ signals: [], deals: none, leads, pace: pace([], [], []), sales: [], products: none }));
    const of = (id: string) => byCustomer(list.items, `form_customer:${id}`);
    expect(of("soon")!.opportunities[0]).toMatchObject({ source: "lead_reply", urgency: { level: "today", factor: 2 } });
    expect(of("soon")!.nextStep).toBe("Reply to them on web form before 03:00 UTC on 2026-12-18: answer the question and offer a time to come in.");
    expect(of("quiet")!.opportunities[0]).toMatchObject({ source: "lead_follow_up", nextStep: "Send a short follow-up.", urgency: { level: "this_week", dueAt: ago(-6) } });
    expect(of("again")!.opportunities[0]).toMatchObject({ source: "lead_reply", nextStep: "Answer their latest message on Instagram.", urgency: { level: "overdue", dueAt: ago(1) } });
    expect(of("again")!.why).toContain("wrote again on 2026-12-16");
    for (const id of ["answered", "won", "closed", "quietNoFollowUp"]) expect(of(id)).toBeUndefined();
    expect(list.items).toHaveLength(3);
  });

  it("has no leads in it without a lead desk, and says the source isn't there", () => {
    const list = buildMoneyList(input({ leads: null }));
    expect(list.items.flatMap((i) => i.opportunities).some((o) => o.source === "lead_reply")).toBe(false);
    expect(list.sources.find((s) => s.source === "lead_reply")!.available).toBe(false);
  });
});

describe("the money list: each source's edges", () => {
  const only = (over: Partial<MoneyListInput>) => buildMoneyList(input({ leads: [], signals: [], deals: none, products: none, sales: [], pace: pace([], [], []), ...over }));

  it("counts a repair or custom order only once it is ready, with money to collect", () => {
    const signals = [
      signal("t1", "repair.ticket", { kind: "repair_ticket", id: "R-1" }, { ticketId: "R-1", customerId: "c1", itemDescription: "Ring", estimateCents: 10_000 }, ago(10)),
      signal("s1", "repair.status", { kind: "repair_ticket", id: "R-1" }, { status: "at_bench" }, ago(9)),
      signal("t2", "repair.ticket", { kind: "repair_ticket", id: "R-2" }, { ticketId: "R-2", customerId: "c2", itemDescription: "Watch", estimateCents: 0 }, ago(10)),
      signal("s2", "repair.status", { kind: "repair_ticket", id: "R-2" }, { status: "ready" }, ago(9)),
      signal("t3", "repair.ticket", { kind: "repair_ticket", id: "R-3" }, { ticketId: "R-3", customerId: "c3", itemDescription: "Chain", estimateCents: 10_000 }, ago(40)),
      signal("s3", "repair.status", { kind: "repair_ticket", id: "R-3" }, { status: "ready" }, ago(29)),
      signal("t4", "repair.ticket", { kind: "repair_ticket", id: "R-4" }, { ticketId: "R-4", customerId: "c4", itemDescription: "Pin", estimateCents: 10_000 }, ago(10)),
      signal("o1", "custom.order", { kind: "custom_order", id: "CO-1" }, { orderId: "CO-1", customerId: "c5", description: "Band", quotedCents: 100_000 }, ago(30)),
      signal("g1", "custom.stage", { kind: "custom_order", id: "CO-1" }, { stage: "ready" }, ago(2)),
      signal("p1", "custom.payment", { kind: "custom_order", id: "CO-1" }, { amountCents: 100_000 }, ago(30)),
      signal("o2", "custom.order", { kind: "custom_order", id: "CO-2" }, { orderId: "CO-2", customerId: "c6", description: "Pendant", quotedCents: 100_000 }, ago(30)),
      signal("g2", "custom.stage", { kind: "custom_order", id: "CO-2" }, { stage: "casting" }, ago(2)),
      signal("o3", "custom.order", { kind: "custom_order", id: "CO-3" }, { orderId: "CO-3", customerId: "c7", description: "Earrings", quotedCents: 100_000 }, ago(30)),
    ];
    const list = only({ signals });
    expect(list.items.map((i) => [i.customer!.id, i.urgency.level])).toEqual([["c3", "today"]]);
    // A ready repair a day short of the reminder is due today; a day past it, overdue.
    const later = buildMoneyList(input({ leads: [], signals, deals: none, products: none, sales: [], pace: pace([], [], []), now: ago(-2) }));
    expect(later.items[0]!.urgency.level).toBe("overdue");
  });

  it("counts an invoice due within a week or past due, in dollars, with a balance, unless the books removed it", () => {
    const inv = (id: string, v: Record<string, unknown>, at = ago(5)) => signal(`i_${id}`, "receivable.invoice", { kind: "invoice", id }, { invoiceId: id, customerId: `cust_${id}`, balanceCents: 10_000, totalCents: 10_000, ...v }, at);
    const signals = [
      inv("late", { dueDate: "2026-12-01" }),
      inv("soon", { dueDate: "2026-12-24" }),
      inv("later", { dueDate: "2026-12-26" }),
      inv("paid", { dueDate: "2026-12-01", balanceCents: 0 }),
      inv("euro", { dueDate: "2026-12-01", currency: "EUR" }),
      inv("terms", { txnDate: "2026-11-10" }),
      inv("termsLater", { txnDate: "2026-11-30" }),
      inv("undated", {}),
      inv("removed", { dueDate: "2026-12-01" }, ago(10)),
      signal("rm", "receivable.removed", { kind: "invoice", id: "removed" }, { invoiceId: "removed" }, ago(2)),
    ];
    const list = only({ signals });
    expect(list.items.map((i) => i.customer!.id).sort()).toEqual(["cust_late", "cust_soon", "cust_terms"]);
    const terms = byCustomer(list.items, "cust_terms")!;
    expect(terms.why).toBe("Invoice terms has $100.00 still owed, past due on 2026-12-10 (30 days after it was issued).");
    expect(byCustomer(list.items, "cust_soon")!.urgency.level).toBe("this_week");
  });

  it("counts a deal that is open, priced and closing within two weeks or a month late", () => {
    const deal = (id: string, v: Record<string, unknown>) => stored(`d_${id}`, "crm.deal_updated", ago(1), { dealId: `hubspot:deal:${id}`, name: id, amountCents: 100_000, contactIds: [`hubspot:contact:${id}`], ...v }, "hubspot");
    const deals = read([
      deal("near", { closeDate: "2026-12-30", stage: "presentationscheduled" }),
      deal("far", { closeDate: "2027-01-05" }),
      deal("late", { closeDate: "2026-11-20", stage: "closed_lost" }),
      deal("stale", { closeDate: "2026-11-10" }),
      deal("recent", { closeDate: "2026-11-25" }),
      deal("free", { closeDate: "2026-12-20", amountCents: 0 }),
      deal("pounds", { closeDate: "2026-12-20", currency: "GBP" }),
      deal("undated", {}),
      stored("d_nocontact", "crm.deal_updated", ago(1), { dealId: "hubspot:deal:nc", amountCents: 50_000, closeDate: "2026-12-21" }, "hubspot"),
    ]);
    const list = only({ deals });
    expect(list.items.map((i) => i.customer?.id ?? i.opportunities[0]!.record.id)).toEqual(["hubspot:contact:recent", "hubspot:contact:near", "hubspot:deal:nc"]);
    // A month late: overdue, 3 × $300. Twelve days out: open, $300. Three days out: this week, 1.5 × $150.
    expect(list.items.map((i) => [i.urgency.level, i.score])).toEqual([["overdue", 90_000], ["open", 30_000], ["this_week", 22_500]]);
    expect(list.items[2]!.customer).toBeNull();
    expect(list.items[2]!.id).toBe(moneyItemId(`opportunity:${list.items[2]!.opportunities[0]!.id}`));
  });

  it("lists an occasion only for a consenting customer, within the lead days, and a purchase anniversary only from the first year", () => {
    const occ = (id: string, month: number, day: number) => signal(`occ_${id}`, "customer.occasion", { kind: "customer", id }, { customerId: id, occasion: "anniversary", month, day }, ago(50));
    const prof = (id: string, consent: boolean) => signal(`prof_${id}`, "customer.profile", { kind: "customer", id }, { name: id, marketingConsent: consent }, ago(50));
    const signals = [prof("a", true), occ("a", 1, 8), prof("b", true), occ("b", 1, 9), occ("c", 12, 20), prof("d", true), occ("d", 13, 1), prof("e", true), occ("e", 12, 18)];
    const list = only({ signals });
    expect(list.items.map((i) => [i.customer!.id, i.urgency.level])).toEqual([
      ["e", "overdue"],
      ["a", "open"],
    ]);
    expect(byCustomer(list.items, "e")!.why).toBe("Their anniversary is on 2026-12-18, today.");
    const ring = stored("p_r", "product.updated", ago(400), { title: "Band", productType: "Wedding bands", variants: [{ sku: "WB-1", priceCents: 100_000, inventoryQuantity: 1 }] });
    const sales = saleSignals([sale("s_this_year", "2026-12-25T17:00:00.000Z", 100_000, "x", "WB-1"), sale("s_new", "2026-12-01T17:00:00.000Z", 100_000, "y", "WB-1"), sale("s_old", "2024-12-20T17:00:00.000Z", 100_000, "z", "WB-1")]);
    const anniversaries = only({ sales, products: read([ring]), signals: [prof("z", false)] });
    expect(anniversaries.items).toEqual([]);
    const yes = only({ sales, products: read([ring]), signals: [prof("z", true)] });
    expect(yes.items.map((i) => [i.customer!.id, i.why])).toEqual([["z", "2 years on 2026-12-20 since they bought Band (2024-12-20), in 2 days."]]);
    expect(yes.items[0]!.nextStep).toContain("as they agreed to hear from the store");
  });

  it("counts a wish-listed piece only when it came back in stock within two weeks and has a price", () => {
    const reading = (id: string, sku: string, at: string, qty: number, price: number | null = 50_000) => stored(id, "product.updated", at, { title: sku, variants: [{ sku, ...(price === null ? {} : { priceCents: price }), inventoryQuantity: qty }] });
    const wish = (who: string, sku: string) => signal(`w_${who}`, "customer.wishlist", { kind: "customer", id: who }, { customerId: who, sku }, ago(40));
    const products = read([
      reading("a0", "A", ago(20), 0), reading("a1", "A", ago(3), 1),
      reading("b0", "B", ago(30), 0), reading("b1", "B", ago(20), 1),
      reading("c0", "C", ago(10), 1),
      reading("d0", "D", ago(10), 0), reading("d1", "D", ago(5), 2), reading("d2", "D", ago(1), 0),
      reading("e0", "E", ago(10), 0, null), reading("e1", "E", ago(5), 2, null),
    ]);
    const list = only({ products, signals: [wish("wa", "A"), wish("wb", "B"), wish("wc", "C"), wish("wd", "D"), wish("we", "E"), wish("wz", "Z")] });
    expect(list.items.map((i) => i.customer!.id)).toEqual(["wa"]);
    expect(list.items[0]!.why).toBe("A (A), on their wish list since 2026-11-08, came back in stock on 2026-12-15 (1 on hand).");
  });

  it("counts an insurance appraisal once it is old enough, and no other kind", () => {
    const apr = (id: string, purpose: string, at: string) => signal(id, "appraisal.completed", { kind: "appraisal", id }, { appraisalId: id, customerId: `c_${id}`, itemDescription: "Ring", purpose, appraisedValueCents: 100_000 }, at);
    const list = only({ signals: [apr("old", "insurance", ago(3 * 365)), apr("young", "insurance", ago(3 * 365 - 1)), apr("estate", "estate", ago(2000))] });
    expect(list.items.map((i) => i.customer!.id)).toEqual(["c_old"]);
    expect(only({ signals: [apr("young", "insurance", ago(3 * 365 - 1))], settings: { appraisalUpdateYears: 2 } }).items).toHaveLength(1);
  });

  it("marks an expired authorization overdue and an order at the register with its own next step", () => {
    const orders = [
      stored("o_exp", "order.updated", ago(1), { orderId: "shopify:order:1", createdAt: ago(1), customerId: "c1", totalCents: 10_000, financialStatus: "EXPIRED", channel: "online" }),
      stored("o_reg", "order.updated", ago(1), { orderId: "clover:order:2", createdAt: ago(1), customerId: "c2", totalCents: 10_000, state: "OPEN", financialStatus: "OPEN", channel: "store" }, "clover"),
    ];
    const list = only({ pace: pace([], orders, []) });
    expect(byCustomer(list.items, "c1")!.urgency).toMatchObject({ level: "overdue", reason: "authorization expired, order placed 2026-12-17" });
    expect(byCustomer(list.items, "c2")!.nextStep).toContain("at the register");
  });

  it("says there is nothing to report when nothing it reads has synced", () => {
    const list = only({ leads: null });
    expect(list.status).toBe("no_data");
    expect(list.items).toEqual([]);
    expect(list.text).toBe("Money list for 2026-12-18: 0 actions worth about $0.00 in expected value. Nothing has synced yet that the list reads: connect a storefront, the point of sale or the books to see it here.");
    expect(only({ leads: [] }).status).toBe("no_data");
    const quiet = only({ leads: [], pace: pace([sale("s_q", ago(30), 10_000, null)], [], []) });
    expect(quiet.status).toBe("ok");
    expect(quiet.text).toBe("Money list for 2026-12-18: 0 actions worth about $0.00 in expected value. Nothing to chase right now.");
    expect(only({ salesTruncated: true }).notes.at(-1)).toBe("More events were found than were read, so the list may be missing some opportunities.");
    expect(() => only({ now: "not a time" })).toThrow(RangeError);
  });
});

describe("the money list: what it reads, exactly", () => {
  const only = (over: Partial<MoneyListInput>) => buildMoneyList(input({ leads: [], signals: [], deals: none, products: none, sales: [], pace: pace([], [], []), ...over }));
  const asking = (ref: string) => [lead("q", { customerRef: ref })];

  it("reads each sale once: all its lines, a repeated sale id counted once, and nothing after now", () => {
    const guest = stored("s_guest", "sale.completed", ago(10), { saleId: "shopify:order:g", lines: [{ sku: "A", quantity: 1, unitPriceCents: 10_000, discountCents: 0 }, { sku: "B", quantity: 1, unitPriceCents: 10_000, discountCents: 0 }], totalCents: 20_000 });
    const later = sale("s_later", ago(-1), 1_000_000, null);
    const store = only({ sales: saleSignals([guest, later]), leads: asking("form_customer:new") });
    expect(store.items[0]!.opportunities[0]!.baseLabel).toBe("the store's average order over the last year ($200.00 over 1 sale)");
    const first = sale("s_dup_1", ago(20), 30_000, "shopify:customer:dup");
    const again = { ...sale("s_dup_2", ago(20), 30_000, "shopify:customer:dup"), payload: first.payload };
    const dup = only({ sales: saleSignals([first, again, sale("s_dup_later", ago(-2), 900_000, "shopify:customer:dup")]), leads: asking("shopify:customer:dup") });
    expect(dup.items[0]!.opportunities[0]!.baseLabel).toBe("their average order ($300.00 over 1 order)");
  });

  it("takes a customer's name from their latest profile, whatever order the signals come in", () => {
    const prof = (id: string, name: string, at: string) => signal(id, "customer.profile", { kind: "customer", id: "c_named" }, { name, marketingConsent: true }, at);
    const apr = signal("apr_n", "appraisal.completed", { kind: "appraisal", id: "A-n" }, { appraisalId: "A-n", customerId: "c_named", purpose: "insurance" }, ago(4 * 365));
    const list = only({ signals: [prof("p_new", "Nina", ago(5)), prof("p_old", "Old name", ago(50)), apr] });
    expect(list.items[0]!.customer!.name).toBe("Nina");
  });

  it("rounds each value to the cent, and lists a repeated record once", () => {
    const inv = signal("i_odd", "receivable.invoice", { kind: "invoice", id: "odd" }, { invoiceId: "odd", customerId: "c_odd", dueDate: "2026-12-01", balanceCents: 10_001 }, ago(5));
    expect(only({ signals: [inv] }).items[0]!.valueCents).toBe(8_001);
    const prof = signal("prof_twice", "customer.profile", { kind: "customer", id: "c_twice" }, { marketingConsent: true }, ago(50));
    const occ = (id: string) => signal(id, "customer.occasion", { kind: "customer", id: "c_twice" }, { customerId: "c_twice", occasion: "birthday", month: 12, day: 20 }, ago(40));
    const twice = only({ signals: [prof, occ("occ_1"), occ("occ_2")] });
    expect(twice.items[0]!.opportunities).toHaveLength(1);
    expect(twice.count).toBe(1);
  });

  it("puts the larger value first when two scores tie", () => {
    // $1,000 overdue: $800 × 3. $2,000 due in six days: $1,600 × 1.5. Both 2,400.
    const inv = (id: string, due: string, balance: number) => signal(`i_${id}`, "receivable.invoice", { kind: "invoice", id }, { invoiceId: id, customerId: id, dueDate: due, balanceCents: balance }, ago(5));
    const list = only({ signals: [inv("c_tie_late", "2026-12-01", 100_000), inv("c_tie_soon", "2026-12-24", 200_000)] });
    expect(list.items.map((i) => [i.customer!.id, i.score])).toEqual([["c_tie_soon", 240_000], ["c_tie_late", 240_000]]);
  });

  it("lists a purchase anniversary only for a bridal piece, once a year has passed, from a bridal reading kept on later ones", () => {
    const prof = signal("prof_br", "customer.profile", { kind: "customer", id: "c_br" }, { marketingConsent: true }, ago(50));
    const ring = (id: string, at: string, tags: string[]) => stored(id, "product.updated", at, { title: "Oval Ring", tags, variants: [{ sku: "OV-1", priceCents: 100_000, inventoryQuantity: 1 }] });
    const plain = stored("p_plain", "product.updated", ago(400), { title: "Chain", tags: [], variants: [{ sku: "CH-1", priceCents: 100_000, inventoryQuantity: 1 }] });
    const year = saleSignals([sale("s_br", "2025-12-20T17:00:00.000Z", 100_000, "c_br", "OV-1"), sale("s_ch", "2025-12-21T17:00:00.000Z", 100_000, "c_br", "CH-1")]);
    const kept = only({ sales: year, products: read([ring("p_br", ago(400), ["bridal"]), ring("p_br2", ago(20), []), plain]), signals: [prof] });
    expect(kept.items.flatMap((i) => i.opportunities.map((o) => o.record.id))).toEqual(["s_br"]);
    // Bought this morning: the day is today, but not a year on.
    const today = saleSignals([sale("s_today", ago(0, 2), 100_000, "c_br", "OV-1")]);
    expect(only({ sales: today, products: read([ring("p_br", ago(400), ["bridal"])]), signals: [prof] }).items).toEqual([]);
  });

  it("reads stock only from readings in its window, not cleared, and not after now", () => {
    const reading = (id: string, at: string, qty: number, cleared: string | null = null) => ({ ...stored(id, "product.updated", at, { title: "Cuff", variants: [{ sku: "CU-1", priceCents: 50_000, inventoryQuantity: qty }] }), payloadClearedAt: cleared });
    const wish = signal("w_cu", "customer.wishlist", { kind: "customer", id: "c_cu" }, { customerId: "c_cu", sku: "CU-1" }, ago(80));
    expect(only({ products: read([reading("r_old", ago(70), 0), reading("r_back", ago(10), 2)]), signals: [wish] }).items).toEqual([]);
    expect(only({ products: read([reading("r_out", ago(20), 0), reading("r_soon", ago(-1), 2)]), signals: [wish] }).items).toEqual([]);
    expect(only({ products: read([reading("r_out", ago(20), 0), reading("r_gone", ago(5), 2, ago(1))]), signals: [wish] }).items).toEqual([]);
    expect(only({ products: read([reading("r_out", ago(20), 0), reading("r_back", ago(5), 2)]), signals: [wish] }).items).toHaveLength(1);
  });

  it("reads a deal by its latest update", () => {
    const deal = (id: string, at: string, stage: string) => stored(id, "crm.deal_updated", at, { dealId: "hubspot:deal:77", name: "Bracelet", stage, amountCents: 100_000, closeDate: "2026-12-20", contactIds: ["hubspot:contact:77"] }, "hubspot");
    expect(only({ deals: read([deal("d_open", ago(5), "contractsent"), deal("d_won2", ago(1), "closedwon")]) }).items).toEqual([]);
    expect(only({ deals: read([deal("d_open", ago(5), "contractsent")]) }).items).toHaveLength(1);
  });
});

describe("the money list's helpers", () => {
  it("works urgency out from when something is due", () => {
    const words = { overdue: "was due", due: "due", open: "no date" };
    expect(urgencyOf(null, NOW_MS, TZ, words)).toEqual({ level: "open", factor: 1, dueAt: null, reason: "no date" });
    expect(urgencyOf(NOW_MS, NOW_MS, TZ, words)).toMatchObject({ level: "overdue", factor: URGENCY_FACTORS.overdue, reason: "was due 2026-12-18" });
    expect(urgencyOf(NOW_MS + DAY, NOW_MS, TZ, words).level).toBe("today");
    expect(urgencyOf(NOW_MS + DAY + 1, NOW_MS, TZ, words).level).toBe("this_week");
    expect(urgencyOf(NOW_MS + 7 * DAY, NOW_MS, TZ, words).level).toBe("this_week");
    expect(urgencyOf(NOW_MS + 7 * DAY + 1, NOW_MS, TZ, words)).toMatchObject({ level: "open", reason: "due 2026-12-25" });
    expect(URGENCY_FACTORS).toEqual({ overdue: 3, today: 2, this_week: 1.5, open: 1 });
  });

  it("finds whole words without a pattern, and the next date a day falls on", () => {
    expect(hasWord("Oval Engagement-Ring", BRIDAL_WORDS)).toBe(true);
    expect(hasWord("engagements", BRIDAL_WORDS)).toBe(false);
    expect(hasWord("wedding", BRIDAL_WORDS)).toBe(true);
    expect(hasWord("", BRIDAL_WORDS)).toBe(false);
    // Digits are part of a word: a code or a year doesn't split one.
    expect(hasWord("solitaire2024", BRIDAL_WORDS)).toBe(false);
    expect(nextDate("2026-12-18", 12, 18)).toBe("2026-12-18");
    expect(nextDate("2026-12-18", 12, 17)).toBe("2027-12-17");
    expect(nextDate("2026-12-18", 1, 2)).toBe("2027-01-02");
  });

  it("sees a piece come back in stock only from out of stock to in stock, still in stock", () => {
    const r = (at: number, onHand: number) => ({ at, onHand, eventId: `e${at}` });
    expect(backInStockAt([])).toBeNull();
    expect(backInStockAt([r(1, 2)])).toBeNull();
    expect(backInStockAt([r(1, 0)])).toBeNull();
    expect(backInStockAt([r(1, 0), r(2, 1), r(3, 4)])).toEqual({ at: 2, onHand: 4, eventIds: ["e1", "e2"] });
    expect(backInStockAt([r(1, 0), r(2, 1), r(3, 0), r(4, 2)])).toEqual({ at: 4, onHand: 2, eventIds: ["e3", "e4"] });
    expect(backInStockAt([r(1, 0), r(2, -1), r(3, 1)])).toEqual({ at: 3, onHand: 1, eventIds: ["e2", "e3"] });
  });

  it("knows a request for the money list when it sees one", () => {
    for (const q of ["What should we do today to make money?", "money list", "Show me the MONEY-LIST", "who should we call today", "any quick wins?", "how do we bring in revenue this week"]) expect(asksMoneyList(q)).toBe(true);
    for (const q of ["what sold this week?", "how are we doing on leads?", "moneylist", "who called", "money list2"]) expect(asksMoneyList(q)).toBe(false);
  });

  it("answers ask with the list, or says it isn't there", () => {
    const now = new Date(NOW);
    const route = routeQuestion("What should we do today to make money?", { now, timeZone: TZ });
    expect(route).toMatchObject({ kind: "intent", intent: "money_list" });
    // A money question that names ads or marketing is about marketing return; one about the lead scorecard stays there.
    const intent = (q: string) => { const r = routeQuestion(q, { now, timeZone: TZ }); return r.kind === "intent" ? r.intent : r.kind; };
    expect(["which ads drive sales?", "who should we call today?", "how are we doing on leads conversion?", "quick wins from our marketing?"].map(intent)).toEqual(["marketing_return", "money_list", "lead_scorecard", "marketing_return"]);
    const list = buildMoneyList(input({ limit: 3 }));
    const answer = answerQuestion("What should we do today to make money?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, moneyList: list });
    expect(answer.status).toBe("answered");
    expect(answer.moneyList).toBe(list);
    expect(answer.text.split("\n")[0]).toBe(list.text.split("\n")[0]);
    expect(answer.facts.map((f) => [f.label, f.value])).toEqual([
      ["actions on the money list", 11],
      ["expected value on the money list", list.totalValueCents],
    ]);
    expect(answer.facts[0]!.citation.systems).toEqual(["hubspot"]);
    const missing = answerQuestion("money list", routeQuestion("money list", { now, timeZone: TZ }), { organizationId: ORG, timeZone: TZ, generatedAt: NOW });
    expect(missing).toMatchObject({ status: "no_data", text: "The money list isn't set up on this instance." });
    const yesterday = answerQuestion("money list for yesterday", routeQuestion("money list for yesterday", { now, timeZone: TZ }), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, moneyList: list });
    expect(yesterday.notes).toEqual(["The money list is for today (2026-12-18); the period asked about (yesterday (2026-12-17)) doesn't change it."]);
    const empty = buildMoneyList(input({ leads: null, signals: [], deals: none, products: none, sales: [], pace: pace([], [], []) }));
    expect(answerQuestion("money list", routeQuestion("money list", { now, timeZone: TZ }), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, moneyList: empty }).status).toBe("no_data");
  });
});

describe("the money list: custom deals", () => {
  let k = 0;
  const custom = (type: string, payload: Record<string, unknown>, at: string): Signal[] => {
    k++;
    return customOrders.extractors.flatMap(
      (x) => x.extract([], { id: `ev_cf_${k}`, organizationId: ORG, source: "manual", type, occurredAt: at, receivedAt: at, idempotencyKey: `cf:${k}`, payload }) as Signal[],
    );
  };
  const leads = [
    // Quoted and gone quiet: the quote's follow-up stands in for the lead desk's.
    lead("quoted", { status: "gone_quiet", pastDue: false, firstSeenAt: ago(12), followUp: { dueAt: ago(1), suggestion: "Send a short follow-up." }, lastCustomerAt: ago(12) }),
    // Answered, never quoted.
    lead("unquoted", { status: "replied", pastDue: false, firstSeenAt: ago(5) }),
    // Gone quiet with no quote: the funnel lists it, so the lead desk's follow-up gives way.
    lead("quiet", { status: "gone_quiet", pastDue: false, firstSeenAt: ago(8), followUp: { dueAt: ago(1), suggestion: "Send a short follow-up." }, lastCustomerAt: ago(8) }),
  ];
  const signals = [
    ...custom("custom_quote.sent", { quoteId: "Q-1", leadId: leads[0]!.id, amountCents: 400_000, sentAt: ago(10) }, ago(10)),
    ...custom("custom_quote.sent", { quoteId: "Q-2", customerId: "pos_customer:exp", amountCents: 200_000, sentAt: ago(4), expiresOn: "2026-12-20" }, ago(4)),
    ...custom("custom_quote.sent", { quoteId: "Q-3", customerId: "pos_customer:acc", amountCents: 500_000, sentAt: ago(9) }, ago(9)),
    ...custom("custom_quote.status_changed", { quoteId: "Q-3", status: "accepted" }, ago(6)),
  ];
  const deals = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads });
  const funnel = buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals, leads });
  const handIn = { followUps: funnel.followUps, rates: customFunnelRates(deals, NOW), quotedLeadIds: deals.filter((d) => d.leadId !== null && d.quotedAt !== null).map((d) => d.leadId!) };
  const list = buildMoneyList(input({ signals: [], deals: none, leads, pace: pace([], [], []), sales: [], products: none, customFunnel: handIn }));
  const all = list.items.flatMap((i) => i.opportunities);

  it("lists each custom deal follow-up once, under its own source, with its value and next step", () => {
    expect(all.map((o) => [o.source, o.valueCents]).sort()).toEqual([
      ["custom_lead_no_quote", 128_333],
      ["custom_lead_no_quote", 128_333],
      ["deposit_due", 400_000],
      ["quote_expiring", 70_000],
      ["quote_follow_up", 140_000],
    ]);
    const deposit = all.find((o) => o.source === "deposit_due")!;
    expect(deposit).toMatchObject({ baseCents: 500_000, rate: 0.8, rateFrom: "default", id: opportunityId("deposit_due", funnel.followUps.find((f) => f.kind === "accepted_no_deposit")!.id) });
    expect(deposit.formula).toBe("$5,000.00 the accepted quote × 80% (of accepted custom quotes go on to pay a deposit once followed up) = $4,000.00");
    expect(deposit.nextStep).toContain("take the deposit");
    // Each is filed under the record it is about.
    expect(all.filter((o) => o.source !== "lead_reply").map((o) => [o.source, o.record.kind, o.record.id]).sort()).toEqual([
      ["custom_lead_no_quote", "lead", leads[2]!.id],
      ["custom_lead_no_quote", "lead", leads[1]!.id],
      ["deposit_due", "custom_quote", "Q-3"],
      ["quote_expiring", "custom_quote", "Q-2"],
      ["quote_follow_up", "custom_quote", "Q-1"],
    ]);
    expect(all.find((o) => o.source === "quote_follow_up")!.nextStep).toContain("quote Q-1");
    const by = Object.fromEntries(list.sources.map((s) => [s.source, s]));
    expect(by.quote_follow_up).toMatchObject({ available: true, opportunities: 1, valueCents: 140_000 });
    expect(by.deposit_due).toMatchObject({ available: true, opportunities: 1, valueCents: 400_000 });
    expect(list.rates.quoteClose).toEqual(MONEY_RATES.quoteClose);
  });

  it("leaves out the lead desk's follow-up for a lead the funnel already covers", () => {
    expect(all.some((o) => o.source === "lead_follow_up")).toBe(false);
    const without = buildMoneyList(input({ signals: [], deals: none, leads, pace: pace([], [], []), sales: [], products: none }));
    expect(without.items.flatMap((i) => i.opportunities).filter((o) => o.source === "lead_follow_up")).toHaveLength(2);
    expect(without.sources.find((s) => s.source === "deposit_due")).toMatchObject({ available: false, opportunities: 0 });
  });

  it("keeps the same ids from one day to the next, and says when each is due", () => {
    const again = buildMoneyList(input({ signals: [], deals: none, leads, pace: pace([], [], []), sales: [], products: none, customFunnel: handIn }));
    expect(again.items.flatMap((i) => i.opportunities).map((o) => o.id)).toEqual(all.map((o) => o.id));
    const expiring = all.find((o) => o.source === "quote_expiring")!;
    expect(expiring.urgency).toMatchObject({ level: "this_week", dueAt: "2026-12-21T05:00:00.000Z" });
    expect(all.find((o) => o.source === "deposit_due")!.urgency).toMatchObject({ level: "overdue", reason: "deposit was due 2026-12-15" });
  });

  it("takes the store's own rates when the funnel hands them in", () => {
    const rates = { ...handIn.rates, depositCollect: { rate: 0.5, label: "of this store's accepted custom deals paid a deposit (5 of 10 settled)", from: "store" as const } };
    const followUps = handIn.followUps.map((f) => (f.kind === "accepted_no_deposit" ? { ...f, rate: 0.5, rateFrom: "store" as const, valueCents: 250_000 } : f));
    const own = buildMoneyList(input({ signals: [], deals: none, leads, pace: pace([], [], []), sales: [], products: none, customFunnel: { ...handIn, rates, followUps } }));
    expect(own.rates.depositCollect).toEqual(rates.depositCollect);
    expect(own.items.flatMap((i) => i.opportunities).find((o) => o.source === "deposit_due")).toMatchObject({ rate: 0.5, rateFrom: "store", valueCents: 250_000 });
  });
});

describe("the money list: a CRM deal with a synced quote", () => {
  it("lists a HubSpot deal once, as the funnel's follow-up on its quote, and still lists deals with no followed-up quote", () => {
    const rates = customFunnelRates([], NOW);
    const sources = (refs: string[]) =>
      buildMoneyList(input({ customFunnel: { followUps: [], rates, quotedLeadIds: [], quotedDealRefs: refs } }))
        .items.flatMap((i) => i.opportunities)
        .filter((o) => o.source === "deal_closing")
        .map((o) => o.record.id);
    expect(sources([])).toEqual(["hubspot:deal:9"]);
    expect(sources(["hubspot:deal:9"])).toEqual([]);
    expect(sources(["hubspot:deal:404"])).toEqual(["hubspot:deal:9"]);
  });
});

describe("the money list: catalog gaps", () => {
  it("takes the ten pieces worth the most of each kind, valued at the rate catalog gaps used", () => {
    const events = [
      ...Array.from({ length: 12 }, (_, i) => [catalogReceived(catalogDays(30), `UL-${i}`, { retail: 10_000 + i * 1_000 }), catalogCounted(catalogDays(1), `UL-${i}`, 1)]).flat(),
      catalogListing(catalogDays(30), "x", "Gold Ring", [{ sku: "OTHER-1", price: 1_000, qty: 1 }], { published: true }),
    ];
    const r = buildCatalogGaps({ organizationId: ORG, generatedAt: NOW, catalog: read(events), onlineUnits28: 40 });
    expect(r.gaps.unlisted.count).toBe(12);
    expect(r.rates.catalogOnlineSale.from).toBe("store");
    const list = buildMoneyList(input({ catalogGaps: { unlisted: r.gaps.unlisted.items, soldOutOnline: [], rate: r.rates.catalogOnlineSale } }));
    const ops = list.items.flatMap((i) => i.opportunities).filter((o) => o.source === "catalog_unlisted");
    expect(ops).toHaveLength(MONEY_CATALOG_TOP);
    expect(ops.map((o) => o.record.id).sort()).toEqual(["UL-10", "UL-11", "UL-2", "UL-3", "UL-4", "UL-5", "UL-6", "UL-7", "UL-8", "UL-9"]);
    expect(list.rates.catalogOnlineSale).toEqual(r.rates.catalogOnlineSale);
    expect(list.rates.catalogOnlineSale.rate).not.toBe(MONEY_RATES.catalogOnlineSale.rate);
  });
});

describe("the money list: the appointment desk's consults to rebook and follow up", () => {
  const appt = (id: string, type: string, startAt: string, receivedAt: string, fields: Record<string, unknown>) =>
    ({ ...stored(id, `appointment.${type}`, receivedAt, { system: "Calendly", appointmentId: id, startAt, title: "Consultation", ...fields }, "calendly") });
  const events = [
    // A no-show six days ago, a kept custom consult eight days ago, and one whose customer the funnel already follows up.
    appt("ns", "no_show", "2026-12-12T15:00:00.000Z", "2026-12-12T16:00:00.000Z", { kind: "bridal", customerRefs: ["cust:c"], noShowAt: "2026-12-12T16:00:00.000Z" }),
    appt("k2", "booked", "2026-12-10T15:00:00.000Z", "2026-12-01T15:00:00.000Z", { kind: "custom_design", customerRefs: ["cust:b"] }),
    appt("k3", "booked", "2026-12-11T15:00:00.000Z", "2026-12-01T15:00:00.000Z", { kind: "custom_design", customerRefs: ["cust:f"] }),
  ];
  const desk = buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events, signals: [], customFunnel: { followUps: [{ id: "cfu_f", customerRef: "cust:f" } as unknown as CustomFollowUp] } });
  const handIn = { rebook: desk.actions.rebook, followUp: desk.actions.followUp, rates: { consultRebook: desk.rates.consultRebook, consultClose: desk.rates.consultClose } };
  const list = buildMoneyList(input({ signals: [], deals: none, leads: [], pace: pace([], [], []), sales: [], products: none, appointmentDesk: handIn }));

  it("lists each once, under its own source and stable id, valued as the desk valued it, and leaves the funnel's to the funnel", () => {
    const opps = list.items.flatMap((i) => i.opportunities);
    // The follow-up was due 2026-12-17, so it is overdue (3×) and comes first; the rebook is due 2026-12-20.
    expect(list.items.map((i) => [i.opportunities.map((o) => [o.source, o.record.id, o.valueCents, o.rateName]), i.urgency.level])).toEqual([
      [[["consult_follow_up", "k2", 105_000, "consultClose"]], "overdue"],
      [[["consult_rebook", "ns", 150_000, "consultRebook"]], "this_week"],
    ]);
    expect(opps[1]!.id).toBe(opportunityId("consult_rebook", desk.actions.rebook[0]!.id));
    expect(opps[0]!.id).toBe(opportunityId("consult_follow_up", desk.actions.followUp.find((a) => a.appointmentId === "k2")!.id));
    expect(opps[1]!.record).toEqual({ kind: "appointment", id: "ns", system: "calendly" });
    expect(opps.map((o) => o.record.id)).not.toContain("k3");
    const by = Object.fromEntries(list.sources.map((s) => [s.source, s]));
    expect(by.consult_rebook).toMatchObject({ available: true, opportunities: 1, valueCents: 150_000 });
    expect(by.consult_follow_up).toMatchObject({ available: true, opportunities: 1, valueCents: 105_000 });
    expect(list.rates.consultRebook).toEqual(MONEY_RATES.consultRebook);
    expect(MONEY_RATES.consultRebook.rate).toBe(0.3);
    expect(MONEY_RATES.consultClose.rate).toBe(0.35);
  });

  it("counts a desk with nothing to do as read, with 0, and one not handed in as unavailable", () => {
    const empty = buildMoneyList(input({ signals: [], deals: none, leads: [], pace: pace([], [], []), sales: [], products: none, appointmentDesk: { ...handIn, rebook: [], followUp: [] } }));
    expect(["consult_rebook", "consult_follow_up"].map((x) => empty.sources.find((y) => y.source === x))).toMatchObject([
      { available: true, opportunities: 0, valueCents: 0 },
      { available: true, opportunities: 0, valueCents: 0 },
    ]);
  });

  it("takes the store's own close rate when the desk hands one in", () => {
    const own = buildMoneyList(input({ signals: [], deals: none, leads: [], pace: pace([], [], []), sales: [], products: none, appointmentDesk: { ...handIn, rates: { ...handIn.rates, consultClose: { rate: 0.5, label: "of this store's kept consults", from: "store" } } } }));
    expect(own.rates.consultClose).toMatchObject({ rate: 0.5, from: "store" });
  });
});

describe("the money list: the store's own measured conversion (money list results)", () => {
  it("values a source with its measured conversion in place of the planning rate, and says so in the formula", () => {
    const list = buildMoneyList(input({ measuredRates: { abandoned_checkout: { rate: 0.3, converted: 3, settled: 10, windowDays: 14 } } }));
    const checkout = list.items.flatMap((i) => i.opportunities).find((o) => o.source === "abandoned_checkout")!;
    // $4,000 checkout × 30% measured = $1,200, not × 15% = $600.
    expect(checkout).toMatchObject({ rate: 0.3, rateFrom: "store", valueCents: 120_000, rateName: "checkoutRecovery" });
    expect(checkout.formula).toBe("$4,000.00 the checkout total × 30% (this store's measured conversion: 3 of 10 abandoned_checkout entries marked done brought a sale within 14 days, in place of the 15% planning rate) = $1,200.00");
    expect(list.notes.some((n) => n.startsWith("Measured on the money list: abandoned_checkout is valued"))).toBe(true);
    // The response's planning rates are unchanged.
    expect(list.rates.checkoutRecovery).toEqual(MONEY_RATES.checkoutRecovery);
  });

  it("leaves a rate already learned from the store alone, and every other source on its planning rate", () => {
    const measured = { abandoned_checkout: { rate: 0.3, converted: 3, settled: 10, windowDays: 14 }, lead_reply: { rate: 0.9, converted: 9, settled: 10, windowDays: 14 } };
    const ops = buildMoneyList(input({ measuredRates: measured })).items.flatMap((i) => i.opportunities);
    expect(ops.find((o) => o.source === "unpaid_order")).toMatchObject({ rate: 0.5, rateFrom: "default" });
    // The lead win rate is a planning rate here (too few settled leads), so the measured one replaces it.
    expect(ops.find((o) => o.source === "lead_reply")).toMatchObject({ rate: 0.9, rateFrom: "store" });
    // Once the lead desk has learned the store's own win rate, that stands.
    const old = (i: number, won: boolean) => lead(`old${i}`, { firstSeenAt: ago(20), status: won ? "won" : "closed", pastDue: false });
    const settled = Array.from({ length: LEAD_RATE_MIN_LEADS }, (_, i) => old(i, i < 4));
    const learned = buildMoneyList(input({ leads: [lead("ana"), ...settled], measuredRates: measured })).items.flatMap((i) => i.opportunities);
    expect(learned.find((o) => o.source === "lead_reply" && o.customerRef === "form_customer:ana")).toMatchObject({ rate: 0.4, rateFrom: "store" });
    expect(learned.find((o) => o.source === "lead_reply" && o.customerRef === "form_customer:ana")!.formula).not.toContain("measured conversion");
  });
});

describe("money list: website funnel fixes", () => {
  it("lists each fix with a dollar value at its own estimate, taken in full, and leaves out one with none", () => {
    const report = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, ...funnelReads(funnelFixture()) });
    const unvalued = { ...report.fixes[0]!, id: "ff_0123456789abcdef", measure: "checkout|all:all", valueCents: null };
    const list = buildMoneyList(input({ siteFunnel: { fixes: [...report.fixes, unvalued] } }));
    const opps = list.items.flatMap((i) => i.opportunities).filter((o) => o.source === "funnel_fix");
    expect(opps.length).toBeGreaterThan(0);
    expect(opps.map((o) => o.record.id).sort()).toEqual(report.fixes.map((f) => f.measure).sort());
    for (const o of opps) expect(o).toMatchObject({ rate: 1, rateFrom: "store" });
    expect(list.rates.funnelFix).toEqual({ rate: 1, label: "of a website funnel fix's own estimate, taken in full", from: "default" });
  });
});
