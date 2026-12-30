import { describe, expect, it } from "vitest";
import { sha256Json, type MoneyListAction, type MoneyResultRecord, type Signal, type StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksMoneyList,
  asksMoneyResults,
  briefMoneyResults,
  buildDailyBrief,
  buildMoneyResults,
  instanceCoverage,
  liftText,
  measuredMoneyRates,
  MONEY_RESULT_MIN_BASELINE,
  MONEY_RESULT_LISTED,
  MONEY_RESULT_MIN_SETTLED,
  MONEY_RESULT_RATE_RANGE,
  MONEY_RESULT_RULES,
  MONEY_SOURCES,
  moneyResultLags,
  moneyResultPeriod,
  readMoneyOutcomes,
  resultNeeds,
  routeQuestion,
  settleMoneyResults,
  shownFromList,
  storeHours,
  type MoneyOutcome,
} from "../src/index.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW_MS - days * DAY).toISOString();
const agoMs = (days: number) => NOW_MS - days * DAY;

const hex = (n: number) => n.toString(16).padStart(16, "0");
let seq = 0;
function rec(source: string, recordKind: string, recordId: string, customerRef: string | null, shownDaysAgo: number, over: Partial<MoneyResultRecord> = {}): MoneyResultRecord {
  seq++;
  return {
    organizationId: ORG,
    opportunityId: `mop_${hex(seq)}`,
    itemId: `ml_${hex(seq)}`,
    source,
    recordKind,
    recordId,
    recordSystem: null,
    customerRef,
    baseCents: 100_000,
    valueCents: 15_000,
    firstShownAt: ago(shownDaysAgo),
    lastShownAt: ago(shownDaysAgo),
    doneAt: null,
    status: "open",
    outcome: null,
    settledAt: null,
    ...over,
  };
}
const done = (r: MoneyResultRecord, daysAgo: number, state: "done" | "snoozed" = "done"): MoneyListAction => ({
  organizationId: ORG,
  opportunityId: r.opportunityId,
  itemId: r.itemId,
  state,
  until: state === "snoozed" ? ago(-3) : null,
  actor: "Sam",
  note: null,
  recordedAt: ago(daysAgo),
});
const sale = (ref: string, daysAgo: number, cents: number, customer: string, skus: Record<string, number> = {}): MoneyOutcome => ({
  kind: "sale",
  ref: `order:${ref}`,
  at: agoMs(daysAgo),
  cents,
  ...(Object.keys(skus).length ? { skuCents: skus } : {}),
  keys: [`order:${ref}`, ...Object.keys(skus).map((s) => `sku:${s}`)],
  customers: [customer],
});

function signal(id: string, kind: string, subject: { kind: string; id: string }, value: Record<string, unknown>, observedAt: string, event = `ev_${id}`): Signal {
  return { id, organizationId: ORG, kind, subject, value, confidence: 1, derivedFromEventIds: [event], observedAt };
}
function stored(id: string, type: string, occurredAt: string, payload: Record<string, unknown>, source = "shopify"): StoredEvent {
  return { id, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${id}`, payload, sourceRef: { system: source, recordId: id }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
}

// ---------------------------------------------------------------------------

describe("money list results: reading outcomes from the store's own data", () => {
  it("reads every kind of outcome, each with its own id, worked out by hand", () => {
    const outcomes = readMoneyOutcomes({
      sales: [
        signal("p1", "sale.customer_purchase", { kind: "customer", id: "shopify:customer:ana" }, { saleId: "shopify:order:1", totalCents: 100_000 }, ago(3), "ev_s1"),
        signal("l1", "sale.line", { kind: "product", id: "RING" }, { sku: "RING", revenueCents: 80_000 }, ago(3), "ev_s1"),
        signal("l2", "sale.line", { kind: "product", id: "BAND" }, { sku: "BAND", revenueCents: 20_000 }, ago(3), "ev_s1"),
        // A sale with no customer: read from its lines.
        signal("l3", "sale.line", { kind: "product", id: "PIN" }, { sku: "PIN", revenueCents: 5_000 }, ago(2), "ev_s2"),
      ],
      signals: [
        signal("co", "custom.order", { kind: "custom_order", id: "CO-1" }, { orderId: "CO-1", customerId: "pos:dev", quoteId: "Q-9" }, ago(30)),
        signal("cp", "custom.payment", { kind: "custom_order", id: "CO-1" }, { amountCents: 50_000 }, ago(4)),
        signal("q", "custom.quote", { kind: "custom_quote", id: "Q-1" }, { quoteId: "Q-1", customerId: "pos:eve", amountCents: 300_000 }, ago(10)),
        signal("qr", "custom.quote_status", { kind: "custom_quote", id: "Q-1" }, { quoteId: "Q-1", status: "revised", amountCents: 280_000 }, ago(8)),
        signal("qa", "custom.quote_status", { kind: "custom_quote", id: "Q-1" }, { quoteId: "Q-1", status: "accepted", amountCents: null }, ago(5)),
        signal("qa2", "custom.quote_status", { kind: "custom_quote", id: "Q-1" }, { quoteId: "Q-1", status: "accepted" }, ago(4)),
        signal("i1", "receivable.invoice", { kind: "invoice", id: "INV-1" }, { invoiceId: "INV-1", customerId: "qb:eli", balanceCents: 120_000 }, ago(20)),
        signal("i2", "receivable.invoice", { kind: "invoice", id: "INV-1" }, { invoiceId: "INV-1", customerId: "qb:eli", balanceCents: 20_000 }, ago(6)),
        signal("i3", "receivable.invoice", { kind: "invoice", id: "INV-1" }, { invoiceId: "INV-1", customerId: "qb:eli", balanceCents: 20_000 }, ago(5)),
        signal("rt", "repair.ticket", { kind: "repair_ticket", id: "R-1" }, { ticketId: "R-1", customerId: "pos:cara", estimateCents: 24_000 }, ago(40)),
        signal("rs1", "repair.status", { kind: "repair_ticket", id: "R-1" }, { status: "ready" }, ago(10)),
        signal("rs2", "repair.status", { kind: "repair_ticket", id: "R-1" }, { status: "picked_up" }, ago(7)),
        signal("ap", "appraisal.completed", { kind: "appraisal", id: "A-1" }, { appraisalId: "A-1", customerId: "pos:jo" }, ago(1)),
        signal("ir", "inventory.received", { kind: "product", id: "RING" }, { sku: "RING", quantity: 3 }, ago(2)),
        signal("ir0", "inventory.received", { kind: "product", id: "RING" }, { sku: "RING", quantity: 0 }, ago(2)),
      ],
      events: [
        stored("o1", "order.updated", ago(6), { orderId: "shopify:order:7", customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PENDING" }),
        stored("o2", "order.updated", ago(4), { orderId: "shopify:order:7", customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PAID" }),
        stored("o3", "order.updated", ago(3), { orderId: "shopify:order:7", customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PAID" }),
        // Paid from the start: it never waited, so it isn't an order paid after a follow-up.
        stored("o4", "order.updated", ago(4), { orderId: "shopify:order:8", customerId: "shopify:customer:ben", totalCents: 50_000, financialStatus: "PAID" }),
        stored("d1", "crm.deal_updated", ago(9), { dealId: "hubspot:deal:9", stage: "contractsent", amountCents: 700_000, contactIds: ["hubspot:contact:kai"] }, "hubspot"),
        stored("d2", "crm.deal_updated", ago(3), { dealId: "hubspot:deal:9", stage: "closedwon", amountCents: 700_000, contactIds: ["hubspot:contact:kai"] }, "hubspot"),
        stored("rv1", "review.updated", ago(2), { reviewId: "gbp:review:1", rating: 5, publishedAt: ago(2.5), customerRefs: ["shopify:customer:ana"] }, "google_business_profile"),
        stored("rv2", "review.updated", ago(1), { reviewId: "gbp:review:1", rating: 5, repliedAt: ago(1), customerRefs: ["shopify:customer:ana"] }, "google_business_profile"),
        stored("ab", "appointment.booked", ago(2), { system: "calendly", appointmentId: "APT-2", customerRefs: ["calendly:invitee:x"] }, "calendly"),
        stored("pu1", "product.updated", ago(9), { productId: "p1", status: "draft", variants: [{ sku: "NECK", inventoryQuantity: 0 }] }),
        stored("pu2", "product.updated", ago(3), { productId: "p1", status: "active", variants: [{ sku: "NECK", inventoryQuantity: 0 }] }),
        stored("pu3", "product.updated", ago(1), { productId: "p1", status: "active", variants: [{ sku: "NECK", inventoryQuantity: 2 }] }),
        // A point of sale's product isn't a listing.
        stored("pu4", "product.updated", ago(1), { productId: "p2", variants: [{ sku: "POS-1", inventoryQuantity: 1 }] }, "square"),
      ],
    });
    const row = (o: MoneyOutcome) => [o.kind, o.ref, Math.round((NOW_MS - o.at) / DAY * 10) / 10, o.cents, o.keys.join(" "), o.customers.join(" ")];
    expect(outcomes.map(row)).toEqual([
      // A ticket opened is a repair brought in: a return's save when it stands in for a refund.
      ["repair_received", "repair_in:R-1", 40, 24_000, "repair_ticket:R-1", "pos:cara"],
      ["invoice_paid", "invoice:i2", 6, 100_000, "invoice:INV-1", "qb:eli"],
      ["repair_collected", "repair:R-1", 7, 24_000, "repair_ticket:R-1", "pos:cara"],
      ["listing_live", "listing:pu2:NECK", 3, 0, "sku:NECK", ""],
      ["deal_won", "deal:hubspot:deal:9", 3, 700_000, "deal:hubspot:deal:9", "hubspot:contact:kai"],
      ["order_paid", "order:shopify:order:7", 4, 180_000, "order:shopify:order:7", "shopify:customer:ben"],
      ["payment", "payment:cp", 4, 50_000, "custom_order:CO-1 quote:Q-9", "pos:dev"],
      ["quote_accepted", "quote:Q-1", 5, 280_000, "quote:Q-1", "pos:eve"],
      ["sale", "order:shopify:order:1", 3, 100_000, "order:shopify:order:1 sku:RING sku:BAND", "shopify:customer:ana"],
      ["review_posted", "review:gbp:review:1", 2.5, 0, "review:gbp:review:1", "shopify:customer:ana"],
      ["appointment_booked", "appointment:calendly:APT-2", 2, 0, "appointment:APT-2", "calendly:invitee:x"],
      ["sale", "sale:ev_s2", 2, 5_000, "sku:PIN", ""],
      ["stock_received", "stock:ir", 2, 0, "sku:RING", ""],
      ["appraisal_done", "appraisal:A-1", 1, 0, "appraisal:A-1", "pos:jo"],
      ["review_replied", "reply:gbp:review:1", 1, 0, "review:gbp:review:1", "shopify:customer:ana"],
      ["stock_received", "stock:pu3:NECK", 1, 0, "sku:NECK", ""],
      ["listing_live", "listing:pu3:NECK", 1, 0, "sku:NECK", ""],
      ["listing_in_stock", "listing_stock:pu3:NECK", 1, 0, "sku:NECK", ""],
    ].sort((a, b) => (b[2] as number) - (a[2] as number) || (String(a[1]) < String(b[1]) ? -1 : 1)));
    expect(outcomes.find((o) => o.ref === "order:shopify:order:1")!.skuCents).toEqual({ RING: 80_000, BAND: 20_000 });
  });

  it("skips a cancelled order, and reads an order cleared by retention from what it kept", () => {
    const outcomes = readMoneyOutcomes({
      sales: [],
      signals: [],
      events: [
        stored("o1", "order.updated", ago(6), { orderId: "o:1", totalCents: 10_000, financialStatus: "PENDING" }),
        stored("o2", "order.updated", ago(4), { orderId: "o:1", totalCents: 10_000, financialStatus: "VOIDED", cancelledAt: ago(4) }),
        { ...stored("o3", "order.updated", ago(6), {}), payload: {}, payloadClearedAt: ago(1) },
      ],
    });
    expect(outcomes).toEqual([]);
  });
});

describe("money list results: what a website listing counts as", () => {
  it("counts a listing live only when the website shows it: not hidden, not unpublished", () => {
    const kinds = (payload: Record<string, unknown>) =>
      readMoneyOutcomes({ sales: [], signals: [], events: [stored("v1", "product.updated", ago(2), { productId: "p9", status: "active", variants: [{ sku: "OPAL", inventoryQuantity: 1 }], ...payload })] }).map((o) => o.kind);
    expect(kinds({})).toEqual(["listing_live", "listing_in_stock"]);
    expect(kinds({ visible: false })).toEqual([]);
    expect(kinds({ published: false })).toEqual([]);
  });
});

describe("money list results: what each source is matched by", () => {
  const of = (ref: string) => (ref === "form:ana" ? "shopify:customer:ana" : ref);
  it("matches each source by its customer, its record or its piece", () => {
    expect(resultNeeds({ source: "abandoned_checkout", recordKind: "checkout", recordId: "c1", customerRef: "form:ana" }, of)).toEqual(["customer:shopify:customer:ana"]);
    expect(resultNeeds({ source: "unpaid_order", recordKind: "order", recordId: "o:7", customerRef: "c" }, of)).toEqual(["order:o:7"]);
    expect(resultNeeds({ source: "quote_follow_up", recordKind: "custom_quote", recordId: "Q-1", customerRef: null }, of)).toEqual(["quote:Q-1"]);
    // A deposit due on a lead with no quote yet falls back to the customer.
    expect(resultNeeds({ source: "deposit_due", recordKind: "lead", recordId: "lead_1", customerRef: "c" }, of)).toEqual(["customer:c"]);
    expect(resultNeeds({ source: "deposit_due", recordKind: "lead", recordId: "lead_1", customerRef: null }, of)).toBeNull();
    expect(resultNeeds({ source: "product_push", recordKind: "product", recordId: "RING", customerRef: null }, of)).toEqual(["sku:RING"]);
    expect(resultNeeds({ source: "back_in_stock", recordKind: "product", recordId: "PEND", customerRef: "c" }, of)).toEqual(["sku:PEND", "customer:c"]);
    expect(resultNeeds({ source: "back_in_stock", recordKind: "product", recordId: "PEND", customerRef: null }, of)).toBeNull();
    expect(resultNeeds({ source: "lead_reply", recordKind: "lead", recordId: "l", customerRef: null }, of)).toBeNull();
    expect(resultNeeds({ source: "not_a_source", recordKind: "x", recordId: "y", customerRef: "c" }, of)).toBeNull();
    // Every source has a rule.
    for (const s of MONEY_SOURCES) expect(MONEY_RESULT_RULES[s].outcomes.length, s).toBeGreaterThan(0);
  });
});

describe("money list results: settling, honestly", () => {
  it("credits a wished-for piece back in stock only with that customer buying that piece", () => {
    const wish = rec("back_in_stock", "product", "PEND", "shopify:customer:wi", 6);
    const other = rec("back_in_stock", "product", "PEND", "shopify:customer:wo", 6);
    const outcomes: MoneyOutcome[] = [
      // Someone else bought the pendant: not the wish. Then the customer who wished bought a ring, not the pendant.
      sale("p1", 5, 90_000, "shopify:customer:zz", { PEND: 90_000 }),
      sale("p2", 4, 30_000, "shopify:customer:wi", { RING: 30_000 }),
      // Then she bought the pendant, with a chain: credited with the pendant's own line.
      sale("p3", 3, 120_000, "shopify:customer:wi", { PEND: 90_000, CHAIN: 30_000 }),
    ];
    const { records } = settleMoneyResults({ records: [wish, other], actions: [done(wish, 5.5), done(other, 5.5)], outcomes, now: NOW, windowDays: 14 });
    expect(records[0]).toMatchObject({ status: "converted", outcome: { ref: "order:p3", cents: 90_000 } });
    expect(records[1]).toMatchObject({ status: "open", outcome: null });
  });

  it("counts only a new booking for a consult to rebook, never a sale", () => {
    const rebook = rec("consult_rebook", "appointment", "cal-9", "pos:rb", 6);
    const outcomes: MoneyOutcome[] = [
      sale("rb1", 4, 50_000, "pos:rb"),
      { kind: "appointment_booked", ref: "appointment:calendly:cal-9", at: agoMs(3.5), cents: 0, keys: ["appointment:cal-9"], customers: ["pos:rb"] },
    ];
    const first = settleMoneyResults({ records: [rebook], actions: [done(rebook, 5)], outcomes, now: NOW, windowDays: 14 });
    expect(first.records[0]).toMatchObject({ status: "open", outcome: null });
    const booked: MoneyOutcome = { kind: "appointment_booked", ref: "appointment:calendly:cal-10", at: agoMs(2), cents: 0, keys: ["appointment:cal-10"], customers: ["pos:rb"] };
    const second = settleMoneyResults({ records: [rebook], actions: [done(rebook, 5)], outcomes: [...outcomes, booked], now: NOW, windowDays: 14 });
    expect(second.records[0]).toMatchObject({ status: "converted", outcome: { kind: "appointment_booked", ref: "appointment:calendly:cal-10", cents: 0, money: "none" } });
  });

  it("gives an outcome to an entry marked done before one only shown, and among those shown, to the first shown", () => {
    // Shown 10 days ago and never marked; shown 8 days ago and never marked; shown 6 days ago and marked done 5 days ago.
    const early = rec("lapsed_customer", "customer", "k:1", "shopify:customer:k", 10);
    const later = rec("occasion", "customer", "k:2", "shopify:customer:k", 8);
    const marked = rec("abandoned_checkout", "checkout", "k:3", "shopify:customer:k", 6);
    const one = [sale("k1", 4, 40_000, "shopify:customer:k")];
    const a = settleMoneyResults({ records: [early, later, marked], actions: [done(marked, 5)], outcomes: one, now: NOW, windowDays: 14 }).records;
    expect(a.map((r) => r.status)).toEqual(["open", "open", "converted"]);
    // With no mark, the first shown has it, whichever order the records come in.
    const b = settleMoneyResults({ records: [later, early], actions: [], outcomes: one, now: NOW, windowDays: 14 }).records;
    expect(b.map((r) => [r.recordId, r.status])).toEqual([
      ["k:2", "open"],
      ["k:1", "converted"],
    ]);
  });

  it("lists the latest results credited, at most MONEY_RESULT_LISTED", () => {
    const many = Array.from({ length: MONEY_RESULT_LISTED + 3 }, (_, i) =>
      rec("abandoned_checkout", "checkout", `m:${i}`, `c:${i}`, 9, { doneAt: ago(8), status: "converted", outcome: { kind: "sale", ref: `order:m${i}`, at: new Date(agoMs(7) + i * 60_000).toISOString(), cents: 1_000, money: "collected" }, settledAt: ago(1) }),
    );
    const r = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records: many, windowDays: 14 });
    expect(r.credited).toHaveLength(MONEY_RESULT_LISTED);
    expect(r.credited[0]!.record.id).toBe(`m:${MONEY_RESULT_LISTED + 2}`);
    expect(r.last30.current.converted).toBe(MONEY_RESULT_LISTED + 3);
  });

  it("credits only what came after the mark and within the window, once, to the earliest marked", () => {
    const a = rec("abandoned_checkout", "checkout", "ck1", "shopify:customer:c1", 10);
    const b = rec("lead_reply", "lead", "lead1", "shopify:customer:c1", 10);
    const c = rec("lead_follow_up", "lead", "lead2", "shopify:customer:c2", 6);
    const d = rec("unpaid_order", "order", "o:3", "shopify:customer:c3", 21);
    const e = rec("quote_follow_up", "custom_quote", "Q-1", "pos:c9", 5);
    const outcomes: MoneyOutcome[] = [
      // c1 bought 8 days ago: A was marked 9 days ago and B 8.5, so A (marked first) is credited; B gets nothing.
      sale("s1", 8, 50_000, "shopify:customer:c1"),
      // c2 bought before C was marked: not credited.
      sale("s2", 6, 70_000, "shopify:customer:c2"),
      // Order o:3 paid 17 days after D was marked: past the 14-day window.
      { kind: "order_paid", ref: "order:o:3", at: agoMs(3), cents: 90_000, keys: ["order:o:3"], customers: ["shopify:customer:c3"] },
      { kind: "quote_accepted", ref: "quote:Q-1", at: agoMs(2), cents: 300_000, keys: ["quote:Q-1"], customers: ["pos:c9"] },
    ];
    const actions = [done(a, 9), done(b, 8.5), done(c, 5), done(d, 20), done(e, 4)];
    const { records, changed } = settleMoneyResults({ records: [a, b, c, d, e], actions, outcomes, now: NOW, windowDays: 14 });
    const by = (r: MoneyResultRecord) => records.find((x) => x.opportunityId === r.opportunityId)!;
    expect(by(a)).toMatchObject({ status: "converted", doneAt: ago(9), outcome: { kind: "sale", ref: "order:s1", cents: 50_000, money: "collected", at: ago(8) }, settledAt: NOW });
    expect(by(b)).toMatchObject({ status: "open", doneAt: ago(8.5), outcome: null });
    expect(by(c)).toMatchObject({ status: "open", outcome: null });
    expect(by(d)).toMatchObject({ status: "no_outcome", outcome: null, settledAt: NOW });
    expect(by(e)).toMatchObject({ status: "converted", outcome: { kind: "quote_accepted", cents: 300_000, money: "booked" } });
    expect(changed).toHaveLength(5);

    // Settling again changes nothing, and a settled result keeps its outcome.
    const again = settleMoneyResults({ records, actions, outcomes, now: NOW, windowDays: 14 });
    expect(again.changed).toEqual([]);
    expect(again.records).toEqual(records);

    // The report: last 30 days, by hand. Marked done: A, B, C, D, E (5). Settled: A, D, E (3). Converted: A, E (2) = 66.67%.
    // Collected $500 (A), booked $3,000 (E). Days to the outcome: A 1, E 2: a median of 1.5.
    const report = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records, windowDays: 14 });
    expect(report.last30.current).toMatchObject({ done: 5, settled: 3, pending: 2, converted: 2, conversionRate: 0.6667, collectedCents: 50_000, bookedCents: 300_000, medianDaysToOutcome: 1.5, liftPoints: null });
    expect(report.last30.current.baseline).toEqual({ shown: 0, settled: 0, converted: 0, rate: null, enough: false });
    expect(report.last30.previous).toMatchObject({ done: 0, settled: 0, converted: 0, conversionRate: null, collectedCents: 0, medianDaysToOutcome: null });
    expect(report.last30.current.bySource.map((s) => [s.source, s.done, s.settled, s.converted, s.collectedCents, s.bookedCents])).toEqual([
      ["abandoned_checkout", 1, 1, 1, 50_000, 0],
      ["quote_follow_up", 1, 1, 1, 0, 300_000],
      ["lead_follow_up", 1, 0, 0, 0, 0],
      ["lead_reply", 1, 0, 0, 0, 0],
      ["unpaid_order", 1, 1, 0, 0, 0],
    ]);
    expect(report.credited.map((x) => [x.source, x.outcome.ref, x.days, x.expectedCents])).toEqual([
      ["quote_follow_up", "quote:Q-1", 2, 15_000],
      ["abandoned_checkout", "order:s1", 1, 15_000],
    ]);
    expect(report.status).toBe("ok");
    expect(report.text).toContain("Money list results, last 30 days: 5 entries marked done, $500.00 collected and $3,000.00 booked; 66.7% converted (2 of 3); no baseline yet, a median 1.5 days to the outcome.");
  });

  it("a sale and the payment of the same order are one outcome, credited once", () => {
    const order = rec("unpaid_order", "order", "o:7", "shopify:customer:ben", 5);
    const checkout = rec("abandoned_checkout", "checkout", "ck", "shopify:customer:ben", 5);
    const outcomes: MoneyOutcome[] = [
      { kind: "order_paid", ref: "order:o:7", at: agoMs(2), cents: 180_000, keys: ["order:o:7"], customers: ["shopify:customer:ben"] },
      { ...sale("o:7", 2, 180_000, "shopify:customer:ben"), ref: "order:o:7" },
    ];
    const { records } = settleMoneyResults({ records: [order, checkout], actions: [done(order, 4), done(checkout, 3)], outcomes, now: NOW, windowDays: 14 });
    expect(records[0]).toMatchObject({ status: "converted", outcome: { ref: "order:o:7", cents: 180_000 } });
    expect(records[1]).toMatchObject({ status: "open", outcome: null });
  });

  it("credits a piece's own line for an entry about one piece, and never the missed booking for a rebook", () => {
    const push = rec("product_push", "product", "S-9", null, 4);
    const rebook = rec("consult_rebook", "appointment", "APT-1", "cal:x", 6);
    const outcomes: MoneyOutcome[] = [
      sale("s9", 2, 100_000, "shopify:customer:z", { "S-9": 20_000, "S-1": 80_000 }),
      { kind: "appointment_booked", ref: "appointment:calendly:APT-1", at: agoMs(4), cents: 0, keys: ["appointment:APT-1"], customers: ["cal:x"] },
      { kind: "appointment_booked", ref: "appointment:calendly:APT-2", at: agoMs(3), cents: 0, keys: ["appointment:APT-2"], customers: ["cal:x"] },
    ];
    const { records } = settleMoneyResults({ records: [push, rebook], actions: [done(push, 3), done(rebook, 5)], outcomes, now: NOW, windowDays: 14 });
    expect(records[0]).toMatchObject({ status: "converted", outcome: { kind: "sale", cents: 20_000, money: "collected" } });
    expect(records[1]).toMatchObject({ status: "converted", outcome: { ref: "appointment:calendly:APT-2", cents: 0, money: "none" } });
  });

  it("credits a saved return with what it kept: a resize or repair the whole refund, a sale or credit up to it, never a refund", () => {
    const base = { baseCents: 30_000, valueCents: 15_000 };
    const resized = rec("return_save", "return", "shopify:refund:1", "shopify:customer:r1", 6, base);
    const exchanged = rec("return_save", "return", "shopify:refund:2", "shopify:customer:r2", 6, base);
    const credited = rec("return_save", "return", "shopify:refund:3", "shopify:customer:r3", 6, base);
    const refunded = rec("return_save", "return", "shopify:refund:4", "shopify:customer:r4", 6, base);
    // The resize and the repair are read from repair tickets: one that resizes and one that doesn't.
    const tickets = readMoneyOutcomes({
      sales: [],
      events: [],
      signals: [
        signal("rt1", "repair.ticket", { kind: "repair_ticket", id: "RS-1" }, { ticketId: "RS-1", customerId: "shopify:customer:r1", work: "Resize to 7", estimateCents: 0 }, ago(4)),
        signal("rt2", "repair.ticket", { kind: "repair_ticket", id: "RP-1" }, { ticketId: "RP-1", customerId: "shopify:customer:r5", work: "Solder clasp", estimateCents: 8_000 }, ago(4)),
        signal("cr1", "sale.credit_redeemed", { kind: "order", id: "shopify:order:c3#credit0" }, { saleId: "shopify:order:c3", customerId: "shopify:customer:r3", amountCents: 12_000 }, ago(3)),
      ],
    });
    expect(tickets.filter((o) => o.kind === "resize_repair" || o.kind === "repair_received" || o.kind === "credit_redeemed").map((o) => [o.kind, o.ref, o.cents]).sort()).toEqual([
      ["credit_redeemed", "order:shopify:order:c3", 12_000],
      ["repair_received", "repair_in:RP-1", 8_000],
      ["resize_repair", "repair_in:RS-1", 0],
    ]);
    const outcomes: MoneyOutcome[] = [...tickets, sale("x2", 2, 50_000, "shopify:customer:r2"), { kind: "payment", ref: "refund:4", at: agoMs(2), cents: 30_000, keys: [], customers: ["shopify:customer:r4"] }];
    const { records } = settleMoneyResults({ records: [resized, exchanged, credited, refunded], actions: [resized, exchanged, credited, refunded].map((r) => done(r, 5)), outcomes, now: NOW, windowDays: 14 });
    expect(records.map((r) => [r.recordId, r.status, r.outcome?.kind ?? null, r.outcome?.cents ?? null])).toEqual([
      // A resize keeps the whole refund, though the ticket charged nothing.
      ["shopify:refund:1", "converted", "resize_repair", 30_000],
      // An exchange for more than the refund keeps the refund.
      ["shopify:refund:2", "converted", "sale", 30_000],
      // Store credit keeps what was spent, up to the refund.
      ["shopify:refund:3", "converted", "credit_redeemed", 12_000],
      // A refund is no outcome.
      ["shopify:refund:4", "open", null, null],
    ]);
  });

  it("matches customers through identity, and only the outcome kinds the source stands for", () => {
    const lead = rec("lead_reply", "lead", "l1", "form:ana", 5);
    const review = rec("review_ask", "order", "o:1", "form:ana", 5);
    const outcomes: MoneyOutcome[] = [
      { kind: "review_posted", ref: "review:r1", at: agoMs(3), cents: 0, keys: ["review:r1"], customers: ["shopify:customer:ana"] },
      sale("s1", 2, 40_000, "shopify:customer:ana"),
    ];
    const customerOf = (ref: string) => (ref === "form:ana" ? "shopify:customer:ana" : ref);
    const { records } = settleMoneyResults({ records: [lead, review], actions: [done(lead, 4), done(review, 4)], outcomes, now: NOW, windowDays: 14, customerOf });
    expect(records[0]!.outcome).toMatchObject({ kind: "sale", cents: 40_000 });
    expect(records[1]!.outcome).toMatchObject({ kind: "review_posted", cents: 0 });
    // Without the identity link, nothing matches.
    const apart = settleMoneyResults({ records: [lead, review], actions: [done(lead, 4), done(review, 4)], outcomes, now: NOW, windowDays: 14 });
    expect(apart.records.map((r) => r.status)).toEqual(["open", "open"]);
  });

  it("a snooze isn't done, the window is the setting, and an outcome up to its last instant counts", () => {
    const a = rec("abandoned_checkout", "checkout", "ck", "c", 10);
    const outcomes = [sale("s1", 2, 10_000, "c")];
    // Snoozed: never marked done, so it is a baseline entry, followed from when it was first shown (10 days ago).
    const snoozed = settleMoneyResults({ records: [a], actions: [done(a, 9, "snoozed")], outcomes, now: NOW, windowDays: 14 });
    expect(snoozed.records[0]).toMatchObject({ doneAt: null, status: "converted" });
    // With a 7-day window from a mark 9 days ago, a sale 1.5 days ago is past it.
    const short = settleMoneyResults({ records: [a], actions: [done(a, 9)], outcomes: [sale("s1", 1.5, 10_000, "c")], now: NOW, windowDays: 7 });
    expect(short.records[0]).toMatchObject({ status: "no_outcome" });
    // A sale at the window's last instant (2 days ago) counts.
    const edge = settleMoneyResults({ records: [a], actions: [done(a, 9)], outcomes: [sale("s1", 2, 10_000, "c")], now: NOW, windowDays: 7 });
    expect(edge.records[0]!.status).toBe("converted");
    // An outcome at the very instant of the mark is not after it.
    const same = settleMoneyResults({ records: [a], actions: [done(a, 9)], outcomes: [sale("s0", 9, 10_000, "c")], now: NOW, windowDays: 14 });
    expect(same.records[0]!.status).toBe("open");
    // Nothing in the future counts.
    const future = settleMoneyResults({ records: [a], actions: [done(a, 1)], outcomes: [sale("sf", -1, 10_000, "c")], now: NOW, windowDays: 14 });
    expect(future.records[0]!.status).toBe("open");
    expect(() => settleMoneyResults({ records: [], actions: [], outcomes: [], now: "not a time", windowDays: 14 })).toThrow(RangeError);
  });

  it("follows a baseline entry again when it is marked done later, and keeps what is settled", () => {
    const base = rec("abandoned_checkout", "checkout", "ck", "c", 40, { status: "no_outcome", settledAt: ago(26) });
    const kept = rec("abandoned_checkout", "checkout", "ck2", "c", 40, { doneAt: ago(10), status: "converted", outcome: { kind: "sale", ref: "order:s1", at: ago(9), cents: 10_000, money: "collected" }, settledAt: ago(9) });
    const other = rec("lead_reply", "lead", "l", "c", 12);
    const outcomes = [sale("s1", 9, 10_000, "c"), sale("s2", 1, 30_000, "c"), sale("s3", 0.5, 5_000, "c")];
    const { records } = settleMoneyResults({ records: [base, kept, other], actions: [done(base, 3), done(kept, 10), done(other, 11)], outcomes, now: NOW, windowDays: 14 });
    // Already settled: stays, and its sale stays its own, so the lead marked 11 days ago (before it) can't take s1.
    expect(records[1]).toEqual(kept);
    // The lead, marked first of the open ones, takes the next sale; the baseline entry, reopened from its mark 3 days
    // ago, the one after.
    expect(records[2]).toMatchObject({ status: "converted", outcome: { ref: "order:s2", cents: 30_000 } });
    expect(records[0]).toMatchObject({ doneAt: ago(3), status: "converted", outcome: { ref: "order:s3", cents: 5_000 } });
  });

  it("shows the baseline and the lift, held back under five settled", () => {
    const marked = [0, 1, 2, 3].map((i) => rec("abandoned_checkout", "checkout", `ck${i}`, `c${i}`, 25));
    const baseline = [0, 1, 2, 3, 4].map((i) => rec("abandoned_checkout", "checkout", `b${i}`, `b${i}`, 25));
    const outcomes = [sale("m0", 20, 10_000, "c0"), sale("m1", 20, 30_000, "c1"), sale("b0", 15, 20_000, "b0")];
    const { records } = settleMoneyResults({ records: [...marked, ...baseline], actions: marked.map((m) => done(m, 24)), outcomes, now: NOW, windowDays: 14 });
    const report = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records, windowDays: 14 });
    const s = report.last30.current.bySource[0]!;
    // Marked: 2 of 4 (50%); baseline: 1 of 5 (20%), enough to judge: 30 points better. The baseline's sale isn't collected.
    expect(s).toMatchObject({ source: "abandoned_checkout", done: 4, settled: 4, converted: 2, conversionRate: 0.5, collectedCents: 40_000, medianDaysToOutcome: 4, liftPoints: 30 });
    expect(s.baseline).toEqual({ shown: 5, settled: 5, converted: 1, rate: 0.2, enough: true });
    expect(liftText(s)).toBe("50% converted (2 of 4) against 20% (1 of 5) not marked done: 30 points better");
    expect(MONEY_RESULT_MIN_BASELINE).toBe(5);
    // Four settled is too few.
    const four = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records: records.filter((r) => r.recordId !== "b4"), windowDays: 14 }).last30.current.bySource[0]!;
    expect(four.baseline).toEqual({ shown: 4, settled: 4, converted: 1, rate: null, enough: false });
    expect(four.liftPoints).toBeNull();
    expect(liftText(four)).toBe("50% converted (2 of 4); 4 entries not marked done settled, too few to judge a baseline");
    // Worse, and no different.
    expect(liftText({ ...s, conversionRate: 0.1, liftPoints: -10 })).toContain("10 points worse");
    expect(liftText({ ...s, conversionRate: 0.2, liftPoints: 0 })).toContain("no different");
    expect(liftText({ ...s, conversionRate: null, done: 2, pending: 2 })).toBe("none settled yet (2 still in their window)");
    expect(liftText({ ...s, conversionRate: null, done: 0 })).toBe("nothing marked done");
  });

  it("puts each entry in the period it was marked done in, and the baseline in the one it was first shown in", () => {
    const old = rec("abandoned_checkout", "checkout", "old", "c", 70, { doneAt: ago(65), status: "converted", outcome: { kind: "sale", ref: "order:x", at: ago(63), cents: 5_000, money: "collected" }, settledAt: ago(58) });
    const older = rec("lead_reply", "lead", "older", "d", 120, { doneAt: ago(100), status: "no_outcome", settledAt: ago(86) });
    const report = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records: [old, older], windowDays: 14 });
    expect(report.last30.current.done).toBe(0);
    expect(report.last30.previous).toMatchObject({ done: 0 });
    expect(report.last90.current).toMatchObject({ done: 1, converted: 1, collectedCents: 5_000 });
    expect(report.last90.previous).toMatchObject({ done: 1, converted: 0, settled: 1 });
    expect(buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records: [], windowDays: 14 })).toMatchObject({ status: "no_data", text: "Money list results: nothing has been shown on the money list yet, so there is nothing to measure." });
    expect(() => buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: "x", records: [], windowDays: 14 })).toThrow(RangeError);
  });
});

describe("money list results: feeding back into the money list", () => {
  const settled = (source: string, n: number, converted: number) =>
    Array.from({ length: n }, (_, i) =>
      rec(source, "checkout", `${source}${i}`, `c${i}`, 30, i < converted ? { doneAt: ago(25), status: "converted", outcome: { kind: "sale", ref: `order:${source}${i}`, at: ago(24), cents: 1_000, money: "collected" }, settledAt: ago(24) } : { doneAt: ago(25), status: "no_outcome", settledAt: ago(11) }),
    );
  it("measures a source once it has ten settled entries marked done, bounded", () => {
    expect(MONEY_RESULT_MIN_SETTLED).toBe(10);
    const open = rec("abandoned_checkout", "checkout", "open", "c", 3, { doneAt: ago(2) });
    const baseline = rec("abandoned_checkout", "checkout", "base", "c", 30, { status: "converted", outcome: { kind: "sale", ref: "order:b", at: ago(29), cents: 1, money: "collected" }, settledAt: ago(29) });
    expect(measuredMoneyRates([...settled("abandoned_checkout", 10, 3), open, baseline], 14)).toEqual({ abandoned_checkout: { rate: 0.3, converted: 3, settled: 10, windowDays: 14 } });
    // Nine: not yet. Open entries and the baseline don't count.
    expect(measuredMoneyRates([...settled("abandoned_checkout", 9, 9), open, baseline], 14)).toEqual({});
    // Bounded: none converted is still 1%, all is 95%.
    expect(measuredMoneyRates(settled("lapsed_customer", 10, 0), 14).lapsed_customer!.rate).toBe(MONEY_RESULT_RATE_RANGE.min);
    expect(measuredMoneyRates(settled("occasion", 12, 12), 21).occasion).toEqual({ rate: MONEY_RESULT_RATE_RANGE.max, converted: 12, settled: 12, windowDays: 21 });
    // An unknown source is never measured.
    expect(measuredMoneyRates(settled("not_a_source", 10, 5), 14)).toEqual({});
  });

  it("the report lists the measured rates and says so", () => {
    const report = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: NOW, records: settled("abandoned_checkout", 10, 4), windowDays: 14 });
    expect(report.measuredRates).toEqual({ abandoned_checkout: { rate: 0.4, converted: 4, settled: 10, windowDays: 14 } });
    expect(report.text).toContain("The money list now values abandoned_checkout 40% (4 of 10) with the store's own measured conversion.");
    expect(report.text).toContain("- abandoned_checkout (a sale): 10 marked done, $40.00 collected; 40% converted (4 of 10); no baseline yet, median 1 days.");
  });
});

describe("money list results: what the list showed", () => {
  it("keeps each opportunity on a list, with its entry, record, customer and value", () => {
    const list = {
      organizationId: ORG,
      items: [
        {
          id: "ml_a1b2c3d4e5f6a7b1",
          opportunities: [
            { id: "mop_a1b2c3d4e5f6a7b1", source: "abandoned_checkout", record: { kind: "checkout", id: "ck", system: "shopify" }, customerRef: "shopify:customer:ana", baseCents: 400_000, valueCents: 60_000 },
            { id: "mop_a1b2c3d4e5f6a7b2", source: "product_push", record: { kind: "product", id: "R".repeat(400), system: null }, customerRef: null, baseCents: 10, valueCents: 2 },
          ],
        },
      ],
    } as never;
    const shown = shownFromList(list, NOW);
    expect(shown[0]).toEqual({ organizationId: ORG, opportunityId: "mop_a1b2c3d4e5f6a7b1", itemId: "ml_a1b2c3d4e5f6a7b1", source: "abandoned_checkout", recordKind: "checkout", recordId: "ck", recordSystem: "shopify", customerRef: "shopify:customer:ana", baseCents: 400_000, valueCents: 60_000, firstShownAt: NOW, lastShownAt: NOW });
    expect(shown[1]!.recordId).toHaveLength(300);
    expect(shown[1]!.customerRef).toBeNull();
  });

  it("doesn't keep an audience campaign, which names no one customer: audiences measure what it brought in", () => {
    const list = {
      organizationId: ORG,
      items: [
        {
          id: "ml_a1b2c3d4e5f6a7b3",
          opportunities: [{ id: "mop_a1b2c3d4e5f6a7b3", source: "audience_campaign", record: { kind: "audience", id: "second_purchase", system: null }, customerRef: null, baseCents: 50_000, valueCents: 1_500 }],
        },
      ],
    } as never;
    expect(shownFromList(list, NOW)).toEqual([]);
    expect(resultNeeds({ source: "audience_campaign", recordKind: "audience", recordId: "second_purchase", customerRef: "c" }, (r) => r)).toBeNull();
  });
});

describe("money list results: calibration", () => {
  it("measures the days from each mark in the period to its first outcome, whoever else it was credited to", () => {
    const a = rec("abandoned_checkout", "checkout", "a", "c", 50);
    const b = rec("lead_reply", "lead", "b", "c", 50);
    const late = rec("abandoned_checkout", "checkout", "late", "d", 50);
    const outside = rec("abandoned_checkout", "checkout", "x", "e", 50);
    const outcomes = [sale("s1", 40, 10_000, "c"), sale("s2", 10, 10_000, "d"), sale("s3", 5, 1, "e")];
    const lags = moneyResultLags({ records: [a, b, late, outside], actions: [done(a, 45), done(b, 42), done(late, 40), done(outside, 70)], outcomes, now: NOW, from: ago(60), to: NOW });
    // a: 5 days; b: 2 days (the same sale); late: 30 days, past any window but within the 90 calibration looks at.
    expect(lags).toEqual([2, 5, 30]);
  });
});

describe("money list results: the brief, ask and Slack", () => {
  const hours = storeHours(TZ, "mon-sat 10:00-18:00; sun closed");
  const a = rec("abandoned_checkout", "checkout", "ck", "c", 5, { doneAt: ago(4), status: "converted", outcome: { kind: "sale", ref: "order:s", at: ago(2), cents: 25_000, money: "collected" }, settledAt: ago(2) });
  const at = "2026-12-21T15:00:00.000Z";
  const records = [{ ...a, firstShownAt: "2026-12-16T15:00:00.000Z", doneAt: "2026-12-17T15:00:00.000Z", outcome: { ...a.outcome!, at: "2026-12-19T15:00:00.000Z" } }];
  const report = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: at, records, windowDays: 14 });

  it("shows a weekly section on the store's first open day, when anything came of the week", () => {
    // 2026-12-21 is a Monday, the first open day of the week.
    const brief = briefMoneyResults(report, records, "2026-12-21", hours)!;
    expect(brief.week).toMatchObject({ done: 1, converted: 1, collectedCents: 25_000 });
    expect(brief.text).toBe(
      [
        "Marked done in the last 7 days: 1 entry marked done, $250.00 collected; 100% converted (1 of 1); no baseline yet, a median 2 days to the outcome.",
        "Credited in the last 7 days: 1 outcome, $250.00 collected.",
        "Last 30 days: 1 entry marked done, $250.00 collected; 100% converted (1 of 1); no baseline yet, a median 2 days to the outcome.",
      ].join("\n"),
    );
    // Another day: not shown. Nothing that week: not shown.
    expect(briefMoneyResults(report, records, "2026-12-22", hours)).toBeNull();
    const quiet = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: "2027-01-11T15:00:00.000Z", records, windowDays: 14 });
    expect(briefMoneyResults(quiet, records, "2027-01-11", hours)).toBeNull();
    expect(briefMoneyResults(buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: at, records: [], windowDays: 14 }), [], "2026-12-21", hours)).toBeNull();
  });

  it("puts the section in the brief only with a result, and only when the money list's systems are connected", () => {
    const section = briefMoneyResults(report, records, "2026-12-21", hours)!;
    const input = { organizationId: ORG, date: "2026-12-20", timeZone: TZ, generatedAt: at, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [] };
    const brief = buildDailyBrief({ ...input, moneyResults: section });
    expect(brief.moneyResults).toEqual(section);
    expect(brief.text).toContain(`What the money list brought in\n${section.text}`);
    expect(buildDailyBrief(input).text).not.toContain("What the money list brought in");
    // Nothing the money list reads is connected: the section is left out, whatever was worked out.
    const none = instanceCoverage({ now: at, enabled: [], scheduled: [], skipped: [], webhooks: [], runs: [], imported: {} });
    const withheld = buildDailyBrief({ ...input, coverage: none, moneyResults: section });
    expect(withheld.moneyResults).toBeUndefined();
    expect(withheld.text).not.toContain("What the money list brought in");
    const store = instanceCoverage({ now: at, enabled: ["shopify"], scheduled: ["shopify"], skipped: [], webhooks: [], runs: [{ id: "shopify", outcome: "succeeded", finishedAt: at }], imported: { shopify: at } });
    expect(buildDailyBrief({ ...input, coverage: store, moneyResults: section }).moneyResults).toEqual(section);
  });

  it("knows what did the money list bring in and is KaratOS working, ahead of the money list and sales", () => {
    const yes = ["Is our KaratOS working?", "What did the money list bring in?", "What has the money list brought in?", "Is KaratOS working?", "money list results", "Is the money list working?", "Is KaratOS paying off?", "Did the money list pay off this month?", "is karatos worth it"];
    for (const q of yes) expect(asksMoneyResults(q), q).toBe(true);
    for (const q of ["What should we do today to make money?", "Money list", "Who should we call today?", "Is everything syncing?", "What sold this week?"]) expect(asksMoneyResults(q), q).toBe(false);
    const intent = (q: string) => {
      const r = routeQuestion(q, { now: new Date(NOW), timeZone: TZ });
      return r.kind === "intent" ? r.intent : r.kind;
    };
    for (const q of yes) expect(intent(q), q).toBe("money_results");
    // The order stays sensible: the money list, sales, syncing and the other desks still route where they did.
    expect(asksMoneyList("What did the money list bring in?")).toBe(true);
    expect(intent("What should we do today to make money?")).toBe("money_list");
    expect(intent("Money list")).toBe("money_list");
    expect(intent("What sold this week?")).toBe("sales");
    expect(intent("What did we bring in last week?")).toBe("sales");
    expect(intent("Is KaratOS syncing?")).toBe("sync_health");
    expect(intent("Is the money list syncing?")).toBe("sync_health");
    // A results question that also asks about syncing is a sync question.
    expect(asksMoneyResults("Is KaratOS working? Is Shopify syncing?")).toBe(true);
    expect(intent("Is KaratOS working? Is Shopify syncing?")).toBe("sync_health");
    expect(intent("How do consultations convert?")).toBe("appointments");
    expect(intent("How are custom deals converting?")).toBe("custom_funnel");
  });

  it("answers from the report, and says when there is none", () => {
    const route = { kind: "intent" as const, intent: "money_results" as const };
    const data = { timeZone: TZ, generatedAt: at, recommendations: [], lastSaleBefore: null, latestSynced: null, day: { events: [], truncated: false } } as never;
    const a1 = answerQuestion("What did the money list bring in?", route, { ...(data as object), moneyResults: report } as never);
    expect(a1).toMatchObject({ intent: "money_results", status: "answered", moneyResults: report });
    expect(a1.facts.map((f) => [f.label, f.value])).toEqual([
      ["money list entries marked done, last 30 days", 1],
      ["money list entries converted, last 30 days", 1],
      ["collected from money list entries marked done, last 30 days", 25_000],
    ]);
    expect(a1.text.startsWith(report.text)).toBe(true);
    expect(answerQuestion("Is KaratOS working?", route, data)).toMatchObject({ status: "no_data", text: "Money list results aren't set up on this instance." });
    const empty = buildMoneyResults({ organizationId: ORG, timeZone: TZ, now: at, records: [], windowDays: 14 });
    expect(answerQuestion("Is KaratOS working?", route, { ...(data as object), moneyResults: empty } as never)).toMatchObject({ status: "no_data", text: empty.text });
    const withPeriod = answerQuestion("What did the money list bring in last week?", { ...route, period: { label: "last week", fromDay: "2026-12-14", toDay: "2026-12-20", from: "", to: "", days: 7 } } as never, { ...(data as object), moneyResults: report } as never);
    expect(withPeriod.text).toContain("the period asked about (last week) doesn't change them");
  });
});

describe("money list results over any period, for the year review", () => {
  const conv = (daysAgo: number, cents: number, money: "collected" | "booked") => ({ status: "converted" as const, outcome: { kind: "sale", ref: `order:p${daysAgo}`, at: ago(daysAgo), cents, money }, settledAt: ago(daysAgo) });

  it("tallies the entries marked done in it against those shown in it and never marked done", () => {
    const records = [
      rec("abandoned_checkout", "order", "shopify:checkout:p1", null, 100, { doneAt: ago(99), ...conv(95, 40_000, "collected") }),
      rec("lead_follow_up", "lead", "lead_p2", null, 80, { doneAt: ago(79), ...conv(70, 150_000, "booked") }),
      rec("lapsed_customer", "customer", "cust_p3", "cust_p3", 60, { doneAt: ago(59), status: "no_outcome", settledAt: ago(29) }),
      // Marked done before the period: not in it.
      rec("abandoned_checkout", "order", "shopify:checkout:p4", null, 200, { doneAt: ago(199), ...conv(190, 99_000, "collected") }),
      ...[1, 2, 3, 4].map((i) => rec("lapsed_customer", "customer", `cust_b${i}`, `cust_b${i}`, 100 + i, { status: "no_outcome", settledAt: ago(70 + i) })),
      rec("lapsed_customer", "customer", "cust_b5", "cust_b5", 105, conv(90, 25_000, "collected")),
    ];
    const p = moneyResultPeriod(records, ago(120), ago(0));
    expect(p).toMatchObject({ done: 3, settled: 3, converted: 2, conversionRate: 0.6667, collectedCents: 40_000, bookedCents: 150_000, baseline: { shown: 5, settled: 5, converted: 1, rate: 0.2, enough: true }, liftPoints: 46.7 });
    expect(p.bySource.map((s) => s.source)).toEqual(["abandoned_checkout", "lead_follow_up", "lapsed_customer"]);
    expect(p.from).toBe(ago(120));
    // A period before any was marked done.
    expect(moneyResultPeriod(records, ago(400), ago(300))).toMatchObject({ done: 0, conversionRate: null, liftPoints: null, bySource: [] });
  });

  it("needs a start before its end", () => {
    expect(() => moneyResultPeriod([], ago(0), ago(1))).toThrow(RangeError);
    expect(() => moneyResultPeriod([], ago(1), ago(1))).toThrow(RangeError);
    expect(() => moneyResultPeriod([], "not a time", ago(1))).toThrow(RangeError);
  });
});
