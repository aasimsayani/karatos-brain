import { describe, expect, it } from "vitest";
import type { CustomDeal, EventEnvelope, Lead, Signal } from "@karatos/core";
import {
  answerQuestion,
  asksCustomFollowUps,
  asksCustomFunnel,
  briefCustomFunnel,
  buildCustomFunnel,
  buildDailyBrief,
  combineDepartments,
  configureDepartments,
  CUSTOM_QUOTE_FOLLOW_UP_RULE,
  CUSTOM_QUOTE_STALE_DAYS,
  customQuoteFollowUpReasoner,
  RETAIL_DEPARTMENTS,
  selectDepartments,
  customDealId,
  customFollowUpId,
  customFollowUps,
  customFunnelLine,
  customFunnelRates,
  customFunnelSettings,
  customOrders,
  CUSTOM_FUNNEL_RATES,
  CUSTOM_QUOTE_DEFAULT_CENTS,
  CUSTOM_RATE_MIN_DEALS,
  detectCustomDeals,
  followUpsText,
  FUNNEL_MIN_SAMPLE,
  funnelPeriod,
  funnelPeriodText,
  reached,
  readQuotes,
  routeQuestion,
  typicalCustomQuote,
  type CustomFunnel,
} from "../src/index.js";

/**
 * The custom deal funnel worked out from a store's leads, quotes and custom
 * orders, each figure checked against values worked out by hand. Every
 * reference and amount is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY = 86_400_000;
const ago = (days: number, hours = 0) => new Date(NOW_MS - days * DAY - hours * 3_600_000).toISOString();

let n = 0;
/** The signals the custom orders department keeps for an event, from its own extractor. */
function extract(type: string, payload: Record<string, unknown>, occurredAt: string, source = "manual"): Signal[] {
  n++;
  const event: EventEnvelope = { id: `evt_${source}_${n}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload };
  const schema = combineDepartments([customOrders]).payloadSchemas[type];
  if (schema) schema.parse(payload);
  return customOrders.extractors.flatMap((x) => x.extract([], event) as Signal[]);
}
const quote = (quoteId: string, at: string, amountCents: number, extra: Record<string, unknown> = {}) => extract("custom_quote.sent", { quoteId, amountCents, sentAt: at, ...extra }, at);
const status = (quoteId: string, at: string, s: string, extra: Record<string, unknown> = {}) => extract("custom_quote.status_changed", { quoteId, status: s, ...extra }, at);
const order = (orderId: string, at: string, customerId: string, quotedCents: number, extra: Record<string, unknown> = {}) =>
  extract("custom_order.created", { orderId, customerId, description: "Custom ring", quotedCents, dueBy: "2027-02-01", ...extra }, at);
const pay = (orderId: string, at: string, amountCents: number) => extract("custom_order.payment_received", { orderId, amountCents }, at);
const stage = (orderId: string, at: string, s: string) => extract("custom_order.stage_changed", { orderId, stage: s }, at);
const identity = (refs: string[], at: string): Signal => ({ id: `sig_identity_${refs[0]}`, organizationId: ORG, kind: "customer.identity", subject: { kind: "customer_identity", id: refs[0]! }, value: { refs }, confidence: 1, derivedFromEventIds: [`ev_id_${refs[0]}`], observedAt: at });

function lead(id: string, firstSeenDaysAgo: number, over: Partial<Lead> = {}): Lead {
  const at = ago(firstSeenDaysAgo);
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
    kindReason: "the web form was a custom order request",
    status: "replied",
    statusReason: "the store first answered",
    firstSeenAt: at,
    inquiries: 1,
    replyDueAt: at,
    firstReplyAt: at,
    firstReplyBusinessHours: 1,
    pastDue: false,
    waitingBusinessHours: 0,
    lastCustomerAt: at,
    lastStoreAt: at,
    awaitingAnswerSince: null,
    followUp: null,
    won: null,
    closedAt: null,
    closedBy: null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: [`ev_lead_${id}`],
    updatedAt: NOW,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// A realistic store: seven custom deals in the last 30 days, two in the 30 before.

const LEADS = [
  lead("a", 20, { source: "Instagram" }),
  lead("b", 25, { source: "Instagram" }),
  lead("c", 10),
  lead("d", 12),
  lead("e", 6),
  lead("f", 15, { source: "Instagram" }),
  lead("g", 45, { status: "closed", statusReason: "no word either way for 30 days" }),
  // A repair lead: no deal unless a quote or order links to it.
  lead("r", 5, { kind: "repair" }),
];
const L = (id: string) => LEADS.find((l) => l.id === `lead_${id.padStart(16, "a")}`)!;
const today = "2026-12-18";

const SIGNALS: Signal[] = [
  // a: quoted by lead id, accepted, signed by quote id, deposit, delivered.
  ...quote("Q1", ago(18), 500_000, { leadId: L("a").id, description: "Oval solitaire" }),
  ...status("Q1", ago(15), "accepted"),
  ...order("CO1", ago(14), "pos_customer:a", 500_000, { quoteId: "Q1" }),
  ...pay("CO1", ago(14), 150_000),
  ...pay("CO1", ago(2), 350_000),
  ...stage("CO1", ago(2), "delivered"),
  // b: quoted and signed by the customer alone, through identity matching.
  identity(["form_customer:b", "pos_customer:b2"], ago(30)),
  ...quote("Q2", ago(22), 800_000, { customerId: "pos_customer:b2" }),
  ...status("Q2", ago(20), "accepted"),
  ...order("CO2", ago(19), "pos_customer:b2", 800_000),
  ...pay("CO2", ago(18), 200_000),
  // c: quoted 9 days ago, no answer.
  ...quote("Q3", ago(9), 400_000, { leadId: L("c").id, description: "Sapphire halo" }),
  // d: quoted 8 days ago, runs out in 3 days.
  ...quote("Q4", ago(8), 300_000, { leadId: L("d").id, expiresOn: "2026-12-21" }),
  // e: answered 6 days ago, never quoted.
  // f: quote accepted 10 days ago, no order, no deposit.
  ...quote("Q5", ago(14), 600_000, { leadId: L("f").id }),
  ...status("Q5", ago(10), "accepted"),
  // A quote with no lead, declined.
  ...quote("Q6", ago(5), 200_000, { customerId: "pos_customer:zed" }),
  ...status("Q6", ago(3), "declined"),
  // A walk-in custom order 40 days ago, deposit the same day.
  ...order("CO9", ago(40), "pos_customer:wal", 100_000),
  ...pay("CO9", ago(40), 50_000),
];

const deals = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals: SIGNALS, leads: LEADS });
const byLead = (id: string) => deals.find((d) => d.leadId === L(id).id)!;
const funnel = buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals, leads: LEADS });

describe("custom quotes: events and signals", () => {
  it("keeps a sent quote and each status change as signals, dated when sent", () => {
    // Recorded two days after it was sent: dated when it was sent.
    const [sent] = quote("QX", ago(1), 120_000, { customerId: "pos_customer:x", expiresOn: "2027-01-01", description: "Pendant", sentAt: "2026-12-15T10:00:00-05:00" });
    expect(sent).toMatchObject({
      kind: "custom.quote",
      subject: { kind: "custom_quote", id: "QX" },
      observedAt: "2026-12-15T15:00:00.000Z",
      value: { quoteId: "QX", leadId: null, customerId: "pos_customer:x", amountCents: 120_000, sentAt: "2026-12-15T15:00:00.000Z", expiresOn: "2027-01-01", description: "Pendant" },
    });
    const [noTime] = extract("custom_quote.sent", { quoteId: "QY", leadId: "lead_1", amountCents: 5_000 }, ago(1));
    expect(noTime!.value).toMatchObject({ sentAt: ago(1), leadId: "lead_1", customerId: null, expiresOn: null, description: null });
    const [changed] = status("QX", ago(1), "revised", { amountCents: 110_000, expiresOn: "2027-01-15" });
    expect(changed).toMatchObject({ kind: "custom.quote_status", subject: { kind: "custom_quote", id: "QX" }, value: { quoteId: "QX", status: "revised", amountCents: 110_000, expiresOn: "2027-01-15" } });
    expect(status("QX", ago(1), "accepted")[0]!.value).toEqual({ quoteId: "QX", status: "accepted", amountCents: null, expiresOn: null });
  });

  it("turns down a quote that names neither its lead nor its customer, or has no amount", () => {
    const schemas = combineDepartments([customOrders]).payloadSchemas;
    expect(schemas["custom_quote.sent"]!.safeParse({ quoteId: "Q", amountCents: 100 }).success).toBe(false);
    expect(schemas["custom_quote.sent"]!.safeParse({ quoteId: "Q", customerId: "c:1", amountCents: 0 }).success).toBe(false);
    expect(schemas["custom_quote.sent"]!.safeParse({ quoteId: "Q", customerId: "c:1", amountCents: 100, expiresOn: "soon" }).success).toBe(false);
    expect(schemas["custom_quote.status_changed"]!.safeParse({ quoteId: "Q", status: "lost" }).success).toBe(false);
    // An order may name the quote and lead it came from.
    expect(order("CO-x", ago(1), "c:1", 100, { quoteId: "Q", leadId: "lead_x" })[0]!.value).toMatchObject({ quoteId: "Q", leadId: "lead_x" });
  });

  it("reads a quote's state: revised amounts, answers in order, and a quote past its last day expired", () => {
    const signals = [
      ...quote("R1", ago(10), 100_000, { customerId: "c:1", expiresOn: "2026-12-30" }),
      ...status("R1", ago(8), "revised", { amountCents: 90_000 }),
      ...status("R1", ago(6), "declined"),
      ...status("R1", ago(4), "revised", { amountCents: 80_000, expiresOn: "2026-12-16" }),
      ...quote("R2", ago(5), 50_000, { customerId: "c:2" }),
      ...status("R2", ago(-1), "accepted"),
    ];
    const q = readQuotes(signals, NOW, today, (d) => `${d}T23:59:59.000Z`);
    expect(q.get("R1")).toMatchObject({ amountCents: 80_000, sentAt: ago(10), lastSentAt: ago(4), expiresOn: "2026-12-16", state: "expired", answeredAt: "2026-12-16T23:59:59.000Z", revisions: 2 });
    // An answer dated after now isn't read yet.
    expect(q.get("R2")).toMatchObject({ state: "open", answeredAt: null, revisions: 0 });
    // Without a store day, the UTC day and the start of the next day.
    expect(readQuotes(signals, NOW).get("R1")!.answeredAt).toBe("2026-12-17T00:00:00.000Z");
    // Its last day isn't past on that day.
    expect(readQuotes(signals, "2026-12-16T20:00:00.000Z", "2026-12-16").get("R1")!.state).toBe("open");
    // A quote sent again takes the latest amount, and is first sent when it was first sent.
    const resent = readQuotes([...quote("R3", ago(9), 70_000, { customerId: "c:3" }), ...quote("R3", ago(2), 65_000, { customerId: "c:3" })], NOW).get("R3")!;
    expect(resent).toMatchObject({ amountCents: 65_000, sentAt: ago(9), lastSentAt: ago(2), revisions: 1 });
    // Sent again after it was declined: open again, with the new last day, and the description kept.
    const again = readQuotes([...quote("R4", ago(9), 70_000, { customerId: "c:4", description: "Locket", expiresOn: "2026-12-01" }), ...status("R4", ago(7), "declined"), ...quote("R4", ago(3), 60_000, { customerId: "c:4" })], NOW).get("R4")!;
    expect(again).toMatchObject({ state: "open", answeredAt: null, amountCents: 60_000, lastSentAt: ago(3), expiresOn: null, revisions: 1, description: "Locket", customerId: "c:4" });
    expect(again.signals).toHaveLength(3);
    // A status for a quote never sent is nothing; at the same moment, the quote comes before its answer.
    expect(readQuotes(status("R5", ago(1), "accepted"), NOW).size).toBe(0);
    const same = readQuotes([...status("R6", ago(2), "accepted"), ...quote("R6", ago(2), 10_000, { customerId: "c:6" })], NOW).get("R6")!;
    expect(same).toMatchObject({ state: "accepted", answeredAt: ago(2) });
    // A status before the quote was sent is left out.
    expect(readQuotes([...status("R7", ago(3), "declined"), ...quote("R7", ago(2), 10_000, { customerId: "c:7" })], NOW).get("R7")!.state).toBe("open");
  });
});

describe("detectCustomDeals: linking the chain", () => {
  it("starts a deal from each custom lead, and from quotes and orders with no lead, latest first", () => {
    expect(deals.map((d) => [d.startedAs, d.leadId ?? d.quotes[0]?.quoteId ?? d.orderId])).toEqual([
      ["quote", "Q6"],
      ["lead", L("e").id],
      ["lead", L("c").id],
      ["lead", L("d").id],
      ["lead", L("f").id],
      ["lead", L("a").id],
      ["lead", L("b").id],
      ["order", "CO9"],
      ["lead", L("g").id],
    ]);
    // The repair lead is no custom deal.
    expect(deals.some((d) => d.leadId === L("r").id)).toBe(false);
    expect(deals.every((d) => /^deal_[0-9a-f]{16}$/.test(d.id))).toBe(true);
    expect(byLead("a").id).toBe(customDealId(`lead:${L("a").id}`));
  });

  it("follows one deal from inquiry to delivery, by the ids each record names", () => {
    expect(byLead("a")).toMatchObject({
      stage: "delivered",
      source: "Instagram",
      inquiryAt: ago(20),
      quotedAt: ago(18),
      acceptedAt: ago(15),
      depositAt: ago(14),
      deliveredAt: ago(2),
      closedAt: null,
      orderId: "CO1",
      orderCents: 500_000,
      depositCents: 150_000,
      paidCents: 500_000,
      wonCents: 500_000,
      quoteCents: 500_000,
      description: "Custom ring",
      customerRef: "form_customer:a",
      stageReason: `custom order CO1 was delivered on ${ago(2).slice(0, 10)}`,
    });
    expect(byLead("a").quotes).toEqual([{ quoteId: "Q1", amountCents: 500_000, sentAt: ago(18), lastSentAt: ago(18), expiresOn: null, state: "accepted", answeredAt: ago(15), revisions: 0 }]);
    expect(byLead("a").eventIds).toEqual(expect.arrayContaining(["ev_lead_a"]));
  });

  it("links a quote and an order to a lead through identity matching when they name only the customer", () => {
    expect(byLead("b")).toMatchObject({ stage: "deposited", customerRef: "form_customer:b", quotedAt: ago(22), acceptedAt: ago(20), depositAt: ago(18), orderId: "CO2", wonCents: 800_000, depositCents: 200_000 });
    expect(byLead("b").stageReason).toBe(`the deposit of $2,000.00 on custom order CO2 came in on ${ago(18).slice(0, 10)}`);
  });

  it("says where each open or closed deal stands", () => {
    expect(byLead("c")).toMatchObject({ stage: "quoted", quoteCents: 400_000, wonCents: null, stageReason: `quote Q3 for $4,000.00 was sent on ${ago(9).slice(0, 10)} and is waiting on an answer` });
    expect(byLead("e")).toMatchObject({ stage: "inquiry", quotes: [], stageReason: "no quote has been recorded yet" });
    expect(byLead("g")).toMatchObject({ stage: "inquiry", stageReason: "the inquiry was closed (no word either way for 30 days) with no quote" });
    expect(byLead("f")).toMatchObject({ stage: "accepted", acceptedAt: ago(10), orderId: null, wonCents: null, stageReason: `quote Q5 was accepted on ${ago(10).slice(0, 10)}, with no order or deposit yet` });
    const q6 = deals.find((d) => d.quotes[0]?.quoteId === "Q6")!;
    expect(q6).toMatchObject({ stage: "declined", source: "no inquiry on record", inquiryAt: ago(5), closedAt: ago(3), customerRef: "pos_customer:zed", stageReason: `quote Q6 was declined on ${ago(3).slice(0, 10)}` });
    const walk = deals.find((d) => d.orderId === "CO9")!;
    expect(walk).toMatchObject({ startedAs: "order", stage: "deposited", inquiryAt: ago(40), acceptedAt: ago(40), quotedAt: null, wonCents: 100_000 });
  });

  it("links by the customer only to a lead first seen before, within 90 days, and keeps a second order apart", () => {
    const leads = [lead("h", 100), lead("k", 3, { kind: "purchase_question" })];
    const signals = [
      // Sent 99 days after the lead: too long after it to be its quote.
      ...quote("QH", ago(1), 90_000, { customerId: "form_customer:h" }),
      // A lead about something else is still the deal's start, once a quote follows it.
      ...quote("QK", ago(2), 70_000, { customerId: "form_customer:k" }),
      ...order("OK1", ago(1), "form_customer:k", 70_000, { quoteId: "QK" }),
      ...order("OK2", ago(0, 1), "form_customer:k", 20_000, { quoteId: "QK" }),
      // A quote naming a lead the desk doesn't have links by its customer instead.
      ...quote("QZ", ago(1), 10_000, { leadId: "lead_unknown", customerId: "c:zz" }),
    ];
    const d = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads });
    const of = (q: string) => d.find((x) => x.quotes.some((y) => y.quoteId === q))!;
    expect(of("QH").startedAs).toBe("quote");
    expect(d.find((x) => x.leadId === leads[0]!.id)).toMatchObject({ stage: "inquiry", quotes: [] });
    expect(of("QK")).toMatchObject({ leadId: leads[1]!.id, orderId: "OK1", stage: "accepted" });
    expect(d.find((x) => x.orderId === "OK2")).toMatchObject({ startedAs: "order", leadId: null });
    expect(of("QZ")).toMatchObject({ startedAs: "quote", leadId: null, customerRef: "c:zz" });
  });

  it("puts a customer's second quote with no lead on the same deal, and picks the deal with an accepted quote for an order", () => {
    const signals = [
      ...quote("P1", ago(20), 100_000, { customerId: "c:p" }),
      ...status("P1", ago(18), "declined"),
      ...quote("P2", ago(10), 90_000, { customerId: "c:p" }),
      ...status("P2", ago(8), "accepted"),
      ...order("PO", ago(7), "c:p", 90_000),
      // Another customer's quote from long ago and a new one: two deals.
      ...quote("S1", ago(200), 50_000, { customerId: "c:s" }),
      ...quote("S2", ago(5), 50_000, { customerId: "c:s" }),
    ];
    const d = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    const p = d.find((x) => x.quotes.some((q) => q.quoteId === "P1"))!;
    expect(p.quotes.map((q) => q.quoteId)).toEqual(["P1", "P2"]);
    expect(p).toMatchObject({ orderId: "PO", acceptedAt: ago(8), quoteCents: 90_000, stage: "accepted" });
    expect(d.filter((x) => x.customerRef === "c:s")).toHaveLength(2);
  });

  it("calls an order cancelled, a quote run out expired, and a quote declined then revised open again", () => {
    const signals = [
      ...quote("X1", ago(20), 100_000, { customerId: "c:x1" }),
      ...order("XO", ago(15), "c:x1", 100_000, { quoteId: "X1" }),
      ...stage("XO", ago(10), "casting"),
      ...stage("XO", ago(5), "cancelled"),
      ...quote("X2", ago(20), 100_000, { customerId: "c:x2", expiresOn: "2026-12-10" }),
      ...quote("X3", ago(20), 100_000, { customerId: "c:x3" }),
      ...status("X3", ago(15), "declined"),
      ...status("X3", ago(12), "revised", { amountCents: 95_000 }),
    ];
    const d = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    const of = (q: string) => d.find((x) => x.quotes.some((y) => y.quoteId === q))!;
    expect(of("X1")).toMatchObject({ stage: "cancelled", closedAt: ago(5), wonCents: null, stageReason: `custom order XO was cancelled on ${ago(5).slice(0, 10)}` });
    expect(of("X2")).toMatchObject({ stage: "expired", closedAt: "2026-12-11T05:00:00.000Z", stageReason: "quote X2 ran out on 2026-12-10 with no answer" });
    expect(of("X3")).toMatchObject({ stage: "quoted", quoteCents: 95_000, stageReason: `quote X3 for $950.00 was last revised on ${ago(12).slice(0, 10)} and is waiting on an answer` });
  });

  it("is the same every time, ignores what is dated after now, and needs a time", () => {
    expect(detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals: [...SIGNALS].reverse(), leads: [...LEADS].reverse() })).toEqual(deals);
    const later = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: ago(16), signals: SIGNALS, leads: LEADS });
    expect(later.find((d) => d.leadId === L("a").id)).toMatchObject({ stage: "quoted", acceptedAt: null, orderId: null });
    expect(later.some((d) => d.leadId === L("e").id)).toBe(false);
    expect(() => detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: "soon", signals: [], leads: [] })).toThrow("now must be a time");
  });

  it("counts a later step as reaching every step before it", () => {
    const walk = deals.find((d) => d.orderId === "CO9")!;
    expect(["inquiry", "quoted", "accepted", "deposited", "delivered"].map((s) => reached(walk, s as never))).toEqual([true, true, true, true, false]);
    expect(reached(byLead("e"), "quoted")).toBe(false);
  });
});

describe("the funnel report", () => {
  it("counts each step and its conversion over the last 30 days, holding back shares under five", () => {
    const p = funnel.last30.current;
    expect(p).toMatchObject({ deals: 7, fromDay: "2026-11-19", toDay: "2026-12-18", quoted: 6, won: 2, wonCents: 1_300_000, depositCents: 350_000, deposits: 2 });
    expect(p.steps).toEqual([
      { step: "inquiry", count: 7, fromPrevious: null, fromInquiry: 1 },
      { step: "quoted", count: 6, fromPrevious: 0.857, fromInquiry: 0.857 },
      { step: "accepted", count: 3, fromPrevious: 0.5, fromInquiry: 0.429 },
      { step: "deposited", count: 2, fromPrevious: null, fromInquiry: 0.286 },
      { step: "delivered", count: 1, fromPrevious: null, fromInquiry: 0.143 },
    ]);
    // Six quotes: $5,000, $8,000, $4,000, $3,000, $6,000 and $2,000.
    expect(p.averageQuoteCents).toBe(466_667);
    // Two deposits are too few for a share.
    expect(p.depositShare).toBeNull();
    expect(p.medians).toEqual([
      // 2, 3, 1, 4, 1 and 0 days: the nearest-rank median of six is the third.
      { from: "inquiry", to: "quoted", days: 1, sample: 6 },
      { from: "quoted", to: "accepted", days: null, sample: 3 },
      { from: "accepted", to: "deposited", days: null, sample: 2 },
      { from: "deposited", to: "delivered", days: null, sample: 1 },
      { from: "inquiry", to: "deposited", days: null, sample: 2 },
    ]);
    expect(p.bySource).toEqual([
      { source: "Instagram", inquiries: 3, quoted: 3, deposited: 2, conversion: null, wonCents: 1_300_000 },
      { source: "web form", inquiries: 3, quoted: 2, deposited: 0, conversion: null, wonCents: 0 },
      { source: "no inquiry on record", inquiries: 1, quoted: 1, deposited: 0, conversion: null, wonCents: 0 },
    ]);
    expect(p.citation.systems).toEqual(["Instagram", "no inquiry on record", "web form"]);
    expect(p.citation.eventIds).toEqual(expect.arrayContaining(["ev_lead_a", "ev_lead_e"]));
  });

  it("compares with the 30 days before, and covers 90 days too", () => {
    expect(funnel.last30.previous).toMatchObject({ deals: 2, won: 1, wonCents: 100_000, fromDay: "2026-10-20", toDay: "2026-11-18" });
    expect(funnel.last30.trend).toMatchObject({ inquiries: { current: 7, previous: 2, change: 5 }, conversionPercent: { current: 28.6, previous: null, change: null }, wonCents: { change: 1_200_000 } });
    expect(funnel.last30.trend.text).toBe(
      "Against the 30 days before: inquiries up 5, from 2 to 7; inquiry to deposit too few to compare (each side needs 5 inquiries); won value up $12,000.00, from $1,000.00 to $13,000.00.",
    );
    expect(funnel.last90.current).toMatchObject({ deals: 9, won: 3, wonCents: 1_400_000 });
    expect(funnel.last90.current.steps.map((s) => s.count)).toEqual([9, 7, 4, 3, 1]);
    // Three deposits with their orders: 30%, 25% and 50%... still under five.
    expect(funnel.last90.current.depositShare).toBeNull();
    expect(funnel.last90.previous.deals).toBe(0);
    expect(funnel.last90.trend.text).toContain("inquiries up 9, from 0 to 9");
  });

  it("works out a deposit share, an average and a median once five deals are behind them", () => {
    const many: CustomDeal[] = [0, 1, 2, 3, 4].map((i) => ({
      ...byLead("b"),
      id: customDealId(`t${i}`),
      inquiryAt: ago(10 + i),
      quotedAt: ago(9 + i),
      acceptedAt: ago(8 + i),
      depositAt: ago(7),
      deliveredAt: null,
      orderCents: 100_000,
      depositCents: [10_000, 20_000, 30_000, 40_000, 50_000][i]!,
      quoteCents: 100_000 * (i + 1),
      wonCents: 100_000,
      stage: "deposited",
    }));
    const p = funnelPeriod(many, "2026-11-19", today, TZ, NOW_MS);
    expect(p.depositShare).toBe(0.3);
    expect(p.averageQuoteCents).toBe(300_000);
    expect(p.medians.find((m) => m.from === "accepted")).toEqual({ from: "accepted", to: "deposited", days: 3, sample: 5 });
    expect(p.medians.find((m) => m.from === "inquiry" && m.to === "deposited")).toEqual({ from: "inquiry", to: "deposited", days: 5, sample: 5 });
    expect(p.steps.find((s) => s.step === "deposited")).toEqual({ step: "deposited", count: 5, fromPrevious: 1, fromInquiry: 1 });
    expect(p.bySource[0]).toMatchObject({ inquiries: 5, deposited: 5, conversion: 1, wonCents: 500_000 });
    expect(funnelPeriodText(p)).toContain("deposit 30% of the order on average");
    // A step recorded before the one before it isn't a time between them.
    const odd = funnelPeriod([{ ...many[0]!, acceptedAt: ago(20) }], "2026-11-19", today, TZ, NOW_MS);
    expect(odd.medians.find((m) => m.from === "quoted")!.sample).toBe(0);
    expect(funnelPeriod([], "2026-11-19", today, TZ, NOW_MS).to).toBe(NOW);
    expect(funnelPeriod([], "2026-11-01", "2026-11-02", TZ, NOW_MS).to).toBe("2026-11-03T05:00:00.000Z");
  });

  it("says the funnel in words, too few to judge where it is", () => {
    expect(funnelPeriodText(funnel.last30.current)).toBe(
      "7 inquiries, 6 quoted (85.7% of inquiries), 3 accepted (50% of quoted), 2 deposited (too few to judge), 1 delivered (too few to judge), 2 deals won for $13,000.00, average quote $4,666.67, deposit share too few to judge (2 deposits), median days: inquiry to quoted 1 day; quoted to accepted too few to judge (3); accepted to deposited too few to judge (2); deposited to delivered too few to judge (1); inquiry to deposited too few to judge (2)",
    );
    expect(funnelPeriodText(funnel.last90.previous)).toBe("no custom inquiries");
    const lines = funnel.text.split("\n");
    expect(lines[0]).toBe(`Custom deals, last 30 days (2026-11-19 to 2026-12-18): ${funnelPeriodText(funnel.last30.current)}.`);
    expect(lines).toContain("By source: web form 4 in, 2 quoted, 0 won (too few to judge); Instagram 3 in, 3 quoted, 2 won (too few to judge); no inquiry on record 2 in, 2 quoted, 1 won (too few to judge).");
    expect(lines[4]).toBe(lines.find((l) => l.startsWith("By source:")));
    expect(lines[2]).toMatch(/^Custom deals, last 90 days \(2026-09-20 to 2026-12-18\): 9 inquiries, 7 quoted/);
    expect(lines.at(-1)).toMatch(/^- Quote Q4, .* \{cfu_[0-9a-f]{16}\}$/);
    expect(lines).toContain("Open now: 2 quotes waiting on an answer, 1 accepted deal waiting on a deposit.");
    expect(funnel.text).toContain("4 custom deal follow-ups worth about $8,883.33 in expected value:");
    expect(customFunnelLine(funnel)).toBe("Custom deals, last 30 days: 7 inquiries, 6 quoted, 2 won for $13,000.00 (28.6% of inquiries); 4 follow-ups worth about $8,883.33.");
    expect(funnel).toMatchObject({ status: "ok", minimumSample: FUNNEL_MIN_SAMPLE, open: { quoted: 2, accepted: 1 }, followUpValueCents: 888_333, settings: customFunnelSettings() });
  });

  it("says when there is nothing yet", () => {
    const empty = buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals: [], leads: [] });
    expect(empty.status).toBe("no_data");
    expect(empty.text).toBe("Custom deal funnel: no custom inquiries, quotes or custom orders have come in yet, so there is nothing to follow.");
    expect(briefCustomFunnel(empty)).toBeNull();
    expect(customFunnelLine(empty)).toBe("Custom deals, last 30 days: no new inquiries; 0 follow-ups worth about $0.00.");
    expect(() => buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: "later", deals: [], leads: [] })).toThrow("now must be a time");
  });
});

describe("follow-ups", () => {
  it("lists each open deal's next step with its value, highest first", () => {
    const f = funnel.followUps;
    expect(f.map((x) => [x.kind, x.quoteId, x.baseCents, x.valueCents, x.dueAt])).toEqual([
      ["accepted_no_deposit", "Q5", 600_000, 480_000, ago(7)],
      // The store's average quote, $4,666.67, at 35%.
      ["lead_no_quote", null, 466_667, 163_333, ago(-4)],
      ["quote_no_answer", "Q3", 400_000, 140_000, ago(-1)],
      ["quote_expiring", "Q4", 300_000, 105_000, "2026-12-22T05:00:00.000Z"],
    ]);
    expect(f[0]).toMatchObject({
      id: customFollowUpId("accepted_no_deposit", `quote:Q5`),
      dealId: byLead("f").id,
      leadId: L("f").id,
      orderId: null,
      customerRef: "form_customer:f",
      source: "Instagram",
      rateName: "depositCollect",
      rate: 0.8,
      rateFrom: "default",
      daysWaiting: 10,
      why: `Quote Q5, $6,000.00, was accepted on ${ago(10).slice(0, 10)} and no deposit or order has been recorded.`,
      formula: "$6,000.00 the accepted quote × 80% (of accepted custom quotes go on to pay a deposit once followed up) = $4,800.00",
    });
    expect(f[1]!.why).toBe("A custom design inquiry through web form, first seen 2026-12-12, was answered but has had no quote in 6 days.");
    expect(f[1]!.baseLabel).toBe("the store's average custom quote over the last year ($4,666.67 over 6 deals)");
    expect(f[2]!.why).toBe("Quote Q3 for Sapphire halo, $4,000.00, was sent on 2026-12-09 and has had no answer for 9 days.");
    expect(f[2]!.nextStep).toContain("KaratOS sends nothing.");
    expect(f[3]!.why).toBe("Quote Q4, $3,000.00, sent on 2026-12-10, runs out in 3 days (2026-12-21) with no answer.");
    expect(f.every((x) => /^cfu_[0-9a-f]{16}$/.test(x.id))).toBe(true);
    expect(followUpsText(f, 1).split("\n")).toHaveLength(3);
    expect(followUpsText([])).toBe("No custom deal needs a follow-up right now.");
  });

  it("follows up a quote only after CUSTOM_QUOTE_FOLLOWUP_DAYS, and never one gone stale", () => {
    const signals = [...quote("F1", ago(3), 100_000, { customerId: "c:f1" }), ...quote("F2", ago(2, 23), 100_000, { customerId: "c:f2" }), ...quote("F3", ago(61), 100_000, { customerId: "c:f3" }), ...quote("F4", ago(60), 100_000, { customerId: "c:f4" })];
    const d = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    const kinds = (settings = {}) => customFollowUps(d, [], { now: NOW, timeZone: TZ, settings }).map((x) => x.quoteId).sort();
    expect(kinds()).toEqual(["F1", "F4"]);
    expect(kinds({ followUpDays: 2 })).toEqual(["F1", "F2", "F4"]);
    expect(kinds({ followUpDays: 5 })).toEqual(["F4"]);
    expect(kinds({ staleDays: 61 })).toEqual(["F1", "F3", "F4"]);
  });

  it("calls a quote about to run out once a day has passed, up to its last day, and a deposit due on an order", () => {
    const signals = [
      ...quote("E1", ago(0, 2), 100_000, { customerId: "c:e1", expiresOn: "2026-12-20" }),
      ...quote("E2", ago(2), 100_000, { customerId: "c:e2", expiresOn: today }),
      ...quote("E3", ago(2), 100_000, { customerId: "c:e3", expiresOn: "2026-12-26" }),
      ...quote("E4", ago(5), 100_000, { customerId: "c:e4", expiresOn: "2026-12-25" }),
      ...order("EO", ago(1), "c:eo", 250_000),
    ];
    const d = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    const f = customFollowUps(d, [], { now: NOW, timeZone: TZ });
    expect(f.map((x) => [x.kind, x.quoteId ?? x.orderId]).sort()).toEqual([
      ["accepted_no_deposit", "EO"],
      ["quote_expiring", "E2"],
      ["quote_expiring", "E4"],
    ]);
    expect(f.find((x) => x.quoteId === "E2")!.why).toContain("runs out today (2026-12-18)");
    expect(f.find((x) => x.orderId === "EO")).toMatchObject({ baseLabel: "the custom order", dueAt: ago(-2), valueCents: 200_000, why: `Custom order EO for Custom ring, $2,500.00, was taken on ${ago(1).slice(0, 10)} and no deposit has come in.` });
  });

  it("asks for a quote only on an answered custom lead, from 3 days and within the lead desk's 60", () => {
    const leads = [lead("n1", 2), lead("n2", 3, { status: "gone_quiet" }), lead("n3", 4, { status: "waiting" }), lead("n4", 61), lead("n5", 5, { kind: "repair" }), lead("n6", 5, { status: "won" })];
    const d = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals: [], leads });
    const f = customFollowUps(d, leads, { now: NOW, timeZone: TZ });
    expect(f.map((x) => x.leadId)).toEqual([leads[1]!.id]);
    expect(f[0]).toMatchObject({ kind: "lead_no_quote", baseCents: CUSTOM_QUOTE_DEFAULT_CENTS, valueCents: 105_000, baseLabel: "a typical custom piece ($3,000.00), as no quotes or custom orders have synced" });
    // The lead desk's lead a follow-up names must still be there.
    expect(customFollowUps(d, [], { now: NOW, timeZone: TZ })).toEqual([]);
  });

  it("learns the store's own rates once ten deals have settled", () => {
    expect(customFunnelRates(deals, NOW)).toEqual(CUSTOM_FUNNEL_RATES);
    const settled = (i: number, accepted: boolean, deposited: boolean): CustomDeal => ({
      ...byLead("c"),
      id: customDealId(`s${i}`),
      quotedAt: ago(40),
      acceptedAt: accepted ? ago(35) : null,
      depositAt: deposited ? ago(30) : null,
    });
    const ten = Array.from({ length: CUSTOM_RATE_MIN_DEALS }, (_, i) => settled(i, i < 4, i < 3));
    const rates = customFunnelRates(ten, NOW);
    expect(rates.quoteClose).toEqual({ rate: 0.4, label: "of this store's custom quotes were accepted (4 of 10 quoted deals settled)", from: "store" });
    // Four accepted are too few.
    expect(rates.depositCollect).toEqual(CUSTOM_FUNNEL_RATES.depositCollect);
    const accepted = Array.from({ length: CUSTOM_RATE_MIN_DEALS }, (_, i) => settled(i, true, i < 7));
    expect(customFunnelRates(accepted, NOW).depositCollect).toEqual({ rate: 0.7, label: "of this store's accepted custom deals paid a deposit (7 of 10 settled)", from: "store" });
    // Quoted 29 days ago and still open hasn't settled.
    expect(customFunnelRates(ten.map((d, i) => (i === 9 ? { ...d, quotedAt: ago(29) } : d)), NOW).quoteClose.from).toBe("default");
    // A store rate values the follow-ups.
    const f = customFollowUps([...ten, byLead("c")], [], { now: NOW, timeZone: TZ });
    expect(f.find((x) => x.quoteId === "Q3")).toMatchObject({ rate: 0.4, rateFrom: "store", valueCents: 160_000 });
  });

  it("takes a typical quote from the last year's quotes, else the custom orders", () => {
    expect(typicalCustomQuote([], NOW).cents).toBe(CUSTOM_QUOTE_DEFAULT_CENTS);
    const old = { ...byLead("c"), quotedAt: ago(400) };
    expect(typicalCustomQuote([old, deals.find((d) => d.orderId === "CO9")!], NOW)).toEqual({ cents: 100_000, label: "the store's average custom order ($1,000.00 over 1 order)" });
  });

  it("checks its settings", () => {
    expect(customFunnelSettings({ followUpDays: 5 })).toMatchObject({ followUpDays: 5, expiringDays: 7, depositDueDays: 3, quoteDueDays: 3, staleDays: 60 });
    expect(() => customFunnelSettings({ followUpDays: 0 })).toThrow("the custom funnel's followUpDays must be a whole number of days, at least 1");
    expect(() => customFunnelSettings({ expiringDays: 1.5 })).toThrow("expiringDays");
    expect(() => customFunnelSettings({ followUpDays: 60 })).toThrow("the stale limit must be more than the follow-up days");
  });
});

describe("the brief, ask and Slack", () => {
  it("shows the last 30 days and the top follow-ups in the brief", () => {
    const b = briefCustomFunnel(funnel)!;
    expect(b).toMatchObject({ line: customFunnelLine(funnel), followUpCount: 4, followUpValueCents: 888_333 });
    expect(b.followUps).toHaveLength(4);
    expect(b.text.split("\n")[0]).toBe(customFunnelLine(funnel));
    const daily = buildDailyBrief({ organizationId: ORG, date: "2026-12-17", timeZone: TZ, generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], customFunnel: b });
    expect(daily.hasData).toBe(true);
    expect(daily.customFunnel).toEqual(b);
    expect(daily.text).toContain(`\nCustom deals\n${b.text}`);
    // Old deals and nothing to follow up: no section.
    const quiet = buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: "2027-12-18T15:00:00.000Z", deals: deals.filter((d) => d.stage !== "quoted" && d.stage !== "accepted"), leads: [] });
    expect(briefCustomFunnel(quiet)).toBeNull();
    // A deal to follow up alone is enough.
    const one = briefCustomFunnel(buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: "2027-01-18T15:00:00.000Z", deals: [byLead("f")], leads: [] }))!;
    expect(one.followUpCount).toBe(1);
    const nothing = briefCustomFunnel(buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals: [byLead("a")], leads: [] }))!;
    expect(nothing.text).toBe(nothing.line);
  });

  it("knows a question about custom deals or quotes", () => {
    for (const q of ["How are custom deals converting?", "Which quotes need a follow-up?", "quotes", "any proposals out?", "How is the custom funnel?", "how are we doing on bespoke pieces?", "Engagement ring deals won this month", "how many custom deposits came in?"]) {
      expect(asksCustomFunnel(q), q).toBe(true);
    }
    for (const q of ["What custom orders are due?", "What sold this week?", "how are we doing on leads?", "customs paperwork", ""]) expect(asksCustomFunnel(q), q).toBe(false);
    expect(asksCustomFunnel(`${"x ".repeat(1_000)}quote`)).toBe(false);
    expect(asksCustomFollowUps("Which quotes need a follow-up?")).toBe(true);
    expect(asksCustomFollowUps("quotes expiring soon")).toBe(true);
    expect(asksCustomFollowUps("How are custom deals converting?")).toBe(false);
  });

  it("answers in ask, the follow-ups first when it asks what to follow up", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const data = { organizationId: ORG, timeZone: TZ, generatedAt: NOW, customFunnel: funnel };
    const converting = answerQuestion("How are custom deals converting?", routeQuestion("How are custom deals converting?", clock), data);
    expect(converting).toMatchObject({ intent: "custom_funnel", status: "answered", customFunnel: funnel, text: funnel.text });
    expect(converting.facts.map((f) => [f.label, f.value])).toEqual([
      ["custom inquiries, last 30 days", 7],
      ["custom deals won (deposited), last 30 days", 2],
      ["custom deals won value, last 30 days", 1_300_000],
      ["custom deal follow-ups", 4],
      ["expected value of custom deal follow-ups", 888_333],
    ]);
    const follow = answerQuestion("Which quotes need a follow-up?", routeQuestion("Which quotes need a follow-up?", clock), data);
    expect(follow.text.split("\n")[0]).toBe("4 custom deal follow-ups worth about $8,883.33 in expected value:");
    expect(follow.text.split("\n").at(-1)).toBe(customFunnelLine(funnel));
    const month = answerQuestion("how did custom deals convert last month?", routeQuestion("how did custom deals convert last month?", clock), data);
    expect(month.notes).toEqual([expect.stringContaining("doesn't narrow it")]);
    expect(answerQuestion("quotes?", routeQuestion("quotes?", clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW })).toMatchObject({ status: "no_data", text: "The custom deal funnel isn't set up on this instance." });
    const empty = buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals: [], leads: [] });
    expect(answerQuestion("quotes?", routeQuestion("quotes?", clock), { ...data, customFunnel: empty })).toMatchObject({ status: "no_data", text: empty.text });
  });

  it("states no figure it can't cite", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const bare: CustomFunnel = { ...funnel, last30: { ...funnel.last30, current: { ...funnel.last30.current, citation: { eventIds: [], systems: [] } } }, followUps: [] };
    expect(answerQuestion("quotes?", routeQuestion("quotes?", clock), { organizationId: ORG, timeZone: TZ, generatedAt: NOW, customFunnel: bare }).facts).toEqual([]);
  });
});

describe("the quote follow-up rule", () => {
  const run = async (signals: Signal[], days?: number) =>
    await customQuoteFollowUpReasoner(days).reason({ organizationId: ORG, signals, documentation: { documentIds: [], stale: false }, now: NOW });

  it("suggests following up a quote with no answer, and says why", async () => {
    const recs = await run(SIGNALS);
    expect(recs.map((r) => r.id)).toEqual(["rec_custom_orders_quote_cold_Q3_2026-12-18", "rec_custom_orders_quote_cold_Q4_2026-12-18"]);
    expect(recs[0]).toMatchObject({ confidence: 0.7, expectedImpact: "Turns a quote gone quiet into a signed custom order", impact: { kind: "makes", cents: 140_000 } });
    expect(recs[0]!.summary).toBe("Quote Q3 for $4,000.00 (Sapphire halo) was sent 9 days ago, on 2026-12-09, and the customer hasn't answered. Follow up: ask whether the design and price work for them, and offer to revise it.");
    expect(recs[1]!.summary).toContain("before it runs out on 2026-12-21");
    expect(recs[0]!.provenance.eventIds).toEqual([expect.stringMatching(/^evt_manual_/)]);
  });

  it("waits CUSTOM_QUOTE_FOLLOWUP_DAYS, skips a quote an order followed or one gone stale", async () => {
    const signals = [
      ...quote("W1", ago(4), 100_000, { customerId: "c:w1" }),
      ...quote("W2", ago(6), 100_000, { customerId: "c:w2" }),
      ...order("WO2", ago(5), "c:w2", 100_000),
      ...quote("W3", ago(6), 100_000, { customerId: "c:w3" }),
      ...order("WO3", ago(7), "c:w3", 100_000),
      ...quote("W4", ago(6), 100_000, { customerId: "c:w4" }),
      ...order("WO4", ago(9), "c:other", 100_000, { quoteId: "W4" }),
      ...quote("W5", ago(CUSTOM_QUOTE_STALE_DAYS + 1), 100_000, { customerId: "c:w5" }),
      ...quote("W6", ago(CUSTOM_QUOTE_STALE_DAYS), 100_000, { customerId: "c:w6" }),
      ...quote("W7", ago(10), 100_000, { customerId: "c:w7" }),
      ...status("W7", ago(1), "revised"),
    ];
    const ids = async (days?: number) => (await run(signals, days)).map((r) => r.id.split("_")[5]).sort();
    // W3's order came before the quote, for another piece.
    expect(await ids()).toEqual(["W1", "W3", "W6"]);
    expect(await ids(5)).toEqual(["W3", "W6"]);
    expect(await ids(1)).toEqual(["W1", "W3", "W6", "W7"]);
    expect(() => customQuoteFollowUpReasoner(0)).toThrow("at least 1 day");
    expect(() => customQuoteFollowUpReasoner(CUSTOM_QUOTE_STALE_DAYS)).toThrow("under 60 days");
  });

  it("is in the custom orders department, and an instance's own CUSTOM_QUOTE_FOLLOWUP_DAYS takes its place", async () => {
    const original = RETAIL_DEPARTMENTS.find((d) => d.id === "custom_orders")!;
    expect(original.reasoners.map((r) => r.name)).toContain(CUSTOM_QUOTE_FOLLOW_UP_RULE);
    const tuned = configureDepartments(RETAIL_DEPARTMENTS, { customQuoteFollowUpDays: 10 }).find((d) => d.id === "custom_orders")!;
    expect(tuned).not.toBe(original);
    const changed = tuned.reasoners.filter((r, i) => r !== original.reasoners[i]).map((r) => r.name);
    expect(changed).toEqual([CUSTOM_QUOTE_FOLLOW_UP_RULE]);
    const rule = tuned.reasoners.find((r) => r.name === CUSTOM_QUOTE_FOLLOW_UP_RULE)!;
    const recs = await rule.reason({ organizationId: ORG, signals: SIGNALS, documentation: { documentIds: [], stale: false }, now: NOW });
    expect(recs).toEqual([]);
    expect(selectDepartments(["custom_orders"], { customQuoteFollowUpDays: 10 })[0]!.reasoners.find((r) => r.name === CUSTOM_QUOTE_FOLLOW_UP_RULE)).toBeDefined();
    expect(configureDepartments(RETAIL_DEPARTMENTS, {}).find((d) => d.id === "custom_orders")).toBe(original);
  });
});

describe("detectCustomDeals: which deal each record joins", () => {
  const run = (signals: Signal[], leads: Lead[]) => detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads });
  const withQuote = (d: CustomDeal[], q: string) => d.find((x) => x.quotes.some((y) => y.quoteId === q))!;

  it("links a quote by its customer only to a lead seen before it, the latest one, and to the lead it names first", () => {
    const leads = [lead("j1", 40), lead("j2", 10), lead("j3", 1), lead("n1", 20, { customerRef: "form_customer:n" }), lead("n2", 4, { customerRef: "form_customer:n" })];
    const d = run(
      [
        ...quote("J", ago(5), 100_000, { customerId: "form_customer:j2" }),
        // j3 came in after the quote was sent.
        ...quote("J3", ago(3), 100_000, { customerId: "form_customer:j3" }),
        ...quote("N", ago(2), 100_000, { customerId: "form_customer:n" }),
        ...quote("N1", ago(2), 100_000, { customerId: "form_customer:n", leadId: leads[3]!.id }),
      ],
      leads,
    );
    expect(withQuote(d, "J").leadId).toBe(leads[1]!.id);
    expect(withQuote(d, "J3")).toMatchObject({ startedAs: "quote", leadId: null });
    // Two leads of the same customer: the latest before the quote, unless the quote names one.
    expect(withQuote(d, "N").leadId).toBe(leads[4]!.id);
    expect(withQuote(d, "N1").leadId).toBe(leads[3]!.id);
  });

  it("links an order by the lead it names, to the deal with an accepted quote first, and to a lead of any kind", () => {
    const leads = [lead("o1", 20), lead("o2", 5), lead("o3", 9, { customerRef: "form_customer:other" }), lead("o4", 3, { kind: "purchase_question" })];
    const d = run(
      [
        ...quote("OA", ago(18), 100_000, { customerId: "form_customer:o1" }),
        ...status("OA", ago(16), "accepted"),
        ...quote("OB", ago(4), 100_000, { customerId: "form_customer:o2" }),
        identity(["form_customer:o1", "form_customer:o2"], ago(30)),
        ...order("OO", ago(2), "form_customer:o2", 100_000),
        ...order("OL", ago(2), "pos_customer:nobody", 90_000, { leadId: leads[2]!.id }),
        ...order("OK", ago(1), "form_customer:o4", 80_000),
      ],
      leads,
    );
    expect(withQuote(d, "OA").orderId).toBe("OO");
    expect(withQuote(d, "OB").orderId).toBeNull();
    expect(d.find((x) => x.orderId === "OL")).toMatchObject({ leadId: leads[2]!.id, startedAs: "lead" });
    expect(d.find((x) => x.orderId === "OK")).toMatchObject({ leadId: leads[3]!.id, startedAs: "lead", stage: "accepted" });
  });

  it("reads an order by its latest record, delivered over a later cancel, accepted when the order came first", () => {
    const long = "A".repeat(120);
    const d = run(
      [
        ...order("R1", ago(10), "c:r1", 100_000),
        ...order("R1", ago(9), "c:r1", 120_000, { description: long }),
        ...stage("R1", ago(5), "delivered"),
        ...stage("R1", ago(4), "cancelled"),
        ...quote("R2Q", ago(12), 50_000, { customerId: "c:r2" }),
        ...order("R2", ago(10), "c:r2", 50_000, { quoteId: "R2Q" }),
        ...status("R2Q", ago(8), "accepted"),
        ...Array.from({ length: 60 }, (_, i) => pay("R2", ago(7, i / 10), 100)).flat(),
      ],
      [],
    );
    const r1 = d.find((x) => x.orderId === "R1")!;
    expect(r1).toMatchObject({ orderCents: 120_000, stage: "delivered", deliveredAt: ago(5) });
    expect(r1.description).toHaveLength(80);
    const r2 = d.find((x) => x.orderId === "R2")!;
    expect(r2.acceptedAt).toBe(ago(10));
    expect(r2.eventIds).toHaveLength(50);
  });

  it("calls a deal quoted while any quote is open, and follows up its latest open quote", () => {
    const leads = [lead("q1", 30)];
    const d = run(
      [
        ...quote("QA", ago(25), 100_000, { customerId: "form_customer:q1" }),
        ...quote("QB", ago(20), 200_000, { customerId: "form_customer:q1" }),
        ...status("QA", ago(22), "declined"),
        ...quote("QC", ago(6), 150_000, { customerId: "form_customer:q1" }),
      ],
      leads,
    );
    expect(d[0]).toMatchObject({ stage: "quoted", quoteCents: 150_000 });
    expect(customFollowUps(d, leads, { now: NOW, timeZone: TZ }).map((f) => f.quoteId)).toEqual(["QC"]);
  });

  it("takes a deposit from the order's amount over the accepted quote's, and rounds values to the nearest cent", () => {
    const d = run([...quote("DQ", ago(6), 500_000, { customerId: "c:dq" }), ...status("DQ", ago(5), "accepted"), ...order("DO", ago(4), "c:dq", 550_000, { quoteId: "DQ" }), ...quote("RQ", ago(5), 100_002, { customerId: "c:rq" })], []);
    const f = customFollowUps(d, [], { now: NOW, timeZone: TZ });
    expect(f.find((x) => x.kind === "accepted_no_deposit")).toMatchObject({ baseCents: 550_000, baseLabel: "the custom order", valueCents: 440_000 });
    // $1,000.02 × 35% = $350.007: $350.01.
    expect(f.find((x) => x.quoteId === "RQ")!.valueCents).toBe(35_001);
  });
});

describe("the funnel report: edges", () => {
  const at = (iso: string): CustomDeal => ({ ...byLead("e"), id: customDealId(iso), inquiryAt: iso });

  it("counts a deal from the first instant of the period's first day, up to but not the next day's", () => {
    // 2026-11-19 starts at 05:00 UTC in New York; 2026-12-19 too.
    const p = funnelPeriod([at("2026-11-19T05:00:00.000Z"), at("2026-11-19T04:59:59.999Z"), at("2026-12-19T05:00:00.000Z"), at("2026-12-19T04:59:59.999Z")], "2026-11-19", today, TZ, NOW_MS);
    expect(p.deals).toBe(2);
  });

  it("leaves an order of nothing out of the deposit share", () => {
    const paid = (i: number, orderCents: number): CustomDeal => ({ ...byLead("b"), id: customDealId(`p${i}`), orderCents, depositCents: 25_000 });
    const p = funnelPeriod([0, 1, 2, 3, 4].map((i) => paid(i, 100_000)).concat(paid(5, 0)), "2026-11-19", today, TZ, NOW_MS);
    expect([p.deposits, p.depositShare]).toEqual([5, 0.25]);
  });

  it("shows the brief for deals only in the 90 days before, and at most five follow-ups", () => {
    const old = { ...byLead("a"), id: customDealId("old"), inquiryAt: ago(120) };
    expect(briefCustomFunnel(buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals: [old], leads: [] }))).not.toBeNull();
    const signals = Array.from({ length: 7 }, (_, i) => quote(`B${i}`, ago(5 + i), 100_000 + i, { customerId: `c:b${i}` })).flat();
    const many = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    const b = briefCustomFunnel(buildCustomFunnel({ organizationId: ORG, timeZone: TZ, now: NOW, deals: many, leads: [] }))!;
    expect([b.followUpCount, b.followUps.length]).toEqual([7, 5]);
    expect(b.text).toContain("and 2 more.");
  });

  it("reads whole words, digits kept in them", () => {
    expect(asksCustomFunnel("quotes2026")).toBe(false);
    expect(asksCustomFunnel("2026 quotes")).toBe(true);
    expect(asksCustomFunnel("which customer deals closed?")).toBe(false);
    expect(asksCustomFunnel("unquote")).toBe(false);
  });
});
