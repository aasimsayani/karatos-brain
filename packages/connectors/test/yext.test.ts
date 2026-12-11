import { describe, expect, it } from "vitest";
import { runSync, writePolicy, InMemoryWriteAuditLog, WriteGate, type SourceBatch } from "@karatos/core";
import { TEST_ORG, assertSynthetic, assertWritesRefused, checkConnectorSync, testPipeline, yextDocMock, yextLocation, yextReview, type YextMock, type YextMockData } from "@karatos/connector-testkit";
import { yextListing, type YextMockDay } from "@karatos/connector-testkit";
import {
  YEXT_ACTION_FIELDS,
  YEXT_ANALYTICS_REVISIT_DAYS,
  YEXT_API_VERSION,
  YEXT_LISTING_STATES,
  YEXT_METRIC_FIELDS,
  YEXT_REPORTS,
  YEXT_REPORT_MAX_DAYS,
  YEXT_STEPS,
  YEXT_EVENTS,
  YEXT_EXCERPT_CHARS,
  YEXT_FIRST_PASS_DAYS,
  YEXT_HISTORY_DAYS,
  YEXT_OVERLAP_DAYS,
  YEXT_WRITES,
  YextApiError,
  YextConfigError,
  YextShapeError,
  parseYextCursor,
  yextClient,
  yextConnector,
  yextDayMs,
  yextLink,
  yextListingEvent,
  yextListingParams,
  yextLocationEvent,
  yextMetricsEvents,
  yextNotReadEvent,
  yextReportBody,
  yextReportRows,
  yextLocationParams,
  yextMasked,
  yextPage,
  yextRating,
  yextReviewEvent,
  yextReviewParams,
  yextTime,
  type YextBrainEvent,
  type YextClientOptions,
  type YextConnectorOptions,
  type YextCursor,
} from "../src/index.js";

// A key-shaped test value, assembled at runtime so no scanner mistakes the source for a leak.
const KEY = "k".repeat(32);
const TODAY = "2026-11-02";
const NOW = () => new Date(`${TODAY}T15:00:00.000Z`);
const RECEIVED = `${TODAY}T15:00:00.000Z`;
const CTX = { receivedAt: RECEIVED };
const API = "https://api.yextapis.com/v2/accounts";
const DAY_MS = 86_400_000;
const noSleep = async () => {};
const R = { from: "2026-10-01", until: "2026-11-02" };
/** A window of days one report can cover. */
const W = { from: "2026-10-02", until: "2026-11-01" };
const TODAY_MS = Date.parse(`${TODAY}T12:00:00Z`);

/**
 * Analytics for three location-days read (two on 2026-10-30, one yesterday),
 * one today and one before the two years read, neither of which is read.
 */
function days(): YextMockDay[] {
  return [
    { entityId: "store-1", day: "2026-10-30", metrics: { LISTINGS_IMPRESSIONS: 120, PROFILE_VIEWS: 40, SEARCHES: 30, LISTINGS_ACTIONS: 9 }, actions: { TAP_TO_CALL: 3, DRIVING_DIRECTIONS: 4, WEBSITE: 1, ORDER_NOW: 1 } },
    { entityId: "store-2", day: "2026-10-30", metrics: { LISTINGS_IMPRESSIONS: 50 } },
    { entityId: "store-1", day: "2026-11-01", metrics: { PROFILE_VIEWS: 5, LISTINGS_ACTIONS: 2 }, actions: { MESSAGE: 1, BOOK_APPOINTMENT: 1 } },
    { entityId: "store-1", day: TODAY, metrics: { PROFILE_VIEWS: 7 } },
    { entityId: "store-1", day: "2024-10-01", metrics: { PROFILE_VIEWS: 9 } },
  ];
}

/** Three locations, six reviews updated 0, 1, 3, 10, 400 and 800 days ago (the last is past the two years read), four listings and the days above. */
function account(overrides: Partial<YextMockData> = {}): YextMockData {
  yextLocation.reset();
  yextReview.reset();
  yextListing.reset();
  const reviews = [0, 1, 3, 10, 400, 800].map((ago) => yextReview.one({ lastYextUpdateTime: TODAY_MS - ago * DAY_MS }));
  reviews[1]!.comments = [{ id: 1, authorRole: "BUSINESS_OWNER", content: "Thank you!", visibility: "PUBLIC" }];
  return { apiKey: KEY, accountId: "test-account", locations: yextLocation.many(3), reviews, listings: yextListing.many(4), analytics: days(), ...overrides };
}
/** Events a full read of account() stores: 3 locations, 5 reviews, 4 listings and 3 location-days. */
const FULL = 3 + 5 + 4 + 3;
/** Windows of analytics in two years up to yesterday, 2024-11-01 to 2026-11-01. */
const WINDOWS = Math.ceil(731 / YEXT_REPORT_MAX_DAYS);

const base = (fetch?: typeof globalThis.fetch): YextClientOptions => ({ apiKey: KEY, sleep: noSleep, ...(fetch ? { fetch } : {}) });
const connector = (mock: YextMock, overrides: Partial<YextConnectorOptions> = {}) => yextConnector({ ...base(mock.fetch), now: NOW, ...overrides });

async function drain(batches: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const b of batches) out.push(b);
  return out;
}

const fake = (answer: () => Response) => (async () => answer()) as unknown as typeof fetch;
const ranges = (mock: YextMock) => mock.reads.filter((r) => r.path === "/reviews").map((r) => `${r.query.get("minLastYextUpdateDate")}..${r.query.get("maxLastYextUpdateDate")}`);
/** The analytics windows asked for, once each (each window is asked for twice: totals and actions). */
const windows = (mock: YextMock) =>
  mock.reads
    .filter((r) => r.path === "/analytics/reports" && (r.body!.dimensions as string[]).length === 2)
    .map((r) => {
      const f = r.body!.filters as { startDate: string; endDate: string };
      return `${f.startDate}..${f.endDate}`;
    });
const ago = (iso: unknown) => Math.round((TODAY_MS - Date.parse(iso as string)) / DAY_MS);

describe("Yext normalizer", () => {
  it("masks email addresses and phone numbers in what a customer wrote, and cuts it short", () => {
    expect(yextMasked("Ask for Sam: sam.test@example.test or (212) 555-0123, ext +1 212 555 0101.")).toBe("Ask for Sam: [email] or [phone], ext [phone].");
    expect(yextMasked("Size 6.5 ring, 14k, 2 carats, order 12345")).toBe("Size 6.5 ring, 14k, 2 carats, order 12345");
    expect(yextMasked(` a\n\n b ${"x".repeat(600)}`)).toHaveLength(YEXT_EXCERPT_CHARS);
    expect(yextMasked("hi there", 4)).toBe("hi t");
    expect(yextMasked("lovely\n\n   ring")).toBe("lovely ring");
    // A full date has as many digits as a phone number, and masking errs that way.
    expect(yextMasked("ring #12345, 1.5 ct, 2026-11-02")).toBe("ring #12345, 1.5 ct, [phone]");
    expect(["me@shop", "@shop.test", "a@@b.test", "a@b@c.test", "a@.test", "a@b.", "a@b."].map((w) => yextMasked(w))).toEqual(["me@shop", "@shop.test", "a@@b.test", "a@b@c.test", "a@.test", "a@b.", "a@b."]);
    expect(["a@b.c", "a@b.c.", "x.y@shop.example.test,"].map((w) => yextMasked(w))).toEqual(["[email]", "[email]", "[email]"]);
    // Long runs of what the patterns look for take time in step with the text, not its square.
    const started = performance.now();
    for (const filler of ["!".repeat(50_000), "1 ".repeat(50_000), `${"a@".repeat(25_000)}.`, `${"!".repeat(30_000)}@${"!".repeat(30_000)}`, `a@b.${"a.".repeat(30_000)}@`]) expect(yextMasked(filler)!.length).toBeLessThanOrEqual(YEXT_EXCERPT_CHARS);
    expect(performance.now() - started).toBeLessThan(500);
    expect([" ", 5, null].map((v) => yextMasked(v))).toEqual([undefined, undefined, undefined]);
  });

  it("reads times, ratings and links, turning down anything else", () => {
    expect(yextTime(1_767_225_600_000)).toBe("2026-01-01T00:00:00.000Z");
    expect(yextTime("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00.000Z");
    expect([0, -1, 1.5, "2026-01-01", "soon", 9e15, "2026-13-45T00:00:00Z", undefined].map(yextTime)).toEqual(Array(8).fill(undefined));
    expect([0, 4.5, 10].map(yextRating)).toEqual([0, 4.5, 10]);
    expect([-1, 11, Number.NaN, "5", null].map(yextRating)).toEqual(Array(5).fill(undefined));
    expect(yextLink("https://www.yelp.example.test/biz/test?hrid=abc#x")).toBe("https://www.yelp.example.test/biz/test");
    expect(yextLink(`https://x.test/${"p".repeat(600)}`)).toHaveLength(500);
    expect(["http://x.test/a", "javascript:alert(1)", "not a url", `https://x.test/${"p".repeat(2048)}`, 5].map(yextLink)).toEqual(Array(5).fill(undefined));
    expect(yextDayMs("2026-11-02")).toBe(Date.parse("2026-11-02T00:00:00Z"));
    expect(["2026-02-30", "2026-1-01", 5].map(yextDayMs).every(Number.isNaN)).toBe(true);
  });

  it("reads a page of locations or reviews and its token, and throws on a page without the list", () => {
    expect(yextPage({ response: { entities: [{ a: 1 }, "x"], pageToken: "t1" } }, "entities")).toEqual({ items: [{ a: 1 }, {}], pageToken: "t1" });
    expect(yextPage({ response: { reviews: [], nextPageToken: "t2", pageToken: "no" } }, "reviews").pageToken).toBe("t2");
    expect(yextPage({ response: { entities: [], nextPageToken: "no" } }, "entities").pageToken).toBeUndefined();
    expect(yextPage({ response: { reviews: [], nextPageToken: "" } }, "reviews").pageToken).toBeUndefined();
    for (const bad of [null, {}, { response: {} }, { response: { reviews: {} } }, { response: { entities: [] } }]) expect(() => yextPage(bad, "reviews"), JSON.stringify(bad)).toThrow(YextShapeError);
  });

  it("turns a location into location.updated with its name, address and time zone", () => {
    yextLocation.reset();
    const e = yextLocationEvent(yextLocation.one(), CTX)!;
    expect(e).toMatchObject({ type: YEXT_EVENTS.location, occurredAt: "2026-01-01T00:01:00.000Z", receivedAt: RECEIVED });
    expect(e.payload).toEqual({ locationId: "yext:location:store-1", name: "Test Jewelers 1", line1: "101 Test Street", city: "New York", region: "NY", postalCode: "10001", countryCode: "US", timezone: "America/New_York", closed: false });
    expect(e.idempotencyKey).toMatch(/^yext:location:store-1:[0-9a-f]{16}$/);
    expect(yextLocationEvent({ meta: { id: "a b" } }, CTX)).toBeNull();
    expect(yextLocationEvent({ meta: { id: "s" }, name: ` ${"n".repeat(300)} ` }, CTX)!.payload.name).toBe("n".repeat(200));
    expect(yextLocationEvent(null as never, CTX)).toBeNull();
    const odd = yextLocationEvent({ meta: { id: 7 }, name: " ", address: { countryCode: "usa" }, timezone: "New York; DROP", closed: "no" }, CTX)!;
    expect(odd.payload).toEqual({ locationId: "yext:location:7" });
    expect(odd.occurredAt).toBe(RECEIVED);
  });

  it("turns a review into review.updated without the reviewer, masking what they wrote", () => {
    yextReview.reset();
    const e = yextReviewEvent(yextReview.one(), CTX)!;
    expect(e).toMatchObject({ type: YEXT_EVENTS.review, occurredAt: "2026-01-01T01:00:00.000Z" });
    expect(e.payload).toEqual({
      reviewId: "yext:review:9001",
      locationId: "yext:location:store-1",
      publisher: "GOOGLEMYBUSINESS",
      rating: 2,
      title: "Test review 1",
      excerpt: "Test review 1: lovely ring. Call me at [phone] or write [email]",
      language: "en",
      status: "LIVE",
      publishedAt: "2026-01-01T01:00:00.000Z",
      updatedAt: "2026-01-01T01:00:00.000Z",
      link: "https://reviews.example.test/review/9001",
      comments: 0,
      ownerReplies: 0,
      awaitingReply: true,
    });
    const text = JSON.stringify(e);
    for (const leak of ["Test Customer", "customer1@", "555", "ref=yext"]) expect(text, leak).not.toContain(leak);
    expect(e.idempotencyKey).toMatch(/^yext:review:9001:[0-9a-f]{16}$/);
  });

  it("counts the store's replies, keys a review by what was kept, and leaves out what it can't trust", () => {
    yextReview.reset();
    const review = yextReview.one();
    const a = yextReviewEvent(review, CTX)!;
    expect(yextReviewEvent({ ...review }, { receivedAt: "2026-11-03T00:00:00.000Z" })!.idempotencyKey).toBe(a.idempotencyKey);
    const replied = yextReviewEvent({ ...review, comments: [{ authorRole: "BUSINESS_OWNER", content: "Thanks" }, { authorRole: "CONSUMER" }, "x"] }, CTX)!;
    expect(replied.payload).toMatchObject({ comments: 3, ownerReplies: 1, awaitingReply: false });
    expect(replied.idempotencyKey).not.toBe(a.idempotencyKey);
    expect(JSON.stringify(replied)).not.toContain("Thanks");
    expect(yextReviewEvent({ ...review, status: "REMOVED" }, CTX)!.payload.awaitingReply).toBe(false);
    // Another customer's comment isn't the store's reply.
    expect(yextReviewEvent({ ...review, comments: [{ authorRole: "CONSUMER" }] }, CTX)!.payload).toMatchObject({ comments: 1, ownerReplies: 0, awaitingReply: true });
    expect(yextReviewEvent({ ...review, title: `Email sam@example.test ${"t".repeat(300)}` }, CTX)!.payload.title).toBe(`Email [email] ${"t".repeat(300)}`.slice(0, 200));
    expect(yextReviewEvent({ id: 5, entityId: "store-2", reviewType: "Recommendation", recommendation: "Not Recommended" }, CTX)!.payload).toMatchObject({ locationId: "yext:location:store-2", reviewType: "Recommendation", recommendation: "Not Recommended" });
    for (const id of [-1, 1.5, "a b", undefined]) expect(yextReviewEvent({ id }, CTX), String(id)).toBeNull();
    const odd = yextReviewEvent({ id: 6, rating: 50, status: "<b>", reviewLanguage: "English", publisherId: "x/y", publisherDate: "soon", comments: "none" }, CTX)!;
    expect(odd.payload).toEqual({ reviewId: "yext:review:6", comments: 0, ownerReplies: 0, awaitingReply: true });
    expect(odd.occurredAt).toBeUndefined();
    expect(yextReviewEvent({ id: 6, lastYextUpdateTime: 1_767_225_600_000 }, CTX)!.occurredAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("builds fixtures that look synthetic", () => {
    assertSynthetic(account());
  });
});

describe("Yext client", () => {
  it("builds queries only from a checked range, the fixed fields and Yext's own token", () => {
    expect(Object.fromEntries(yextLocationParams(null))).toEqual({ v: YEXT_API_VERSION, entityTypes: "location", fields: "meta,name,address,closed,timezone", limit: "50" });
    expect(yextLocationParams("abc=").get("pageToken")).toBe("abc=");
    expect(Object.fromEntries(yextReviewParams(R, null))).toEqual({ v: YEXT_API_VERSION, limit: "100", minLastYextUpdateDate: "2026-10-01", maxLastYextUpdateDate: "2026-11-02" });
    expect(yextReviewParams({ from: TODAY, until: TODAY }, "t.1").get("pageToken")).toBe("t.1");
    for (const bad of [{ ...R, status: "LIVE" }, { ...R, from: "2026-10-1" }, { ...R, until: "2026-02-30" }, { from: "2026-11-02", until: "2026-11-01" }]) expect(() => yextReviewParams(bad as never, null), JSON.stringify(bad)).toThrow(YextConfigError);
    for (const bad of ["", "a&b=c", "x".repeat(2049), 5]) {
      expect(() => yextLocationParams(bad as never), String(bad)).toThrow(YextConfigError);
      expect(() => yextReviewParams(R, bad as never), String(bad)).toThrow(YextConfigError);
    }
    expect(YEXT_API_VERSION).toMatch(/^\d{8}$/);
  });

  it("won't build without a key, or with a bad account or environment", () => {
    for (const apiKey of ["", "short", "has a space in it", "x".repeat(257)]) expect(() => yextClient({ ...base(), apiKey }), apiKey).toThrow("set YEXT_API_KEY");
    expect(() => yextClient({ ...base(), accountId: "../me" })).toThrow("YEXT_ACCOUNT_ID must be the account id Yext shows, or left unset");
    expect(() => yextClient({ ...base(), environment: "constructor" })).toThrow("YEXT_ENVIRONMENT must be production or sandbox");
    expect(() => yextClient({ ...base(), apiKey: ` ${KEY} `, accountId: " ", environment: " " })).not.toThrow();
  });

  it("sends only GETs to its two paths, with the key in a header and never in the URL", async () => {
    const mock = yextDocMock(account());
    const client = yextClient(base(mock.fetch));
    await client.locations(null);
    await client.reviews(R, null);
    expect(mock.fetch.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([`GET ${API}/me/entities`, `GET ${API}/me/reviews`]);
    expect(mock.fetch.calls.every((c) => !c.url.includes(KEY) && !c.url.includes("api_key"))).toBe(true);
    await yextClient({ ...base(mock.fetch), accountId: "test-account" }).locations(null);
    expect(mock.fetch.calls.at(-1)!.url.split("?")[0]).toBe(`${API}/test-account/entities`);
    let sentTo = "";
    await yextClient({ ...base(fake(() => new Response(JSON.stringify({ response: { entities: [] } }), { status: 200 }))), environment: "sandbox", fetch: (async (url: string) => ((sentTo = url), new Response("{}"))) as never }).locations(null);
    expect(sentTo.split("?")[0]).toBe("https://sbx-api.yextapis.com/v2/accounts/me/entities");
  });

  it("explains a wrong key, an app without access and another account", async () => {
    const reason = (data: Partial<YextMockData>, options: Partial<YextClientOptions> = {}) => yextClient({ ...base(yextDocMock(account(data)).fetch), ...options }).reviews(R, null).catch((e: unknown) => e as YextApiError);
    expect(await reason({ apiKey: "j".repeat(32) })).toMatchObject({ status: 401, code: 2002, message: "Yext answered HTTP 401: Invalid API key.; check YEXT_API_KEY" });
    expect(await reason({ reads: ["entities"] })).toMatchObject({ status: 403, code: 2005, message: "Yext answered HTTP 403: The app does not have permission for this endpoint.; give the Yext app read access to Reviews" });
    const denied = yextClient(base(yextDocMock(account({ reads: ["entities", "reviews"] })).fetch));
    expect(await denied.listings(null).catch((e: unknown) => e)).toMatchObject({ status: 403, message: expect.stringMatching(/; give the Yext app read access to Listings$/) });
    expect(await denied.report("totals", W).catch((e: unknown) => e)).toMatchObject({ status: 403, message: expect.stringMatching(/; give the Yext app read access to Analytics$/) });
    expect(await yextClient(base(yextDocMock(account({ reads: ["reviews"] })).fetch)).locations(null).catch((e: unknown) => e)).toMatchObject({ message: expect.stringMatching(/; give the Yext app read access to Entities$/) });
    expect(await reason({}, { accountId: "other" })).toMatchObject({ status: 403, code: 2004 });
    const odd = (status: number, body: unknown) => yextClient(base(fake(() => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })))).locations(null).catch((e: unknown) => e as YextApiError);
    expect(await odd(400, { meta: { errors: [{ code: 7, message: "m".repeat(300) }] } })).toMatchObject({ code: 7, message: `Yext answered HTTP 400: ${"m".repeat(200)}` });
    expect(await odd(404, { meta: { errors: [{ code: 1.5, message: 5 }] } })).toMatchObject({ code: undefined, message: "Yext answered HTTP 404" });
    expect(await odd(400, { meta: { errors: "x" } })).toMatchObject({ message: "Yext answered HTTP 400" });
    expect(await odd(400, { meta: { errors: [null] } })).toMatchObject({ message: "Yext answered HTTP 400" });
    expect(await odd(409, "<html>")).toMatchObject({ message: "Yext answered HTTP 409" });
    for (const body of ["<html>", "[]", "null", "5"]) expect(await odd(200, body)).toMatchObject({ status: 200, message: "Yext did not answer with JSON" });
  });

  it("waits out a 429, 500 or 504 a few times, doubling to a cap, then gives up with a clear error", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const mock = yextDocMock(account({ rateLimited: 2 }));
    expect(((await yextClient({ ...base(mock.fetch), sleep }).locations(null)).response as { entities: unknown[] }).entities).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
    for (const status of [429, 500, 504]) {
      waits.length = 0;
      let n = 0;
      const failing = fake(() => (n++, new Response(JSON.stringify({ meta: { errors: [{ code: 9 }] } }), { status })));
      const error = await yextClient({ ...base(failing), sleep, retries: 8 }).locations(null).catch((e: unknown) => e);
      expect(waits).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 64_000, 64_000]);
      expect(n).toBe(9);
      expect(error).toMatchObject({ status, code: 9, message: status === 429 ? "Yext kept rate-limiting the sync; its quota refills over the hour, and the next sync resumes from the checkpoint" : `Yext kept answering HTTP ${status}, and the next sync resumes from the checkpoint` });
    }
    let n = 0;
    await yextClient(base(fake(() => (n++, new Response("{}", { status: 429 }))))).locations(null).catch(() => {});
    expect(n).toBe(4);
    n = 0;
    await yextClient(base(fake(() => (n++, new Response("{}", { status: 502 }))))).locations(null).catch(() => {});
    expect(n).toBe(1);
  });

  it("checks a query before any request is sent", async () => {
    const mock = yextDocMock(account());
    await expect(yextClient(base(mock.fetch)).reviews({ from: "2026-11-02", until: "2026-11-01" }, null)).rejects.toThrow(YextConfigError);
    await expect(yextClient(base(mock.fetch)).locations("a b")).rejects.toThrow(YextConfigError);
    expect(mock.fetch.calls).toEqual([]);
  });
});

describe("Yext connector", () => {
  it("passes every runSync scenario: full import, replay, resume and retry", async () => {
    const result = await checkConnectorSync({ makeConnector: () => connector(yextDocMock(account())), expected: { ingested: FULL } });
    expect(result.full.batches).toBe(3 + WINDOWS);
    expect(parseYextCursor(result.full.cursor)).toEqual({ pass: "historical", step: "done", pageToken: null, from: "2024-11-01", until: TODAY, analyticsFrom: "2024-11-01", analyticsUntil: "2026-11-01", through: "2026-11-01" });
  });

  it("reads every location, then two years of reviews, newest first", async () => {
    const mock = yextDocMock(account());
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: connector(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.ingested).toBe(FULL);
    expect(ranges(mock)).toEqual(["2024-11-01..2026-11-02"]);
    const reviews = memory.events.filter((e) => e.type === YEXT_EVENTS.review);
    expect(reviews.map((e) => ago(e.payload.updatedAt))).toEqual([0, 1, 3, 10, 400]);
    expect(reviews.map((e) => e.payload.awaitingReply)).toEqual([true, false, true, true, true]);
    expect(memory.events.filter((e) => e.type === YEXT_EVENTS.location)).toHaveLength(3);
    expect(memory.events.every((e) => e.source === "yext")).toBe(true);
    expect(YEXT_HISTORY_DAYS).toBe(731);
  });

  it("pages through locations and reviews with Yext's tokens", async () => {
    const mock = yextDocMock(account({ pageCap: 2 }));
    const batches = await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const lists = mock.reads.filter((r) => r.path !== "/analytics/reports");
    expect(lists.map((r) => `${r.path}:${r.query.has("pageToken")}`)).toEqual(["/entities:false", "/entities:true", "/reviews:false", "/reviews:true", "/reviews:true", "/listings/listings:false", "/listings/listings:true"]);
    expect(batches.slice(0, 7).map((b) => b.events.length)).toEqual([2, 1, 2, 2, 1, 2, 2]);
    expect(batches).toHaveLength(7 + WINDOWS);
    expect(parseYextCursor(batches[0]!.cursor)).toMatchObject({ step: "locations", pageToken: expect.any(String) });
    expect(parseYextCursor(batches[1]!.cursor)).toMatchObject({ step: "reviews", pageToken: null });
    expect(parseYextCursor(batches[4]!.cursor)).toMatchObject({ step: "listings", pageToken: null });
    expect(parseYextCursor(batches[5]!.cursor)).toMatchObject({ step: "listings", pageToken: expect.any(String) });
    expect(parseYextCursor(batches[6]!.cursor)).toMatchObject({ step: "analytics", pageToken: null });
    expect(parseYextCursor(batches.at(-1)!.cursor)).toMatchObject({ step: "done", pageToken: null, through: "2026-11-01" });
  });

  it("follows on from the last pass two days early, storing an answered review as a new version", async () => {
    const data = account();
    const mock = yextDocMock(data);
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: connector(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    await runSync({ connector: connector(mock, { now: () => new Date("2026-10-31T15:00:00.000Z") }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    mock.reads.length = 0;
    // The store answers the newest review, which Yext marks as updated today.
    data.reviews[0] = { ...data.reviews[0]!, comments: [{ authorRole: "BUSINESS_OWNER", content: "Thanks" }] };
    const report = await runSync({ connector: connector(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(ranges(mock)).toEqual(["2026-10-29..2026-11-02"]);
    // Analytics again from a week before the last day the pass before read (2026-10-30), to yesterday.
    expect(windows(mock)).toEqual(["2026-10-23..2026-11-01"]);
    // Locations, the two reviews read again, the listings and the location-days are all unchanged.
    expect([report.ingested, report.duplicates]).toEqual([1, 3 + 2 + 4 + 3]);
    expect(YEXT_OVERLAP_DAYS).toBe(2);
  });

  it("reads the last week on an incremental pass with nothing to follow, and never more than two years", async () => {
    const mock = yextDocMock(account());
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: null }));
    expect(ranges(mock)).toEqual(["2026-10-27..2026-11-02"]);
    expect(YEXT_FIRST_PASS_DAYS).toBe(7);
    mock.reads.length = 0;
    const old: YextCursor = { pass: "incremental", step: "done", pageToken: null, from: "2020-01-01", until: "2020-01-08" };
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify(old) }));
    expect(ranges(mock)).toEqual(["2024-11-01..2026-11-02"]);
    mock.reads.length = 0;
    // An unfinished import's checkpoint doesn't carry into an incremental pass.
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...old, pass: "historical", step: "reviews" }) }));
    expect(ranges(mock).at(-1)).toBe("2026-10-27..2026-11-02");
    mock.reads.length = 0;
    // A pass that ended "after" today (a clock moved back) starts no later than today.
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...old, from: "2026-11-01", until: "2026-12-01" }) }));
    expect(ranges(mock)).toEqual(["2026-11-02..2026-11-02"]);
  });

  it("resumes an unfinished pass from its step and token, and keeps a finished import finished", async () => {
    const mock = yextDocMock(account({ pageCap: 2 }));
    const first = await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: null }));
    const mid = parseYextCursor(first[0]!.cursor)!;
    mock.reads.length = 0;
    const rest = await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify(mid) }));
    expect(mock.reads[0]!.query.get("pageToken")).toBe(mid.pageToken);
    expect(rest.length).toBe(first.length - 1);
    mock.reads.length = 0;
    const done: YextCursor = { pass: "historical", step: "done", pageToken: null, from: "2024-10-01", until: "2026-10-01" };
    expect(await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: JSON.stringify(done) }))).toEqual([]);
    expect(mock.reads).toEqual([]);
    // An interrupted import picks up at its step, with the range it started with.
    await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...done, step: "reviews" }) }));
    expect(mock.reads[0]!.path).toBe("/reviews");
    expect(mock.reads.some((r) => r.path === "/entities")).toBe(false);
    expect(ranges(mock)[0]).toBe("2024-10-01..2026-10-01");
  });

  it("dead-letters what the pipeline can't store and stores the rest", async () => {
    const client = {
      locations: async () => ({ response: { entities: [{ meta: { id: "s1" } }, { meta: {} }] } }),
      reviews: async () => ({ response: { reviews: [{ id: 1, publisherDate: TODAY_MS }, { id: 2 }, { id: "a b" }] } }),
      listings: async () => ({ response: { listings: [{ id: "l1", locationId: "s1", publisherId: "BING", status: "LIVE" }, { status: "LIVE" }] } }),
      report: async () => ({ response: { data: [{ day: "2026-11-01", entity_id: "s1", PROFILE_VIEWS: 3 }, { day: "2026-11-01" }] } }),
    };
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: connector(yextDocMock(account()), { client }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    // The location Yext gives no time for is dated when read; the review with no date at all is dead-lettered, and records without an id are skipped.
    // The report rows without a location are dead-lettered once for each of the two reports of the window.
    expect([report.ingested, report.deadLettered]).toEqual([4, 2]);
    expect((memory.events as unknown as YextBrainEvent[]).map((e) => e.type).sort()).toEqual([YEXT_EVENTS.metrics, YEXT_EVENTS.listing, YEXT_EVENTS.location, YEXT_EVENTS.review].sort());
    expect(memory.deadLetters.map((d) => (d.raw as YextBrainEvent).type)).toEqual([YEXT_EVENTS.review, YEXT_EVENTS.metrics]);
  });

  it("turns down a checkpoint that isn't one of its own", () => {
    expect(parseYextCursor(null)).toBeNull();
    const ok: YextCursor = { pass: "historical", step: "reviews", pageToken: "t1", from: "2024-11-01", until: TODAY };
    expect(parseYextCursor(JSON.stringify(ok))).toEqual(ok);
    expect(parseYextCursor(JSON.stringify({ ...ok, step: "locations" }))!.step).toBe("locations");
    expect(parseYextCursor(JSON.stringify({ ...ok, from: TODAY }))!.from).toBe(TODAY);
    const bad: unknown[] = [null, {}, { ...ok, pass: "full" }, { ...ok, step: "metrics" }, { ...ok, pageToken: 5 }, { ...ok, pageToken: undefined }, { ...ok, step: "done" }, { ...ok, from: "2026-02-30" }, { ...ok, until: "soon" }, { ...ok, from: "2026-11-03" }];
    for (const c of bad) expect(() => parseYextCursor(JSON.stringify(c)), JSON.stringify(c)).toThrow("not in the expected shape");
  });

  it("declares replying to a review and changing hours, needing approval, and a read-only gate turns both down", async () => {
    const c = connector(yextDocMock(account()));
    expect(c.source).toBe("yext");
    expect(c.writes).toBe(YEXT_WRITES);
    expect(YEXT_WRITES.map((w) => [w.name, w.kind, w.approval, w.dailyCap])).toEqual([["reply_to_review", "append", "each", 20], ["update_hours", "update", "each", 5]]);
    const audit = await assertWritesRefused(c);
    expect(audit.map((a) => [a.integration, a.action, a.outcome])).toEqual([["yext", "reply_to_review", "refused"], ["yext", "update_hours", "refused"]]);
  });

  it("lets a write through only where the instance turned it on, by name", async () => {
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy(["yext:reply_to_review"]), audit });
    const ran: string[] = [];
    for (const action of YEXT_WRITES) await gate.run(action, "test", async () => void ran.push(action.name)).catch(() => {});
    expect(ran).toEqual(["reply_to_review"]);
    expect(audit.entries.map((a) => a.outcome)).toEqual(["performed", "refused"]);
  });

  it("never asks Yext for anything but its three lists and its two reports, with the fixed parameters", async () => {
    const mock = yextDocMock(account({ pageCap: 2 }));
    await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: null }));
    expect(new Set(mock.fetch.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`))).toEqual(new Set([`GET ${API}/me/entities`, `GET ${API}/me/reviews`, `GET ${API}/me/listings/listings`, `POST ${API}/me/analytics/reports`]));
    const expected: Record<string, string[]> = {
      "/entities": ["entityTypes", "fields", "limit", "v"],
      "/reviews": ["limit", "maxLastYextUpdateDate", "minLastYextUpdateDate", "v"],
      "/listings/listings": ["limit", "v"],
      "/analytics/reports": ["v"],
    };
    for (const r of mock.reads) expect([...r.query.keys()].filter((k) => k !== "pageToken").sort()).toEqual(expected[r.path]);
    const bodies = new Set(mock.reads.flatMap((r) => (r.body ? [JSON.stringify([r.body.metrics, r.body.dimensions, Object.keys(r.body.filters as object)])] : [])));
    expect(bodies).toEqual(new Set(Object.values(YEXT_REPORTS).map((k) => JSON.stringify([k.metrics, k.dimensions, ["startDate", "endDate"]]))));
  });
});

describe("the Yext mock", () => {
  it("turns down a missing key or version, a bad page size or date, an offset with a token, and a token from another query", async () => {
    const mock = yextDocMock(account({ pageCap: 2 }));
    const token = ((await yextClient(base(mock.fetch)).reviews(R, null)).response as { nextPageToken: string }).nextPageToken;
    const get = (query: string, headers: Record<string, string> = { "api-key": KEY }) => mock.fetch(`${API}/me/reviews?${query}`, { headers }).then((r) => r.status);
    expect(await get("v=20261101")).toBe(200);
    expect(await get(`v=20261101&api_key=${KEY}`, {})).toBe(200);
    expect(await get("v=20261101", {})).toBe(400);
    expect(await get("")).toBe(400);
    expect(await get("v=20261101&limit=101")).toBe(400);
    expect(await get("v=20261101&minLastYextUpdateDate=2026-1-01")).toBe(400);
    expect(await get(`v=20261101&offset=2&pageToken=${token}`)).toBe(400);
    expect(await get(`v=20261101&limit=5&pageToken=${token}`)).toBe(400);
    expect(await get("v=20261101&offset=9901")).toBe(400);
    expect(await mock.fetch(`${API}/me/entities?v=20261101&limit=51`, { headers: { "api-key": KEY } }).then((r) => r.status)).toBe(400);
  });
});

describe("Yext listings and analytics: normalizer", () => {
  it("turns a listing into listing.updated with its publisher, its state and why, and its address without a query", () => {
    yextListing.reset();
    const [live, pending, unavailable] = yextListing.many(3);
    const e = yextListingEvent(live!, CTX)!;
    expect(e).toMatchObject({ type: YEXT_EVENTS.listing, occurredAt: RECEIVED, receivedAt: RECEIVED });
    expect(e.payload).toEqual({ listingId: "yext:listing:listing-1", locationId: "yext:location:store-1", publisher: "GOOGLEMYBUSINESS", status: "LIVE", state: "live", link: "https://listings.example.test/store-1/1" });
    expect(e.idempotencyKey).toMatch(/^yext:listing:listing-1:[0-9a-f]{16}$/);
    expect(yextListingEvent(pending!, CTX)!.payload).toMatchObject({ publisher: "BING", status: "WAITING_ON_PUBLISHER", state: "pending" });
    expect(yextListingEvent(unavailable!, CTX)!.payload).toMatchObject({
      state: "unavailable",
      reasons: [{ type: "UNAVAILABLE_REASON", code: "1001", message: "The publisher does not list this kind of business.", actionable: false }],
    });
    // Login and screenshot addresses are never kept.
    expect(JSON.stringify(yextListingEvent(unavailable!, CTX))).not.toMatch(/login|shot|utm_source/);
    expect(Object.entries(YEXT_LISTING_STATES).map(([status, state]) => yextListingEvent({ id: "x", status }, CTX)!.payload.state === state)).toEqual(Array(6).fill(true));
    expect(yextListingEvent({ id: "x", status: "WAITING_ON_YEXT" }, CTX)!.payload.state).toBe("pending");
    expect(yextListingEvent({ id: "x", status: "WAITING_ON_CUSTOMER" }, CTX)!.payload.state).toBe("pending");
    expect(yextListingEvent({ id: "x", status: "OPTED_OUT" }, CTX)!.payload.state).toBe("opted_out");
  });

  it("keys a listing by what was kept, and leaves out what it can't trust", () => {
    yextListing.reset();
    const listing = yextListing.one();
    const a = yextListingEvent(listing, CTX)!;
    expect(yextListingEvent({ ...listing }, { receivedAt: "2026-11-03T00:00:00.000Z" })!.idempotencyKey).toBe(a.idempotencyKey);
    expect(yextListingEvent({ ...listing, status: "UNAVAILABLE" }, CTX)!.idempotencyKey).not.toBe(a.idempotencyKey);
    for (const id of [-1, "a b", undefined]) expect(yextListingEvent({ id }, CTX), String(id)).toBeNull();
    expect(yextListingEvent(null as never, CTX)).toBeNull();
    const odd = yextListingEvent({ id: 5, entityId: "store-9", publisherId: "x/y", status: "live <b>", listingUrl: "http://plain.example.test/", statusDetails: "none" }, CTX)!;
    expect(odd.payload).toEqual({ listingId: "yext:listing:5", locationId: "yext:location:store-9", state: "other" });
    expect(yextListingEvent({ id: 5, status: "SOMETHING_NEW" }, CTX)!.payload).toEqual({ listingId: "yext:listing:5", status: "SOMETHING_NEW", state: "other" });
    expect(yextListingEvent({ id: 5, status: "constructor" }, CTX)!.payload.state).toBe("other");
    expect(yextListingEvent({ id: 5, status: "TO_STRING" }, CTX)!.payload.state).toBe("other");
    // At most five reasons, each with only what reads, and a message has contact details masked.
    const many = yextListingEvent({ id: 5, statusDetails: [...Array(7)].map((_, i) => ({ code: i, type: "UNAVAILABLE_REASON", message: `Call 212-555-0101 or a@example.test ${"m".repeat(300)}`, actionable: "yes" })) }, CTX)!;
    const reasons = many.payload.reasons as Record<string, unknown>[];
    expect(reasons).toHaveLength(5);
    expect(reasons[0]).toEqual({ type: "UNAVAILABLE_REASON", code: "0", message: `Call [phone] or [email] ${"m".repeat(300)}`.slice(0, 200) });
    expect(yextListingEvent({ id: 5, statusDetails: [] }, CTX)!.payload.reasons).toBeUndefined();
    expect(yextListingEvent({ id: 5, statusDetails: ["x"] }, CTX)!.payload.reasons).toEqual([{}]);
  });

  it("reads a page of listings with its token, and a report's rows, throwing on either without its list", () => {
    expect(yextPage({ response: { listings: [{ id: "a" }], pageToken: "t3", nextPageToken: "no" } }, "listings")).toEqual({ items: [{ id: "a" }], pageToken: "t3" });
    expect(() => yextPage({ response: { reviews: [] } }, "listings")).toThrow(YextShapeError);
    expect(yextReportRows({ response: { data: [{ day: "2026-11-01" }, 5] } })).toEqual([{ day: "2026-11-01" }, {}]);
    for (const bad of [null, {}, { response: {} }, { response: { data: {} } }, { data: [] }]) expect(() => yextReportRows(bad), JSON.stringify(bad)).toThrow("Yext answered the report without data");
  });

  it("turns report rows into one analytics.local_listing_reported a location and day, in the Google Business Profile shape", () => {
    const range = { ...CTX, from: "2026-10-30", until: "2026-11-01" };
    const totals = [
      { day: "2026-10-30", entity_id: "store-1", LISTINGS_IMPRESSIONS: 120, PROFILE_VIEWS: 40, SEARCHES: "30", LISTINGS_ACTIONS: 9 },
      { day: "2026-10-30", location_id: "store-2", LISTINGS_IMPRESSIONS: 50 },
    ];
    const actions = [
      { day: "2026-10-30", entity_id: "store-1", action: "TAP_TO_CALL", LISTINGS_ACTIONS: 3 },
      { day: "2026-10-30", entity_id: "store-1", action: "DRIVING_DIRECTIONS", LISTINGS_ACTIONS: 4 },
      { day: "2026-10-30", entity_id: "store-1", action: "WEBSITE", LISTINGS_ACTIONS: 1 },
      { day: "2026-10-30", entity_id: "store-1", action: "ORDER_NOW", LISTINGS_ACTIONS: 1 },
      { day: "2026-10-31", entity_id: "store-1", action: "MESSAGE", LISTINGS_ACTIONS: 2 },
      { day: "2026-10-31", entity_id: "store-1", action: "MESSAGE", LISTINGS_ACTIONS: 1 },
      { day: "2026-10-31", entity_id: "store-1", action: "BOOK_APPOINTMENT", LISTINGS_ACTIONS: 1 },
    ];
    const events = yextMetricsEvents(totals, actions, range);
    expect(events.map((e) => [e.type, e.occurredAt, e.receivedAt])).toEqual([
      [YEXT_EVENTS.metrics, "2026-10-30T00:00:00.000Z", RECEIVED],
      [YEXT_EVENTS.metrics, "2026-10-30T00:00:00.000Z", RECEIVED],
      [YEXT_EVENTS.metrics, "2026-10-31T00:00:00.000Z", RECEIVED],
    ]);
    const zero = { impressions: 0, profileViews: 0, searches: 0, actions: 0, calls: 0, directionRequests: 0, websiteClicks: 0, messages: 0, bookings: 0 };
    expect(events.map((e) => e.payload)).toEqual([
      { system: "Yext", locationId: "yext:location:store-1", day: "2026-10-30", ...zero, impressions: 120, profileViews: 40, searches: 30, actions: 9, calls: 3, directionRequests: 4, websiteClicks: 1 },
      { system: "Yext", locationId: "yext:location:store-2", day: "2026-10-30", ...zero, impressions: 50 },
      { system: "Yext", locationId: "yext:location:store-1", day: "2026-10-31", ...zero, messages: 3, bookings: 1 },
    ]);
    expect(events[0]!.idempotencyKey).toMatch(/^yext:metrics:store-1:2026-10-30:[0-9a-f]{16}$/);
    // The same numbers read again are a duplicate; a day Yext filled in since is a new version.
    expect(yextMetricsEvents(totals, actions, { ...range, receivedAt: "2026-11-03T00:00:00.000Z" })[0]!.idempotencyKey).toBe(events[0]!.idempotencyKey);
    expect(yextMetricsEvents([{ ...totals[0]!, PROFILE_VIEWS: 41 }], [], range)[0]!.idempotencyKey).not.toBe(events[0]!.idempotencyKey);
    expect(Object.values(YEXT_METRIC_FIELDS).concat(Object.values(YEXT_ACTION_FIELDS)).sort()).toEqual(Object.keys(zero).sort());
    expect(yextMetricsEvents([], [], range)).toEqual([]);
  });

  it("lists a value that doesn't read, and dead-letters rows with no location or a day outside the window", () => {
    const range = { ...CTX, from: "2026-10-30", until: "2026-11-01" };
    const [day, ...rest] = yextMetricsEvents(
      [
        { day: "2026-10-30", entity_id: "store-1", PROFILE_VIEWS: -1, SEARCHES: 1.5, LISTINGS_IMPRESSIONS: "12x", LISTINGS_ACTIONS: null },
        { day: "2026-10-29", entity_id: "store-1", PROFILE_VIEWS: 1 },
        { day: "2026-11-02", entity_id: "store-1", PROFILE_VIEWS: 1 },
        { day: "2026-11-01", entity_id: "a b", PROFILE_VIEWS: 1 },
        { day: "2026-11-1", entity_id: "store-1" },
        { entity_id: "store-1" },
      ],
      [
        { day: "2026-10-30", entity_id: "store-1", action: "TAP_TO_CALL", LISTINGS_ACTIONS: "many" },
        { day: "2026-10-30", entity_id: "store-1", action: "constructor", LISTINGS_ACTIONS: 5 },
        { day: "2026-10-30", entity_id: "store-1", action: 5, LISTINGS_ACTIONS: 5 },
        { day: "2026-11-01", entity_id: "store-1", action: "WEBSITE", LISTINGS_ACTIONS: 2 },
      ],
      range,
    );
    expect(day!.payload).toMatchObject({ day: "2026-10-30", profileViews: 0, searches: 0, impressions: 0, actions: 0, calls: 0, unread: ["calls", "impressions", "profileViews", "searches"] });
    // An action that is no kind it knows, even one named like a built-in, adds no field.
    expect(Object.keys(day!.payload).sort()).toEqual(["actions", "bookings", "calls", "day", "directionRequests", "impressions", "locationId", "messages", "profileViews", "searches", "system", "unread", "websiteClicks"]);
    expect(rest[0]!.payload).toMatchObject({ day: "2026-11-01", websiteClicks: 2 });
    expect(rest[0]!.payload.unread).toBeUndefined();
    expect(rest[1]).toMatchObject({ type: YEXT_EVENTS.metrics, occurredAt: undefined, payload: { system: "Yext", from: "2026-10-30", until: "2026-11-01", unreadRows: 5 } });
    expect(rest).toHaveLength(2);
    // Days on the window's edges are kept.
    expect(yextMetricsEvents([{ day: "2026-10-30", entity_id: "s" }, { day: "2026-11-01", entity_id: "s" }], [], range).map((e) => e.payload.day)).toEqual(["2026-10-30", "2026-11-01"]);
    expect(yextMetricsEvents([{ day: "2026-10-30", entity_id: 7, PROFILE_VIEWS: 2 }], [], range)[0]!.payload).toMatchObject({ locationId: "yext:location:7", profileViews: 2 });
  });

  it("writes a stream Yext turned down as an undated notice saying what to change", () => {
    const e = yextNotReadEvent("analytics", 403, CTX);
    expect(e).toMatchObject({ type: "yext.stream_not_read", occurredAt: undefined, receivedAt: RECEIVED, idempotencyKey: "yext:not_read:analytics:403" });
    expect(e.payload).toEqual({ stream: "analytics", status: 403, reason: "Yext answered HTTP 403 for analytics: give the Yext app read access to Analytics. Locations and reviews were still read; analytics is tried again each sync" });
    expect(yextNotReadEvent("listings", 403, CTX).payload.reason).toContain("read access to Listings");
  });

  it("builds listing and analytics fixtures that look synthetic", () => {
    const data = account();
    assertSynthetic(data.listings);
    assertSynthetic(data.analytics);
  });
});

describe("Yext listings and analytics: client", () => {
  it("builds a listing query and a report body only from fixed values, a checked range and Yext's own token", () => {
    expect(Object.fromEntries(yextListingParams(null))).toEqual({ v: YEXT_API_VERSION, limit: "100" });
    expect(yextListingParams("t.2").get("pageToken")).toBe("t.2");
    for (const bad of ["", "a&b=c", 5]) expect(() => yextListingParams(bad as never), String(bad)).toThrow(YextConfigError);
    expect(yextReportBody("totals", W)).toEqual({ metrics: ["LISTINGS_IMPRESSIONS", "PROFILE_VIEWS", "SEARCHES", "LISTINGS_ACTIONS"], dimensions: ["DAYS", "ENTITY_IDS"], filters: { startDate: "2026-10-02", endDate: "2026-11-01" } });
    expect(yextReportBody("actions", { from: TODAY, until: TODAY })).toEqual({ metrics: ["LISTINGS_ACTIONS"], dimensions: ["DAYS", "ENTITY_IDS", "ACTION"], filters: { startDate: TODAY, endDate: TODAY } });
    // The body is a copy, so changing it can't change what the next report asks for.
    (yextReportBody("totals", W).metrics as string[]).push("X");
    expect(yextReportBody("totals", W).metrics).toHaveLength(4);
    expect(() => yextReportBody("totals", { from: "2026-10-01", until: "2026-11-01" })).toThrow(`a report covers at most ${YEXT_REPORT_MAX_DAYS} days`);
    expect(() => yextReportBody("constructor" as never, W)).toThrow("report must be totals or actions");
    for (const bad of [{ ...W, publisherIds: "X" }, { ...W, from: "2026-10-2" }, { from: "2026-11-02", until: "2026-11-01" }]) expect(() => yextReportBody("totals", bad as never), JSON.stringify(bad)).toThrow(YextConfigError);
    expect(() => yextReportBody("totals", { ...W, publisherIds: "X" } as never)).toThrow("reports don't take publisherIds");
    expect(YEXT_REPORT_MAX_DAYS).toBe(31);
  });

  it("asks for a report with a POST carrying the JSON body and the key in a header, and reads listings with a GET", async () => {
    const mock = yextDocMock(account());
    const client = yextClient(base(mock.fetch));
    const report = await client.report("actions", { from: "2026-10-30", until: "2026-10-30" });
    expect((report.response as { data: unknown[] }).data).toEqual([
      { day: "2026-10-30", entity_id: "store-1", action: "TAP_TO_CALL", LISTINGS_ACTIONS: 3 },
      { day: "2026-10-30", entity_id: "store-1", action: "DRIVING_DIRECTIONS", LISTINGS_ACTIONS: 4 },
      { day: "2026-10-30", entity_id: "store-1", action: "WEBSITE", LISTINGS_ACTIONS: 1 },
      { day: "2026-10-30", entity_id: "store-1", action: "ORDER_NOW", LISTINGS_ACTIONS: 1 },
    ]);
    expect(((await client.listings(null)).response as { listings: unknown[] }).listings).toHaveLength(4);
    expect(mock.fetch.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`)).toEqual([`POST ${API}/me/analytics/reports`, `GET ${API}/me/listings/listings`]);
    expect(mock.fetch.calls.every((c) => !c.url.includes(KEY))).toBe(true);
    const sent: RequestInit[] = [];
    const spy = (async (_url: string, init: RequestInit) => (sent.push(init), new Response(JSON.stringify({ response: { data: [] } })))) as unknown as typeof fetch;
    await yextClient(base(spy)).report("totals", W);
    await yextClient(base(spy)).listings(null);
    expect(sent[0]).toMatchObject({ method: "POST", headers: { accept: "application/json", "content-type": "application/json", "api-key": KEY } });
    expect(JSON.parse(sent[0]!.body as string)).toEqual(yextReportBody("totals", W));
    expect(sent[1]).toEqual({ method: "GET", headers: { accept: "application/json", "api-key": KEY } });
  });

  it("waits out a rate-limited report too, and checks a report before anything is sent", async () => {
    const waits: number[] = [];
    const mock = yextDocMock(account({ rateLimited: 1 }));
    await yextClient({ ...base(mock.fetch), sleep: async (ms) => void waits.push(ms) }).report("totals", W);
    expect(waits).toEqual([1000]);
    const quiet = yextDocMock(account());
    await expect(yextClient(base(quiet.fetch)).report("totals", R)).rejects.toThrow(YextConfigError);
    await expect(yextClient(base(quiet.fetch)).listings("a b")).rejects.toThrow(YextConfigError);
    expect(quiet.fetch.calls).toEqual([]);
  });
});

describe("Yext listings and analytics: connector", () => {
  it("reads every listing, and analytics up to yesterday a month-long window at a time", async () => {
    const mock = yextDocMock(account());
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: connector(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.ingested).toBe(FULL);
    const w = windows(mock);
    expect(w).toHaveLength(WINDOWS);
    expect(w[0]).toBe("2024-11-01..2024-12-01");
    expect(w[1]).toBe("2024-12-02..2025-01-01");
    expect(w.at(-1)).toBe("2026-10-15..2026-11-01");
    // The two reports ask for the same days.
    expect(mock.reads.filter((r) => r.path === "/analytics/reports")).toHaveLength(2 * WINDOWS);
    const listings = memory.events.filter((e) => e.type === YEXT_EVENTS.listing);
    expect(listings.map((e) => [e.payload.publisher, e.payload.state])).toEqual([["APPLE", "unavailable"], ["BING", "pending"], ["GOOGLEMYBUSINESS", "live"], ["YELP", "live"]]);
    const metrics = memory.events.filter((e) => e.type === YEXT_EVENTS.metrics);
    expect(metrics.map((e) => [e.payload.locationId, e.payload.day, e.payload.calls, e.payload.messages])).toEqual([
      ["yext:location:store-1", "2026-10-30", 3, 0],
      ["yext:location:store-2", "2026-10-30", 0, 0],
      ["yext:location:store-1", "2026-11-01", 0, 1],
    ]);
    expect(memory.deadLetters).toEqual([]);
  });

  it("reads the last week of analytics on an incremental pass with nothing to follow, and two years after a pass that read none", async () => {
    const mock = yextDocMock(account());
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: null }));
    expect(windows(mock)).toEqual(["2026-10-26..2026-11-01"]);
    mock.reads.length = 0;
    // A checkpoint from before analytics were read: the first pass after it reads two years.
    const old: YextCursor = { pass: "historical", step: "done", pageToken: null, from: "2024-10-01", until: "2026-10-01" };
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify(old) }));
    expect(windows(mock)).toHaveLength(WINDOWS);
    expect(windows(mock)[0]).toBe("2024-11-01..2024-12-01");
    mock.reads.length = 0;
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...old, through: "2026-10-20" }) }));
    expect(windows(mock)).toEqual(["2026-10-13..2026-11-01"]);
    expect(YEXT_ANALYTICS_REVISIT_DAYS).toBe(7);
    mock.reads.length = 0;
    // A historical import reads two years whatever came before, and never further back.
    await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...old, pass: "incremental", through: "2026-10-20" }) }));
    expect(windows(mock)[0]).toBe("2024-11-01..2024-12-01");
    mock.reads.length = 0;
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...old, through: "2020-01-01" }) }));
    expect(windows(mock)[0]).toBe("2024-11-01..2024-12-01");
    mock.reads.length = 0;
    // A last day "after" yesterday (a clock moved back) reads yesterday alone.
    await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...old, through: "2026-12-01" }) }));
    expect(windows(mock)).toEqual(["2026-11-01..2026-11-01"]);
  });

  it("resumes analytics at the window it stopped at, and an old checkpoint mid-pass reads two years of analytics after it", async () => {
    const mock = yextDocMock(account());
    const batches = await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const mid = parseYextCursor(batches[4]!.cursor)!;
    expect(mid).toMatchObject({ step: "analytics", window: "2025-01-02", analyticsFrom: "2024-11-01", analyticsUntil: "2026-11-01" });
    mock.reads.length = 0;
    const rest = await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: JSON.stringify(mid) }));
    expect(rest).toHaveLength(batches.length - 5);
    expect(windows(mock)[0]).toBe("2025-01-02..2025-02-01");
    expect(mock.reads.every((r) => r.path === "/analytics/reports")).toBe(true);
    mock.reads.length = 0;
    const old: YextCursor = { pass: "incremental", step: "listings", pageToken: null, from: "2026-10-27", until: TODAY };
    const after = await drain(connector(mock).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify(old) }));
    expect(mock.reads[0]!.path).toBe("/listings/listings");
    expect(windows(mock)).toHaveLength(WINDOWS);
    expect(parseYextCursor(after.at(-1)!.cursor)).toMatchObject({ step: "done", from: "2026-10-27", through: "2026-11-01" });
  });

  it("skips listings and analytics the key has no access to with one notice each, still reading locations and reviews", async () => {
    const data = account({ reads: ["entities", "reviews"] });
    const mock = yextDocMock(data);
    const { memory, pipeline } = testPipeline();
    const first = await runSync({ connector: connector(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect([first.ingested, first.deadLettered]).toEqual([3 + 5, 2]);
    const notices = memory.deadLetters.map((d) => d.raw as YextBrainEvent);
    expect(notices.map((n) => [n.type, n.payload.stream, n.payload.status])).toEqual([
      ["yext.stream_not_read", "listings", 403],
      ["yext.stream_not_read", "analytics", 403],
    ]);
    const cursor = parseYextCursor(first.cursor)!;
    expect(cursor).toMatchObject({ step: "done", denied: ["listings", "analytics"] });
    expect(cursor.through).toBeUndefined();
    // Incremental passes keep their own checkpoint, so the first tells again; after that, each pass tries again quietly.
    expect((await runSync({ connector: connector(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG })).deadLettered).toBe(2);
    mock.reads.length = 0;
    const second = await runSync({ connector: connector(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(second.deadLettered).toBe(0);
    expect(second.ingested).toBe(0);
    expect(mock.reads.map((r) => r.path)).toEqual(["/entities", "/reviews"]);
    expect(parseYextCursor(second.cursor)!.denied).toEqual(["listings", "analytics"]);
    // Once the app is given access, both are read, two years of analytics with them, and the notices are cleared.
    data.reads = ["entities", "reviews", "listings", "analytics"];
    mock.reads.length = 0;
    const third = await runSync({ connector: connector(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect([third.ingested, third.deadLettered]).toEqual([4 + 3, 0]);
    expect(windows(mock)).toHaveLength(WINDOWS);
    const healed = parseYextCursor(third.cursor)!;
    expect(healed.denied).toBeUndefined();
    expect(healed.through).toBe("2026-11-01");
    // If access is taken away again, the notice comes back.
    data.reads = ["entities", "reviews", "listings"];
    const fourth = await runSync({ connector: connector(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(fourth.deadLettered).toBe(1);
    expect(parseYextCursor(fourth.cursor)).toMatchObject({ denied: ["analytics"], through: "2026-11-01" });
  });

  it("notes one stream turned down while the other is read, and keeps a stream denied mid-way", async () => {
    const mock = yextDocMock(account({ reads: ["entities", "reviews", "analytics"] }));
    const batches = await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const notice = batches.flatMap((b) => b.events as YextBrainEvent[]).filter((e) => e.type === "yext.stream_not_read");
    expect(notice.map((n) => n.payload.stream)).toEqual(["listings"]);
    const listingsBatch = parseYextCursor(batches[2]!.cursor)!;
    expect(listingsBatch).toMatchObject({ step: "analytics", pageToken: null, denied: ["listings"] });
    expect(parseYextCursor(batches.at(-1)!.cursor)).toMatchObject({ step: "done", denied: ["listings"], through: "2026-11-01" });
    // Analytics turned down after its first window: the pass ends without moving the last day read.
    const flaky = yextDocMock(account({ reads: ["entities", "reviews", "listings", "analytics"] }));
    const cursor: YextCursor = { pass: "incremental", step: "analytics", pageToken: null, from: "2026-10-27", until: TODAY, analyticsFrom: "2026-09-01", analyticsUntil: "2026-11-01", window: "2026-09-01", through: "2026-09-08" };
    let calls = 0;
    const client = { ...yextClient(base(flaky.fetch)), report: async (kind: "totals" | "actions", range: { from: string; until: string }) => {
      if (++calls > 2) throw new YextApiError("no", 403);
      return yextClient(base(flaky.fetch)).report(kind, range);
    } };
    const out = await drain(connector(flaky, { client }).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify(cursor) }));
    expect(out.map((b) => parseYextCursor(b.cursor)!.step)).toEqual(["analytics", "done"]);
    expect(parseYextCursor(out[1]!.cursor)).toMatchObject({ denied: ["analytics"], through: "2026-09-08" });
    expect(parseYextCursor(out[1]!.cursor)!.window).toBeUndefined();
    // Listings turned down on a later page: analytics starts without the listing token, and the pass ends on a checkpoint it can read back.
    const paged = yextDocMock(account({ pageCap: 2 }));
    let pages = 0;
    const real = yextClient(base(paged.fetch));
    const listings = { ...real, listings: async (token: string | null) => {
      if (++pages > 1) throw new YextApiError("no", 403);
      return real.listings(token);
    } };
    const run = await drain(connector(paged, { client: listings }).incrementalSync({ organizationId: TEST_ORG, cursor: null }));
    const steps = run.map((b) => parseYextCursor(b.cursor)!);
    const turned = steps.findIndex((c) => c.denied?.includes("listings"));
    expect(steps[turned - 1]).toMatchObject({ step: "listings", pageToken: expect.any(String) });
    expect(steps[turned]).toMatchObject({ step: "analytics", pageToken: null });
    expect(steps.at(-1)).toMatchObject({ step: "done", pageToken: null, denied: ["listings"] });
  });

  it("lets anything but a 403 on listings or analytics go to runSync, and never skips locations or reviews", async () => {
    const failing = (step: "locations" | "reviews" | "listings" | "report", status: number) => {
      const real = yextClient(base(yextDocMock(account()).fetch));
      return { ...real, [step === "report" ? "report" : step]: async () => { throw new YextApiError("down", status); } };
    };
    for (const [step, status] of [["report", 500], ["listings", 429], ["locations", 403], ["reviews", 403], ["listings", 401]] as const) {
      await expect(drain(connector(yextDocMock(account()), { client: failing(step, status) }).historicalImport({ organizationId: TEST_ORG, cursor: null })), `${step} ${status}`).rejects.toThrow("down");
    }
    await expect(drain(connector(yextDocMock(account()), { client: { ...yextClient(base(yextDocMock(account()).fetch)), report: async () => { throw new YextConfigError("bad"); } } }).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("bad");
    // A report without data stops the sync rather than skipping days unseen.
    await expect(drain(connector(yextDocMock(account()), { client: { ...yextClient(base(yextDocMock(account()).fetch)), report: async () => ({ response: {} }) } }).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow(YextShapeError);
  });

  it("has runSync retry a report window that failed, without doubling a day", async () => {
    const mock = yextDocMock(account());
    const { memory, pipeline } = testPipeline();
    const batches = await drain(connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(batches).toHaveLength(3 + WINDOWS);
    // runSync retries a batch that failed; the store keeps one copy of each day.
    let failed = false;
    const flaky = yextClient(base(mock.fetch));
    const client = { ...flaky, report: async (kind: "totals" | "actions", range: { from: string; until: string }) => {
      if (!failed && range.until === "2026-11-01") {
        failed = true;
        throw new YextApiError("Yext kept answering HTTP 500", 500);
      }
      return flaky.report(kind, range);
    } };
    const report = await runSync({ connector: connector(mock, { client }), mode: "historical", pipeline, memory, organizationId: TEST_ORG, sleep: noSleep });
    expect(failed).toBe(true);
    expect([report.ingested, report.duplicates, report.deadLettered]).toEqual([FULL, 0, 0]);
    expect(memory.events.filter((e) => e.type === YEXT_EVENTS.metrics)).toHaveLength(3);
  });

  it("turns down a checkpoint whose analytics fields aren't its own", () => {
    const ok: YextCursor = { pass: "incremental", step: "analytics", pageToken: null, from: "2026-10-27", until: TODAY, analyticsFrom: "2026-10-01", analyticsUntil: "2026-11-01", window: "2026-10-01", through: "2026-09-30", denied: ["listings"] };
    expect(parseYextCursor(JSON.stringify(ok))).toEqual(ok);
    expect(parseYextCursor(JSON.stringify({ ...ok, window: "2026-11-01" }))!.window).toBe("2026-11-01");
    expect(parseYextCursor(JSON.stringify({ ...ok, analyticsFrom: "2026-11-01", window: undefined }))!.analyticsFrom).toBe("2026-11-01");
    expect(parseYextCursor(JSON.stringify({ ...ok, denied: [] }))!.denied).toEqual([]);
    const bad: unknown[] = [
      { ...ok, analyticsFrom: "2026-13-01" },
      { ...ok, analyticsUntil: "soon" },
      { ...ok, window: "2026-1-01" },
      { ...ok, through: 5 },
      { ...ok, analyticsUntil: undefined, window: undefined },
      { ...ok, analyticsFrom: undefined, window: undefined },
      { ...ok, analyticsFrom: "2026-11-02", window: undefined },
      { ...ok, window: "2026-09-30" },
      { ...ok, window: "2026-11-02" },
      { ...ok, analyticsFrom: undefined, analyticsUntil: undefined },
      { ...ok, denied: ["reviews"] },
      { ...ok, denied: "listings" },
    ];
    for (const c of bad) expect(() => parseYextCursor(JSON.stringify(c)), JSON.stringify(c)).toThrow("not in the expected shape");
    expect(YEXT_STEPS).toEqual(["locations", "reviews", "listings", "analytics", "done"]);
  });

  it("keeps changing hours and replying declared and turned down after listings and analytics were added", async () => {
    const c = connector(yextDocMock(account()));
    expect(c.writes!.map((w) => w.name)).toEqual(["reply_to_review", "update_hours"]);
    // With writes off, the gate turns down changing hours: the action never runs and the audit says it wasn't performed.
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy([]), audit });
    for (const action of c.writes!) {
      let ran = false;
      await expect(gate.run(action, "test", async () => void (ran = true))).rejects.toThrow();
      expect(ran, action.name).toBe(false);
    }
    expect(audit.entries.map((a) => [a.action, a.outcome === "performed"])).toEqual([["reply_to_review", false], ["update_hours", false]]);
    // A gate that turns on replies alone still turns down hours.
    const replies = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy(["yext:reply_to_review"]), audit: new InMemoryWriteAuditLog() });
    await expect(replies.run(c.writes!.find((w) => w.name === "update_hours")!, "test", async () => {})).rejects.toThrow();
  });
});

describe("the Yext mock: listings and reports", () => {
  it("turns down a bad listing page size, a report with unknown or too many metrics or dimensions, bad dates or an async report", async () => {
    const mock = yextDocMock(account());
    const headers = { "api-key": KEY, "content-type": "application/json" };
    const list = (query: string) => mock.fetch(`${API}/me/listings/listings?${query}`, { headers }).then((r) => r.status);
    expect(await list("v=20261101")).toBe(200);
    expect(await list("v=20261101&limit=101")).toBe(400);
    expect(await list("v=20261101&statuses=LIVE")).toBe(200);
    const post = (body: unknown, query = "v=20261101") => mock.fetch(`${API}/me/analytics/reports?${query}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }).then((r) => r.status);
    const good = yextReportBody("totals", W);
    expect(await post(good)).toBe(200);
    expect(await post(good, "v=20261101&async=true")).toBe(400);
    expect(await post("{")).toBe(400);
    expect(await post({ ...good, metrics: ["NOPE"] })).toBe(400);
    expect(await post({ ...good, metrics: Array(11).fill("SEARCHES") })).toBe(400);
    expect(await post({ ...good, dimensions: ["DAYS", "WEEKS", "ENTITY_IDS"] })).toBe(400);
    expect(await post({ ...good, dimensions: ["DAYS", "ENTITY_IDS", "LOCATION_IDS"] })).toBe(400);
    expect(await post({ ...good, dimensions: ["DAYS"] })).toBe(400);
    expect(await post({ ...good, filters: { startDate: "2026-11-01", endDate: "2026-10-01" } })).toBe(400);
    expect(await post({ ...good, filters: {} })).toBe(400);
    expect(await post({ ...yextReportBody("actions", W), metrics: ["SEARCHES"] })).toBe(400);
    expect(await post(good, "")).toBe(400);
  });
});
