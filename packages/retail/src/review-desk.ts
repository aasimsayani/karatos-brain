import type { ReviewAskMark, Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, dayBounds, localDay, type Citation } from "./brief.js";
import { dollars, latestBySubject, value } from "./department.js";
import { customerRefsOf } from "./departments/customer-match.js";
import { stableDigest } from "./lead-desk.js";
import { nearestRank } from "./lead-scorecard.js";
import { collectsOwnPayment, type PaceRead } from "./sales-pace.js";

/**
 * The review desk: reviews on Google and on the website turned into action.
 * Reviews are a main driver of new custom and bridal inquiries and of online
 * conversion, so the desk reads the `review.updated` events the review
 * connectors already bring in (Google Business Profile, Judge.me, Yotpo,
 * Trustpilot, Birdeye and Yext) and reports, for the last 30 and 90 days
 * against the period before, per platform and overall: how many came in, the
 * average rating and its trend, the share of 1 and 2 star reviews, the median
 * time to reply, reviews still unanswered, and reviews per 100 orders. A
 * figure from fewer than REVIEW_MIN_SAMPLE reviews (or orders) is held back as
 * too few to judge.
 *
 * Two lists come with it:
 *
 * - Reply needed: low-rated (1 or 2 stars) or unanswered reviews, oldest
 *   first, each with a next step and a short plain draft worked out from a
 *   template, never naming the customer. KaratOS never posts a reply.
 * - Ask for a review: customers who just had a good experience, from
 *   delivered online orders, picked-up custom orders and finished repairs
 *   within the last REVIEW_ASK_DAYS. Left out: anyone with an open complaint
 *   (a help desk ticket still open, or a poor satisfaction score), a return
 *   or a refund, or a low review the instance can see; anyone already asked
 *   or who already left a review in the last year; and anyone whose profile
 *   says they haven't agreed to hear from the store. KaratOS sends no ask.
 *
 * Only what the connectors already keep is read: ratings, platforms, reply
 * flags and times, and keyed customer references. Never a reviewer's name or
 * photo, and the excerpt is not shown. See docs/review-desk.md.
 */

// ---------------------------------------------------------------------------
// What is read, and the settings

/** Reviews, from every review connector. */
export const REVIEW_TYPES = ["review.updated"] as const;
/** Sales, for reviews per 100 orders and for who a return was from. */
export const REVIEW_SALE_TYPES = ["sale.completed"] as const;
/** Orders, for online orders delivered and refunded. */
export const REVIEW_ORDER_TYPES = ["order.updated"] as const;
/** Returns and refunds. */
export const REVIEW_RETURN_TYPES = ["sale.returned", "payment.refund_updated"] as const;
/** Help desk tickets, for open complaints. */
export const REVIEW_TICKET_TYPES = ["communication.ticket_updated"] as const;
/** Custom orders and repairs handed over, and who agreed to hear from the store. */
export const REVIEW_SIGNAL_KINDS = ["custom.order", "custom.stage", "repair.ticket", "repair.status", "customer.profile"] as const;

/** Days of reviews read: a low review or a review left in this long keeps a customer off the ask list. */
export const REVIEW_HISTORY_DAYS = 365;
/** Days of sales read: the last 90 days and the 90 before. */
export const REVIEW_SALE_DAYS = 180;
/** Days of orders, returns and refunds read. */
export const REVIEW_EXCLUDE_DAYS = 90;
/** Days of help desk tickets read: one still open from this long ago is still a complaint. */
export const REVIEW_TICKET_DAYS = 180;
/** Days after a delivery or pickup a customer is on the ask list: REVIEW_ASK_DAYS's default. */
export const REVIEW_ASK_DAYS = 7;
/** REVIEW_ASK_DAYS's bounds. */
export const REVIEW_ASK_DAYS_RANGE = { min: 1, max: 30 } as const;
/** Days a fulfilled (shipped) online order is taken to need before it arrives, when the storefront doesn't say it was delivered. */
export const REVIEW_TRANSIT_DAYS = 3;
/** Days a customer marked asked stays off the list. */
export const REVIEW_REASK_DAYS = 365;
/** Days back a review can still be on the reply-needed list. */
export const REVIEW_REPLY_DAYS = 90;
/** A review rated this or lower is a low review. */
export const REVIEW_LOW_RATING = 2;
/** Days a low review can go unanswered before the rule raises it. */
export const REVIEW_LOW_REPLY_DAYS = 2;
/** A fall of the average rating this large, against the period before, is raised. */
export const REVIEW_RATING_DROP = 0.3;
/** Reviews (or orders) behind an average, a share or a median before it is shown. */
export const REVIEW_MIN_SAMPLE = 5;
/** The two report periods, in store days ending today. */
export const REVIEW_PERIODS = [30, 90] as const;
/** Days back the review threshold calibration links a review to the delivery or pickup before it. */
export const REVIEW_LINK_DAYS = 60;
/** Entries the brief shows of each list, and the text of an answer. */
export const REVIEW_BRIEF_SHOWN = 3;
export const REVIEW_TEXT_SHOWN = 10;

/**
 * The planning value of one more review, in cents: what a review is taken to be worth to a jewelry store in new
 * inquiries and online conversion. A planning figure, not measured from the store; the money list values asks and
 * replies with it. See docs/review-desk.md#what-a-review-is-worth.
 */
export const REVIEW_VALUE_CENTS = 5_000;

export interface ReviewRate {
  rate: number;
  label: string;
  from: "default";
}
export type ReviewRateName = "reviewAsk" | "reviewReply";
/** The planning rates the money list values review asks and replies with. */
export const REVIEW_RATES: Readonly<Record<ReviewRateName, ReviewRate>> = {
  reviewAsk: { rate: 0.25, label: "of happy customers asked in person leave a review", from: "default" },
  reviewReply: { rate: 0.5, label: "of the worth of a review a prompt, plain reply to a low one keeps", from: "default" },
};

export interface ReviewDeskSettings {
  /** REVIEW_ASK_DAYS: days after a delivery or pickup a customer is on the ask list. */
  askDays: number;
}

export const DEFAULT_REVIEW_DESK_SETTINGS: ReviewDeskSettings = { askDays: REVIEW_ASK_DAYS };

/** The settings with defaults filled in, checked. */
export function reviewDeskSettings(settings: Partial<ReviewDeskSettings> = {}): ReviewDeskSettings {
  const out = { ...DEFAULT_REVIEW_DESK_SETTINGS, ...settings };
  if (!Number.isInteger(out.askDays) || out.askDays < REVIEW_ASK_DAYS_RANGE.min || out.askDays > REVIEW_ASK_DAYS_RANGE.max) {
    throw new RangeError(`askDays must be a whole number from ${REVIEW_ASK_DAYS_RANGE.min} to ${REVIEW_ASK_DAYS_RANGE.max}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Helpers

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const iso = (ms: number) => new Date(ms).toISOString();
const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (share: number) => `${round1(share * 100)}%`;
const sortedUnique = (list: readonly string[]) => [...new Set(list)].sort();
const TOO_FEW = "too few to judge";

/** Lowercase letters and digits, every other run as one underscore: a status as one word to compare. */
function wordOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let out = "";
  for (const ch of v.slice(0, 60).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (out && !out.endsWith("_")) out += "_";
  }
  while (out.endsWith("_")) out = out.slice(0, -1);
  return out || null;
}

/** Lowercase letters and digits only: a platform's key. */
function keyOf(v: string): string {
  let out = "";
  for (const ch of v.toLowerCase()) if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
  return out;
}

/** The ask list's id for a customer: the same customer gives the same id. */
export const reviewAskId = (customer: string) => `rask_${stableDigest(`review_ask\u0000${customer}`)}`;
/** A reply-needed entry's id: the same review gives the same id. */
export const reviewReplyId = (system: string, reviewId: string) => `rrv_${stableDigest(`review_reply\u0000${system}\u0000${reviewId}`)}`;

/** Each event's durable view, oldest first, its payload readable. */
function readable(read: PaceRead | undefined): StoredEvent[] {
  return (read?.events ?? [])
    .map((e) => durableEvent(e))
    .filter((e) => !payloadGone(e) && !Number.isNaN(Date.parse(e.occurredAt)))
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Reviews

/** Platforms by their key, as the connectors name them. */
const PLATFORM_NAMES: Readonly<Record<string, string>> = {
  google: "Google",
  googlemybusiness: "Google",
  googlebusinessprofile: "Google",
  facebook: "Facebook",
  yelp: "Yelp",
  trustpilot: "Trustpilot",
  judgeme: "Judge.me",
  yotpo: "Yotpo",
};
/** Statuses a connector gives a review that is no longer up. */
const GONE_STATUSES = new Set(["removed", "deleted", "rejected", "archived"]);

/** One review as it stands: its latest version. */
export interface ReviewRow {
  reviewId: string;
  /** The platform it was posted on, such as Google or Judge.me. */
  platform: string;
  platformKey: string;
  /** The connector it came through. */
  system: string;
  /** 1 to 5, or null when it has none on that scale (a recommendation, a 10-point score). */
  rating: number | null;
  publishedAt: string;
  publishedMs: number;
  /** True when the connector says whether the store replied. */
  replyTracked: boolean;
  /** True when it says there is no reply yet. */
  awaitingReply: boolean;
  repliedAt: string | null;
  /** Up on the platform: published, not hidden or removed. */
  visible: boolean;
  /** Keyed references to the customer, when the platform links one (Judge.me, Yotpo). */
  customerRefs: string[];
  eventId: string;
}

/** Every review once, as its latest version says (the one received last), oldest published first. */
export function readReviews(read: PaceRead | undefined, nowMs: number): ReviewRow[] {
  const latest = new Map<string, StoredEvent>();
  for (const e of readable(read)) {
    const id = str(e.payload.reviewId);
    if (!id) continue;
    const key = `${e.source}\u0000${id}`;
    const seen = latest.get(key);
    if (!seen || e.receivedAt > seen.receivedAt || (e.receivedAt === seen.receivedAt && e.id > seen.id)) latest.set(key, e);
  }
  const rows: ReviewRow[] = [];
  for (const e of latest.values()) {
    const p = e.payload;
    const publishedAt = str(p.publishedAt) ?? e.occurredAt;
    const publishedMs = Date.parse(publishedAt);
    if (Number.isNaN(publishedMs) || publishedMs > nowMs) continue;
    const publisher = str(p.publisher, 60) ?? e.source;
    const platformKey = keyOf(publisher) || keyOf(e.source) || "unknown";
    const r = p.rating;
    const rating = typeof r === "number" && r >= 1 && r <= 5 ? r : null;
    const replyTracked = typeof p.awaitingReply === "boolean";
    const repliedAt = str(p.repliedAt);
    const status = wordOf(p.status);
    rows.push({
      reviewId: str(p.reviewId)!,
      platform: PLATFORM_NAMES[platformKey] ?? publisher,
      platformKey: PLATFORM_NAMES[platformKey] ? keyOf(PLATFORM_NAMES[platformKey]) : platformKey,
      system: e.source,
      rating,
      publishedAt: iso(publishedMs),
      publishedMs,
      replyTracked,
      awaitingReply: p.awaitingReply === true,
      repliedAt: repliedAt !== null && !Number.isNaN(Date.parse(repliedAt)) ? iso(Date.parse(repliedAt)) : null,
      visible: p.published !== false && p.hidden !== true && !(status !== null && GONE_STATUSES.has(status)),
      customerRefs: customerRefsOf(p),
      eventId: e.id,
    });
  }
  return rows.sort((a, b) => a.publishedMs - b.publishedMs || a.reviewId.localeCompare(b.reviewId) || a.system.localeCompare(b.system));
}

const isLow = (r: ReviewRow) => r.rating !== null && r.rating <= REVIEW_LOW_RATING;

// ---------------------------------------------------------------------------
// The report's figures

export interface ReviewPeriod {
  label: string;
  fromDay: string;
  toDay: string;
  from: string;
  to: string;
  /** Reviews published in the period that are up on their platform. */
  reviews: number;
  /** Of them, those with a rating from 1 to 5. */
  rated: number;
  /** To two places; null under REVIEW_MIN_SAMPLE rated reviews. */
  averageRating: number | null;
  /** 1 and 2 star reviews. */
  low: number;
  /** Of rated reviews, the share of 1 and 2 stars, to three places; null under REVIEW_MIN_SAMPLE. */
  lowShare: number | null;
  /** Reviews whose platform says whether the store replied. */
  replyTracked: number;
  replied: number;
  /** Still without a reply, of those whose platform says. */
  unanswered: number;
  /** Median hours from a review to the store's reply, to a tenth; null under REVIEW_MIN_SAMPLE replies. */
  medianReplyHours: number | null;
  /** Sales completed in the period, every channel. */
  orders: number;
  /** Reviews per 100 orders, to a tenth; null under REVIEW_MIN_SAMPLE orders. */
  reviewsPer100Orders: number | null;
  /** True under REVIEW_MIN_SAMPLE reviews: the figures above are too few to judge. */
  tooFew: boolean;
  citation: Citation;
}

export type ReviewTrend = "up" | "down" | "steady" | "too_few";

export interface ReviewComparison {
  days: number;
  current: ReviewPeriod;
  previous: ReviewPeriod;
  /** Current average less the previous, to two places; null when either is too few to judge. */
  ratingChange: number | null;
  /** Up or down by 0.1 or more, steady within it, or too few to judge. */
  trend: ReviewTrend;
}

export interface ReviewPlatform {
  platform: string;
  key: string;
  /** The connectors its reviews came through. */
  systems: string[];
  last30: ReviewComparison;
  last90: ReviewComparison;
}

interface SaleRow {
  saleId: string;
  at: number;
  customer: string | null;
  eventId: string;
  system: string;
}

function readSales(read: PaceRead | undefined): SaleRow[] {
  const out = new Map<string, SaleRow>();
  for (const e of readable(read)) {
    const saleId = str(e.payload.saleId) ?? `event:${e.id}`;
    out.set(saleId, { saleId, at: Date.parse(e.occurredAt), customer: str(e.payload.customerId), eventId: e.id, system: e.source });
  }
  return [...out.values()];
}

function period(reviews: readonly ReviewRow[], sales: readonly SaleRow[], fromDay: string, toDay: string, tz: string, nowMs: number): ReviewPeriod {
  const from = dayBounds(fromDay, tz).from;
  const end = dayBounds(toDay, tz).to;
  const [a, b] = [Date.parse(from), Date.parse(end)];
  const here = reviews.filter((r) => r.visible && r.publishedMs >= a && r.publishedMs < b);
  const rated = here.filter((r) => r.rating !== null);
  const low = rated.filter(isLow);
  const tracked = here.filter((r) => r.replyTracked);
  const replies = tracked.flatMap((r) => (r.repliedAt !== null && !r.awaitingReply && Date.parse(r.repliedAt) >= r.publishedMs ? [(Date.parse(r.repliedAt) - r.publishedMs) / HOUR_MS] : []));
  const repliedCount = tracked.filter((r) => !r.awaitingReply).length;
  const orders = sales.filter((s) => s.at >= a && s.at < b && s.at <= nowMs).length;
  return {
    label: `${fromDay} to ${toDay}`,
    fromDay,
    toDay,
    from,
    to: b <= nowMs ? end : iso(nowMs),
    reviews: here.length,
    rated: rated.length,
    averageRating: rated.length >= REVIEW_MIN_SAMPLE ? round2(rated.reduce((n, r) => n + r.rating!, 0) / rated.length) : null,
    low: low.length,
    lowShare: rated.length >= REVIEW_MIN_SAMPLE ? round3(low.length / rated.length) : null,
    replyTracked: tracked.length,
    replied: repliedCount,
    unanswered: tracked.length - repliedCount,
    medianReplyHours: replies.length >= REVIEW_MIN_SAMPLE ? round1(nearestRank([...replies].sort((x, y) => x - y), 0.5)) : null,
    orders,
    reviewsPer100Orders: orders >= REVIEW_MIN_SAMPLE ? round1((here.length * 100) / orders) : null,
    tooFew: here.length < REVIEW_MIN_SAMPLE,
    citation: { eventIds: here.map((r) => r.eventId), systems: sortedUnique(here.map((r) => r.system)) },
  };
}

function comparison(reviews: readonly ReviewRow[], sales: readonly SaleRow[], days: number, today: string, tz: string, nowMs: number): ReviewComparison {
  const start = addDays(today, -(days - 1));
  const current = period(reviews, sales, start, today, tz, nowMs);
  const previous = period(reviews, sales, addDays(start, -days), addDays(start, -1), tz, nowMs);
  const change = current.averageRating !== null && previous.averageRating !== null ? round2(current.averageRating - previous.averageRating) : null;
  const trend: ReviewTrend = change === null ? "too_few" : change >= 0.1 ? "up" : change <= -0.1 ? "down" : "steady";
  return { days, current, previous, ratingChange: change, trend };
}

// ---------------------------------------------------------------------------
// Reply needed

export interface ReplyNeeded {
  /** `rrv_` and a digest of the review, the same every time. */
  id: string;
  reviewId: string;
  platform: string;
  system: string;
  rating: number | null;
  publishedAt: string;
  /** Whole days since it was written. */
  daysWaiting: number;
  /** Rated 1 or 2 stars. */
  low: boolean;
  /** True when the platform says whether the store replied. */
  replyTracked: boolean;
  /** True when it says there is no reply yet; null when it doesn't say. */
  awaitingReply: boolean | null;
  /** Up on the platform. A low review held back (Judge.me holds some for the store to look at) still needs an answer. */
  published: boolean;
  /** A keyed reference to the customer, when the platform links one; never a name. */
  customerRef: string | null;
  why: string;
  nextStep: string;
  /** A short plain reply to start from, from a template: it never names the customer. KaratOS never posts it. */
  draft: string;
  eventIds: string[];
}

/** A short plain reply for a review of this rating, from a template: the same rating always gives the same draft, and it names no one. */
export function replyDraft(rating: number | null): string {
  if (rating !== null && rating <= REVIEW_LOW_RATING) {
    return "Thank you for telling us about your experience, and we're sorry it fell short of what you expected. We'd like to make it right: please call or visit the store and ask for the manager, so we can look into it with you.";
  }
  if (rating !== null && rating < 4) {
    return "Thank you for your review. We'd love to hear how we could have made it better: please reach out to the store any time.";
  }
  return "Thank you so much for your kind review. We're delighted you're happy, and we look forward to seeing you again.";
}

const stars = (rating: number | null) => (rating === null ? "An unrated" : `A ${rating}-star`);

function replyNeeded(reviews: readonly ReviewRow[], nowMs: number, tz: string): ReplyNeeded[] {
  const since = nowMs - REVIEW_REPLY_DAYS * DAY_MS;
  const out: ReplyNeeded[] = [];
  for (const r of reviews) {
    if (r.publishedMs < since) continue;
    const low = isLow(r);
    const unanswered = r.replyTracked && r.awaitingReply;
    // A low review the store has answered, or one taken down, needs nothing more here; an unanswered one only while it's up.
    if (low ? (r.replyTracked && !r.awaitingReply) || (!r.visible && r.replyTracked) : !unanswered || !r.visible) continue;
    const days = Math.floor((nowMs - r.publishedMs) / DAY_MS);
    const day = localDay(r.publishedMs, tz);
    const why = unanswered
      ? `${stars(r.rating)} review on ${r.platform}, written ${day}, has had no reply for ${plural(days, "day")}.`
      : `${stars(r.rating)} review on ${r.platform}, written ${day}${r.visible ? "" : ", held back from the site"}.`;
    const nextStep = unanswered
      ? low
        ? `Reply on ${r.platform} today: thank them, apologize without arguing, and offer to make it right off the platform. Start from the draft; KaratOS never posts a reply.`
        : `Thank them on ${r.platform}. Start from the draft; KaratOS never posts a reply.`
      : `${r.platform} doesn't tell KaratOS whether the store replied: check it there and reply if no one has${r.customerRefs.length ? ", and reach out to the customer directly" : ""}. Start from the draft; KaratOS never posts a reply.`;
    out.push({
      id: reviewReplyId(r.system, r.reviewId),
      reviewId: r.reviewId,
      platform: r.platform,
      system: r.system,
      rating: r.rating,
      publishedAt: r.publishedAt,
      daysWaiting: days,
      low,
      replyTracked: r.replyTracked,
      awaitingReply: r.replyTracked ? r.awaitingReply : null,
      published: r.visible,
      customerRef: r.customerRefs[0] ?? null,
      why,
      nextStep,
      draft: replyDraft(r.rating),
      eventIds: [r.eventId],
    });
  }
  // Oldest first: the longest wait at the top.
  return out.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Handovers: who just had a good experience

export type HandoverKind = "online_order" | "custom_order" | "repair";

/** One online order delivered, custom order picked up or repair collected. */
export interface Handover {
  kind: HandoverKind;
  /** The order or ticket. */
  recordId: string;
  system: string | null;
  customerRef: string;
  /** When it reached the customer: delivered or picked up, or REVIEW_TRANSIT_DAYS after a shipped order was fulfilled. */
  at: number;
  how: "delivered" | "fulfilled" | "picked_up";
  eventIds: string[];
  signalIds: string[];
}

const DELIVERED_WORDS = new Set(["delivered"]);
const SHIPPED_WORDS = new Set(["fulfilled", "completed", "complete", "shipped"]);
const CANCELLED_WORDS = new Set(["cancelled", "canceled", "voided", "void", "refunded"]);
/** The fields an order names its fulfillment or state in, across the storefronts. */
const STATE_FIELDS = ["fulfillmentStatus", "fulfillment", "status", "state"] as const;

/** Online orders delivered (or shipped and given time to arrive), custom orders picked up and repairs collected, oldest first. */
export function readHandovers(orders: PaceRead | undefined, signals: readonly Signal[], nowMs: number): Handover[] {
  const out: Handover[] = [];
  const byOrder = new Map<string, StoredEvent[]>();
  for (const e of readable(orders)) {
    const id = str(e.payload.orderId);
    if (!id) continue;
    const key = `${e.source}\u0000${id}`;
    byOrder.set(key, [...(byOrder.get(key) ?? []), e]);
  }
  for (const list of byOrder.values()) {
    const last = list.at(-1)!;
    // A marketplace's buyer is the marketplace's customer, and its reviews are its own; an in-store sale is handed over at the counter.
    if (collectsOwnPayment(last.source) || !list.some((e) => str(e.payload.channel) === "online")) continue;
    const customer = [...list].reverse().map((e) => str(e.payload.customerId)).find((c) => c !== null);
    if (!customer) continue;
    const words = (e: StoredEvent) => STATE_FIELDS.map((f) => wordOf(e.payload[f])).filter((w): w is string => w !== null);
    const lp = last.payload;
    if (str(lp.cancelledAt) !== null || lp.cancelled === true || words(last).some((w) => CANCELLED_WORDS.has(w))) continue;
    const delivered = list.find((e) => words(e).some((w) => DELIVERED_WORDS.has(w)));
    const shipped = list.find((e) => words(e).some((w) => SHIPPED_WORDS.has(w)));
    const at = delivered ? Date.parse(delivered.occurredAt) : shipped ? Date.parse(shipped.occurredAt) + REVIEW_TRANSIT_DAYS * DAY_MS : null;
    if (at === null || at > nowMs) continue;
    const from = delivered ?? shipped!;
    out.push({ kind: "online_order", recordId: str(lp.orderId)!, system: last.source, customerRef: customer, at, how: delivered ? "delivered" : "fulfilled", eventIds: [from.id], signalIds: [] });
  }
  const before = signals.filter((s) => Date.parse(s.observedAt) <= nowMs);
  const customOrders = latestBySubject([...before], ["custom.order"]);
  for (const [key, stage] of latestBySubject([...before], ["custom.stage"])) {
    if (value<{ stage?: unknown }>(stage).stage !== "delivered") continue;
    const order = customOrders.get(key);
    const customer = order ? str(value(order).customerId) : null;
    if (!order || !customer) continue;
    out.push({ kind: "custom_order", recordId: str(value(order).orderId) ?? stage.subject.id, system: null, customerRef: customer, at: Date.parse(stage.observedAt), how: "picked_up", eventIds: [...order.derivedFromEventIds, ...stage.derivedFromEventIds], signalIds: [order.id, stage.id] });
  }
  const tickets = latestBySubject([...before], ["repair.ticket"]);
  for (const [key, status] of latestBySubject([...before], ["repair.status"])) {
    if (value<{ status?: unknown }>(status).status !== "picked_up") continue;
    const ticket = tickets.get(key);
    const customer = ticket ? str(value(ticket).customerId) : null;
    if (!ticket || !customer) continue;
    out.push({ kind: "repair", recordId: str(value(ticket).ticketId) ?? status.subject.id, system: null, customerRef: customer, at: Date.parse(status.observedAt), how: "picked_up", eventIds: [...ticket.derivedFromEventIds, ...status.derivedFromEventIds], signalIds: [ticket.id, status.id] });
  }
  return out.sort((a, b) => a.at - b.at || a.recordId.localeCompare(b.recordId));
}

// ---------------------------------------------------------------------------
// Ask for a review

export const REVIEW_ASK_EXCLUSIONS = ["complaint", "return_or_refund", "low_review", "already_asked", "already_reviewed", "no_consent"] as const;
export type ReviewAskExclusion = (typeof REVIEW_ASK_EXCLUSIONS)[number];

export interface ReviewAsk {
  /** `rask_` and a digest of the customer, the same every time. */
  id: string;
  /** The customer as identity matching knows them, by keyed references only: never a name. */
  customer: { id: string; refs: string[]; marketingConsent: boolean | null };
  /** What they just had: the latest handover's kind. */
  reason: HandoverKind;
  why: string;
  nextStep: string;
  /** The latest handover. */
  handedOverAt: string;
  /** When they fall off the list: REVIEW_ASK_DAYS after the latest handover. */
  askBy: string;
  daysSince: number;
  records: { kind: HandoverKind; id: string; system: string | null; handedOverAt: string; how: Handover["how"] }[];
  eventIds: string[];
  signalIds: string[];
}

export interface ReviewDeskInput {
  organizationId: string;
  timeZone: string;
  /** When the report is worked out, ISO 8601. */
  now: string;
  /** REVIEW_TYPES over REVIEW_HISTORY_DAYS. */
  reviews: PaceRead;
  /** REVIEW_SALE_TYPES over REVIEW_SALE_DAYS. */
  sales?: PaceRead;
  /** REVIEW_ORDER_TYPES over REVIEW_EXCLUDE_DAYS. */
  orders?: PaceRead;
  /** REVIEW_RETURN_TYPES over REVIEW_EXCLUDE_DAYS. */
  returns?: PaceRead;
  /** REVIEW_TICKET_TYPES over REVIEW_TICKET_DAYS. */
  tickets?: PaceRead;
  /** REVIEW_SIGNAL_KINDS. */
  signals?: readonly Signal[];
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  /** Who people marked asked. */
  asked?: readonly ReviewAskMark[];
  settings?: Partial<ReviewDeskSettings>;
}

const CLOSED_TICKETS = new Set(["closed", "solved", "resolved"]);
const FAILED_REFUNDS = new Set(["failed", "canceled", "cancelled", "voided", "declined"]);
/** Where a ticket names its customer, besides the usual fields: Zendesk's requester. */
const TICKET_REF_FIELDS = ["customerId", "customerRef", "profileRef", "contactRefs", "customerRefs", "requester"];

/** Each customer (by identity matching) the instance can see a reason not to ask, by the reason. */
function reasonsNotToAsk(input: ReviewDeskInput, reviews: readonly ReviewRow[], sales: readonly SaleRow[], nowMs: number, customerOf: (ref: string) => string): Map<ReviewAskExclusion, Set<string>> {
  const out = new Map<ReviewAskExclusion, Set<string>>(REVIEW_ASK_EXCLUSIONS.map((r) => [r, new Set<string>()]));
  const mark = (reason: ReviewAskExclusion, ref: string | null) => {
    if (ref !== null) out.get(reason)!.add(customerOf(ref));
  };
  const recent = nowMs - REVIEW_EXCLUDE_DAYS * DAY_MS;

  // Help desk tickets still open, or rated poorly in the last 90 days.
  const tickets = new Map<string, StoredEvent>();
  for (const e of readable(input.tickets)) {
    const id = str(e.payload.ticketId);
    if (id && Date.parse(e.occurredAt) <= nowMs) tickets.set(`${e.source}\u0000${id}`, e);
  }
  for (const e of tickets.values()) {
    const p = e.payload;
    if (p.spam === true || p.trashed === true) continue;
    const status = wordOf(p.status);
    const open = status === null || !CLOSED_TICKETS.has(status);
    const score = p.satisfactionScore;
    const poor = (typeof score === "number" && score <= 2) || wordOf(p.satisfaction) === "bad";
    if (open || (poor && Date.parse(e.occurredAt) >= recent)) for (const ref of customerRefsOf(p, TICKET_REF_FIELDS)) mark("complaint", ref);
  }

  // Returns and refunds in the last 90 days, by the sale or order they were on.
  const saleCustomer = new Map(sales.flatMap((s) => (s.customer !== null ? [[s.saleId, s.customer] as const] : [])));
  const orderCustomer = new Map<string, string>();
  for (const e of readable(input.orders)) {
    const id = str(e.payload.orderId);
    const customer = str(e.payload.customerId);
    if (id && customer) orderCustomer.set(id, customer);
    const financial = wordOf(e.payload.financialStatus);
    if (Date.parse(e.occurredAt) >= recent && financial !== null && financial.includes("refund")) mark("return_or_refund", customer);
  }
  for (const e of readable(input.returns)) {
    const at = Date.parse(e.occurredAt);
    if (at < recent || at > nowMs) continue;
    const p = e.payload;
    if (e.type === "payment.refund_updated" && FAILED_REFUNDS.has(wordOf(p.status) ?? "")) continue;
    const id = str(p.saleId) ?? str(p.orderId);
    mark("return_or_refund", str(p.customerId) ?? (id === null ? null : (saleCustomer.get(id) ?? orderCustomer.get(id) ?? null)));
  }

  // A low review, or any review, in the last year.
  for (const r of reviews) {
    if (r.publishedMs < nowMs - REVIEW_HISTORY_DAYS * DAY_MS) continue;
    for (const ref of r.customerRefs) mark(isLow(r) ? "low_review" : "already_reviewed", ref);
  }

  // Asked already, in the last year.
  for (const a of input.asked ?? []) {
    const at = Date.parse(a.askedAt);
    if (at > nowMs - REVIEW_REASK_DAYS * DAY_MS && at <= nowMs) for (const ref of a.customerRefs) mark("already_asked", ref);
  }
  return out;
}

const HANDOVER_WORDS: Readonly<Record<HandoverKind, string>> = { online_order: "online order", custom_order: "custom order", repair: "repair" };

function asksFrom(input: ReviewDeskInput, handovers: readonly Handover[], notToAsk: Map<ReviewAskExclusion, Set<string>>, settings: ReviewDeskSettings, nowMs: number, customerOf: (ref: string) => string): { asks: ReviewAsk[]; excluded: Record<ReviewAskExclusion, number> } {
  const tz = input.timeZone;
  // Consent, as each customer's latest profile says.
  const consent = new Map<string, { value: boolean; at: string }>();
  for (const s of input.signals ?? []) {
    if (s.kind !== "customer.profile" || Date.parse(s.observedAt) > nowMs) continue;
    const v = value<{ marketingConsent?: unknown }>(s).marketingConsent;
    if (typeof v !== "boolean") continue;
    const c = customerOf(s.subject.id);
    const seen = consent.get(c);
    if (!seen || s.observedAt >= seen.at) consent.set(c, { value: v, at: s.observedAt });
  }
  const since = nowMs - settings.askDays * DAY_MS;
  const byCustomer = new Map<string, Handover[]>();
  for (const h of handovers) {
    if (h.at < since || h.at > nowMs) continue;
    const c = customerOf(h.customerRef);
    byCustomer.set(c, [...(byCustomer.get(c) ?? []), h]);
  }
  const excluded = Object.fromEntries(REVIEW_ASK_EXCLUSIONS.map((r) => [r, 0])) as Record<ReviewAskExclusion, number>;
  const asks: ReviewAsk[] = [];
  for (const [customer, list] of byCustomer) {
    // The first reason that applies is the one counted.
    const reason = REVIEW_ASK_EXCLUSIONS.find((r) => (r === "no_consent" ? consent.get(customer)?.value === false : notToAsk.get(r)!.has(customer)));
    if (reason) {
      excluded[reason]++;
      continue;
    }
    const latest = list.at(-1)!;
    const days = Math.floor((nowMs - latest.at) / DAY_MS);
    const agreed = consent.get(customer)?.value ?? null;
    const what = latest.kind === "online_order" ? `Their online order ${latest.recordId} ${latest.how === "delivered" ? "was delivered" : "shipped and has had time to arrive"}` : latest.kind === "custom_order" ? `They picked up custom order ${latest.recordId}` : `They picked up repair ${latest.recordId}`;
    asks.push({
      id: reviewAskId(customer),
      customer: { id: customer, refs: sortedUnique(list.map((h) => h.customerRef)), marketingConsent: agreed },
      reason: latest.kind,
      why: `${what} on ${localDay(latest.at, tz)}, ${days === 0 ? "today" : `${plural(days, "day")} ago`}, with no complaint, return, refund or low review on record.${list.length > 1 ? ` Also: ${plural(list.length - 1, "more handover")}.` : ""}`,
      nextStep:
        agreed === true
          ? `Ask for a review while it's fresh: a personal note thanking them for their ${HANDOVER_WORDS[latest.kind]}, with the store's Google review link. They agreed to hear from the store. KaratOS sends nothing; mark them asked once you have.`
          : `Ask for a review while it's fresh, in person or in a personal reply to them, thanking them for their ${HANDOVER_WORDS[latest.kind]}, with the store's Google review link. Their consent to marketing messages isn't on record, so not in a marketing message. KaratOS sends nothing; mark them asked once you have.`,
      handedOverAt: iso(latest.at),
      askBy: iso(latest.at + settings.askDays * DAY_MS),
      daysSince: days,
      records: list.map((h) => ({ kind: h.kind, id: h.recordId, system: h.system, handedOverAt: iso(h.at), how: h.how })),
      eventIds: [...new Set(list.flatMap((h) => h.eventIds))],
      signalIds: [...new Set(list.flatMap((h) => h.signalIds))],
    });
  }
  // The one about to fall off first.
  asks.sort((a, b) => a.askBy.localeCompare(b.askBy) || a.id.localeCompare(b.id));
  return { asks, excluded };
}

// ---------------------------------------------------------------------------
// The report

export interface ReviewDesk {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  /** "no_data" when no review has come in over the last year. */
  status: "ok" | "no_data";
  minimumSample: number;
  settings: ReviewDeskSettings;
  overall: { last30: ReviewComparison; last90: ReviewComparison };
  /** Most reviews over the last 90 days first. */
  platforms: ReviewPlatform[];
  /** Reviews over the last year still without a reply, of those whose platform says, and the 1 and 2 star ones among them. */
  unanswered: { total: number; low: number };
  /** Oldest first. */
  replyNeeded: ReplyNeeded[];
  /** The one about to fall off the list first. */
  asks: ReviewAsk[];
  /** Customers handed something in the window but left off the ask list, by the first reason that applied. */
  excluded: Record<ReviewAskExclusion, number>;
  /** What the money list values asks and replies with: planning figures. */
  value: { reviewCents: number; rates: Record<ReviewRateName, ReviewRate> };
  /** True when more events were found than were read, so a figure may be short. */
  truncated: boolean;
  notes: string[];
  text: string;
}

/** Reviews and the handovers worked out together, for the report and the threshold calibration. */
export function buildReviewDesk(input: ReviewDeskInput): ReviewDesk {
  const settings = reviewDeskSettings(input.settings);
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be an ISO 8601 instant");
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const reviews = readReviews(input.reviews, nowMs);
  const sales = readSales(input.sales);
  const overall = { last30: comparison(reviews, sales, 30, today, tz, nowMs), last90: comparison(reviews, sales, 90, today, tz, nowMs) };
  // A platform is shown when it had a review over the last 180 days.
  const since = Date.parse(overall.last90.previous.from);
  const keys = new Map<string, ReviewRow[]>();
  for (const r of reviews) if (r.publishedMs >= since) keys.set(r.platformKey, [...(keys.get(r.platformKey) ?? []), r]);
  const platforms: ReviewPlatform[] = [...keys.entries()]
    .map(([key, list]) => ({
      platform: list.at(-1)!.platform,
      key,
      systems: sortedUnique(list.map((r) => r.system)),
      last30: comparison(list, sales, 30, today, tz, nowMs),
      last90: comparison(list, sales, 90, today, tz, nowMs),
    }))
    .sort((a, b) => b.last90.current.reviews - a.last90.current.reviews || a.platform.localeCompare(b.platform));
  const year = reviews.filter((r) => r.publishedMs >= nowMs - REVIEW_HISTORY_DAYS * DAY_MS && r.visible && r.replyTracked && r.awaitingReply);
  const handovers = readHandovers(input.orders, input.signals ?? [], nowMs);
  const { asks, excluded } = asksFrom(input, handovers, reasonsNotToAsk(input, reviews, sales, nowMs, customerOf), settings, nowMs, customerOf);
  const truncated = [input.reviews, input.sales, input.orders, input.returns, input.tickets].some((r) => r?.truncated === true);
  const desk: Omit<ReviewDesk, "text"> = {
    organizationId: input.organizationId,
    generatedAt: iso(nowMs),
    timeZone: tz,
    status: reviews.some((r) => r.publishedMs >= nowMs - REVIEW_HISTORY_DAYS * DAY_MS) ? "ok" : "no_data",
    minimumSample: REVIEW_MIN_SAMPLE,
    settings,
    overall,
    platforms,
    unanswered: { total: year.length, low: year.filter(isLow).length },
    replyNeeded: replyNeeded(reviews, nowMs, tz),
    asks,
    excluded,
    value: { reviewCents: REVIEW_VALUE_CENTS, rates: { ...REVIEW_RATES } },
    truncated,
    notes: [
      `A review counts in the period it was written, as it stands now. Averages, shares and medians need at least ${REVIEW_MIN_SAMPLE} reviews behind them (reviews per 100 orders, ${REVIEW_MIN_SAMPLE} orders); below that they are null and said to be too few to judge.`,
      "Reply times and unanswered reviews come only from platforms that say whether the store replied (Google Business Profile, Trustpilot, Birdeye, Yext); Judge.me and Yotpo don't say, so their low reviews are listed to check.",
      "A review that reaches KaratOS through two connectors (a Google review read from Google and from Birdeye, say) is counted once for each: the platforms give no shared id.",
      `Customers are on the ask list for ${plural(settings.askDays, "day")} (REVIEW_ASK_DAYS) after an online order is delivered (or ${REVIEW_TRANSIT_DAYS} days after it ships, when the storefront doesn't say), a custom order is picked up or a repair is collected.`,
      "Reviewer names and photos are never kept or shown, nor is a review's text; drafts come from a template and name no one.",
      "KaratOS never posts a reply and never sends an ask: every next step is a suggestion to staff.",
      ...(truncated ? ["More events were found than were read, so some figures may be short."] : []),
    ],
  };
  return { ...desk, text: reviewDeskText(desk) };
}

// ---------------------------------------------------------------------------
// Rules: low reviews left unanswered, and a falling rating

/** Low reviews whose platform says they have had no reply for REVIEW_LOW_REPLY_DAYS or more. */
export function lowUnanswered(desk: Pick<ReviewDesk, "replyNeeded" | "generatedAt">, days: number = REVIEW_LOW_REPLY_DAYS): ReplyNeeded[] {
  const nowMs = Date.parse(desk.generatedAt);
  return desk.replyNeeded.filter((r) => r.low && r.awaitingReply === true && r.published && nowMs - Date.parse(r.publishedAt) >= days * DAY_MS);
}

export interface RatingDrop {
  /** "all" for every platform together, else the platform's key. */
  key: string;
  platform: string;
  current: number;
  previous: number;
  change: number;
  reviews: number;
  previousReviews: number;
  citation: Citation;
}

/** Overall and per platform: the last 30 days' average rating REVIEW_RATING_DROP or more below the 30 days before, both with enough reviews. */
export function ratingDrops(desk: Pick<ReviewDesk, "overall" | "platforms">, drop: number = REVIEW_RATING_DROP): RatingDrop[] {
  const rows = [{ key: "all", platform: "every platform", c: desk.overall.last30 }, ...desk.platforms.map((p) => ({ key: p.key, platform: p.platform, c: p.last30 }))];
  return rows.flatMap(({ key, platform, c }) =>
    c.ratingChange !== null && c.ratingChange <= -drop + 1e-9
      ? [{ key, platform, current: c.current.averageRating!, previous: c.previous.averageRating!, change: c.ratingChange, reviews: c.current.rated, previousReviews: c.previous.rated, citation: c.current.citation }]
      : [],
  );
}

// ---------------------------------------------------------------------------
// Words

const ratingText = (r: number | null) => (r === null ? TOO_FEW : `${r.toFixed(2)} stars`);

export function reviewPeriodText(p: ReviewPeriod): string {
  if (p.reviews === 0) return `no reviews${p.orders ? ` on ${plural(p.orders, "order")}` : ""}`;
  const parts = [
    plural(p.reviews, "review"),
    `average ${ratingText(p.averageRating)}`,
    `${p.low} at 1 or 2 stars${p.lowShare === null ? "" : ` (${pctText(p.lowShare)})`}`,
    p.replyTracked ? `median reply ${p.medianReplyHours === null ? TOO_FEW : `${p.medianReplyHours} hours`}, ${p.unanswered} unanswered` : "replies not tracked",
    `${p.reviewsPer100Orders === null ? TOO_FEW : p.reviewsPer100Orders} per 100 orders`,
  ];
  return `${parts.join(", ")}${p.tooFew ? ` (${TOO_FEW})` : ""}`;
}

function trendText(c: ReviewComparison): string {
  if (c.ratingChange === null) return `rating against the ${c.days} days before: ${TOO_FEW}`;
  const by = Math.abs(c.ratingChange).toFixed(2);
  return c.trend === "steady" ? `rating steady against the ${c.days} days before (${c.previous.averageRating!.toFixed(2)})` : `rating ${c.trend} ${by} against the ${c.days} days before (${c.previous.averageRating!.toFixed(2)})`;
}

export function replyLine(r: ReplyNeeded): string {
  return `${r.why} Next: ${r.nextStep} Draft: "${r.draft}" [${r.eventIds.join(", ")}; ${r.system}] {${r.id}}`;
}

export function askLine(a: ReviewAsk): string {
  const cites = a.eventIds.slice(0, 3);
  return `customer ${a.customer.id}: ${a.why} Ask by ${a.askBy.slice(0, 10)}. Next: ${a.nextStep}${cites.length ? ` [${cites.join(", ")}]` : ""} {${a.id}}`;
}

export function replyNeededText(list: readonly ReplyNeeded[], shown = REVIEW_TEXT_SHOWN): string {
  if (!list.length) return "Reply needed: nothing waiting.";
  const lines = [`Reply needed: ${plural(list.length, "review")}, oldest first.`, ...list.slice(0, shown).map((r, i) => `${i + 1}. ${replyLine(r)}`)];
  if (list.length > shown) lines.push(`and ${plural(list.length - shown, "more review")}.`);
  return lines.join("\n");
}

export function asksText(list: readonly ReviewAsk[], excluded: Record<ReviewAskExclusion, number>, shown = REVIEW_TEXT_SHOWN): string {
  const left = REVIEW_ASK_EXCLUSIONS.filter((r) => excluded[r] > 0).map((r) => `${excluded[r]} ${r.split("_").join(" ")}`);
  const leftText = left.length ? ` Left off: ${left.join(", ")}.` : "";
  if (!list.length) return `Ask for a review: no one to ask right now.${leftText}`;
  const lines = [`Ask for a review: ${plural(list.length, "customer")}, the soonest to fall off first.${leftText}`, ...list.slice(0, shown).map((a, i) => `${i + 1}. ${askLine(a)}`)];
  if (list.length > shown) lines.push(`and ${plural(list.length - shown, "more customer")}.`);
  return lines.join("\n");
}

/** The report's one line for the last 30 days. */
export function reviewDeskLine(d: Pick<ReviewDesk, "overall" | "replyNeeded" | "asks" | "unanswered">): string {
  const c = d.overall.last30;
  return `Reviews, last 30 days: ${reviewPeriodText(c.current)}; ${trendText(c)}. ${plural(d.replyNeeded.length, "review")} to reply to, ${plural(d.asks.length, "customer")} to ask.`;
}

function reviewDeskText(d: Omit<ReviewDesk, "text">): string {
  if (d.status === "no_data") return "Review desk: no reviews have come in over the last year. Connect Google Business Profile, Judge.me, Yotpo, Trustpilot or Birdeye to see them here.";
  const lines: string[] = [];
  for (const c of [d.overall.last30, d.overall.last90]) lines.push(`Reviews, last ${c.days} days (${c.current.label}): ${reviewPeriodText(c.current)}; ${trendText(c)}.`);
  for (const p of d.platforms) lines.push(`${p.platform} (${p.systems.join(", ")}), last 30 days: ${reviewPeriodText(p.last30.current)}; ${trendText(p.last30)}.`);
  lines.push(`Unanswered now: ${plural(d.unanswered.total, "review")}, ${d.unanswered.low} of them at 1 or 2 stars.`);
  lines.push(replyNeededText(d.replyNeeded));
  lines.push(asksText(d.asks, d.excluded));
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The brief, ask and Slack

/** The brief's reviews section: the last 30 days in a line, and the top of each list. */
export interface BriefReviewDesk {
  line: string;
  replyNeeded: ReplyNeeded[];
  replyNeededCount: number;
  asks: ReviewAsk[];
  askCount: number;
  text: string;
}

/** The desk as the brief shows it, or null when no review source has sent anything. */
export function briefReviewDesk(d: ReviewDesk): BriefReviewDesk | null {
  if (d.status === "no_data") return null;
  const line = reviewDeskLine(d);
  const text = [line];
  if (d.replyNeeded.length) text.push(replyNeededText(d.replyNeeded, REVIEW_BRIEF_SHOWN));
  if (d.asks.length) text.push(asksText(d.asks, d.excluded, REVIEW_BRIEF_SHOWN));
  return { line, replyNeeded: d.replyNeeded.slice(0, REVIEW_BRIEF_SHOWN), replyNeededCount: d.replyNeeded.length, asks: d.asks.slice(0, REVIEW_BRIEF_SHOWN), askCount: d.asks.length, text: text.join("\n") };
}

/** Letters and digits kept, every run of anything else one space, padded: so phrases match across punctuation, never by pattern. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/** Words and phrases that are about reviews of the store. "review" alone isn't, as in "review my findings". */
const REVIEW_WORDS = [
  "reviews",
  "ratings",
  "star rating",
  "star ratings",
  "bad review",
  "bad reviews",
  "negative review",
  "negative reviews",
  "low review",
  "low reviews",
  "google review",
  "new review",
  "review request",
  "review requests",
  "review desk",
  "review score",
  "reputation",
  "trustpilot",
  "yotpo",
  "judge me",
  "judgeme",
  "birdeye",
  "1 star",
  "2 star",
  "one star",
  "two star",
];
/** Phrases that ask who to ask for a review. */
const ASK_WORDS = ["ask for a review", "ask for reviews", "ask for review", "request a review", "request reviews", "review request", "review requests", "leave a review", "leave us a review", "leave reviews"];
/** "Who should we ask", which is about reviews only beside the word. */
const WHO_WORDS = ["who should we ask", "who should i ask", "who to ask", "who can we ask", "who can i ask"];

/** True when a review question asks who to ask for one, so the answer leads with the ask list. */
export function asksReviewAsks(text: string): boolean {
  const s = spaced(text);
  return ASK_WORDS.some((w) => s.includes(` ${w} `)) || (WHO_WORDS.some((w) => s.includes(` ${w} `)) && (s.includes(" review ") || s.includes(" reviews ")));
}

/** True when text asks about the store's reviews: "how are our reviews?", "who should we ask for a review?". */
export function asksReviewDesk(text: string): boolean {
  const s = spaced(text);
  return REVIEW_WORDS.some((w) => s.includes(` ${w} `)) || asksReviewAsks(text);
}

/** True when a review question asks what to reply to, so the answer leads with the reply-needed list. */
export function asksReviewReplies(text: string): boolean {
  const s = spaced(text);
  return ["reply", "replies", "respond", "response", "answer", "unanswered", "bad review", "bad reviews", "negative review", "negative reviews", "low review", "low reviews", "1 star", "one star"].some((w) => s.includes(` ${w} `));
}

// ---------------------------------------------------------------------------
// Threshold calibration

/**
 * For REVIEW_ASK_DAYS: for each review in the period that names its customer (Judge.me, Yotpo), the whole days from
 * that customer's latest delivery or pickup up to REVIEW_LINK_DAYS before it. What a store's own customers usually take
 * to leave a review unasked says how long the window to ask them should stay open.
 */
export function reviewAskGaps(input: { reviews: PaceRead; orders?: PaceRead; signals?: readonly Signal[]; customerOf?: (ref: string) => string; from: string; to: string }): number[] {
  const nowMs = Date.parse(input.to);
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const handovers = readHandovers(input.orders, input.signals ?? [], nowMs);
  const byCustomer = new Map<string, number[]>();
  for (const h of handovers) {
    const c = customerOf(h.customerRef);
    byCustomer.set(c, [...(byCustomer.get(c) ?? []), h.at]);
  }
  const from = Date.parse(input.from);
  const gaps: number[] = [];
  for (const r of readReviews(input.reviews, nowMs)) {
    if (r.publishedMs < from || !r.customerRefs.length) continue;
    const times = [...new Set(r.customerRefs.map(customerOf))].flatMap((c) => byCustomer.get(c) ?? []);
    const before = times.filter((t) => t <= r.publishedMs && r.publishedMs - t <= REVIEW_LINK_DAYS * DAY_MS);
    if (!before.length) continue;
    gaps.push(Math.floor((r.publishedMs - Math.max(...before)) / DAY_MS));
  }
  return gaps;
}

/** The value of one ask and one reply on the money list, in cents, for the docs and tests. */
export const reviewMoneyValue = (rate: ReviewRateName) => Math.round(REVIEW_VALUE_CENTS * REVIEW_RATES[rate].rate);

/** A dollar line for the docs: what a review is taken to be worth. */
export const reviewValueText = () => `${dollars(REVIEW_VALUE_CENTS)} per review (a planning figure)`;
