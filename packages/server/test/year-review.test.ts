import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryStore, type MemoryStore } from "@karatos/core";
import { instanceCoverage, parseStoreGoals, storeHours, zonedInstant, type InstanceCoverage, type StoreHours } from "@karatos/retail";
import { createBrainApp, createInstancePipeline, createStoreGoals, createYearReview, StaticDocumentationSource, SUPPORT_KEY_REFUSAL, yearReviewContext } from "../src/index.js";

/**
 * The year review on a running instance: two years of sales, reviews and ad spend ingested through the pipeline and
 * read back through GET /v1/review (JSON and Markdown), the brief, ask and the agents' context, against figures worked
 * out by hand. Every reference is made up.
 *
 * Sales: 2025-03-10 online $1,000 (c1), 2025-11-28 store $500 (c2), 2025-12-29 online $200 (guest); 2026-03-10 online
 * $1,500 (c1), 2026-11-27 store $800 (c3), 2026-12-29 store $300 (c2). Today is Wednesday 2026-12-30.
 * 2026 to date: 3 orders, $2,600 (online $1,500, store $1,100); 2025 to 12-30: 3 orders, $1,700: +52.9%.
 * Q4 2026 to date: $1,100 against Q3's first 91 days: $0. December 2026 to date: $300.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const at = (day: string, hh = 12) => new Date(zonedInstant(day, hh, TZ)).toISOString();
const NOW = at("2026-12-30");
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

let n = 0;
async function seed(memory: MemoryStore) {
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => new Date(NOW) });
  const send = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>) => {
    n++;
    return pipeline.ingest({ id: `evt_yr_${n}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:yr:${n}`, payload });
  };
  const sale = (channel: "online" | "store", day: string, cents: number, customer: string | null) => {
    const source = channel === "online" ? "shopify" : "square";
    return send(source, "sale.completed", at(day), { saleId: `${source}:order:yr${n + 1}`, channel, ...(customer ? { customerId: `cust_${customer}` } : {}), lines: [{ sku: "SKU-RING", quantity: 1, unitPriceCents: cents, discountCents: 0 }], totalCents: cents, payments: [{ method: "card", amountCents: cents }] });
  };
  await sale("online", "2025-03-10", 100_000, "c1");
  await sale("store", "2025-11-28", 50_000, "c2");
  await sale("online", "2025-12-29", 20_000, null);
  await sale("online", "2026-03-10", 150_000, "c1");
  await sale("store", "2026-11-27", 80_000, "c3");
  await sale("store", "2026-12-29", 30_000, "c2");
  await send("google_business_profile", "review.updated", at("2026-06-01"), { reviewId: "google_business_profile:review:yr1", publisher: "Google", rating: 5, publishedAt: at("2026-06-01") });
  await send("google_ads", "ads.campaign_reported", "2026-10-15T00:00:00.000Z", { customerId: "google_ads:customer:1234567890", day: "2026-10-15", campaignId: "google_ads:campaign:1", campaignName: "Bridal", impressions: 1000, clicks: 40, costCents: 25_000, conversions: 1, conversionValueCents: 60_000, currency: "USD" });
}

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => async () =>
  instanceCoverage({ now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) });

type Options = { memory?: MemoryStore; off?: true; now?: string; hours?: StoreHours; coverage?: string[]; openToBuyFails?: true };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = () => new Date(options.now ?? NOW);
  const lines: string[] = [];
  const yearReview = createYearReview({
    memory,
    organizationId: ORG,
    timeZone: TZ,
    now: clock,
    storeHours: options.hours ?? storeHours(TZ, "mon-sat 10:00-18:00; sun closed"),
    ...(options.coverage ? { coverage: covered(options.coverage) } : {}),
    ...(options.openToBuyFails
      ? {
          openToBuy: async () => {
            throw new TypeError("no plan");
          },
        }
      : {}),
    log: (line) => lines.push(line),
  });
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: clock });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, supportApiKey: SUPPORT, brief: { timeZone: TZ, now: clock }, ...(options.off ? {} : { yearReview }) });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, key: string | null = KEY, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, type: res.headers.get("content-type"), text, body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Record<string, any> };
  };
  return { call, memory, yearReview, lines };
}

describe("GET /v1/review", () => {
  it("serves this year to date in December, against the same days of the year before, the same after a restart", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const res = await t.call("GET", "/v1/review");
    expect(res.status).toBe(200);
    const r = res.body.review;
    expect(r.period).toMatchObject({ id: "2026", kind: "year", fromDay: "2026-01-01", throughDay: "2026-12-30", complete: false });
    expect(r.previous).toMatchObject({ id: "2025", fromDay: "2025-01-01", throughDay: "2025-12-30" });
    expect(r.sales.current).toMatchObject({ orders: 3, revenueCents: 260_000, online: { orders: 1, revenueCents: 150_000 }, store: { orders: 2, revenueCents: 110_000 } });
    expect(r.sales.previous).toMatchObject({ orders: 3, revenueCents: 170_000 });
    expect(r.sales.change.total.revenuePercent).toBe(52.9);
    // Sales on record start 2025-03-10: the year before counts only from then.
    expect(r.sales.previousSince).toBe("2025-03-10");
    // c1 and c2 bought in 2025: returning and repeat; c3 is new.
    expect(r.customers).toMatchObject({ customers: 3, newCustomers: 1, returningCustomers: 2, repeatCustomers: 2, repeatRate: 0.6667 });
    expect(r.marketing).toMatchObject({ status: "ok", spendCents: 25_000 });
    expect(r.service.reviews).toMatchObject({ gained: 1, averageRating: null });
    expect(r.leads.status).toBe("not_set_up");
    expect(r.karatos.moneyList).toBeNull();
    expect(r.goals.status).toBe("no_goals");
    expect(r.notes.some((x: string) => x.includes("still under way"))).toBe(true);
    // Worked out each time it is read: the same after a restart.
    const again = await start({ memory });
    expect((await again.call("GET", "/v1/review")).body).toEqual(res.body);
  });

  it("reads a year, a quarter and a month", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const year = (await t.call("GET", "/v1/review?period=2025")).body.review;
    expect(year.period).toMatchObject({ id: "2025", complete: true });
    expect(year.sales.current).toMatchObject({ orders: 3, revenueCents: 170_000 });
    expect(year.sales.previous).toBeNull();
    const q = (await t.call("GET", "/v1/review?period=2026-Q4")).body.review;
    expect(q.period).toMatchObject({ id: "2026-Q4", throughDay: "2026-12-30", complete: false });
    expect(q.previous).toMatchObject({ id: "2026-Q3", fromDay: "2026-07-01", throughDay: "2026-09-29" });
    expect(q.sales.current).toMatchObject({ orders: 2, revenueCents: 110_000 });
    expect(q.sales.previous).toMatchObject({ orders: 0, revenueCents: 0 });
    const m = (await t.call("GET", "/v1/review?period=2026-12")).body.review;
    expect(m.period).toMatchObject({ id: "2026-12", label: "December 2026 to date (to 2026-12-30)" });
    expect(m.sales.current).toMatchObject({ orders: 1, revenueCents: 30_000 });
    expect(m.previous.id).toBe("2026-11");
  });

  it("prints the same figures as Markdown", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const res = await t.call("GET", "/v1/review?period=2026&format=md");
    expect(res.status).toBe(200);
    expect(res.type).toBe("text/markdown; charset=utf-8");
    expect(res.text.startsWith("# Review of 2026 to date (to 2026-12-30)\n")).toBe(true);
    for (const figure of ["$2,600.00", "$1,700.00", "+52.9%", "$1,500.00", "$1,100.00", "$250.00"]) expect(res.text, figure).toContain(figure);
    expect((await t.call("GET", "/v1/review?format=json")).body.review.sales.current.revenueCents).toBe(260_000);
  });

  it("says what is wrong with a period or a format it can't read", async () => {
    const t = await start();
    for (const [query, words] of [
      ["period=2026-Q5", "Q1 to Q4"],
      ["period=2026-13", "month"],
      ["period=2027", "hasn't started"],
      ["period=yesterday", "a year (2026), a quarter (2026-Q4) or a month (2026-12)"],
      ["format=pdf", "format"],
    ] as const) {
      const res = await t.call("GET", `/v1/review?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.error, query).toContain(words);
    }
  });

  it("is for the instance key only: the support key is turned down before anything is read, no key is 401, and only GET", async () => {
    const memory = new InMemoryStore();
    let reads = 0;
    const counting = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween" || prop === "recentSignals" || prop === "recommendationsBetween") reads++;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const t = await start({ memory: counting });
    expect(await t.call("GET", "/v1/review", SUPPORT)).toMatchObject({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect(await t.call("GET", "/v1/review?format=md", SUPPORT)).toMatchObject({ status: 403 });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/review", null)).status).toBe(401);
    expect((await t.call("GET", "/v1/review", "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/review")).status, method).toBe(405);
    const off = await start({ off: true });
    expect(await off.call("GET", "/v1/review")).toMatchObject({ status: 503, body: { error: "the year review isn't set up on this instance" } });
  });

  it("shows a section nothing feeds as not connected, never 0", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    // Only the point of sale is connected: no review platform or ad account feeds the review.
    const t = await start({ memory, coverage: ["square"] });
    const r = (await t.call("GET", "/v1/review")).body.review;
    expect(r.service.reviews.status).toBe("not_connected");
    expect(r.service.reviews.gained).toBeNull();
    expect(r.service.reviews.text).toContain("not connected");
    expect(r.marketing.status).toBe("not_connected");
    expect(r.marketing.spendCents).toBeNull();
    // Sales are fed by the point of sale, so they stand, with the website store named as not connected.
    expect(r.sales.status).toBe("ok");
    expect(r.sales.coverage).toContain("not connected");
  });

  it("leaves out what can't be read, and says so in the log", async () => {
    const t = await start({ openToBuyFails: true });
    const r = (await t.call("GET", "/v1/review")).body.review;
    expect(r.focus.considered.find((c: any) => c.rule === "otb_overbought").applied).toBe(false);
    expect(t.lines).toEqual(["year review: open to buy couldn't be read (TypeError), so it is left out"]);
  });
});

describe("the year review in the brief, ask and the agents", () => {
  it("mentions the year on the first open day of January and each quarter on the first open day of its next", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    // Friday 2027-01-01 is open (Monday to Saturday): the brief for 2026-12-31 has it.
    const t = await start({ memory, now: at("2027-01-01", 9) });
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(brief.yearReview).toMatchObject({ period: "2026", label: "2026" });
    expect(brief.yearReview.lines).toHaveLength(3);
    expect(brief.text).toContain("Your 2026 review is ready (GET /v1/review?period=2026).");
    expect(brief.yearReview.lines[0]).toContain("Sales $2,600.00 from 3 orders");
    expect(await t.yearReview.brief("2027-01-01")).toBeNull();
    expect(await t.yearReview.brief("2026-12-30")).toBeNull();
    // Quarters: read on 04-01, 07-01 and 10-01; never another month's first day.
    expect((await t.yearReview.brief("2026-03-31"))!.period).toBe("2026-Q1");
    expect((await t.yearReview.brief("2026-06-30"))!.period).toBe("2026-Q2");
    expect((await t.yearReview.brief("2026-09-30"))!.text.split("\n")[0]).toBe("Your Q3 2026 review is ready (GET /v1/review?period=2026-Q3).");
    expect(await t.yearReview.brief("2026-04-30")).toBeNull();
    expect(await t.yearReview.brief("2026-11-30")).toBeNull();
  });

  it("waits for the first open day when the 1st is closed", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    // Closed Friday to Sunday: January's first open day is Monday the 4th.
    const t = await start({ memory, now: at("2027-01-04", 9), hours: storeHours(TZ, "mon-thu 10:00-18:00; fri-sun closed") });
    expect(await t.yearReview.brief("2026-12-31")).toBeNull();
    expect(await t.yearReview.brief("2027-01-02")).toBeNull();
    expect((await t.yearReview.brief("2027-01-03"))!.period).toBe("2026");
    expect((await t.call("GET", "/v1/brief?date=2027-01-03")).body.brief.yearReview.period).toBe("2026");
  });

  it("answers how was our year, and what KaratOS brought in this year", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const year = (await t.call("POST", "/v1/ask", KEY, { question: "How was our year?" })).body.answer;
    expect(year.intent).toBe("year_review");
    expect(year.yearReview.period.id).toBe("2026");
    expect(year.text).toContain("$2,600.00");
    const brought = (await t.call("POST", "/v1/ask", KEY, { question: "What did KaratOS bring in this year?" })).body.answer;
    expect(brought.intent).toBe("year_review");
    expect(brought.text).toContain("What KaratOS brought in");
    const last = (await t.call("POST", "/v1/ask", KEY, { question: "How was 2025?" })).body.answer;
    expect(last.yearReview.period.id).toBe("2025");
    // The money list's own results stay with money list results.
    expect((await t.call("POST", "/v1/ask", KEY, { question: "What did the money list bring in?" })).body.answer.intent).toBe("money_results");
    const off = await start({ memory, off: true });
    expect((await off.call("POST", "/v1/ask", KEY, { question: "How was our year?" })).body.answer.text).toBe("The year review isn't set up on this instance.");
  });

  it("gives the agents the review in a few lines when asked about the year", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const context = yearReviewContext(t.yearReview);
    const text = await context("how was our year?");
    expect(text).toContain("Review of 2026 to date (to 2026-12-30)");
    expect(text).toContain("Sales $2,600.00 from 3 orders");
    expect(text).not.toContain("cust_");
    expect(await context("what should I post on instagram?")).toBeNull();
  });
});

describe("STORE_GOALS in the review", () => {
  it("looks back on each goal over the whole months of the period", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const clock = () => new Date(NOW);
    const storeGoals = createStoreGoals({ memory, organizationId: ORG, timeZone: TZ, goals: parseStoreGoals("store_sales_per_month=1; web_sales_per_month=1"), now: clock, log: () => undefined });
    const yearReview = createYearReview({ memory, organizationId: ORG, timeZone: TZ, now: clock, goals: (fromDay, toDay) => storeGoals.overPeriod(fromDay, toDay), log: () => undefined });
    const r = await yearReview.report();
    // January to November 2026: a store sale in November only, a website sale in March only.
    expect(r.goals.status).toBe("ok");
    expect((r.goals as { goals: { metric: string; periods: number; met: number; longestStreakEnds: string }[] }).goals.map((g) => [g.metric, g.periods, g.met, g.longestStreakEnds])).toEqual([
      ["store_sales_per_month", 11, 1, "2026-11"],
      ["web_sales_per_month", 11, 1, "2026-03"],
    ]);
    // No goals set: none to look back on.
    const none = createStoreGoals({ memory, organizationId: ORG, timeZone: TZ, goals: [], now: clock });
    expect(await none.overPeriod("2026-01-01", "2026-12-30")).toEqual([]);
  });
});
