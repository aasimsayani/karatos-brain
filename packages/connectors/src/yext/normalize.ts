import { createHash } from "node:crypto";
import { YEXT_REPORTS } from "./client.js";

/**
 * Turns Yext locations and reviews into Brain A events:
 *
 * - location.updated: one of the store's locations, with its name, address,
 *   time zone and whether it is closed;
 * - review.updated: a review of a location from one of the publishers Yext
 *   watches (Google, Yelp, Facebook and others), with its rating, an
 *   excerpt, whether the store has replied, and where to answer it;
 * - listing.updated: where a location is listed on one publisher (Google,
 *   Bing, Apple Maps, Yelp and the others Yext syncs to), whether that
 *   listing is live, pending or unavailable and why, and its address;
 * - analytics.local_listing_reported: each location's day, in the shape
 *   the Google Business Profile connector gives, with how often its
 *   listings were seen and searched for, and how many people called,
 *   asked for directions, visited the website, messaged or booked.
 *
 * A review changes when it is edited, replied to or taken down, so each
 * event is keyed by a digest of what was kept: a changed review is stored
 * as a new version, an unchanged one is a duplicate.
 *
 * A review is written by a customer, so it keeps no author name or email,
 * and the excerpt and title have email addresses and phone numbers masked.
 * Replies are counted, not copied.
 */

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface YextBrainEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export interface YextContext {
  receivedAt: string;
}

export const YEXT_EVENTS = {
  location: "location.updated",
  review: "review.updated",
  listing: "listing.updated",
  metrics: "analytics.local_listing_reported",
} as const;

/** A listing's status as Yext names it, and the plain state it is reported as. */
export const YEXT_LISTING_STATES: Record<string, "live" | "pending" | "unavailable" | "opted_out"> = {
  LIVE: "live",
  WAITING_ON_YEXT: "pending",
  WAITING_ON_CUSTOMER: "pending",
  WAITING_ON_PUBLISHER: "pending",
  UNAVAILABLE: "unavailable",
  OPTED_OUT: "opted_out",
};

/** Each kind of action in the actions report as the field it fills, named as the Google Business Profile connector names them. */
export const YEXT_ACTION_FIELDS: Record<string, string> = {
  TAP_TO_CALL: "calls",
  DRIVING_DIRECTIONS: "directionRequests",
  WEBSITE: "websiteClicks",
  MESSAGE: "messages",
  BOOK_APPOINTMENT: "bookings",
};
/** Each metric of the totals report as the field it fills. */
export const YEXT_METRIC_FIELDS: Record<(typeof YEXT_REPORTS.totals.metrics)[number], string> = {
  LISTINGS_IMPRESSIONS: "impressions",
  PROFILE_VIEWS: "profileViews",
  SEARCHES: "searches",
  LISTINGS_ACTIONS: "actions",
};
const METRIC_ZEROS = (): Record<string, number> => Object.fromEntries([...Object.values(YEXT_METRIC_FIELDS), ...Object.values(YEXT_ACTION_FIELDS)].map((f) => [f, 0]));

/** How much of a review is kept. */
export const YEXT_EXCERPT_CHARS = 500;

export interface YextPage {
  items: Record<string, unknown>[];
  /** The token for the next page, present only when Yext gives one. */
  pageToken: string | undefined;
}

export class YextShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "YextShapeError";
  }
}

const obj = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const ID = /^[A-Za-z0-9_.-]{1,64}$/;
const id = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === "string" && ID.test(value) ? value : undefined);
const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
const word = (value: unknown) => (typeof value === "string" && /^[A-Za-z_ ]{1,40}$/.test(value) ? value : undefined);
export const yextRef = (kind: string, value: string) => `yext:${kind}:${value}`;

function event(key: string, type: string, occurredAt: string | undefined, receivedAt: string, payload: Record<string, unknown>): YextBrainEvent {
  return { id: `yext_${key.replace(/[^A-Za-z0-9_.:-]/g, "_")}`, type, occurredAt, receivedAt, idempotencyKey: `yext:${key}`, payload };
}

/** Whether a word is an email address: one @ with something before it, and a dot after it with something on each side. */
function isEmail(word: string): boolean {
  const at = word.indexOf("@");
  if (at < 1 || word.indexOf("@", at + 1) !== -1) return false;
  const dot = word.indexOf(".", at + 2);
  return dot !== -1 && dot < word.length - 1;
}
/** Seven or more digits, each apart from the next by at most two spaces, brackets, dots or dashes. */
const PHONE = /\+?\(?\d(?:[\s().-]{0,2}\d){6,}/g;

/** Text a customer wrote, with email addresses and phone numbers masked and cut to `max`. */
export function yextMasked(value: unknown, max = YEXT_EXCERPT_CHARS): string | undefined {
  if (typeof value !== "string") return undefined;
  // Each word is checked for an email address without a pattern, and the phone pattern can't match one stretch
  // two ways, so masking takes time in step with the text's length.
  const masked = value
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (isEmail(w) ? "[email]" : w))
    .join(" ")
    .replace(PHONE, "[phone]");
  return masked ? masked.slice(0, max) : undefined;
}

/** A time Yext gives in epoch milliseconds, or as an ISO string, as an ISO time; undefined when it is neither. */
export function yextTime(value: unknown): string | undefined {
  const ms = typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** A review's page on its publisher's site, without a query string. Undefined for anything but an https address. */
export function yextLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  return `${url.origin}${url.pathname}`.slice(0, 500);
}

/** A rating from 0 to 10, as Yext gives them (most publishers 1 to 5). */
export function yextRating(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 10 ? value : undefined;
}

/** One page of a list. A body without the list throws, so a sync never skips records unseen. */
export function yextPage(body: unknown, list: "entities" | "reviews" | "listings"): YextPage {
  const response = obj(obj(body).response);
  const items = response[list];
  if (!Array.isArray(items)) throw new YextShapeError(`Yext answered without ${list}`);
  // The review list names its token nextPageToken; the location and listing lists, pageToken.
  const next = list === "reviews" ? response.nextPageToken : response.pageToken;
  return { items: items.map(obj), pageToken: typeof next === "string" && next ? next : undefined };
}

/** A location as location.updated, or null without an id. */
export function yextLocationEvent(entity: Record<string, unknown>, ctx: YextContext): YextBrainEvent | null {
  const meta = obj(entity?.meta);
  const locationId = id(meta.id);
  if (!locationId) return null;
  const address = obj(entity.address);
  const payload = defined({
    locationId: yextRef("location", locationId),
    name: text(entity.name, 200),
    line1: text(address.line1, 200),
    city: text(address.city, 100),
    region: text(address.region, 100),
    postalCode: text(address.postalCode, 20),
    countryCode: typeof address.countryCode === "string" && /^[A-Z]{2}$/.test(address.countryCode) ? address.countryCode : undefined,
    timezone: typeof entity.timezone === "string" && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(entity.timezone) ? entity.timezone : undefined,
    closed: typeof entity.closed === "boolean" ? entity.closed : undefined,
  });
  // Dated when Yext last changed it, or when it was read if Yext doesn't say.
  return event(`location:${locationId}:${digest(payload)}`, YEXT_EVENTS.location, yextTime(meta.timestamp) ?? ctx.receivedAt, ctx.receivedAt, payload);
}

/** A review as review.updated, or null without an id. */
export function yextReviewEvent(review: Record<string, unknown>, ctx: YextContext): YextBrainEvent | null {
  const reviewId = id(review?.id);
  if (!reviewId) return null;
  const location = id(review.locationId ?? review.entityId);
  const comments = Array.isArray(review.comments) ? review.comments.map(obj) : [];
  const replies = comments.filter((c) => c.authorRole === "BUSINESS_OWNER").length;
  const status = word(review.status);
  const publishedAt = yextTime(review.publisherDate);
  const updatedAt = yextTime(review.lastYextUpdateTime);
  const payload = defined({
    reviewId: yextRef("review", reviewId),
    locationId: location && yextRef("location", location),
    publisher: id(review.publisherId),
    rating: yextRating(review.rating),
    reviewType: word(review.reviewType),
    recommendation: word(review.recommendation),
    title: yextMasked(review.title, 200),
    excerpt: yextMasked(review.content),
    language: typeof review.reviewLanguage === "string" && /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(review.reviewLanguage) ? review.reviewLanguage : undefined,
    status,
    publishedAt,
    updatedAt,
    link: yextLink(review.url),
    comments: comments.length,
    ownerReplies: replies,
    awaitingReply: replies === 0 && status !== "REMOVED",
  });
  // Dated when it was published, or last updated if the publisher gives no date; with neither, the pipeline dead-letters it.
  return event(`review:${reviewId}:${digest(payload)}`, YEXT_EVENTS.review, publishedAt ?? updatedAt, ctx.receivedAt, payload);
}

/** A publisher listing as listing.updated, or null without an id. Yext gives no time a listing changed, so it is dated when read. */
export function yextListingEvent(listing: Record<string, unknown>, ctx: YextContext): YextBrainEvent | null {
  const listingId = id(listing?.id);
  if (!listingId) return null;
  const location = id(listing.locationId ?? listing.entityId);
  const status = typeof listing.status === "string" && /^[A-Z_]{1,40}$/.test(listing.status) ? listing.status : undefined;
  const details = Array.isArray(listing.statusDetails) ? listing.statusDetails.map(obj).slice(0, 5) : [];
  const reasons = details.map((d) => defined({ type: word(d.type), code: id(d.code), message: yextMasked(d.message, 200), actionable: typeof d.actionable === "boolean" ? d.actionable : undefined }));
  const payload = defined({
    listingId: yextRef("listing", listingId),
    locationId: location && yextRef("location", location),
    publisher: id(listing.publisherId),
    status,
    state: (status && YEXT_LISTING_STATES[status]) ?? "other",
    link: yextLink(listing.listingUrl),
    reasons: reasons.length ? reasons : undefined,
  });
  return event(`listing:${listingId}:${digest(payload)}`, YEXT_EVENTS.listing, ctx.receivedAt, ctx.receivedAt, payload);
}

/** The rows of an analytics report. A body without the data list throws, so a sync never skips days unseen. */
export function yextReportRows(body: unknown): Record<string, unknown>[] {
  const data = obj(obj(body).response).data;
  if (!Array.isArray(data)) throw new YextShapeError("Yext answered the report without data");
  return data.map(obj);
}

const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : undefined);

/**
 * One analytics.local_listing_reported event for each location and day the
 * reports give, from the rows of the totals report and the actions report
 * for the days `from` to `until`. Yext leaves out a location's day with
 * nothing to report, and a metric a row doesn't give is zero. A value that
 * doesn't read is left out of its day and listed under `unread`; rows with
 * no location or day in the window are dead-lettered together as one event.
 */
export function yextMetricsEvents(totals: Record<string, unknown>[], actions: Record<string, unknown>[], ctx: YextContext & YextRangeDays): YextBrainEvent[] {
  const days = new Map<string, { metrics: Record<string, number>; unread: Set<string> }>();
  let dropped = 0;
  const from = Date.parse(`${ctx.from}T00:00:00Z`);
  const until = Date.parse(`${ctx.until}T00:00:00Z`);
  const slot = (row: Record<string, unknown>) => {
    const location = id(row.entity_id ?? row.location_id);
    const day = typeof row.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.day) ? row.day : undefined;
    const ms = day === undefined ? Number.NaN : Date.parse(`${day}T00:00:00Z`);
    if (!location || !(ms >= from && ms <= until)) return (dropped++, undefined);
    const key = `${location}|${day}`;
    if (!days.has(key)) days.set(key, { metrics: METRIC_ZEROS(), unread: new Set() });
    return days.get(key)!;
  };
  const add = (into: { metrics: Record<string, number>; unread: Set<string> }, field: string, value: unknown) => {
    const n = count(value ?? 0);
    if (n === undefined) into.unread.add(field);
    else into.metrics[field] = into.metrics[field]! + n;
  };
  for (const row of totals) {
    const into = slot(row);
    if (into) for (const [metric, field] of Object.entries(YEXT_METRIC_FIELDS)) add(into, field, row[metric]);
  }
  for (const row of actions) {
    const into = slot(row);
    const field = typeof row.action === "string" && Object.hasOwn(YEXT_ACTION_FIELDS, row.action) ? YEXT_ACTION_FIELDS[row.action] : undefined;
    // Kinds of action without a field (ordering food, say) still count in the actions total.
    if (into && field) add(into, field, row.LISTINGS_ACTIONS);
  }
  const events = [...days].map(([key, { metrics, unread }]) => {
    const [location, day] = key.split("|") as [string, string];
    const payload = { system: "Yext", locationId: yextRef("location", location), day, ...metrics, ...(unread.size ? { unread: [...unread].sort() } : {}) };
    return event(`metrics:${location}:${day}:${digest(payload)}`, YEXT_EVENTS.metrics, `${day}T00:00:00.000Z`, ctx.receivedAt, payload);
  });
  // With no date, the pipeline dead-letters this, so rows that didn't read are seen rather than dropped.
  if (dropped) events.push(event(`metrics:unread:${ctx.from}:${ctx.until}:${dropped}`, YEXT_EVENTS.metrics, undefined, ctx.receivedAt, { system: "Yext", from: ctx.from, until: ctx.until, unreadRows: dropped }));
  return events;
}

/** The days, both YYYY-MM-DD and inclusive, a pair of reports covers. */
export interface YextRangeDays {
  from: string;
  until: string;
}

/**
 * A stream the Yext app has no access to, as an undated notice the pipeline
 * dead-letters, so it shows up where unreadable records do and the store
 * can see why. The rest of the sync carries on.
 */
export function yextNotReadEvent(stream: "listings" | "analytics", status: number, ctx: YextContext): YextBrainEvent {
  const access = stream === "listings" ? "Listings" : "Analytics";
  return event(`not_read:${stream}:${status}`, "yext.stream_not_read", undefined, ctx.receivedAt, {
    stream,
    status,
    reason: `Yext answered HTTP ${status} for ${stream}: give the Yext app read access to ${access}. Locations and reviews were still read; ${stream} is tried again each sync`,
  });
}
