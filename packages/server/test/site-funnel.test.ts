import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import {
  coveredContext,
  createBrainApp,
  createMoneyList,
  createMoneyResults,
  createSiteFunnel,
  instanceLimits,
  loadInstanceConfig,
  readThresholdSuggestions,
  siteFunnelContext,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { abandoned, fixture, LAST_DAY, NOW, ORDER_CENTS, order, ORG, TZ } from "../../retail/test/site-funnel-fixture.js";

/**
 * The website funnel on a running instance: GA4 funnel and item rows, Shopify's abandoned checkouts, online orders and
 * listings, ingested through the pipeline, read back through GET /v1/funnel, ask, the brief, the money list and its
 * results (across a restart), the agents' context and threshold calibration, against the figures worked out by hand
 * in packages/retail/test/site-funnel-fixture.ts. Every reference is made up.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const DAY = 86_400_000;
const BASE_ENV = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

const everything = (lastDay = LAST_DAY) => {
  const f = fixture({ lastDay });
  return [...f.funnel, ...f.sales, ...f.checkouts, ...f.products, ...f.catalog];
};

const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => async () => {
  const now = clock.now.toISOString();
  return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
};

type Options = { memory?: MemoryStore; funnel?: false; coverage?: string[]; env?: Record<string, string>; stores?: { actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const config = loadInstanceConfig({ ...BASE_ENV, ...(options.env ?? {}) });
  const siteFunnel = createSiteFunnel({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, settings: { dropAlertPercent: config.FUNNEL_DROP_ALERT_PERCENT } });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const on = options.funnel !== false;
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(on ? { funnel: (from: string) => siteFunnel.measurer(from) } : {}) });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(on ? { siteFunnel: () => siteFunnel.forMoneyList() } : {}) });
  const coverage = options.coverage ? covered(options.coverage, clock) : undefined;
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    marketing: { storeHours: storeHours(TZ) },
    moneyList,
    moneyResults,
    ...(on ? { siteFunnel } : {}),
    ...(coverage ? { coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Record<string, any> };
  };
  const ingest = async (events: StoredEvent[]) => {
    for (const e of events) await pipeline.ingest({ id: e.id, organizationId: ORG, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });
  };
  return { call, ingest, clock, memory, siteFunnel, actions, resultStore };
}

const funnelOpps = (list: any) => list.items.flatMap((i: any) => i.opportunities).filter((o: any) => o.source === "funnel_fix");
const steps = (p: any) => p.steps.map((s: any) => [s.step, s.count, s.rate]);

describe("GET /v1/funnel", () => {
  it("serves every step, split, rule and fix worked out by hand", async () => {
    const t = await start({ coverage: ["google_analytics", "shopify"] });
    await t.ingest(everything());
    const res = await t.call("GET", "/v1/funnel");
    expect(res.status).toBe(200);
    expect(res.body.coverage.state).toBe("synced");
    const f = res.body.funnel;
    expect(f.status).toBe("ok");
    const p28 = f.periods.find((p: any) => p.days === 28);
    expect(steps(p28)).toEqual([
      ["sessions", 2240, null],
      ["product_view", 868, 0.3875],
      ["add_to_cart", 224, 0.2581],
      ["checkout", 168, 0.75],
      ["purchase", 56, 0.3333],
    ]);
    expect(p28.steps.map((s: any) => s.previousCount)).toEqual([2240, 868, 224, 168, 84]);
    expect(f.periods.map((p: any) => p.days)).toEqual([7, 28, 90]);
    expect(f.periods[2].steps[4]).toMatchObject({ count: 242, previousCount: 270 });
    expect(f.splits.device.map((d: any) => [d.key, d.current.rates.purchase])).toEqual([["mobile", 0.25], ["desktop", 0.5]]);
    expect(f.splits.channel.map((c: any) => [c.key, c.current.add_to_cart])).toEqual([["Organic Search", 224], ["Paid Social", 0]]);
    expect(f.splits.landingPage.map((l: any) => [l.key, l.current.exitRate])).toEqual([["/rings", 0.4], ["/", 0.3], ["/sale", 0.8]]);
    expect(f.splits.product.map((x: any) => [x.itemId, x.viewToCart, x.listingFlags])).toEqual([["RING-1", 0.01, ["no_image"]], ["RING-2", 0.15, []]]);
    expect(f.fixes.map((x: any) => [x.rule, x.measure, x.valueCents])).toEqual([
      ["biggest_drop", "purchase|all:all", 1_120_000],
      ["mobile_checkout_gap", "purchase|device:mobile", 1_120_000],
      ["views_no_carts", "add_to_cart|item:RING-1", 448_000],
      ["channel_no_carts", "add_to_cart|channel:Paid Social", 280_000],
      ["landing_page_exits", "engaged|landing:/sale", 280_000],
    ]);
    expect(f.fixes[0].formula).toBe("2,240 sessions × (3.75% − 2.50%) purchases per session × $400.00 average order = $11,200.00 over 28 days (28 more orders)");
    expect(f.averageOrder).toEqual({ cents: ORDER_CENTS, orders: 242, days: 90, source: "website_store" });
    expect(f.benchmark.label).toContain("planning benchmark");
    // Aggregates only: no shopper, checkout or order id.
    expect(JSON.stringify(f)).not.toMatch(/shopify:checkout|shopify:order|@/);
  });

  it("is for the instance key only: the support key is turned down before anything is read, no key is 401, and only GET", async () => {
    const memory = new InMemoryStore();
    let reads = 0;
    const counting = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween" || prop === "recentSignals") reads++;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const t = await start({ memory: counting });
    expect(await t.call("GET", "/v1/funnel", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/funnel", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/funnel", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/funnel", {})).status, method).toBe(405);
    const none = await start({ funnel: false });
    expect(await none.call("GET", "/v1/funnel")).toEqual({ status: 503, body: { error: "the website funnel isn't set up on this instance" } });
  });

  it("says per step what isn't connected, never 0", async () => {
    // Neither: the whole report is withheld.
    const off = await start({ coverage: [] });
    await off.ingest(everything());
    const r = (await off.call("GET", "/v1/funnel")).body;
    expect(r.coverage.state).toBe("not_connected");
    expect(r.funnel.status).toBe("not_connected");
    expect(r.funnel.periods.flatMap((p: any) => p.steps.map((s: any) => s.count)).every((c: unknown) => c === null)).toBe(true);
    expect(r.funnel.text).toMatch(/not connected/);
    // Shopify only, though GA4 rows came in once: GA4's steps, rates and splits are unknown, the store's stand.
    const shop = await start({ coverage: ["shopify"] });
    await shop.ingest(everything());
    const s = (await shop.call("GET", "/v1/funnel")).body.funnel;
    const p28 = s.periods.find((p: any) => p.days === 28);
    expect(p28.steps.map((x: any) => x.count)).toEqual([null, null, null, 168, 56]);
    // Purchase's rate is the store's own orders over its own checkouts: it stands. Checkout's needs GA4's carts.
    expect(p28.steps.map((x: any) => x.rate)).toEqual([null, null, null, null, 0.3333]);
    expect(p28.steps[0].missing).toMatch(/^Google Analytics: not connected/);
    expect(p28.conversion).toBeNull();
    expect(s.splits).toBeNull();
    expect(s.splitsCoverage).toContain("unknown, not 0");
    expect(s.missing.filter((m: string) => m.includes("Sessions, product views and adds to cart"))).toHaveLength(1);
    expect(s.text).toContain("Google Analytics: not connected");
    // GA4 only: checkouts and purchases are GA4's, and the report says the website store isn't connected.
    const ga4 = await start({ coverage: ["google_analytics"] });
    await ga4.ingest(everything());
    const g = (await ga4.call("GET", "/v1/funnel")).body.funnel;
    expect(g.periods[1].steps[0].count).toBe(2240);
    expect(g.missing.at(-1)).toMatch(/^Website store: not connected.*begin_checkout and purchase sessions until it is\.$/);
    // Connected and synced with nothing: a real 0, said so.
    const empty = await start({ coverage: ["google_analytics", "shopify"] });
    const e = (await empty.call("GET", "/v1/funnel")).body.funnel;
    expect(e.text).toMatch(/^Website funnel: 0 sessions, checkouts and online orders in the last 180 days\./);
  });

  it("takes FUNNEL_DROP_ALERT_PERCENT", async () => {
    const at = { now: new Date("2027-01-05T15:00:00.000Z") };
    const t = await start({ clock: at });
    await t.ingest(everything("2027-01-04"));
    expect((await t.call("GET", "/v1/funnel")).body.funnel.alerts.map((a: any) => [a.step, a.change])).toEqual([["purchase", -0.3]]);
    const high = await start({ clock: at, env: { FUNNEL_DROP_ALERT_PERCENT: "31" }, memory: t.memory });
    const f = (await high.call("GET", "/v1/funnel")).body.funnel;
    expect([f.settings.dropAlertPercent, f.alerts]).toEqual([31, []]);
  });
});

describe("the website funnel in config", () => {
  it("bounds FUNNEL_DROP_ALERT_PERCENT (25, 5 to 90) and lists it for support", () => {
    expect(loadInstanceConfig(BASE_ENV).FUNNEL_DROP_ALERT_PERCENT).toBe(25);
    for (const ok of ["5", "90", "40"]) expect(loadInstanceConfig({ ...BASE_ENV, FUNNEL_DROP_ALERT_PERCENT: ok }).FUNNEL_DROP_ALERT_PERCENT).toBe(Number(ok));
    for (const bad of ["4", "91", "2.5", "lots"]) expect(() => loadInstanceConfig({ ...BASE_ENV, FUNNEL_DROP_ALERT_PERCENT: bad }), bad).toThrow(/FUNNEL_DROP_ALERT_PERCENT/);
    expect(instanceLimits(loadInstanceConfig({ ...BASE_ENV, FUNNEL_DROP_ALERT_PERCENT: "40" })).FUNNEL_DROP_ALERT_PERCENT).toEqual({ value: 40, default: 25, isDefault: false });
  });
});

describe("the website funnel in ask, the brief, the money list and the agents' context", () => {
  it("answers where online shoppers are lost, and leaves the rest where they were", async () => {
    const t = await start({ coverage: ["google_analytics", "shopify"] });
    await t.ingest(everything());
    for (const question of ["Where are we losing online shoppers?", "Why aren't website visitors buying?"]) {
      const a = (await t.call("POST", "/v1/ask", { question })).body.answer;
      expect([a.intent, a.status], question).toEqual(["site_funnel", "answered"]);
      expect(a.text).toContain("Purchase: 56 (was 84), 33.33% (was 50.00%, -33.3%).");
      expect(a.facts.filter((x: any) => x.unit === "cents").map((x: any) => x.value)).toEqual([1_120_000, 1_120_000, 448_000]);
    }
    expect((await t.call("POST", "/v1/ask", { question: "How are custom deals converting?" })).body.answer.intent).toBe("custom_funnel");
    expect((await t.call("POST", "/v1/ask", { question: "How are online sales today?" })).body.answer.intent).toBe("pace");
    const none = await start({ funnel: false });
    expect((await none.call("POST", "/v1/ask", { question: "Where are we losing online shoppers?" })).body.answer.text).toBe("The website funnel isn't set up on this instance.");
    const off = await start({ coverage: [] });
    await off.ingest(everything());
    const withheld = (await off.call("POST", "/v1/ask", { question: "Where are we losing online shoppers?" })).body.answer;
    expect(withheld.text).toMatch(/^Website funnel: not connected/);
  });

  it("puts the funnel in Monday's brief, an alert on another day, and nothing on a quiet day", async () => {
    const t = await start();
    await t.ingest(everything());
    // The brief dated Sunday 2027-01-24 is read on Monday morning.
    const monday = (await t.call("GET", "/v1/brief?date=2027-01-24")).body.brief;
    expect(monday.siteFunnel).toMatchObject({ date: "2027-01-25", kind: "weekly", topFix: { valueCents: 1_120_000 } });
    expect(monday.text).toContain("\nWebsite funnel this week\n");
    expect(monday.text).toContain("Last 28 days: 2,240 sessions → product views 38.75% → add to cart 25.81% → checkout started 75.00% → purchase 33.33%.");
    const tue = (await t.call("GET", "/v1/brief?date=2027-01-25")).body.brief;
    expect(tue.siteFunnel ?? null).toBeNull();
    expect(tue.text).not.toContain("Website funnel");
    const at = await start({ clock: { now: new Date("2027-01-05T15:00:00.000Z") } });
    await at.ingest(everything("2027-01-04"));
    const alert = (await at.call("GET", "/v1/brief?date=2027-01-04")).body.brief;
    expect(alert.siteFunnel.kind).toBe("alert");
    expect(alert.text).toContain("\nWebsite funnel alert\nAlert: Purchase fell to 33.33% over the last 7 days from 47.62% the 7 days before (-30%), past the 25% alert.");
  });

  it("gives the money list funnel_fix entries with stable ids, and follows a fix by its step's conversion, across a restart", async () => {
    const t = await start();
    await t.ingest(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const opps = funnelOpps(list);
    expect(opps.map((o: any) => [o.record.kind, o.record.id, o.baseCents, o.rate, o.valueCents]).sort()).toEqual([
      ["funnel_step", "add_to_cart|channel:Paid Social", 280_000, 1, 280_000],
      ["funnel_step", "add_to_cart|item:RING-1", 448_000, 1, 448_000],
      ["funnel_step", "engaged|landing:/sale", 280_000, 1, 280_000],
      ["funnel_step", "purchase|all:all", 1_120_000, 1, 1_120_000],
      ["funnel_step", "purchase|device:mobile", 1_120_000, 1, 1_120_000],
    ]);
    expect(opps.every((o: any) => (o.customerRef ?? null) === null)).toBe(true);
    const again = funnelOpps((await t.call("GET", "/v1/money-list?limit=50")).body.moneyList);
    expect(again.map((o: any) => o.id)).toEqual(opps.map((o: any) => o.id));
    const drop = opps.find((o: any) => o.record.id === "purchase|all:all");
    const mobile = opps.find((o: any) => o.record.id === "purchase|device:mobile");
    for (const o of [drop, mobile]) expect((await t.call("POST", `/v1/money-list/${o.id}/done`, { actor: "Sam" })).status).toBe(200);
    // The next 14 days: GA4 as before, and Shopify takes 4 orders a day of 8 checkouts started (50%), up from 2 of 6.
    const later: StoredEvent[] = [];
    const f = fixture({ lastDay: "2027-02-08" });
    for (const e of [...f.funnel, ...f.sales, ...f.checkouts]) if (e.occurredAt >= "2027-01-25") later.push(e);
    for (let d = 0; d < 15; d++) {
      const day = new Date(Date.parse("2027-01-25T00:00:00Z") + d * DAY).toISOString().slice(0, 10);
      later.push(order(day, 2), order(day, 3));
    }
    await t.ingest(later);
    // Not yet: the window's last day is 2027-02-08; it settles at the start of 02-09 in New York.
    t.clock.now = new Date("2027-02-09T04:59:00.000Z");
    expect((await t.call("GET", "/v1/money-list/results")).body.results.credited.filter((c: any) => c.source === "funnel_fix")).toEqual([]);
    t.clock.now = new Date("2027-02-09T15:00:00.000Z");
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    const credited = r.credited.filter((c: any) => c.source === "funnel_fix");
    expect(credited.map((c: any) => [c.record.id, c.outcome.kind, c.outcome.cents, c.outcome.money])).toEqual([["purchase|all:all", "funnel_step_improved", 0, "none"]]);
    // Mobile's GA4 purchase rate didn't move: no outcome.
    const records = await t.resultStore.listResults(ORG, "2020-01-01T00:00:00.000Z");
    expect(records.filter((x) => x.source === "funnel_fix" && x.doneAt !== null).map((x) => [x.recordId, x.status]).sort()).toEqual([
      ["purchase|all:all", "converted"],
      ["purchase|device:mobile", "no_outcome"],
    ]);
    // A restart reads the same results.
    const restarted = await start({ memory: t.memory, stores: { actions: t.actions, results: t.resultStore }, clock: t.clock });
    expect((await restarted.call("GET", "/v1/money-list/results")).body.results.credited).toEqual(r.credited);
  });

  it("gives Slack agents the funnel for a drop-off question, and the coverage line when nothing feeds it", async () => {
    const t = await start();
    await t.ingest(everything());
    const ctx = siteFunnelContext(t.siteFunnel);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("Why aren't website visitors buying?"))!;
    expect(text).toContain("KaratOS changes nothing");
    expect(text).toContain("Purchase: 56 (was 84)");
    expect(text).not.toMatch(/shopify:checkout|@/);
    const noGa4 = siteFunnelContext(t.siteFunnel, covered(["shopify"], t.clock));
    expect(await noGa4("Where are we losing online shoppers?")).toContain("Google Analytics: not connected");
    const missing = coveredContext("funnel", covered([], t.clock), ctx);
    expect(await missing("Where are we losing online shoppers?")).toMatch(/^Website funnel: not connected/);
  });
});

describe("the website funnel in threshold calibration", () => {
  it("suggests FUNNEL_DROP_ALERT_PERCENT from the store's own weekly drops", async () => {
    const t = await start();
    await t.ingest(everything());
    const weekly = (fromDay: string, toDay: string, from: string, to: string) => t.siteFunnel.weeklyDrops(fromDay, toDay, from, to);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), funnelDropAlertPercent: 25, funnelWeeklyDrops: weekly }, NOW, 180);
    const s = report.suggestions.find((x) => x.setting === "FUNNEL_DROP_ALERT_PERCENT")!;
    // 25 whole weeks with enough entries, four steps each: 100 drops, one of them the 33.33% week; the 90th percentile is 0.
    expect(s).toMatchObject({ current: 25, unit: "percent" });
    expect(s.sample).toBeGreaterThanOrEqual(80);
    expect(s.suggested).toBe(5);
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 180);
    expect(empty.suggestions.find((x) => x.setting === "FUNNEL_DROP_ALERT_PERCENT")).toMatchObject({ current: 25, suggested: null, sample: 0 });
  });

  it("counts a checkout completed later as its order, not twice", async () => {
    const t = await start();
    await t.ingest([order("2027-01-20", 0), abandoned("2027-01-20", 0, true), abandoned("2027-01-20", 1)]);
    const p7 = (await t.call("GET", "/v1/funnel")).body.funnel.periods[0];
    expect(p7.steps.slice(3).map((s: any) => s.count)).toEqual([2, 1]);
  });
});
