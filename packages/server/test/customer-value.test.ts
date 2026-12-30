import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type Lead, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, DURABLE_FIELDS, instanceCoverage, RETAIL_DEPARTMENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import { coverCustomerValue, coveredContext, createBrainApp, createCustomerValue, createMoneyList, createMoneyResults, customerValueContext, instanceLimits, loadInstanceConfig, readThresholdSuggestions, StaticDocumentationSource } from "../src/index.js";
import { CV_NOW, CV_TZ, customerValueAds, customerValueLeads, customerValueSales } from "../../retail/test/customer-value-fixture.js";
import { ORG, stored } from "../../retail/test/product-fixture.js";

/**
 * Customer value on a running instance: two years of customers' sales across channels, ad spend and a lead, sent to POST
 * /v1/events as the connectors write them, read back through GET /v1/customers/value, ask, the brief, the money list and
 * its results, the agents' context and threshold calibration, against the figures worked out by hand in
 * packages/retail/test/customer-value-fixture.ts. Every reference is made up.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const DAY = 86_400_000;

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

const envelope = (e: StoredEvent) => ({ id: e.id, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });
const everything = () => [...customerValueSales(), ...customerValueAds()];

const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => {
  return async () => {
    const now = clock.now.toISOString();
    return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
  };
};

type Options = { memory?: MemoryStore; cv?: false; coverage?: string[]; env?: Record<string, string>; clock?: { now: Date }; leads?: readonly Lead[] };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(CV_NOW) };
  const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", CUSTOMER_VALUE_MIN_COHORT: "3", ...(options.env ?? {}) });
  const hours = storeHours(CV_TZ, "mon-sat 10:00-18:00; sun closed");
  const coverage = options.coverage ? covered(options.coverage, clock) : undefined;
  const leads = options.leads ?? customerValueLeads();
  const cv = createCustomerValue({ memory, organizationId: ORG, timeZone: CV_TZ, now: () => clock.now, settings: { minCohort: config.CUSTOMER_VALUE_MIN_COHORT, lapsedDays: config.VIP_LAPSED_DAYS }, leads: async () => leads, storeHours: hours });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = new InMemoryMoneyListStore();
  const resultStore = new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: CV_TZ, now: () => clock.now, channels: () => cv.measurer() });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: CV_TZ, now: () => clock.now, results: moneyResults, ...(options.cv === false ? {} : { customerValue: () => cv.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: CV_TZ, now: () => clock.now },
    moneyList,
    moneyResults,
    ...(options.cv === false ? {} : { customerValue: cv }),
    ...(coverage ? { coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const send = async (events: StoredEvent[]) => {
    for (const e of events) {
      const res = await call("POST", "/v1/events", envelope(e));
      expect([202, 200], JSON.stringify(res.body)).toContain(res.status);
    }
  };
  return { call, send, clock, memory, cv, actions, resultStore, moneyList };
}

const ch = (r: any, id: string) => r.channels.find((c: any) => c.channel === id);

describe("GET /v1/customers/value", () => {
  it("serves the report worked out by hand, to the instance key alone", async () => {
    const t = await start();
    await t.send(everything());
    expect((t.memory as InMemoryStore).deadLetters).toEqual([]);
    const res = await t.call("GET", "/v1/customers/value");
    expect(res.status).toBe(200);
    const r = res.body.customerValue;
    expect(r.totals).toEqual({ customers: 13, orders: 18, revenueCents: 1_073_000, salesWithoutCustomer: 1, adSpendCents: 255_000 });
    expect(r.cohorts.find((c: any) => c.month === "2025-01").values.map((v: any) => v.perCustomerCents)).toEqual([16_667, 16_667, 25_000, 25_000, null]);
    expect(ch(r, "google_ads").spend.matured).toMatchObject({ value365Ratio: 2.67, firstOrderRatio: 1 });
    expect(ch(r, "meta_ads").spend.matured).toMatchObject({ value365Ratio: 4.67, firstOrderRatio: 4 });
    expect(ch(r, "lead:instagram").customers).toBe(1);
    expect(r.tiers.rows.map((x: any) => x.customers)).toEqual([3, 2, 1, 7]);
    expect(r.projection.expectedCents).toBe(53_334);
    expect(r.shift.valueCents).toBe(40_000);
    expect(JSON.stringify(r)).not.toContain("pos_customer");
    expect((await t.call("GET", "/v1/customers/value", undefined, SUPPORT)).status).toBe(403);
    expect((await t.call("GET", "/v1/customers/value", undefined, null)).status).toBe(401);
    expect((await t.call("POST", "/v1/customers/value")).status).toBe(405);
    const none = await start({ cv: false });
    expect((await none.call("GET", "/v1/customers/value")).status).toBe(503);
  });

  it("gives the same figures after retention clears the payloads, keeping only the durable fields", async () => {
    const t = await start();
    await t.send(everything());
    const before = (await t.call("GET", "/v1/customers/value")).body.customerValue;
    const purged = await (t.memory as InMemoryStore).purgeRawData(ORG, new Date(Date.parse(CV_NOW) + 10 * DAY), 1, DURABLE_FIELDS);
    expect(purged.eventsKept).toBe(23);
    const after = (await t.call("GET", "/v1/customers/value")).body.customerValue;
    expect({ ...after, generatedAt: null }).toEqual({ ...before, generatedAt: null });
  });

  it("withholds the report when no store is connected, and says ad spend isn't connected rather than $0", async () => {
    const off = await start({ coverage: [] });
    const r = (await off.call("GET", "/v1/customers/value")).body;
    expect(r.coverage.state).toBe("not_connected");
    expect(r.customerValue.status).toBe("not_connected");
    expect(r.customerValue.totals.customers).toBeNull();
    const shop = await start({ coverage: ["shopify", "square"] });
    await shop.send(customerValueSales());
    const s = (await shop.call("GET", "/v1/customers/value")).body.customerValue;
    expect(s.totals.adSpendCents).toBeNull();
    expect(s.adSpendCoverage).toMatch(/^Ad spend: not connected: .*Cost per new customer and value-to-cost are not known, not \$0\.00\.$/);
    expect(ch(s, "google_ads").spend).toBeNull();
    expect(s.missing.filter((m: string) => m.startsWith("Ad spend")).length).toBe(1);
    // With an ad connector connected, the report stands as worked out.
    const report = await shop.cv.report();
    expect(coverCustomerValue(report, (await covered(["google_ads"], shop.clock)()).feeds.ad_spend)).toBe(report);
    expect(coverCustomerValue(report, undefined)).toBe(report);
  });
});

describe("customer value in ask, the brief, the money list and the agents' context", () => {
  it("answers which channel brings the best customers, and keeps marketing questions with marketing return", async () => {
    const t = await start();
    await t.send(everything());
    const a = (await t.call("POST", "/v1/ask", { question: "Which channel brings the best customers?" })).body.answer;
    expect(a).toMatchObject({ intent: "customer_value", status: "answered" });
    expect(a.text).toContain("Best payback: Meta Ads, 4.67x its spend within a year (4.00x on first orders alone).");
    expect(a.customerValue.totals.customers).toBe(13);
    expect((await t.call("POST", "/v1/ask", { question: "What's a customer worth?" })).body.answer.intent).toBe("customer_value");
    expect((await t.call("POST", "/v1/ask", { question: "Is our advertising working?" })).body.answer.intent).toBe("marketing_return");
    expect((await t.call("POST", "/v1/ask", { question: "Who should we email?" })).body.answer.intent).toBe("audiences");
    const none = await start({ cv: false });
    expect((await none.call("POST", "/v1/ask", { question: "What's a customer worth?" })).body.answer.text).toBe("Customer value isn't set up on this instance.");
  });

  it("puts last month's new customers in the brief on the month's first open day, and nothing on other days", async () => {
    const t = await start({ clock: { now: new Date("2027-01-01T17:00:00.000Z") } });
    await t.send(everything());
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(brief.customerValue).toMatchObject({ month: "2026-12", newCustomers: 3, expectedCents: 53_334 });
    expect(brief.text).toContain("\nCustomer value for 2026-12\n2026-12: 3 new customers (Google Ads 2, Email 1).");
    expect(brief.text).not.toContain("pos_customer");
    t.clock.now = new Date("2027-01-02T17:00:00.000Z");
    expect((await t.call("GET", "/v1/brief?date=2027-01-01")).body.brief.customerValue ?? null).toBeNull();
    // A store with no store connected: the section says so rather than a figure.
    const off = await start({ coverage: [], clock: { now: new Date("2027-01-01T17:00:00.000Z") } });
    const b = (await off.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(b.customerValue ?? null).toBeNull();
  });

  it("lists the shift on the money list, and follows it when marked done by the channel's new customers", async () => {
    const t = await start({ clock: { now: new Date("2026-11-20T15:00:00.000Z") } });
    await t.send(everything());
    // On 2026-11-20 Meta Ads already pays back best on $100 of the $2,100 paid in the last 90 days: the shift stands.
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const entry = list.items.flatMap((i: any) => i.opportunities).find((o: any) => o.source === "channel_value");
    expect(entry).toMatchObject({ record: { kind: "channel", id: "meta_ads" }, valueCents: 40_000 });
    expect((await t.call("POST", `/v1/money-list/${entry.id}/done`, { actor: "owner" })).status).toBe(200);
    // The 14 days after the mark (11-21 to 12-04) had no Meta Ads customer, nor the 14 before: no outcome, honestly.
    t.clock.now = new Date("2026-12-15T17:00:00.000Z");
    const results = (await t.call("GET", "/v1/money-list/results")).body;
    const rec = (await t.resultStore.listResults(ORG, "2026-01-01T00:00:00.000Z")).find((r) => r.source === "channel_value")!;
    expect(rec).toMatchObject({ recordKind: "channel", recordId: "meta_ads", status: "no_outcome" });
    expect(results).toBeDefined();
  });

  it("gives Slack agents counts and dollars for a value question, and the coverage line when sales aren't connected", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = customerValueContext(t.cv);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("Which channel brings the best customers?"))!;
    expect(text).toContain("counts and dollars only, no customer named");
    expect(text).toContain("Best payback: Meta Ads");
    expect(text).not.toContain("pos_customer");
    const noAds = customerValueContext(t.cv, covered(["shopify"], t.clock));
    expect(await noAds("what's a customer worth?")).toBe((await ctx("what's a customer worth?"))!);
    const missing = coveredContext("customer_value", covered([], t.clock), ctx);
    expect(await missing("What's a customer worth?")).toMatch(/^Customer value: not connected/);
  });
});

describe("customer value's setting and calibration", () => {
  it("runs with CUSTOMER_VALUE_MIN_COHORT, bounded, and lists it for support", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).CUSTOMER_VALUE_MIN_COHORT).toBe(10);
    expect(() => loadInstanceConfig({ ...base, CUSTOMER_VALUE_MIN_COHORT: "2" })).toThrow();
    expect(() => loadInstanceConfig({ ...base, CUSTOMER_VALUE_MIN_COHORT: "201" })).toThrow();
    expect(() => loadInstanceConfig({ ...base, CUSTOMER_VALUE_MIN_COHORT: "7.5" })).toThrow();
    expect(instanceLimits(loadInstanceConfig({ ...base, CUSTOMER_VALUE_MIN_COHORT: "25" })).CUSTOMER_VALUE_MIN_COHORT).toEqual({ value: 25, default: 10, isDefault: false });
    expect(() => createCustomerValue({ memory: new InMemoryStore(), organizationId: ORG, timeZone: CV_TZ, settings: { minCohort: 1 } })).toThrow(RangeError);
  });

  it("suggests the minimum from how much the store's own year-old customers' value varies", async () => {
    const t = await start();
    // 24 months of Google Ads customers, two a month from 2024-12 to 2026-11: one at $100, one at $300 (each once).
    const events: StoredEvent[] = [];
    for (let i = 0; i < 24; i++) {
      const month = new Date(Date.UTC(2024, 11 + i, 15, 17)).toISOString();
      for (const [k, cents] of [[0, 10_000], [1, 30_000]] as const) {
        events.push(stored(`evt_cal_${i}_${k}`, "sale.completed", month, { saleId: `cal-${i}-${k}`, customerId: `pos_customer:cal${i}${k}`, channel: "online", totalCents: cents, lines: [{ sku: "R-1", quantity: 1, unitPriceCents: cents, discountCents: 0 }], payments: [{ method: "card", amountCents: cents }], attribution: { clickId: "gclid" } }));
      }
    }
    await t.send(events);
    const settings = { storeHours: storeHours(CV_TZ), customerValueMinCohort: 10, customerValueCohorts: (fromDay: string, toDay: string) => t.cv.cohortSizes(fromDay, toDay) };
    const report = await readThresholdSuggestions(t.memory, ORG, settings, CV_NOW, 730);
    const s = report.suggestions.find((x) => x.setting === "CUSTOMER_VALUE_MIN_COHORT")!;
    // Year-old customers: the 12 months from 2024-12 to 2025-11 (24 of them, 12 at $100 and 12 at $300): mean $200,
    // sample sd √(24/23) × $100; cv ≈ 0.5108, (0.5108 ÷ 0.25)² = 4.17, so 5. The 730-day period starts 2024-12-16, so
    // its monthly cohorts are 2025-01 to 2026-11: 23 of them, 2 customers each, all under 5 as under 10.
    expect(s).toMatchObject({ unit: "customers", current: 10, suggested: 5, change: "lower", sample: 23, confidence: "low", distribution: { median: 2, p90: 2, max: 2 } });
    expect(s.wouldRaise).toEqual({ current: 23, suggested: 23, of: 23, what: "channel cohorts that would read too few to judge" });
    // A cohort exactly at the limit is judged: with a limit of 2, none of the 2-customer cohorts reads too few.
    const atTwo = await readThresholdSuggestions(t.memory, ORG, { ...settings, customerValueMinCohort: 2 }, CV_NOW, 730);
    expect(atTwo.suggestions.find((x) => x.setting === "CUSTOMER_VALUE_MIN_COHORT")!.wouldRaise.current).toBe(0);
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(CV_TZ), customerValueCohorts: async () => ({ sizes: [], cv: null }) }, CV_NOW, 180);
    expect(empty.suggestions.find((x) => x.setting === "CUSTOMER_VALUE_MIN_COHORT")).toMatchObject({ current: 10, suggested: null, sample: 0 });
  });
});
