import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryLeadStore, InMemoryMoneyListStore, InMemoryReviewAskStore, InMemoryStore, type ReviewAskStore } from "@karatos/core";
import { storeHours } from "@karatos/retail";
import {
  createBrainApp,
  createInstancePipeline,
  createLeadDesk,
  createMoneyList,
  createReviewDesk,
  readThresholdSuggestions,
  REVIEW_LOW_UNANSWERED_RULE,
  REVIEW_LOW_UNANSWERED_SIGNAL,
  REVIEW_RATING_DROP_RULE,
  REVIEW_RATING_DROP_SIGNAL,
  reviewDeskContext,
  reviewLowUnansweredReasoner,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";

/**
 * The review desk on a running instance: reviews from Google Business Profile and Judge.me, Shopify orders and a
 * repair sent as the connectors write them, then the report, the ask list and its marks, the rules, the money list,
 * the brief, ask and Slack, checked against figures worked out by hand. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
/** Tuesday 2026-12-22, 10:00 in New York. */
const NOW = "2026-12-22T15:00:00.000Z";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const plus = (at: string, hours: number) => new Date(Date.parse(at) + hours * HOUR).toISOString();

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { desk?: false; store?: ReviewAskStore; departments?: string[]; askDays?: number } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: options.departments ?? [], reviewDesk: { timeZone: TZ }, now: () => clock.now });
  const leads = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const store = options.store ?? new InMemoryReviewAskStore();
  const reviews = createReviewDesk({ memory, store, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.askDays ? { settings: { askDays: options.askDays } } : {}) });
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.desk === false ? {} : { reviewDesk: () => reviews.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    leads,
    moneyList,
    ...(options.desk === false ? {} : { reviews }),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, memory, store, reviews, pipeline };
}

type T = Awaited<ReturnType<typeof start>>;

const google = (t: T, id: string, d: number, rating: number, replyHours: number | null) =>
  t.send("google_business_profile", "review.updated", { reviewId: `google_business_profile:review:${id}`, publisher: "Google", rating, publishedAt: ago(d), awaitingReply: replyHours === null, ...(replyHours !== null ? { repliedAt: plus(ago(d), replyHours) } : {}), excerpt: "Lovely service", anonymous: false }, replyHours === null ? ago(d) : plus(ago(d), replyHours));

/**
 * The 30 days before: Google 5, 5, 5, 5 and 4, each answered in two hours (4.8). The last 30 days: Google 4, 4, 3, 5
 * answered in 1, 3, 5 and 8 hours and a 1 star unanswered three days, and a 2 star on Judge.me from customer 2.
 * Customer 1's order and customer 2's were fulfilled five days ago; Rae picked up a repair yesterday.
 */
async function seed(t: T) {
  for (const [i, d] of [35, 40, 45, 50, 55].entries()) await google(t, `p${i}`, d, i === 4 ? 4 : 5, 2);
  await google(t, "c1", 20, 4, 1);
  await google(t, "c2", 15, 4, 3);
  await google(t, "c3", 10, 3, 5);
  await google(t, "c4", 5, 5, 8);
  await google(t, "c5", 3, 1, null);
  await t.send("judgeme", "review.updated", { reviewId: "judgeme:review:j1", publisher: "Judge.me", rating: 2, publishedAt: ago(1), published: true, hidden: false, customerRefs: ["shopify:customer:2"], reviewerRef: "judgeme:reviewer:k1" }, ago(1));
  for (const c of [1, 2]) {
    await t.send("shopify", "order.updated", { orderId: `shopify:order:800${c}`, createdAt: ago(7), customerId: `shopify:customer:${c}`, channel: "online", financialStatus: "PAID", fulfillmentStatus: "UNFULFILLED", totalCents: 40_000 }, ago(7));
    await t.send("shopify", "order.updated", { orderId: `shopify:order:800${c}`, createdAt: ago(7), customerId: `shopify:customer:${c}`, channel: "online", financialStatus: "PAID", fulfillmentStatus: "FULFILLED", totalCents: 40_000 }, ago(5));
  }
  await t.send("inventory_pos", "repair.received", { ticketId: "R-1", customerId: "pos_customer:rae", itemDescription: "Gold chain", work: "Solder clasp", promisedBy: "2026-12-20", estimateCents: 8_000 }, ago(9));
  await t.send("inventory_pos", "repair.status_changed", { ticketId: "R-1", status: "picked_up" }, ago(1));
}

describe("GET /v1/reviews", () => {
  it("gives the last 30 days against the 30 before, the reviews to reply to and the customers to ask, by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/reviews");
    expect(res.status).toBe(200);
    const d = res.body.reviews;
    expect(d).toMatchObject({ organizationId: ORG, generatedAt: NOW, timeZone: TZ, status: "ok", minimumSample: 5, settings: { askDays: 7 }, unanswered: { total: 1, low: 1 } });
    // 4+4+3+5+1+2 = 19 over 6; before 24 over 5.
    expect(d.overall.last30.current).toMatchObject({ reviews: 6, averageRating: 3.17, low: 2, lowShare: 0.333, replyTracked: 5, unanswered: 1, medianReplyHours: null });
    expect(d.overall.last30.previous).toMatchObject({ reviews: 5, averageRating: 4.8, medianReplyHours: 2 });
    expect([d.overall.last30.ratingChange, d.overall.last30.trend]).toEqual([-1.63, "down"]);
    expect(d.platforms.map((p: { platform: string; last30: { current: { averageRating: number | null } } }) => [p.platform, p.last30.current.averageRating])).toEqual([
      ["Google", 3.4],
      ["Judge.me", null],
    ]);
    expect(d.replyNeeded.map((r: { reviewId: string; daysWaiting: number }) => [r.reviewId, r.daysWaiting])).toEqual([
      ["google_business_profile:review:c5", 3],
      ["judgeme:review:j1", 1],
    ]);
    expect(d.asks.map((a: { customer: { id: string }; reason: string }) => [a.customer.id, a.reason])).toEqual([
      ["shopify:customer:1", "online_order"],
      ["pos_customer:rae", "repair"],
    ]);
    expect(d.excluded).toMatchObject({ low_review: 1 });
    // Never a reviewer, their words or a photo.
    expect(JSON.stringify({ ...d, notes: [], text: "" })).not.toMatch(/Lovely service|judgeme:reviewer|photo/);
    expect(d.text).not.toMatch(/Lovely service|judgeme:reviewer/);
  });

  it("is for the instance key only, and says when the desk isn't set up", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/reviews", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/reviews", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/reviews", undefined, "wrong")).status).toBe(401);
    expect((await t.call("POST", "/v1/reviews", {})).status).toBe(405);
    expect((await t.call("DELETE", "/v1/reviews")).status).toBe(405);
    expect((await t.call("GET", "/v1/reviews")).body.reviews).toMatchObject({ status: "no_data", asks: [], replyNeeded: [] });
    const none = await start({ desk: false });
    expect(await none.call("GET", "/v1/reviews")).toEqual({ status: 503, body: { error: "the review desk isn't set up on this instance" } });
    expect(await none.call("POST", "/v1/reviews/asks/rask_0123456789abcdef/done", { actor: "owner" })).toEqual({ status: 503, body: { error: "the review desk isn't set up on this instance" } });
  });

  it("keeps a customer on the list for the instance's REVIEW_ASK_DAYS", async () => {
    const t = await start({ askDays: 1 });
    await seed(t);
    const d = (await t.call("GET", "/v1/reviews")).body.reviews;
    expect(d.settings).toEqual({ askDays: 1 });
    expect(d.asks.map((a: { customer: { id: string } }) => a.customer.id)).toEqual(["pos_customer:rae"]);
  });
});

describe("POST /v1/reviews/asks/:id/done", () => {
  it("marks a customer asked, in the instance's own record, so they drop off the list", async () => {
    const t = await start();
    await seed(t);
    const [ask] = (await t.call("GET", "/v1/reviews")).body.reviews.asks;
    const res = await t.call("POST", `/v1/reviews/asks/${ask.id}/done`, { actor: "owner", note: "Asked at the counter" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ alreadyAsked: false, ask: { id: ask.id }, mark: { organizationId: ORG, askId: ask.id, customerRefs: ["shopify:customer:1"], actor: "owner", note: "Asked at the counter", askedAt: NOW } });
    expect(await t.store.listAsks(ORG)).toEqual([res.body.mark]);
    const after = (await t.call("GET", "/v1/reviews")).body.reviews;
    expect(after.asks.map((a: { id: string }) => a.id)).not.toContain(ask.id);
    expect(after.excluded).toMatchObject({ already_asked: 1, low_review: 1 });
    // Again: the mark is kept as it was.
    t.clock.now = new Date(Date.parse(NOW) + HOUR);
    expect((await t.call("POST", `/v1/reviews/asks/${ask.id}/done`, { actor: "someone else" })).body).toEqual({ mark: res.body.mark, ask: null, alreadyAsked: true });
    expect(await t.store.listAsks(ORG)).toHaveLength(1);
  });

  it("turns down an unknown id, a bad body and the support key", async () => {
    const t = await start();
    await seed(t);
    const [ask] = (await t.call("GET", "/v1/reviews")).body.reviews.asks;
    expect(await t.call("POST", "/v1/reviews/asks/rask_0123456789abcdef/done", { actor: "owner" })).toEqual({ status: 404, body: { error: "no one on the review ask list has that id" } });
    for (const body of [{}, { actor: "" }, { actor: "owner", extra: 1 }, { actor: "owner", note: "x".repeat(501) }, "not json"]) {
      expect((await t.call("POST", `/v1/reviews/asks/${ask.id}/done`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await t.call("POST", `/v1/reviews/asks/${ask.id}/done`, { actor: "owner", note: "x".repeat(3_000) })).status).toBe(413);
    expect((await t.call("POST", `/v1/reviews/asks/${ask.id}/done`, { actor: "owner" }, SUPPORT)).status).toBe(403);
    expect((await t.call("POST", `/v1/reviews/asks/${ask.id}/done`, { actor: "owner" }, null)).status).toBe(401);
    expect((await t.call("GET", `/v1/reviews/asks/${ask.id}/done`)).status).toBe(405);
    expect(await t.store.listAsks(ORG)).toEqual([]);
  });

  it("keeps the mark across a restart", async () => {
    const store = new InMemoryReviewAskStore();
    const first = await start({ store });
    await seed(first);
    const [ask] = (await first.call("GET", "/v1/reviews")).body.reviews.asks;
    await first.call("POST", `/v1/reviews/asks/${ask.id}/done`, { actor: "owner" });
    const second = await start({ store });
    await seed(second);
    const d = (await second.call("GET", "/v1/reviews")).body.reviews;
    expect(d.asks.map((a: { id: string }) => a.id)).not.toContain(ask.id);
    expect(d.excluded.already_asked).toBe(1);
  });
});

describe("the review desk's rules", () => {
  it("signals a low review unanswered two days once and raises it daily, and a falling rating once a day", async () => {
    const t = await start();
    await seed(t);
    const recs = await t.pipeline.reason(ORG);
    const ours = recs.filter((r) => r.rule === REVIEW_LOW_UNANSWERED_RULE || r.rule === REVIEW_RATING_DROP_RULE);
    const reply = (await t.reviews.report()).replyNeeded[0]!;
    const hex = reply.id.slice(4);
    expect(ours.map((r) => r.id).sort()).toEqual([`rec_marketing_review_rating_drop_all_2026-12-22`, `rec_marketing_review_rating_drop_google_2026-12-22`, `rec_marketing_review_unanswered_${hex}_2026-12-22`]);
    const low = ours.find((r) => r.rule === REVIEW_LOW_UNANSWERED_RULE)!;
    expect(low.summary).toContain("A 1-star review on Google, written 2026-12-19, has had no reply for 3 days.");
    expect(low.summary).toContain("KaratOS never posts a reply.");
    expect(low.impact).toMatchObject({ kind: "protects", cents: 2_500 });
    const drop = ours.find((r) => r.id.includes("rating_drop_google"))!;
    expect(drop.summary).toContain("fell 1.40 stars over the last 30 days, to 3.40 from 4.80 (5 reviews against 5)");
    const signals = await t.memory.recentSignals(ORG, 50, [REVIEW_LOW_UNANSWERED_SIGNAL, REVIEW_RATING_DROP_SIGNAL]);
    expect(signals.map((s) => s.id).sort()).toEqual([`sig_review.low_unanswered_review_${hex}`, "sig_review.rating_drop_review_platform_all_2026-12-22", "sig_review.rating_drop_review_platform_google_2026-12-22"]);
    expect(signals.find((s) => s.kind === REVIEW_LOW_UNANSWERED_SIGNAL)).toMatchObject({ subject: { kind: "review", id: "google_business_profile:review:c5" }, observedAt: ago(1), value: { rating: 1, daysWaiting: 3, replyDays: 2 } });
    // The same day again: nothing new recorded.
    await t.pipeline.reason(ORG);
    expect(await t.memory.recentSignals(ORG, 50, [REVIEW_LOW_UNANSWERED_SIGNAL, REVIEW_RATING_DROP_SIGNAL])).toHaveLength(3);
    // A day later: the review is raised again, its signal isn't; the rating drop is signalled for the new day.
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    const next = (await t.pipeline.reason(ORG)).filter((r) => r.rule === REVIEW_LOW_UNANSWERED_RULE).map((r) => r.id);
    expect(next).toEqual([`rec_marketing_review_unanswered_${hex}_2026-12-23`]);
    const kinds = (await t.memory.recentSignals(ORG, 50, [REVIEW_LOW_UNANSWERED_SIGNAL, REVIEW_RATING_DROP_SIGNAL])).map((s) => s.kind);
    expect(kinds.filter((k) => k === REVIEW_LOW_UNANSWERED_SIGNAL)).toHaveLength(1);
    expect(kinds.filter((k) => k === REVIEW_RATING_DROP_SIGNAL)).toHaveLength(4);
    // Answered: nothing more.
    await google(t, "c5", 3, 1, 70);
    expect((await t.pipeline.reason(ORG)).filter((r) => r.rule === REVIEW_LOW_UNANSWERED_RULE)).toEqual([]);
  });

  it("runs with the marketing department only, and raises nothing when there is nothing late", async () => {
    const t = await start({ departments: ["sales"] });
    await seed(t);
    expect((await t.pipeline.reason(ORG)).filter((r) => r.rule === REVIEW_LOW_UNANSWERED_RULE || r.rule === REVIEW_RATING_DROP_RULE)).toEqual([]);
    const quiet = new InMemoryStore();
    expect(await reviewLowUnansweredReasoner({ memory: quiet, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
    expect(reviewLowUnansweredReasoner({ memory: quiet, timeZone: TZ }).name).toBe("reviews.low-rating-unanswered");
  });
});

describe("the review desk across the instance", () => {
  it("puts the customers to ask and the low reviews on the money list", async () => {
    const t = await start();
    await seed(t);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const all = list.items.flatMap((i: { opportunities: unknown[] }) => i.opportunities) as { source: string; valueCents: number; record: { id: string } }[];
    expect(all.filter((o) => o.source.startsWith("review_")).map((o) => [o.source, o.record.id, o.valueCents]).sort()).toEqual([
      ["review_ask", "R-1", 1_250],
      ["review_ask", "shopify:order:8001", 1_250],
      ["review_reply", "google_business_profile:review:c5", 2_500],
      ["review_reply", "judgeme:review:j1", 2_500],
    ]);
    const bare = (await (await start({ desk: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "review_ask")).toMatchObject({ available: false });
  });

  it("has its own section in the brief, answers ask, and gives Slack the desk", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-21")).body.brief;
    expect(brief.reviewDesk).toMatchObject({ replyNeededCount: 2, askCount: 2 });
    expect(brief.text).toContain("\nReviews\nReviews, last 30 days: 6 reviews, average 3.17 stars");
    const how = (await t.call("POST", "/v1/ask", { question: "How are our reviews?" })).body.answer;
    expect(how).toMatchObject({ intent: "review_desk", status: "answered" });
    expect(how.text).toBe((await t.call("GET", "/v1/reviews")).body.reviews.text);
    const who = (await t.call("POST", "/v1/ask", { question: "Who should we ask for a review?" })).body.answer;
    expect(who.text.split("\n")[0]).toBe("Ask for a review: 2 customers, the soonest to fall off first. Left off: 1 low review.");
    const context = reviewDeskContext(t.reviews);
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    const said = (await context("<@U0BOT> which reviews need a reply?"))!;
    expect(said.split("\n")[0]).toBe(`The review desk as of ${NOW} (no reviewer names; KaratOS posts no reply and sends no ask, every next step is a suggestion):`);
    expect(said.split("\n")[1]).toBe("Reply needed: 2 reviews, oldest first.");
    expect((await context("who should we ask for a review?"))!.split("\n")[1]).toMatch(/^Ask for a review: 2 customers/);
    expect((await context("how are our reviews?"))!.split("\n")[1]).toMatch(/^Reviews, last 30 days \(2026-11-23 to 2026-12-22\): 6 reviews/);
  });

  it("leaves the brief section out when no review source has sent anything", async () => {
    const t = await start();
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-21")).body.brief;
    expect(brief.reviewDesk).toBeUndefined();
    expect(brief.text).not.toContain("\nReviews\n");
    expect((await t.call("POST", "/v1/ask", { question: "How are our reviews?" })).body.answer).toMatchObject({ intent: "review_desk", status: "no_data" });
  });

  it("suggests REVIEW_ASK_DAYS from the days customers took to review after a handover", async () => {
    const t = await start();
    // Twenty customers whose orders were delivered, each reviewing 1 to 10 days later on Judge.me.
    for (let i = 0; i < 20; i++) {
      const delivered = ago(70 - i * 2);
      await t.send("shopify", "order.updated", { orderId: `shopify:order:9${String(i).padStart(3, "0")}`, customerId: `shopify:customer:t${i}`, channel: "online", fulfillmentStatus: "DELIVERED", financialStatus: "PAID", totalCents: 10_000 }, delivered);
      const wrote = new Date(Date.parse(delivered) + ((i % 10) + 1) * DAY + HOUR).toISOString();
      await t.send("judgeme", "review.updated", { reviewId: `judgeme:review:t${i}`, publisher: "Judge.me", rating: 5, publishedAt: wrote, published: true, customerRefs: [`shopify:customer:t${i}`] }, wrote);
    }
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), reviewAskDays: 5 }, NOW, 90);
    const ask = report.suggestions.find((s) => s.setting === "REVIEW_ASK_DAYS")!;
    expect(ask).toMatchObject({ current: 5, sample: 20, suggested: 9, distribution: { median: 5, p90: 9, max: 10 } });
    expect(ask.wouldRaise).toMatchObject({ current: 10, suggested: 18, of: 20 });
    expect(ask.basis).toContain("Judge.me and Yotpo do");
  });

  it("ties a review to a storefront customer through the identity links", async () => {
    const t = await start();
    const ref = `form_customer:${"a1".repeat(16)}`;
    await t.send("shopify", "order.updated", { orderId: "shopify:order:8005", customerId: "shopify:customer:5", channel: "online", financialStatus: "PAID", fulfillmentStatus: "DELIVERED", totalCents: 30_000 }, ago(2));
    await t.send("shopify", "order.updated", { orderId: "shopify:order:8006", customerId: "shopify:customer:6", channel: "online", financialStatus: "PAID", fulfillmentStatus: "DELIVERED", totalCents: 30_000 }, ago(2));
    await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:5", name: "Shopify customer 5", marketingConsent: true, contactRefs: [ref] }, ago(60));
    // Judge.me names the reviewer only by the keyed reference, which the profile above shares.
    await t.send("judgeme", "review.updated", { reviewId: "judgeme:review:k5", publisher: "Judge.me", rating: 5, publishedAt: ago(100), published: true, hidden: false, customerRefs: [ref] }, ago(100));
    const d = (await t.call("GET", "/v1/reviews")).body.reviews;
    expect(d.asks.map((a: { customer: { id: string } }) => a.customer.id)).toEqual(["shopify:customer:6"]);
    expect(d.excluded).toMatchObject({ already_reviewed: 1 });
  });

  it("ties a review in the period to a handover up to 60 days before the period starts", async () => {
    const t = await start();
    // Delivered 100 days ago, before the 90-day period; reviewed 30 days later, inside it.
    await t.send("shopify", "order.updated", { orderId: "shopify:order:9500", customerId: "shopify:customer:t50", channel: "online", fulfillmentStatus: "DELIVERED", financialStatus: "PAID", totalCents: 10_000 }, ago(100));
    await t.send("judgeme", "review.updated", { reviewId: "judgeme:review:t50", publisher: "Judge.me", rating: 5, publishedAt: ago(70), published: true, customerRefs: ["shopify:customer:t50"] }, ago(70));
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ) }, NOW, 90);
    expect(report.suggestions.find((s) => s.setting === "REVIEW_ASK_DAYS")!.sample).toBe(1);
  });

  it("never sends anything, and the desk's code reaches no vendor", () => {
    for (const file of ["../src/review-desk.ts", "../../retail/src/review-desk.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "WriteGate", "writeGate", "http.request", "sendMessage", "postReply", "model"]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
