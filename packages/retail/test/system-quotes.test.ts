import { describe, expect, it } from "vitest";
import { systemQuoteEvents, systemQuoteRemoved, type EventEnvelope, type Lead, type Signal, type SystemQuote } from "@karatos/core";
import {
  combineDepartments,
  customFollowUps,
  customOrders,
  customQuoteFollowUpReasoner,
  detectCustomDeals,
  foldMirroredQuotes,
  MIRROR_AMOUNT_SHARE,
  MIRROR_WITHIN_DAYS,
  readQuotes,
} from "../src/index.js";
import { CustomerLinks } from "../src/departments/customer-match.js";

/**
 * Quotes read from QuickBooks, Xero and HubSpot beside quotes the store posts
 * by hand: a system restating its terms is no revision, and a hand-posted
 * quote that is a synced one posted again is counted once. Every reference
 * and amount is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

let n = 0;
function extract(type: string, payload: Record<string, unknown>, occurredAt: string | undefined, source = "manual"): Signal[] {
  n++;
  const event: EventEnvelope = { id: `evt_${source}_${n}`, organizationId: ORG, source, type, occurredAt: occurredAt!, receivedAt: NOW, idempotencyKey: `${source}:${n}`, payload };
  const schema = combineDepartments([customOrders]).payloadSchemas[type];
  if (schema) schema.parse(payload);
  return customOrders.extractors.flatMap((x) => x.extract([], event) as Signal[]);
}
const hand = (quoteId: string, at: string, amountCents: number, extra: Record<string, unknown> = {}) => extract("custom_quote.sent", { quoteId, amountCents, sentAt: at, ...extra }, at);
const handStatus = (quoteId: string, at: string, status: string, extra: Record<string, unknown> = {}) => extract("custom_quote.status_changed", { quoteId, status, ...extra }, at);
/** Event keys already stored: the pipeline keeps an event once per key, so a re-read keeps only what is new. */
const stored = new Set<string>();
/** The signals one read of a system quote leaves, through the department's own extractor. */
const synced = (q: Partial<SystemQuote> & Pick<SystemQuote, "id">) =>
  systemQuoteEvents({ source: "quickbooks", kind: "estimate", state: "open", customerId: "quickbooks:customer:58", amountCents: 400_000, sentAt: ago(10), changedAt: ago(10), ...q })
    .filter((e) => !stored.has(e.key) && stored.add(e.key))
    .flatMap((e) => extract(e.type, e.payload, e.occurredAt, "quickbooks"));
const identity = (refs: string[]): Signal => ({ id: `sig_identity_${refs[0]}`, organizationId: ORG, kind: "customer.identity", subject: { kind: "customer_identity", id: refs[0]! }, value: { refs }, confidence: 1, derivedFromEventIds: [`ev_id_${refs[0]}`], observedAt: ago(60) });

function lead(id: string, daysAgo: number, customerRef: string): Lead {
  const at = ago(daysAgo);
  return {
    id,
    organizationId: ORG,
    customerRef,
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
  };
}

describe("a system quote read again and again", () => {
  it("is one quote with no revision while its terms stay the same, however often it is read", () => {
    // The same open estimate read on three syncs, each a little later: the events are the same, so the pipeline keeps them once,
    // but even kept three times the terms restated are nothing new.
    const signals = [...synced({ id: "1" }), ...synced({ id: "1", changedAt: ago(5) }), ...synced({ id: "1", changedAt: ago(1) })];
    const q = readQuotes(signals, NOW).get("quickbooks:estimate:1")!;
    expect([q.state, q.revisions, q.amountCents, q.lastSentAt]).toEqual(["open", 0, 400_000, ago(10)]);
  });

  it("revises once when its amount or last day changes, and answers once at each amount", () => {
    const signals = [
      ...synced({ id: "2" }),
      ...synced({ id: "2", amountCents: 380_000, changedAt: ago(6) }),
      ...synced({ id: "2", amountCents: 380_000, expiresOn: "2027-01-15", changedAt: ago(4) }),
      ...synced({ id: "2", amountCents: 380_000, expiresOn: "2027-01-15", state: "accepted", changedAt: ago(2) }),
    ];
    const q = readQuotes(signals, NOW).get("quickbooks:estimate:2")!;
    expect([q.state, q.revisions, q.amountCents, q.expiresOn, q.lastSentAt, q.answeredAt]).toEqual(["accepted", 2, 380_000, "2027-01-15", ago(4), ago(2)]);
  });

  it("reads a revision and an answer made in the same change in that order, so it ends answered", () => {
    // An accepted estimate edited to a new amount and still accepted: both events carry the change's time.
    const signals = [...synced({ id: "3", state: "accepted", changedAt: ago(5) }), ...synced({ id: "3", amountCents: 420_000, state: "accepted", changedAt: ago(2) })];
    const q = readQuotes(signals, NOW).get("quickbooks:estimate:3")!;
    expect([q.state, q.revisions, q.amountCents, q.answeredAt]).toEqual(["accepted", 1, 420_000, ago(2)]);
  });

  it("is declined when the system deletes it after it was sent, and nothing at all when it never was", () => {
    const removed = (id: string, at: string) => {
      const e = systemQuoteRemoved({ source: "quickbooks", kind: "estimate", id }, at);
      return extract(e.type, e.payload, e.occurredAt, "quickbooks");
    };
    const quotes = readQuotes([...synced({ id: "4" }), ...removed("4", ago(3)), ...removed("5", ago(3))], NOW);
    expect(quotes.get("quickbooks:estimate:4")).toMatchObject({ state: "declined", answeredAt: ago(3) });
    expect(quotes.has("quickbooks:estimate:5")).toBe(false);
  });

  it("still lets a hand-posted revision with the same terms reopen and re-date the quote, as before", () => {
    const q = readQuotes([...hand("Q-7", ago(9), 50_000, { customerId: "c:7" }), ...handStatus("Q-7", ago(4), "revised", { amountCents: 50_000 })], NOW).get("Q-7")!;
    expect([q.revisions, q.lastSentAt]).toEqual([1, ago(4)]);
  });

  it("keeps the CRM deal a quote is on", () => {
    const q = readQuotes(synced({ id: "6", dealRef: "hubspot:deal:9" }), NOW).get("quickbooks:estimate:6")!;
    expect(q.dealRef).toBe("hubspot:deal:9");
    expect(readQuotes(hand("Q-8", ago(2), 10_000, { customerId: "c:8" }), NOW).get("Q-8")!.dealRef).toBeNull();
  });
});

describe("the same customer with a hand-posted quote and a synced one", () => {
  const links = new CustomerLinks();
  links.link(["form_customer:ana", "quickbooks:customer:58"]);
  const views = (signals: Signal[]) => readQuotes(signals, NOW).values();

  it("folds a hand-posted quote into the synced one it repeats: same customer, within 14 days, within 10% of the amount", () => {
    // $4,000 posted by hand 2 days before the $4,300 estimate with tax: 7.0% apart, so one quote.
    const signals = [...hand("Q-1042", ago(12), 400_000, { customerId: "form_customer:ana", leadId: "lead_ana" }), ...synced({ id: "1042", amountCents: 430_000, sentAt: ago(10), changedAt: ago(10) })];
    const folded = foldMirroredQuotes(views(signals), links);
    expect([...folded.keys()]).toEqual(["quickbooks:estimate:1042"]);
    const q = folded.get("quickbooks:estimate:1042")!;
    // The estimate stays the record, at its own amount, and takes the lead the store named.
    expect([q.amountCents, q.leadId, q.mirrors, q.signals.length]).toEqual([430_000, "lead_ana", ["Q-1042"], 3]);
    expect([MIRROR_WITHIN_DAYS, MIRROR_AMOUNT_SHARE]).toEqual([14, 0.1]);
  });

  it("folds at exactly 14 days apart and within 10% of the larger amount, and takes the hand-posted description", () => {
    // Sent 24 and 10 days ago: exactly 14 days. $4,000 against $4,440: $440 apart, under 10% of $4,440 ($444) though
    // over 10% of $4,000 ($400).
    const signals = [...hand("H-14", ago(24), 400_000, { customerId: "form_customer:ana", description: "Oval halo" }), ...synced({ id: "1414", amountCents: 444_000 })];
    const folded = foldMirroredQuotes(views(signals), links);
    expect([...folded.keys()]).toEqual(["quickbooks:estimate:1414"]);
    expect(folded.get("quickbooks:estimate:1414")).toMatchObject({ mirrors: ["H-14"], description: "Oval halo" });
    // A synced quote with its own description keeps it.
    const own = foldMirroredQuotes(views([...hand("H-15", ago(10), 400_000, { customerId: "form_customer:ana", description: "Oval halo" }), ...synced({ id: "1515", description: "QuickBooks estimate 1515" })]), links);
    expect(own.get("quickbooks:estimate:1515")!.description).toBe("QuickBooks estimate 1515");
  });

  it("takes the store's answer when the system still shows the quote open", () => {
    const signals = [...hand("Q-1", ago(11), 400_000, { customerId: "form_customer:ana" }), ...handStatus("Q-1", ago(3), "accepted"), ...synced({ id: "11" })];
    expect(foldMirroredQuotes(views(signals), links).get("quickbooks:estimate:11")).toMatchObject({ state: "accepted", answeredAt: ago(3) });
    // A system answer stands over the store's.
    const both = [...hand("Q-2", ago(11), 400_000, { customerId: "form_customer:ana" }), ...handStatus("Q-2", ago(3), "accepted"), ...synced({ id: "12", state: "declined", changedAt: ago(2) })];
    expect(foldMirroredQuotes(views(both), links).get("quickbooks:estimate:12")).toMatchObject({ state: "declined", answeredAt: ago(2) });
  });

  it("keeps both when they differ by more than 10%, were sent more than 14 days apart, or name no customer", () => {
    const apart = (signals: Signal[]) => [...foldMirroredQuotes(views(signals), links).keys()].sort();
    // $4,000 against $4,500 is 11.1% of the larger.
    expect(apart([...hand("H-1", ago(10), 400_000, { customerId: "form_customer:ana" }), ...synced({ id: "21", amountCents: 450_000 })])).toEqual(["H-1", "quickbooks:estimate:21"]);
    // 15 days apart.
    expect(apart([...hand("H-2", ago(25), 400_000, { customerId: "form_customer:ana" }), ...synced({ id: "22" })])).toEqual(["H-2", "quickbooks:estimate:22"]);
    // A hand-posted quote naming only a lead has no customer to match on.
    expect(apart([...hand("H-3", ago(10), 400_000, { leadId: "lead_x" }), ...synced({ id: "23" })])).toEqual(["H-3", "quickbooks:estimate:23"]);
    // Another customer.
    expect(apart([...hand("H-4", ago(10), 400_000, { customerId: "form_customer:bo" }), ...synced({ id: "24" })])).toEqual(["H-4", "quickbooks:estimate:24"]);
    // Two hand-posted quotes, or two synced ones, are two quotes.
    expect(apart([...hand("H-5", ago(10), 400_000, { customerId: "form_customer:ana" }), ...hand("H-6", ago(10), 400_000, { customerId: "form_customer:ana" })])).toEqual(["H-5", "H-6"]);
    expect(apart([...synced({ id: "25" }), ...synced({ id: "26" })])).toEqual(["quickbooks:estimate:25", "quickbooks:estimate:26"]);
  });

  it("folds into the nearest synced quote in time, and leaves the folded views' sources untouched", () => {
    const base = [...readQuotes([...hand("H-7", ago(10), 400_000, { customerId: "form_customer:ana" }), ...synced({ id: "31", sentAt: ago(4) }), ...synced({ id: "32", sentAt: ago(9) })], NOW).values()];
    const folded = foldMirroredQuotes(base, links);
    expect(folded.get("quickbooks:estimate:32")!.mirrors).toEqual(["H-7"]);
    expect(folded.get("quickbooks:estimate:31")!.mirrors).toEqual([]);
    expect(base.find((q) => q.quoteId === "quickbooks:estimate:32")!.mirrors).toEqual([]);
  });

  it("counts one deal, one quote, one follow-up and one rule recommendation, and an order naming either quote joins that deal", () => {
    const signals = [
      identity(["form_customer:ana", "quickbooks:customer:58"]),
      ...hand("Q-1042", ago(12), 400_000, { customerId: "form_customer:ana", leadId: "lead_ana" }),
      ...synced({ id: "1043", amountCents: 430_000, sentAt: ago(10), changedAt: ago(10) }),
    ];
    const leads = [lead("lead_ana", 20, "form_customer:ana")];
    const deals = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads });
    expect(deals).toHaveLength(1);
    expect(deals[0]!.quotes.map((q) => [q.quoteId, q.amountCents, q.mirrors])).toEqual([["quickbooks:estimate:1043", 430_000, ["Q-1042"]]]);
    expect(deals[0]!.leadId).toBe("lead_ana");
    const followUps = customFollowUps(deals, leads, { now: NOW, timeZone: TZ });
    expect(followUps.map((f) => [f.kind, f.quoteId, f.baseCents])).toEqual([["quote_no_answer", "quickbooks:estimate:1043", 430_000]]);
    const recs = customQuoteFollowUpReasoner().reason({ organizationId: ORG, signals, now: NOW, entities: [] } as never) as { summary: string }[];
    expect(recs).toHaveLength(1);
    expect(recs[0]!.summary).toContain("quickbooks:estimate:1043");

    // The store's order names its own quote id: it is still the estimate's deal, and the rule stops chasing it.
    const withOrder = [...signals, ...extract("custom_order.created", { orderId: "CO-1", customerId: "form_customer:ana", description: "Oval halo", quotedCents: 430_000, dueBy: "2027-02-01", quoteId: "Q-1042" }, ago(1))];
    const after = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals: withOrder, leads });
    expect(after.map((d) => [d.orderId, d.quotes.length])).toEqual([["CO-1", 1]]);
    expect(customQuoteFollowUpReasoner().reason({ organizationId: ORG, signals: withOrder, now: NOW, entities: [] } as never)).toEqual([]);
  });

  it("joins an order to the synced quote's deal by the hand-posted id alone, even under a customer reference nothing links", () => {
    const signals = [
      identity(["form_customer:ana", "quickbooks:customer:58"]),
      ...hand("Q-1050", ago(12), 400_000, { customerId: "form_customer:ana" }),
      ...synced({ id: "1050", amountCents: 410_000 }),
      ...extract("custom_order.created", { orderId: "CO-50", customerId: "pos_customer:walkin50", description: "Oval halo", quotedCents: 410_000, dueBy: "2027-02-01", quoteId: "Q-1050" }, ago(1)),
    ];
    const deals = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    expect(deals.map((d) => [d.orderId, d.quotes.map((q) => q.quoteId)])).toEqual([["CO-50", ["quickbooks:estimate:1050"]]]);
  });

  it("without the fold would have been two quotes: the same signals with an unlinked customer give two", () => {
    const signals = [...hand("Q-9", ago(12), 400_000, { customerId: "form_customer:cy" }), ...synced({ id: "9" })];
    const deals = detectCustomDeals({ organizationId: ORG, timeZone: TZ, now: NOW, signals, leads: [] });
    expect(deals.flatMap((d) => d.quotes.map((q) => q.quoteId)).sort()).toEqual(["Q-9", "quickbooks:estimate:9"]);
  });
});
