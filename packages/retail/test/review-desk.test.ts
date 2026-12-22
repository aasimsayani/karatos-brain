import { describe, expect, it } from "vitest";
import type { ReviewAskMark, Signal, StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  asksReviewAsks,
  asksReviewDesk,
  asksReviewReplies,
  briefReviewDesk,
  buildDailyBrief,
  buildMoneyList,
  buildSalesPace,
  buildReviewDesk,
  lowUnanswered,
  MONEY_RATES,
  opportunityId,
  ratingDrops,
  readHandovers,
  readReviews,
  replyDraft,
  REVIEW_ASK_EXCLUSIONS,
  REVIEW_RATES,
  REVIEW_VALUE_CENTS,
  reviewAskGaps,
  reviewAskId,
  reviewDeskSettings,
  reviewMoneyValue,
  reviewReplyId,
  reviewValueText,
  routeQuestion,
  type PaceRead,
  type ReviewDesk,
  type ReviewDeskInput,
} from "../src/index.js";

/**
 * The review desk worked out from a store's reviews, orders, refunds, help
 * desk tickets and pickups, each figure checked against values worked out by
 * hand. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Tuesday 2026-12-22, 10:00 in New York. */
const NOW = "2026-12-22T15:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ago = (days: number, hours = 0) => new Date(NOW_MS - days * DAY - hours * HOUR).toISOString();
const plus = (at: string, hours: number) => new Date(Date.parse(at) + hours * HOUR).toISOString();

let n = 0;
function ev(source: string, type: string, occurredAt: string, payload: Record<string, unknown>, receivedAt = occurredAt): StoredEvent {
  n++;
  return { id: `evt_${String(n).padStart(4, "0")}`, organizationId: ORG, source, type, occurredAt, receivedAt, idempotencyKey: `${source}:${n}`, payload, sourceRef: { system: source, recordId: String(n) }, payloadSha256: "0".repeat(64), payloadClearedAt: null };
}
const read = (events: StoredEvent[]): PaceRead => ({ events, truncated: false });
function sig(kind: string, subject: { kind: string; id: string }, v: Record<string, unknown>, observedAt: string): Signal {
  n++;
  return { id: `sig_${kind}_${n}`, organizationId: ORG, kind, subject, value: v, confidence: 1, derivedFromEventIds: [`evt_sig_${n}`], observedAt };
}

/** A Google review: replied after so many hours, or still waiting when null. */
const google = (id: string, d: number, rating: number, replyHours: number | null) => {
  const at = ago(d);
  return ev("google_business_profile", "review.updated", replyHours === null ? at : plus(at, replyHours), {
    reviewId: `google_business_profile:review:${id}`,
    publisher: "Google",
    rating,
    publishedAt: at,
    awaitingReply: replyHours === null,
    ...(replyHours !== null ? { repliedAt: plus(at, replyHours) } : {}),
    excerpt: "Lovely service",
    anonymous: false,
  });
};
const judgeme = (id: string, d: number, rating: number, extra: Record<string, unknown> = {}) =>
  ev("judgeme", "review.updated", ago(d), { reviewId: `judgeme:review:${id}`, publisher: "Judge.me", rating, publishedAt: ago(d), published: true, hidden: false, ...extra });

/**
 * Last 30 days (2026-11-23 to 2026-12-22): Google 5, 5, 4, 5, 1 (unanswered), 2 and 4 (unanswered); Judge.me 1 and 5,
 * each naming its customer, and a hidden 1. The 30 days before: Google 5, 4, 4, 5, 4, every one answered.
 */
function reviews(): StoredEvent[] {
  return [
    google("r1", 2, 5, 2),
    google("r2", 5, 5, 4),
    google("r3", 8, 4, 6),
    google("r4", 10, 5, 10),
    google("r5", 12, 1, null),
    google("r6", 20, 2, 30),
    google("r7", 1, 4, null),
    google("p1", 35, 5, 1),
    google("p2", 40, 4, 1),
    google("p3", 45, 4, 1),
    google("p4", 50, 5, 1),
    google("p5", 55, 4, 1),
    judgeme("j1", 3, 1, { customerRefs: ["shopify:customer:7"] }),
    judgeme("j2", 6, 5, { customerRefs: ["shopify:customer:8"] }),
    judgeme("j3", 4, 1, { hidden: true }),
  ];
}

/** 40 sales over the last 30 days. */
const sales = () => Array.from({ length: 40 }, (_, i) => ev("shopify", "sale.completed", ago(i * 0.7 + 0.2), { saleId: `shopify:order:${5000 + i}`, channel: "online", totalCents: 10_000 }));

const order = (customer: number, d: number, fields: Record<string, unknown>, source = "shopify") =>
  ev(source, "order.updated", ago(d), { orderId: `${source}:order:${8000 + customer}`, customerId: `${source}:customer:${customer}`, channel: "online", financialStatus: "PAID", totalCents: 20_000, ...fields });

function orders(): StoredEvent[] {
  return [
    order(1, 2, { fulfillmentStatus: "DELIVERED" }),
    order(2, 6, { fulfillmentStatus: "FULFILLED" }),
    // Shipped yesterday: not in their hands yet.
    order(3, 1, { fulfillmentStatus: "FULFILLED" }),
    // Delivered ten days ago: past the window.
    order(4, 10, { fulfillmentStatus: "DELIVERED" }),
    // A marketplace's buyer, and an in-store order.
    order(5, 2, { status: "Delivered" }, "amazon"),
    order(6, 2, { fulfillmentStatus: "DELIVERED", channel: "store" }),
    order(7, 2, { fulfillmentStatus: "DELIVERED" }),
    order(8, 2, { fulfillmentStatus: "DELIVERED" }),
    order(9, 2, { fulfillmentStatus: "DELIVERED" }),
    order(10, 2, { fulfillmentStatus: "DELIVERED" }),
    order(11, 2, { fulfillmentStatus: "DELIVERED" }),
    order(12, 2, { fulfillmentStatus: "DELIVERED", cancelledAt: ago(1) }),
    order(13, 2, { fulfillmentStatus: "DELIVERED" }),
  ];
}

const tickets = () => [ev("gorgias", "communication.ticket_updated", ago(1), { ticketId: "gorgias:ticket:1", status: "open", customerRefs: ["shopify:customer:9"] })];
const returns = () => [ev("stripe", "payment.refund_updated", ago(1), { refundId: "stripe:refund:1", orderId: "shopify:order:8010", status: "succeeded" })];

function signals(): Signal[] {
  return [
    sig("customer.profile", { kind: "customer", id: "shopify:customer:11" }, { marketingConsent: false }, ago(30)),
    sig("custom.order", { kind: "custom_order", id: "CO-9" }, { orderId: "CO-9", customerId: "pos_customer:k1" }, ago(40)),
    sig("custom.stage", { kind: "custom_order", id: "CO-9" }, { stage: "delivered" }, ago(1)),
    sig("customer.profile", { kind: "customer", id: "pos_customer:k1" }, { marketingConsent: true }, ago(20)),
    sig("repair.ticket", { kind: "repair", id: "R-9" }, { ticketId: "R-9", customerId: "pos_customer:k2" }, ago(14)),
    sig("repair.status", { kind: "repair", id: "R-9" }, { status: "picked_up" }, ago(4)),
    // A repair still at the bench.
    sig("repair.ticket", { kind: "repair", id: "R-10" }, { ticketId: "R-10", customerId: "pos_customer:k3" }, ago(9)),
    sig("repair.status", { kind: "repair", id: "R-10" }, { status: "at_bench" }, ago(3)),
  ];
}

const ASKED: ReviewAskMark[] = [{ organizationId: ORG, askId: reviewAskId("shopify:customer:13"), customerRefs: ["shopify:customer:13"], actor: "owner", note: null, askedAt: ago(30) }];

function input(extra: Partial<ReviewDeskInput> = {}): ReviewDeskInput {
  return { organizationId: ORG, timeZone: TZ, now: NOW, reviews: read(reviews()), sales: read(sales()), orders: read(orders()), returns: read(returns()), tickets: read(tickets()), signals: signals(), asked: ASKED, ...extra };
}

describe("the review desk: a store's reviews against the period before", () => {
  const desk = buildReviewDesk(input());

  it("counts the last 30 days overall, by hand", () => {
    const c = desk.overall.last30;
    expect([c.current.fromDay, c.current.toDay, c.previous.fromDay, c.previous.toDay]).toEqual(["2026-11-23", "2026-12-22", "2026-10-24", "2026-11-22"]);
    // Nine up: seven on Google, two on Judge.me (the hidden one isn't). 5+5+4+5+1+2+4+1+5 = 32, over 9.
    expect(c.current).toMatchObject({ reviews: 9, rated: 9, averageRating: 3.56, low: 3, lowShare: 0.333, replyTracked: 7, replied: 5, unanswered: 2, orders: 40, reviewsPer100Orders: 22.5, tooFew: false });
    // Replies after 2, 4, 6, 10 and 30 hours: the middle one is 6.
    expect(c.current.medianReplyHours).toBe(6);
    // Before: 5+4+4+5+4 = 22 over 5, every one answered within the hour.
    expect(c.previous).toMatchObject({ reviews: 5, averageRating: 4.4, low: 0, lowShare: 0, medianReplyHours: 1, orders: 0, reviewsPer100Orders: null });
    expect([c.ratingChange, c.trend]).toEqual([-0.84, "down"]);
    expect(c.current.citation.systems).toEqual(["google_business_profile", "judgeme"]);
    // Over 90 days: all fourteen up, the 90 before nothing.
    expect(desk.overall.last90.current.reviews).toBe(14);
    expect([desk.overall.last90.previous.reviews, desk.overall.last90.trend]).toEqual([0, "too_few"]);
  });

  it("splits by platform, and says a small sample is too few to judge", () => {
    expect(desk.platforms.map((p) => [p.platform, p.key, p.systems])).toEqual([
      ["Google", "google", ["google_business_profile"]],
      ["Judge.me", "judgeme", ["judgeme"]],
    ]);
    const [g, j] = desk.platforms;
    // 5+5+4+5+1+2+4 = 26 over 7; before 4.4.
    expect(g!.last30.current).toMatchObject({ reviews: 7, averageRating: 3.71, low: 2, lowShare: 0.286, unanswered: 2, medianReplyHours: 6 });
    expect([g!.last30.ratingChange, g!.last30.trend]).toEqual([-0.69, "down"]);
    expect(j!.last30.current).toMatchObject({ reviews: 2, rated: 2, averageRating: null, lowShare: null, replyTracked: 0, medianReplyHours: null, tooFew: true });
    expect(j!.last30.trend).toBe("too_few");
    expect(desk.text).toContain("Judge.me (judgeme), last 30 days: 2 reviews, average too few to judge");
    expect(desk.text).toContain("replies not tracked");
  });

  it("lists the reviews to reply to, oldest first, each with a template draft that names no one", () => {
    expect(desk.replyNeeded.map((r) => [r.reviewId, r.rating, r.low, r.awaitingReply, r.published, r.daysWaiting])).toEqual([
      ["google_business_profile:review:r5", 1, true, true, true, 12],
      ["judgeme:review:j3", 1, true, null, false, 4],
      ["judgeme:review:j1", 1, true, null, true, 3],
      ["google_business_profile:review:r7", 4, false, true, true, 1],
    ]);
    const [r5, j3, j1, r7] = desk.replyNeeded;
    expect(r5!.id).toBe(reviewReplyId("google_business_profile", "google_business_profile:review:r5"));
    expect(r5!.why).toBe("A 1-star review on Google, written 2026-12-10, has had no reply for 12 days.");
    expect(r5!.nextStep).toContain("Reply on Google today");
    expect(r5!.draft).toBe(replyDraft(1));
    expect(j3!.why).toContain("held back from the site");
    expect(j1!.nextStep).toContain("Judge.me doesn't tell KaratOS whether the store replied");
    expect(j1!.nextStep).toContain("reach out to the customer directly");
    expect(j1!.customerRef).toBe("shopify:customer:7");
    expect(r7!.nextStep).toBe("Thank them on Google. Start from the draft; KaratOS never posts a reply.");
    expect(r7!.draft).toBe(replyDraft(4));
    // Answered low reviews (r6) and answered or unlinked good ones aren't listed.
    expect(desk.replyNeeded.map((r) => r.reviewId)).not.toContain("google_business_profile:review:r6");
    expect(desk.unanswered).toEqual({ total: 2, low: 1 });
    for (const r of desk.replyNeeded) expect(JSON.stringify(r)).not.toContain("Lovely service");
  });

  it("drafts from three fixed templates, by rating alone", () => {
    expect(replyDraft(1)).toBe(replyDraft(2));
    expect(replyDraft(3)).not.toBe(replyDraft(2));
    expect(replyDraft(4)).toBe(replyDraft(5));
    expect(replyDraft(null)).toBe(replyDraft(5));
    expect(new Set([1, 2, 3, 4, 5].map(replyDraft)).size).toBe(3);
    expect(replyDraft(3)).not.toBe(replyDraft(4));
  });

  it("asks the customers who just had something, the soonest to fall off first, and leaves off the rest by the first reason", () => {
    expect(desk.asks.map((a) => [a.customer.id, a.reason, a.handedOverAt, a.askBy, a.daysSince])).toEqual([
      ["pos_customer:k2", "repair", ago(4), ago(-3), 4],
      // Fulfilled six days ago, so in their hands three days later.
      ["shopify:customer:2", "online_order", ago(3), ago(-4), 3],
      ["shopify:customer:1", "online_order", ago(2), ago(-5), 2],
      ["pos_customer:k1", "custom_order", ago(1), ago(-6), 1],
    ]);
    expect(desk.excluded).toEqual({ complaint: 1, return_or_refund: 1, low_review: 1, already_asked: 1, already_reviewed: 1, no_consent: 1 });
    const [repair, shipped, delivered, custom] = desk.asks;
    expect(repair!.id).toBe(reviewAskId("pos_customer:k2"));
    expect(repair!.why).toBe("They picked up repair R-9 on 2026-12-18, 4 days ago, with no complaint, return, refund or low review on record.");
    expect(shipped!.why).toContain("shipped and has had time to arrive");
    expect(shipped!.records).toEqual([{ kind: "online_order", id: "shopify:order:8002", system: "shopify", handedOverAt: ago(3), how: "fulfilled" }]);
    expect(delivered!.why).toContain("was delivered");
    expect(delivered!.customer).toEqual({ id: "shopify:customer:1", refs: ["shopify:customer:1"], marketingConsent: null });
    expect(delivered!.nextStep).toContain("not in a marketing message");
    expect(custom!.customer.marketingConsent).toBe(true);
    expect(custom!.nextStep).toContain("They agreed to hear from the store");
    expect(custom!.signalIds).toHaveLength(2);
    for (const a of desk.asks) expect(a.nextStep).toContain("KaratOS sends nothing");
    expect(desk.text).toContain("Left off: 1 complaint, 1 return or refund, 1 low review, 1 already asked, 1 already reviewed, 1 no consent.");
  });

  it("reads each kind of reason not to ask", () => {
    const only = (extra: Partial<ReviewDeskInput>) => buildReviewDesk({ organizationId: ORG, timeZone: TZ, now: NOW, reviews: read([]), orders: read([order(20, 2, { fulfillmentStatus: "DELIVERED" })]), ...extra });
    const c = "shopify:customer:20";
    expect(only({}).asks).toHaveLength(1);
    const reason = (d: ReviewDesk) => REVIEW_ASK_EXCLUSIONS.filter((r) => d.excluded[r] > 0);
    // Zendesk names its requester; a closed ticket is no complaint unless rated poorly; spam and trash aren't tickets.
    expect(reason(only({ tickets: read([ev("zendesk", "communication.ticket_updated", ago(3), { ticketId: "z1", status: "pending", requester: c })]) }))).toEqual(["complaint"]);
    expect(reason(only({ tickets: read([ev("zendesk", "communication.ticket_updated", ago(3), { ticketId: "z1", status: "solved", requester: c })]) }))).toEqual([]);
    expect(reason(only({ tickets: read([ev("zendesk", "communication.ticket_updated", ago(3), { ticketId: "z1", status: "solved", satisfaction: "bad", requester: c })]) }))).toEqual(["complaint"]);
    expect(reason(only({ tickets: read([ev("gorgias", "communication.ticket_updated", ago(3), { ticketId: "g1", status: "closed", satisfactionScore: 2, customerRefs: [c] })]) }))).toEqual(["complaint"]);
    expect(reason(only({ tickets: read([ev("gorgias", "communication.ticket_updated", ago(3), { ticketId: "g1", status: "closed", satisfactionScore: 3, customerRefs: [c] })]) }))).toEqual([]);
    // Rated poorly long ago, and closed since: past.
    expect(reason(only({ tickets: read([ev("gorgias", "communication.ticket_updated", ago(100), { ticketId: "g1", status: "closed", satisfactionScore: 1, customerRefs: [c] })]) }))).toEqual([]);
    expect(reason(only({ tickets: read([ev("gorgias", "communication.ticket_updated", ago(3), { ticketId: "g1", status: "open", spam: true, customerRefs: [c] })]) }))).toEqual([]);
    expect(reason(only({ tickets: read([ev("gorgias", "communication.ticket_updated", ago(3), { ticketId: "g1", status: "open", trashed: true, customerRefs: [c] })]) }))).toEqual([]);
    // The latest version of a ticket is the one read.
    const reopened = [ev("gorgias", "communication.ticket_updated", ago(5), { ticketId: "g1", status: "open", customerRefs: [c] }), ev("gorgias", "communication.ticket_updated", ago(3), { ticketId: "g1", status: "closed", customerRefs: [c] })];
    expect(reason(only({ tickets: read(reopened) }))).toEqual([]);
    // Refunds: by customer, by sale, by order's financial state; a failed one isn't.
    expect(reason(only({ returns: read([ev("stripe", "payment.refund_updated", ago(3), { refundId: "r", customerId: c, status: "succeeded" })]) }))).toEqual(["return_or_refund"]);
    expect(reason(only({ returns: read([ev("stripe", "payment.refund_updated", ago(3), { refundId: "r", customerId: c, status: "failed" })]) }))).toEqual([]);
    const sale = ev("shopify", "sale.completed", ago(30), { saleId: "shopify:order:5555", customerId: c, channel: "online", totalCents: 1 });
    expect(reason(only({ sales: read([sale]), returns: read([ev("shopify", "sale.returned", ago(3), { saleId: "shopify:order:5555", lines: [] })]) }))).toEqual(["return_or_refund"]);
    // A return before the 90 days isn't.
    expect(reason(only({ sales: read([sale]), returns: read([ev("shopify", "sale.returned", ago(91), { saleId: "shopify:order:5555", lines: [] })]) }))).toEqual([]);
    expect(reason(only({ orders: read([order(20, 2, { fulfillmentStatus: "DELIVERED", financialStatus: "PARTIALLY_REFUNDED" })]) }))).toEqual(["return_or_refund"]);
    // A review of any rating in the last year, by a reference identity matching ties to them.
    const tied = (ref: string) => (ref === "judgeme:customer:key1" ? c : ref);
    expect(reason(only({ reviews: read([judgeme("x", 200, 5, { customerRefs: ["judgeme:customer:key1"] })]), customerOf: tied }))).toEqual(["already_reviewed"]);
    expect(reason(only({ reviews: read([judgeme("x", 200, 2, { customerRefs: ["judgeme:customer:key1"] })]), customerOf: tied }))).toEqual(["low_review"]);
    expect(reason(only({ reviews: read([judgeme("x", 200, 2, { customerRefs: ["judgeme:customer:key1"] })]) }))).toEqual([]);
    // Asked over a year ago: ask again.
    const mark = (d: number): ReviewAskMark => ({ organizationId: ORG, askId: reviewAskId(c), customerRefs: [c], actor: "owner", note: null, askedAt: ago(d) });
    expect(reason(only({ asked: [mark(364)] }))).toEqual(["already_asked"]);
    expect(reason(only({ asked: [mark(366)] }))).toEqual([]);
    // Consent: the latest profile decides.
    const profile = (v: boolean, d: number) => sig("customer.profile", { kind: "customer", id: c }, { marketingConsent: v }, ago(d));
    expect(reason(only({ signals: [profile(true, 20), profile(false, 10)] }))).toEqual(["no_consent"]);
    expect(reason(only({ signals: [profile(false, 20), profile(true, 10)] }))).toEqual([]);
    // The first reason that applies is the one counted.
    expect(only({ tickets: read([ev("gorgias", "communication.ticket_updated", ago(3), { ticketId: "g1", status: "open", customerRefs: [c] })]), asked: [mark(3)] }).excluded).toMatchObject({ complaint: 1, already_asked: 0 });
  });

  it("asks for REVIEW_ASK_DAYS after a handover", () => {
    const at = (days: number) => buildReviewDesk(input({ settings: { askDays: days } })).asks.map((a) => a.customer.id);
    expect(at(1)).toEqual(["pos_customer:k1"]);
    expect(at(3)).toEqual(["shopify:customer:2", "shopify:customer:1", "pos_customer:k1"]);
    // Ten days takes in the order delivered ten days ago.
    expect(at(10)).toContain("shopify:customer:4");
    expect(buildReviewDesk(input({ settings: { askDays: 10 } })).notes.join(" ")).toContain("for 10 days (REVIEW_ASK_DAYS)");
    expect(() => reviewDeskSettings({ askDays: 0 })).toThrow("askDays must be a whole number from 1 to 30");
    expect(() => reviewDeskSettings({ askDays: 31 })).toThrow(RangeError);
    expect(() => reviewDeskSettings({ askDays: 2.5 })).toThrow(RangeError);
    expect(reviewDeskSettings({ askDays: 30 }).askDays).toBe(30);
    expect(reviewDeskSettings({ askDays: 1 }).askDays).toBe(1);
    expect(reviewDeskSettings().askDays).toBe(7);
  });

  it("reads handovers: delivered, shipped and given time, picked up; never a marketplace, the counter or a cancelled order", () => {
    const h = readHandovers(read(orders()), signals(), NOW_MS);
    expect(h.map((x) => [x.kind, x.customerRef, x.how])).toEqual([
      ["online_order", "shopify:customer:4", "delivered"],
      ["repair", "pos_customer:k2", "picked_up"],
      ["online_order", "shopify:customer:2", "fulfilled"],
      ["online_order", "shopify:customer:1", "delivered"],
      ["online_order", "shopify:customer:7", "delivered"],
      ["online_order", "shopify:customer:8", "delivered"],
      ["online_order", "shopify:customer:9", "delivered"],
      ["online_order", "shopify:customer:10", "delivered"],
      ["online_order", "shopify:customer:11", "delivered"],
      ["online_order", "shopify:customer:13", "delivered"],
      ["custom_order", "pos_customer:k1", "picked_up"],
    ]);
    // Squarespace and WooCommerce name their state elsewhere; a delivered order stays delivered when a later update says shipped.
    const other = readHandovers(
      read([
        ev("squarespace", "order.updated", ago(2), { orderId: "sq:1", customerId: "squarespace:customer:1", channel: "online", fulfillment: "fulfilled" }),
        ev("woocommerce", "order.updated", ago(3), { orderId: "wc:1", customerId: "woocommerce:customer:1", channel: "online", status: "completed" }),
        ev("shopify", "order.updated", ago(4), { orderId: "s:1", customerId: "shopify:customer:50", channel: "online", fulfillmentStatus: "delivered" }),
        ev("shopify", "order.updated", ago(3.5), { orderId: "s:1", customerId: "shopify:customer:50", channel: "online", fulfillmentStatus: "fulfilled" }),
        ev("shopify", "order.updated", ago(4), { orderId: "s:2", channel: "online", fulfillmentStatus: "delivered" }),
        ev("shopify", "order.updated", ago(4), { orderId: "s:3", customerId: "shopify:customer:51", channel: "online", fulfillmentStatus: "delivered", status: "refunded" }),
        ev("shopify", "order.updated", ago(4), { orderId: "s:4", customerId: "shopify:customer:52", channel: "online", fulfillmentStatus: "delivered", cancelled: true }),
        ev("shopify", "order.updated", ago(4), { orderId: "s:5", customerId: "shopify:customer:53", fulfillmentStatus: "delivered" }),
      ]),
      [],
      NOW_MS,
    );
    expect(other.map((x) => [x.recordId, x.how, x.at])).toEqual([
      ["s:1", "delivered", Date.parse(ago(4))],
      // Completed three days ago, so in hand today.
      ["wc:1", "fulfilled", Date.parse(ago(0))],
    ]);
    // Shipped two days ago: not in hand until tomorrow.
    expect(readHandovers(read([ev("squarespace", "order.updated", ago(2), { orderId: "sq:1", customerId: "squarespace:customer:1", channel: "online", fulfillment: "fulfilled" })]), [], NOW_MS + DAY).map((x) => x.recordId)).toEqual(["sq:1"]);
  });

  it("reads each review once, as it stands, on its platform's 1 to 5 scale", () => {
    const rows = readReviews(
      read([
        ev("google_business_profile", "review.updated", ago(5), { reviewId: "g:1", publisher: "Google", rating: 2, publishedAt: ago(5), awaitingReply: true }),
        ev("google_business_profile", "review.updated", ago(4), { reviewId: "g:1", publisher: "Google", rating: 4, publishedAt: ago(5), awaitingReply: false, repliedAt: ago(4) }, ago(4)),
        // The same id from another connector is its own review.
        ev("birdeye", "review.updated", ago(5), { reviewId: "g:1", publisher: "google", rating: 3, awaitingReply: true }),
        ev("yext", "review.updated", ago(5), { reviewId: "y:1", publisher: "FACEBOOK", rating: 9, awaitingReply: true, status: "LIVE" }),
        ev("trustpilot", "review.updated", ago(5), { reviewId: "t:1", rating: 5, awaitingReply: true, status: "deleted" }),
        ev("yotpo", "review.updated", ago(5), { reviewId: "o:1", publisher: "Yotpo", rating: 0.5, published: false }),
        ev("judgeme", "review.updated", ago(5), { publisher: "Judge.me", rating: 5 }),
        ev("judgeme", "review.updated", ago(-2), { reviewId: "future", publisher: "Judge.me", rating: 5 }),
      ]),
      NOW_MS,
    );
    expect(rows.map((r) => [r.system, r.reviewId, r.platform, r.platformKey, r.rating, r.replyTracked, r.awaitingReply, r.repliedAt, r.visible])).toEqual([
      ["birdeye", "g:1", "Google", "google", 3, true, true, null, true],
      ["google_business_profile", "g:1", "Google", "google", 4, true, false, ago(4), true],
      ["yotpo", "o:1", "Yotpo", "yotpo", null, false, false, null, false],
      ["trustpilot", "t:1", "Trustpilot", "trustpilot", 5, true, true, null, false],
      ["yext", "y:1", "Facebook", "facebook", null, true, true, null, true],
    ]);
  });

  it("raises a low review unanswered two days, and a rating 0.3 or more below the 30 days before", () => {
    expect(lowUnanswered(desk).map((r) => r.reviewId)).toEqual(["google_business_profile:review:r5"]);
    // A day later r7 is still waiting, but it isn't low; a one-star unanswered one day isn't yet.
    const fresh = buildReviewDesk(input({ reviews: read([...reviews(), google("r8", 1, 1, null)]) }));
    expect(lowUnanswered(fresh).map((r) => r.reviewId)).toEqual(["google_business_profile:review:r5"]);
    expect(lowUnanswered(fresh, 1).map((r) => r.reviewId)).toEqual(["google_business_profile:review:r5", "google_business_profile:review:r8"]);
    expect(ratingDrops(desk).map((d) => [d.key, d.current, d.previous, d.change])).toEqual([
      ["all", 3.56, 4.4, -0.84],
      ["google", 3.71, 4.4, -0.69],
    ]);
    expect(ratingDrops(desk, 0.7).map((d) => d.key)).toEqual(["all"]);
    // A change of exactly the drop counts.
    const steady = { overall: { last30: { ...desk.overall.last30, ratingChange: -0.3 } }, platforms: [] } as unknown as ReviewDesk;
    expect(ratingDrops(steady).map((d) => d.key)).toEqual(["all"]);
    expect(ratingDrops({ ...steady, overall: { ...steady.overall, last30: { ...steady.overall.last30, ratingChange: -0.29 } } } as ReviewDesk)).toEqual([]);
  });

  it("says no data when no review came in over the last year", () => {
    const none = buildReviewDesk(input({ reviews: read([google("old", 400, 5, 1)]) }));
    expect(none.status).toBe("no_data");
    expect(none.text).toContain("no reviews have come in over the last year");
    expect(briefReviewDesk(none)).toBeNull();
    expect(() => buildReviewDesk(input({ now: "not a time" }))).toThrow(RangeError);
    const truncated = buildReviewDesk(input({ orders: { events: orders(), truncated: true } }));
    expect([truncated.truncated, truncated.notes.at(-1)]).toEqual([true, "More events were found than were read, so some figures may be short."]);
    expect(desk.truncated).toBe(false);
  });

  it("values a review with a named planning figure", () => {
    expect(REVIEW_VALUE_CENTS).toBe(5_000);
    expect(reviewMoneyValue("reviewAsk")).toBe(1_250);
    expect(reviewMoneyValue("reviewReply")).toBe(2_500);
    expect(desk.value).toEqual({ reviewCents: 5_000, rates: REVIEW_RATES });
    expect(reviewValueText()).toBe("$50.00 per review (a planning figure)");
  });
});

describe("the review desk at its edges", () => {
  /** A Google review written so many days ago, with these fields over the usual ones. */
  const g = (id: string, d: number, rating: number, extra: Record<string, unknown> = {}) =>
    ev("google_business_profile", "review.updated", ago(d), { reviewId: `google_business_profile:review:${id}`, publisher: "Google", rating, publishedAt: ago(d), awaitingReply: false, repliedAt: plus(ago(d), 2), ...extra });
  const only = (list: StoredEvent[], extra: Partial<ReviewDeskInput> = {}) => buildReviewDesk({ organizationId: ORG, timeZone: TZ, now: NOW, reviews: read(list), ...extra });
  const five = (d: number) => [1, 2, 3, 4, 5].map((i) => g(`e${i}`, d + i / 10, 5));
  const sale = (i: number, at: string) => ev("shopify", "sale.completed", at, { saleId: `shopify:order:${6000 + i}`, channel: "online", totalCents: 10_000 });

  it("counts a review written on the period's first day in that period", () => {
    // 2026-11-23 10:00 in New York: the first of the last 30 days.
    const d = only([1, 2, 3, 4, 5].map((i) => g(`f${i}`, 29, 4)));
    expect(d.overall.last30.current.reviews).toBe(5);
    expect(d.overall.last30.previous.reviews).toBe(0);
  });

  it("times only replies that came after the review and that the platform still counts", () => {
    const before = only([...five(1).slice(0, 4), g("e5", 1.5, 5, { repliedAt: plus(ago(1.5), -2) })]);
    expect(before.overall.last30.current.medianReplyHours).toBeNull();
    expect(before.overall.last30.current.replied).toBe(5);
    const waiting = only([...five(1).slice(0, 4), g("e5", 1.5, 5, { awaitingReply: true })]);
    expect(waiting.overall.last30.current).toMatchObject({ replied: 4, unanswered: 1, medianReplyHours: null });
    expect(only(five(1)).overall.last30.current.medianReplyHours).toBe(2);
  });

  it("needs five orders for reviews per 100 orders, and counts none after now", () => {
    const four = only(five(1), { sales: read([1, 2, 3, 4].map((i) => sale(i, ago(i)))) });
    expect(four.overall.last30.current).toMatchObject({ orders: 4, reviewsPer100Orders: null });
    const later = only(five(1), { sales: read([...[1, 2, 3, 4, 5].map((i) => sale(i, ago(i))), sale(6, plus(NOW, 2))]) });
    expect(later.overall.last30.current).toMatchObject({ orders: 5, reviewsPer100Orders: 100 });
  });

  it("says a rating 0.1 or more above the period before is up", () => {
    // Before: five fours. Now: 5, 4, 4, 5, 4 = 4.4.
    const d = only([...[35, 36, 37, 38, 39].map((x) => g(`p${x}`, x, 4)), ...[5, 4, 4, 5, 4].map((r, i) => g(`c${i}`, i + 1, r))]);
    expect([d.overall.last30.ratingChange, d.overall.last30.trend]).toEqual([0.4, "up"]);
  });

  it("shows a platform with a review in the last 180 days, most reviews first", () => {
    const d = only([g("a", 2, 5), judgeme("j1", 2, 5), judgeme("j2", 3, 5), judgeme("j3", 4, 5), ev("trustpilot", "review.updated", ago(200), { reviewId: "trustpilot:review:1", publisher: "Trustpilot", rating: 5, awaitingReply: false })]);
    expect(d.platforms.map((p) => p.key)).toEqual(["judgeme", "google"]);
  });

  it("leaves off the reply list a review over 90 days old, and a tracked one taken down", () => {
    const d = only([
      g("old", 100, 1, { awaitingReply: true, repliedAt: undefined }),
      g("removed", 3, 1, { awaitingReply: true, repliedAt: undefined, status: "removed" }),
      g("gone", 3, 5, { awaitingReply: true, repliedAt: undefined, status: "deleted" }),
      g("open", 3, 5, { awaitingReply: true, repliedAt: undefined }),
    ]);
    expect(d.replyNeeded.map((r) => r.reviewId)).toEqual(["google_business_profile:review:open"]);
    // Over the year: the old one and the open one; the two taken down aren't counted.
    expect(d.unanswered).toEqual({ total: 2, low: 1 });
  });

  it("reads a custom order as handed over only once delivered, and no signal after now", () => {
    const order = sig("custom.order", { kind: "custom_order", id: "CO-1" }, { orderId: "CO-1", customerId: "pos_customer:c1" }, ago(30));
    const stage = (s: string, d: number) => sig("custom.stage", { kind: "custom_order", id: "CO-1" }, { stage: s }, ago(d));
    expect(readHandovers(undefined, [order, stage("delivered", 2)], NOW_MS).map((h) => h.recordId)).toEqual(["CO-1"]);
    expect(readHandovers(undefined, [order, stage("ready", 2)], NOW_MS)).toEqual([]);
    expect(readHandovers(undefined, [order, stage("delivered", -1)], NOW_MS)).toEqual([]);
    // A later stage that hasn't happened yet isn't the latest.
    expect(readHandovers(undefined, [order, stage("delivered", 2), stage("cancelled", -1)], NOW_MS).map((h) => h.recordId)).toEqual(["CO-1"]);
  });

  it("asks by the handover plus REVIEW_ASK_DAYS, the soonest to fall off first", () => {
    const k1 = buildReviewDesk(input({ settings: { askDays: 10 } })).asks.find((a) => a.customer.id === "pos_customer:k1")!;
    expect([k1.handedOverAt, k1.askBy]).toEqual([ago(1), ago(-9)]);
    // Customer 30's first order came before customer 31's, but their latest after it: 31 falls off first.
    const d = only([], { orders: read([order(30, 5, { fulfillmentStatus: "DELIVERED" }), order(31, 3, { fulfillmentStatus: "DELIVERED" }), ev("shopify", "order.updated", ago(1), { orderId: "shopify:order:9030", customerId: "shopify:customer:30", channel: "online", fulfillmentStatus: "DELIVERED" })]) });
    expect(d.asks.map((a) => [a.customer.id, a.handedOverAt])).toEqual([
      ["shopify:customer:31", ago(3)],
      ["shopify:customer:30", ago(1)],
    ]);
  });

  it("measures a review's gap from the customer's latest handover before it", () => {
    const gaps = reviewAskGaps({
      reviews: read([judgeme("a", 5, 5, { customerRefs: ["shopify:customer:40"] })]),
      orders: read([order(40, 20, { fulfillmentStatus: "DELIVERED" }), ev("shopify", "order.updated", ago(10), { orderId: "shopify:order:9040", customerId: "shopify:customer:40", channel: "online", fulfillmentStatus: "DELIVERED" })]),
      from: ago(30),
      to: NOW,
    });
    expect(gaps).toEqual([5]);
  });
});

const BRIEF = { organizationId: ORG, date: "2026-12-21", timeZone: TZ, generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [] };

describe("the review desk in the brief and ask", () => {
  const desk = buildReviewDesk(input());

  it("gives the brief a line and the top three of each list", () => {
    const brief = briefReviewDesk(desk)!;
    expect(brief.line).toBe(
      "Reviews, last 30 days: 9 reviews, average 3.56 stars, 3 at 1 or 2 stars (33.3%), median reply 6 hours, 2 unanswered, 22.5 per 100 orders; rating down 0.84 against the 30 days before (4.40). 4 reviews to reply to, 4 customers to ask.",
    );
    expect([brief.replyNeeded.length, brief.replyNeededCount, brief.asks.length, brief.askCount]).toEqual([3, 4, 3, 4]);
    expect(brief.text).toContain("and 1 more review.");
    expect(brief.text).toContain("and 1 more customer.");
    const daily = buildDailyBrief({ ...BRIEF, reviewDesk: brief });
    expect(daily.reviewDesk).toEqual(brief);
    expect(daily.text).toContain("Reviews\n");
    expect(daily.text).toContain(brief.line);
    const without = buildDailyBrief(BRIEF);
    expect(without.text).not.toContain("Reviews\n");
  });

  it("routes review questions to the review desk, and leaves other uses of the word alone", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const intent = (q: string) => {
      const r = routeQuestion(q, clock);
      return r.kind === "intent" ? r.intent : r.kind;
    };
    for (const q of ["How are our reviews?", "Who should we ask for a review?", "Any bad reviews this week?", "What's our Google rating? Our star rating dropped", "Which reviews need a reply?", "how is our reputation on trustpilot", "Any new 1 star reviews?", "Show me the review desk"]) {
      expect(intent(q), q).toBe("review_desk");
    }
    expect(intent("Is Judge.me syncing?")).toBe("sync_health");
    expect(intent("Which messages are awaiting a reply?")).toBe("awaiting_reply");
    expect(intent("How were sales last month?")).not.toBe("review_desk");
    expect(intent("How are custom deals converting?")).toBe("custom_funnel");
    expect(intent("What should we do today to make money?")).toBe("money_list");
    expect(intent("Which transactions are flagged for review?")).not.toBe("review_desk");
    expect(intent("Please review my findings")).not.toBe("review_desk");
    expect(intent("Who should we ask about the deposit?")).not.toBe("review_desk");
    expect(asksReviewDesk("Who should we ask for reviews?")).toBe(true);
    expect(asksReviewAsks("Who should we ask for reviews?")).toBe(true);
    expect(asksReviewAsks("Who can I ask to leave us a review?")).toBe(true);
    expect(asksReviewAsks("Who should we ask about the deposit?")).toBe(false);
    expect(asksReviewAsks("How are our reviews?")).toBe(false);
    expect(asksReviewReplies("Which reviews need a reply?")).toBe(true);
    expect(asksReviewReplies("Any bad reviews?")).toBe(true);
    expect(asksReviewReplies("How are our reviews?")).toBe(false);
    expect(asksReviewDesk("Anything up for review?")).toBe(false);
  });

  it("answers with the desk, leading with the list asked for", () => {
    const route = routeQuestion("How are our reviews?", { now: new Date(NOW), timeZone: TZ });
    const data = { organizationId: ORG, timeZone: TZ, generatedAt: NOW, reviewDesk: desk };
    const a = answerQuestion("How are our reviews?", route, data);
    expect([a.intent, a.status]).toEqual(["review_desk", "answered"]);
    expect(a.facts.map((f) => [f.label, f.value, f.unit])).toEqual([
      ["reviews, last 30 days", 9, "count"],
      ["average rating, last 30 days", 3.56, "stars"],
      ["reviews to reply to", 4, "count"],
      ["customers to ask for a review", 4, "count"],
    ]);
    expect(a.text).toBe(desk.text);
    const asks = answerQuestion("Who should we ask for a review?", routeQuestion("Who should we ask for a review?", { now: new Date(NOW), timeZone: TZ }), data);
    expect(asks.text.startsWith("Ask for a review: 4 customers")).toBe(true);
    const replies = answerQuestion("Which reviews need a reply?", routeQuestion("Which reviews need a reply?", { now: new Date(NOW), timeZone: TZ }), data);
    expect(replies.text.startsWith("Reply needed: 4 reviews, oldest first.")).toBe(true);
    const lastWeek = answerQuestion("How were our reviews last week?", routeQuestion("How were our reviews last week?", { now: new Date(NOW), timeZone: TZ }), data);
    expect(lastWeek.text).toContain("doesn't narrow it");
    const none = answerQuestion("How are our reviews?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW });
    expect([none.status, none.text]).toEqual(["no_data", "The review desk isn't set up on this instance."]);
    const empty = buildReviewDesk(input({ reviews: read([]) }));
    expect(answerQuestion("How are our reviews?", route, { ...data, reviewDesk: empty }).status).toBe("no_data");
  });
});

describe("threshold calibration for REVIEW_ASK_DAYS", () => {
  it("measures the days from a customer's handover to the review they left", () => {
    const gaps = reviewAskGaps({
      reviews: read([judgeme("a", 3, 5, { customerRefs: ["shopify:customer:1"] }), judgeme("b", 1, 5, { customerRefs: ["shopify:customer:2"] }), judgeme("c", 1, 5, {}), judgeme("d", 1, 5, { customerRefs: ["shopify:customer:99"] })]),
      orders: read(orders()),
      from: ago(30),
      to: NOW,
    });
    // Customer 2's order was in hand three days ago and they reviewed yesterday: two whole days. Customer 1 reviewed before delivery.
    expect(gaps).toEqual([2]);
    const tied = reviewAskGaps({ reviews: read([judgeme("a", 0.5, 5, { customerRefs: ["judgeme:customer:k"] })]), orders: read(orders()), customerOf: (r) => (r === "judgeme:customer:k" ? "shopify:customer:1" : r), from: ago(30), to: NOW });
    expect(tied).toEqual([1]);
    // A review written before the period isn't read; a handover over 60 days before the review isn't tied to it.
    expect(reviewAskGaps({ reviews: read([judgeme("a", 1, 5, { customerRefs: ["shopify:customer:1"] })]), orders: read(orders()), from: NOW, to: NOW })).toEqual([]);
    expect(reviewAskGaps({ reviews: read([judgeme("a", 1, 5, { customerRefs: ["shopify:customer:1"] })]), orders: read([order(1, 70, { fulfillmentStatus: "DELIVERED" })]), from: ago(90), to: NOW })).toEqual([]);
  });
});

describe("the review desk on the money list", () => {
  const desk = buildReviewDesk(input());
  const empty = read([]);
  const pace = buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2026-12-22", asOf: NOW, recent: empty, lastYear: empty, history: empty, firstSale: null, orders: empty, checkouts: empty, stock: empty, intent: empty });
  const list = (reviewDesk: Parameters<typeof buildMoneyList>[0]["reviewDesk"]) => buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace, sales: [], products: empty, deals: empty, signals: [], leads: null, limit: 100, ...(reviewDesk !== undefined ? { reviewDesk } : {}) });
  const all = list({ asks: desk.asks, replyNeeded: desk.replyNeeded }).items.flatMap((i) => i.opportunities);

  it("lists each customer to ask at $50 × 25%, and each 1 or 2 star review to answer at $50 × 50%", () => {
    expect(all.filter((o) => o.source === "review_ask").map((o) => [o.record.kind, o.record.id, o.valueCents]).sort()).toEqual([
      ["custom_order", "CO-9", 1_250],
      ["order", "shopify:order:8001", 1_250],
      ["order", "shopify:order:8002", 1_250],
      ["repair_ticket", "R-9", 1_250],
    ]);
    // r7 is four stars: the desk lists it to thank, the money list doesn't.
    expect(all.filter((o) => o.source === "review_reply").map((o) => [o.record.id, o.valueCents, o.urgency.level]).sort()).toEqual([
      ["google_business_profile:review:r5", 2_500, "overdue"],
      ["judgeme:review:j1", 2_500, "overdue"],
      ["judgeme:review:j3", 2_500, "overdue"],
    ]);
    const ask = all.find((o) => o.source === "review_ask" && o.record.id === "R-9")!;
    expect(ask.id).toBe(opportunityId("review_ask", `${desk.asks[0]!.id}:${desk.asks[0]!.handedOverAt}`));
    expect(ask.formula).toBe("$50.00 the planning value of one more review ($50.00) × 25% (of happy customers asked in person leave a review) = $12.50");
    expect(ask.urgency).toMatchObject({ level: "this_week", reason: "ask by 2026-12-25" });
    expect(MONEY_RATES.reviewAsk).toEqual(REVIEW_RATES.reviewAsk);
    expect(MONEY_RATES.reviewReply).toEqual(REVIEW_RATES.reviewReply);
  });

  it("says when the instance has no review desk", () => {
    const sources = (l: ReturnType<typeof list>) => Object.fromEntries(l.sources.map((s) => [s.source, [s.available, s.opportunities]]));
    expect(sources(list(null))).toMatchObject({ review_ask: [false, 0], review_reply: [false, 0] });
    expect(sources(list(undefined))).toMatchObject({ review_ask: [false, 0], review_reply: [false, 0] });
    expect(sources(list({ asks: [], replyNeeded: [] }))).toMatchObject({ review_ask: [true, 0], review_reply: [true, 0] });
    expect(sources(list({ asks: desk.asks, replyNeeded: desk.replyNeeded }))).toMatchObject({ review_ask: [true, 4], review_reply: [true, 3] });
  });
});
