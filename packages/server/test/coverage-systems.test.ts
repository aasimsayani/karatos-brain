import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCustomDealStore, InMemoryLeadStore, InMemoryStore, type MemoryStore } from "@karatos/core";
import { parseStoreGoals, storeHours, zonedInstant } from "@karatos/retail";
import { PostgresMemoryStore } from "@karatos/store-postgres";
import {
  createBrainApp,
  createCoverageReader,
  createCustomerValue,
  createCustomFunnel,
  createInstancePipeline,
  createLeadDesk,
  createSiteFunnel,
  createStoreGoals,
  createYearReview,
  COVERAGE_MAX_SOURCES,
  HISTORICAL_COMPLETE,
  instanceLimits,
  loadInstanceConfig,
  StaticDocumentationSource,
  type SyncStatus,
} from "../src/index.js";
import { freshDatabase } from "../../store-postgres/test/helpers.js";

/**
 * Coverage knows every system that has fed each report, not only the one that sent the latest record. The bug: with
 * ENABLED_INTEGRATIONS empty, a store selling on both Shopify and Square whose last sale came from Square read its
 * website goals and website figures "not connected", and so did every feed fed by several systems (records sent with
 * POST /v1/events, the year review's sections, customer value and the website funnel). Each report is read through its
 * route, on the real coverage reader, on the in-memory store and on Postgres. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const at = (day: string, hh: number, mm = 0) => new Date(zonedInstant(day, hh, TZ) + mm * 60_000).toISOString();
/** Wednesday 2026-12-16 at noon in New York. */
const NOW = at("2026-12-16", 12);
const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
const GOALS = "web_sales_per_day=1..5; online_revenue_per_week=1000; store_sales_per_week=3; revenue_per_month=20000";

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

let n = 0;
const sender = (memory: MemoryStore) => {
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => new Date(NOW) });
  const send = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>) => {
    n++;
    return pipeline.ingest({ id: `evt_cs_${n}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:cs:${n}`, payload });
  };
  const sale = (source: string, channel: string, occurredAt: string, cents: number, customer?: string) =>
    send(source, "sale.completed", occurredAt, {
      saleId: `${source}:order:cs${n + 1}`,
      channel,
      ...(customer ? { customerId: `${source}:customer:${customer}` } : {}),
      lines: [{ sku: "SKU-RING", quantity: 1, unitPriceCents: cents }],
      totalCents: cents,
      payments: [{ method: "card", amountCents: cents }],
    });
  const ga = (day: string, step: string, sessions: number) =>
    send("google_analytics", "analytics.funnel_reported", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:1", day, step, device: "desktop", channel: "Organic Search", source: "google", medium: "organic", landingPage: "/", sessions, ...(step === "sessions" ? { engagedSessions: Math.round(sessions / 2) } : {}) });
  return { send, sale, ga };
};

/**
 * The store: website sales on Shopify and store sales on Square, Square's last of all (today 11:30). Website: today
 * $200 at 10:00 and $300 at 11:00, $500 on Monday. Store: $1,000 on Monday (customer s1) and $1,500 today (s2).
 * Google Analytics reported Monday and Tuesday's funnel; a lead came in by form and a call by phone, the call last.
 */
async function seed(memory: MemoryStore, options: { squareLast?: string; shopifyAt?: (day: string, hh: number) => string } = {}) {
  const { send, sale, ga } = sender(memory);
  const web = options.shopifyAt ?? at;
  for (const day of ["2026-12-14", "2026-12-15"]) {
    await ga(day, "sessions", 100);
    await ga(day, "product_view", 40);
    await ga(day, "add_to_cart", 10);
    await ga(day, "begin_checkout", 4);
    await ga(day, "purchase", 2);
  }
  await send("custom_forms", "forms.submission_received", at("2026-12-15", 9), { submissionId: "webhook:site:cs1", kind: "custom_order_request", customerRef: "form_customer:cs1", contactRefs: ["form_customer:cs1"] });
  await send("openphone", "communication.call_logged", at("2026-12-15", 10), { callId: "call-cs1", contactRef: "openphone:contact:cs1", direction: "inbound", status: "no-answer", missed: true });
  await sale("shopify", "online", web("2026-12-14", 10), 50_000);
  await sale("shopify", "online", web("2026-12-16", 10), 20_000);
  await sale("shopify", "online", web("2026-12-16", 11), 30_000);
  await sale("square", "store", at("2026-12-14", 15), 100_000, "s1");
  // The last sale of all: Square's.
  await sale("square", "store", options.squareLast ?? at("2026-12-16", 11, 30), 150_000, "s2");
}

type Options = { memory?: MemoryStore; enabled?: string[]; lookbackDays?: number; runs?: SyncStatus[] };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = () => new Date(NOW);
  const enabled = options.enabled ?? [];
  const runs = options.runs ?? [];
  const coverage = createCoverageReader({
    memory,
    organizationId: ORG,
    enabled,
    scheduled: runs.map((r) => r.id),
    syncStatus: () => runs,
    now: clock,
    ...(options.lookbackDays !== undefined ? { lookbackDays: options.lookbackDays } : {}),
  });
  const leadDesk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: clock, log: () => undefined });
  const funnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: clock, log: () => undefined, leads: () => leadDesk.refresh() });
  const hours = storeHours(TZ, "mon-sat 10:00-18:00; sun closed");
  const storeGoals = createStoreGoals({ memory, organizationId: ORG, timeZone: TZ, goals: parseStoreGoals(GOALS), now: clock, leads: () => leadDesk.refresh(), deals: () => funnel.deals(), coverage, log: () => undefined });
  const yearReview = createYearReview({ memory, organizationId: ORG, timeZone: TZ, now: clock, storeHours: hours, leads: () => leadDesk.refresh(), deals: () => funnel.deals(), coverage, log: () => undefined });
  const customerValue = createCustomerValue({ memory, organizationId: ORG, timeZone: TZ, now: clock, settings: { minCohort: 3 }, storeHours: hours });
  const siteFunnel = createSiteFunnel({ memory, organizationId: ORG, timeZone: TZ, now: clock });
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: clock });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, brief: { timeZone: TZ, now: clock }, storeGoals, yearReview, customerValue, siteFunnel, coverage });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => (await (await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${KEY}` } })).json()) as Record<string, any>;
  return { get, coverage };
}

const goal = (body: any, metric: string) => body.goals.goals.find((g: any) => g.metric === metric);
const ids = (feed: any) => feed.connected.map((s: any) => s.id);

describe("coverage knows every system that feeds a report, not only the latest", () => {
  for (const kind of ["in memory", "on Postgres"] as const) {
    it(`counts Shopify and Square both, with Square's sale last (${kind})`, async () => {
      let memory: MemoryStore = new InMemoryStore();
      if (kind === "on Postgres") {
        const { client } = await freshDatabase();
        await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
        memory = new PostgresMemoryStore(client);
      }
      await seed(memory);
      const t = await start({ memory });
      // Store goals: the website goals stand, worked out by hand. Today: $200 and $300 on the website, $1,500 in the store.
      const goals = await t.get("/v1/goals");
      const webDay = goal(goals, "web_sales_per_day");
      expect(webDay.status).not.toBe("not_connected");
      expect(webDay.notConnected ?? null).toBeNull();
      expect(webDay.today.value).toBe(2);
      expect(goal(goals, "online_revenue_per_week").thisWeek.value).toBe(100_000);
      expect(goal(goals, "store_sales_per_week").thisWeek.value).toBe(2);
      // December, in cents: $1,000 online and $2,500 in the store.
      expect(goal(goals, "revenue_per_month").thisMonth.value).toBe(350_000);
      expect(goals.goals.goals.filter((g: any) => g.status === "not_connected")).toEqual([]);

      const c = await t.coverage();
      // Orders and sales: both systems, nothing not connected.
      expect(ids(c.feeds.sales)).toEqual(["shopify", "square"]);
      expect(c.feeds.sales.connected.map((s) => s.via)).toEqual(["events", "events"]);
      expect(c.feeds.sales.connected.find((s) => s.id === "shopify")!.lastAt).toBe(at("2026-12-16", 11));
      expect(c.feeds.sales.connected.find((s) => s.id === "square")!.lastAt).toBe(at("2026-12-16", 11, 30));
      expect(c.feeds.sales).toMatchObject({ state: "synced", shown: true, notConnected: [], missing: [], silent: [], lookbackDays: 90 });
      expect(c.feeds.sales.text).toBe("Orders and sales: connected and synced (Shopify, Square), so a 0 is a real 0.");
      // Leads: the form and the phone, the call last.
      expect(ids(c.feeds.leads)).toEqual(["custom_forms", "openphone"]);
      expect(c.feeds.leads.notConnected.map((g) => g.group)).toEqual(["booking", "messages"]);
      // The website funnel: Google Analytics and the website store, with Square's sale last.
      expect(ids(c.feeds.funnel)).toEqual(["google_analytics", "shopify", "square"]);
      expect(c.feeds.funnel.notConnected).toEqual([]);
      expect(c.feeds.customer_value.notConnected).toEqual([]);

      // The year review: its sales section stands with no coverage line (nothing is not connected).
      const review = (await t.get("/v1/review?period=2026-12")).review;
      expect(review.sales.status).not.toBe("not_connected");
      expect(review.sales.coverage ?? null).toBeNull();
      expect(review.sales.current.orders).toBe(5);
      expect(review.sales.current.revenueCents).toBe(350_000);
      // Customer value: the store and the point of sale both feed it, so nothing is said to be missing.
      const value = await t.get("/v1/customers/value");
      expect(value.coverage.notConnected).toEqual([]);
      expect(value.customerValue.missing.filter((m: string) => m.startsWith("Not connected"))).toEqual([]);
      // The website funnel: not withheld, Google Analytics' sessions stand, and the store's purchases.
      const site = await t.get("/v1/funnel");
      expect(site.coverage.notConnected).toEqual([]);
      expect(site.funnel.status).not.toBe("not_connected");
      expect(site.funnel.splitsCoverage).toBeUndefined();
      const week = site.funnel.periods[0];
      expect(week.steps.find((s: any) => s.step === "sessions").count).toBe(200);
      // Its days run to yesterday: Monday's website order is the one purchase, from the store, not GA4's.
      expect(week.steps.find((s: any) => s.step === "purchase")).toMatchObject({ count: 1, source: "website_store" });
    }, 60_000);
  }

  it("counts a system silent past COVERAGE_LOOKBACK_DAYS as not connected, and says so", async () => {
    // Shopify's website sales all came in 120 days back; Square's store sales are recent.
    const memory = new InMemoryStore();
    await seed(memory, { shopifyAt: (_day, hh) => new Date(Date.parse(daysAgo(120)) + hh * 3_600_000).toISOString() });
    const t = await start({ memory });
    const c = await t.coverage();
    expect(ids(c.feeds.sales)).toEqual(["square"]);
    expect(c.feeds.sales.silent).toEqual([{ id: "shopify", name: "Shopify", lastAt: new Date(Date.parse(daysAgo(120)) + 11 * 3_600_000).toISOString() }]);
    expect(c.feeds.sales.notConnected.map((g) => g.group)).toEqual(["store"]);
    const silent = "Shopify's newest records are from 2026-08-19, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.";
    expect(c.feeds.sales.text).toBe(`Orders and sales: connected and synced (Square), so a 0 is a real 0. Also not connected: Shopify. ${silent}`);
    expect(c.feeds.sales.missing).toEqual([`Not connected: Shopify: connect one to see its figures here; until then they are unknown, not 0. ${silent}`]);
    // The website goals read not connected, naming Shopify's silence; the store goals stand on Square.
    const goals = await t.get("/v1/goals");
    const webDay = goal(goals, "web_sales_per_day");
    expect(webDay.status).toBe("not_connected");
    expect(webDay.today.value).toBeNull();
    expect(webDay.notConnected).toBe(`Website sales a day: not connected: Shopify. No figure is shown, not 0: nothing that would count it is connected. ${silent}`);
    expect(goal(goals, "store_sales_per_week").status).not.toBe("not_connected");
    // The year review's sales section says so in its coverage line.
    const review = (await t.get("/v1/review?period=2026-12")).review;
    expect(review.sales.coverage).toContain(silent);
    // With Square silent too and sales coming only from the books (QuickBooks, a system of another kind), a website
    // goal names Shopify alone, never Square, which was never a website store; a store goal names both.
    const both = new InMemoryStore();
    await seed(both, { shopifyAt: (_day, hh) => new Date(Date.parse(daysAgo(120)) + hh * 3_600_000).toISOString(), squareLast: daysAgo(100) });
    for (const e of both.events) if (e.source === "square") (e as { occurredAt: string }).occurredAt = daysAgo(100);
    await sender(both).sale("quickbooks", "phone", at("2026-12-16", 9), 80_000);
    const quiet = await (await start({ memory: both })).get("/v1/goals");
    const squareSilent = "Square's newest records are from 2026-09-07, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.";
    expect(goal(quiet, "web_sales_per_day").notConnected).toBe(`Website sales a day: not connected: Shopify. No figure is shown, not 0: nothing that would count it is connected. ${silent}`);
    expect(goal(quiet, "store_sales_per_week").notConnected).toContain(`${silent} ${squareSilent}`);
    // A longer lookback counts Shopify again.
    const longer = await (await start({ memory, lookbackDays: 180 })).coverage();
    expect(ids(longer.feeds.sales)).toEqual(["shopify", "square"]);
    expect(longer.feeds.sales.silent).toEqual([]);
  });

  it("says the lookback in a feed nothing feeds, and names a system that went silent there", async () => {
    const memory = new InMemoryStore();
    const { send } = sender(memory);
    await send("acuity", "appointment.booked", daysAgo(100), { system: "Acuity Scheduling", appointmentId: "cs1", startAt: daysAgo(99), endAt: daysAgo(99), durationMinutes: 30, kind: "appraisal", title: "Appraisal", status: "booked", canceled: false, customerRefs: [], bookedOn: daysAgo(100).slice(0, 10) });
    const c = await (await start({ memory })).coverage();
    expect(c.feeds.appointments.state).toBe("not_connected");
    expect(c.feeds.appointments.text).toBe(
      "Appointments: not connected: booking. No figure is shown, not 0: nothing that would count it is connected. Acuity Scheduling's newest records are from 2026-09-07, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.",
    );
    expect(c.feeds.reviews.text).toBe("Reviews: not connected: review sites. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
  });

  it("keeps ENABLED_INTEGRATIONS deciding a connector that syncs here, and still counts and ages records sent another way", async () => {
    const memory = new InMemoryStore();
    await seed(memory, { squareLast: daysAgo(100) });
    // Every Square record 100 days back.
    const old = new InMemoryStore();
    await seed(old, { squareLast: daysAgo(100) });
    for (const e of old.events) if (e.source === "square") (e as { occurredAt: string }).occurredAt = daysAgo(100);
    await old.saveCheckpoint(ORG, "shopify", HISTORICAL_COMPLETE, daysAgo(1));
    const runs: SyncStatus[] = [{ id: "shopify", mode: "incremental", outcome: "succeeded", startedAt: daysAgo(0.02), finishedAt: daysAgo(0.01) }];
    const c = await (await start({ memory: old, enabled: ["shopify"], runs })).coverage();
    // Shopify is judged by its syncs; Square, not turned on, by its records: silent past the lookback.
    expect(c.feeds.sales.connected.map((s) => [s.id, s.via, s.state])).toEqual([["shopify", "sync", "synced"]]);
    expect(c.feeds.sales.silent!.map((s) => s.id)).toEqual(["square"]);
    expect(c.feeds.sales.text).toContain("Also not connected: point of sale. Square's newest records are from 2026-09-07, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.");
    // With Square's records recent, it counts beside Shopify's syncs.
    const recent = await (await start({ memory, enabled: ["shopify"], runs })).coverage();
    expect(recent.feeds.sales.connected.map((s) => [s.id, s.via])).toEqual([["shopify", "sync"], ["square", "events"]]);
    expect(recent.feeds.sales.notConnected).toEqual([]);
    // A turned-on connector that hasn't synced stays not synced, whatever its records say.
    const unsynced = await (await start({ memory, enabled: ["shopify"], runs: [{ id: "shopify", mode: "historical", outcome: "failed", startedAt: daysAgo(0.02), finishedAt: daysAgo(0.01) }] })).coverage();
    expect(unsynced.feeds.sales.connected.find((s) => s.id === "shopify")!.state).toBe("sync_failed");
  });

  it("reads which systems sent what in one bounded read, never an event", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const calls: unknown[][] = [];
    const reads: string[] = [];
    for (const name of ["eventsBetween", "latestEventBefore", "getEvent"] as const) {
      const real = memory[name].bind(memory) as (...args: unknown[]) => unknown;
      (memory as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => (reads.push(name), real(...args));
    }
    const real = memory.eventSources.bind(memory);
    memory.eventSources = (...args) => (calls.push(args), real(...args));
    // Shopify's records of the funnel's kinds: an old abandoned checkout, today's sales, and a checkout abandoned since,
    // which is its newest, whichever kind comes first.
    await memory.appendEvent({ id: "evt_cs_old_checkout", organizationId: ORG, source: "shopify", type: "checkout.abandoned", occurredAt: daysAgo(200), receivedAt: daysAgo(200), idempotencyKey: "shopify:old-checkout", payload: {} });
    await memory.appendEvent({ id: "evt_cs_new_checkout", organizationId: ORG, source: "shopify", type: "checkout.abandoned", occurredAt: at("2026-12-16", 11, 45), receivedAt: NOW, idempotencyKey: "shopify:new-checkout", payload: {} });
    const c = await createCoverageReader({ memory, organizationId: ORG, enabled: [], scheduled: [], now: () => new Date(NOW) })();
    expect(c.feeds.funnel.connected.find((s) => s.id === "shopify")!.lastAt).toBe(at("2026-12-16", 11, 45));
    expect(c.feeds.sales.connected.find((s) => s.id === "shopify")!.lastAt).toBe(at("2026-12-16", 11));
    expect(reads).toEqual([]);
    expect(calls).toHaveLength(1);
    const [org, types, before, limit] = calls[0] as [string, string[], string, number];
    expect([org, before, limit]).toEqual([ORG, new Date(Date.parse(NOW) + DAY_MS).toISOString(), COVERAGE_MAX_SOURCES]);
    expect(COVERAGE_MAX_SOURCES).toBe(2000);
    // Every type a feed reads, once each, in order.
    expect(types).toEqual([...new Set(types)].sort());
    expect(types).toEqual(expect.arrayContaining(["sale.completed", "analytics.funnel_reported", "forms.submission_received", "communication.call_logged", "review.updated"]));
    // Without its own lookback the reader uses the default.
    expect(c.feeds.sales.lookbackDays).toBe(90);
    // A record dated later today counts; one dated past the end of the day under way doesn't.
    await memory.appendEvent({ id: "evt_cs_future", organizationId: ORG, source: "clover", type: "sale.completed", occurredAt: new Date(Date.parse(NOW) + 2 * DAY_MS).toISOString(), receivedAt: NOW, idempotencyKey: "clover:future", payload: {} });
    await memory.appendEvent({ id: "evt_cs_later", organizationId: ORG, source: "lightspeed", type: "sale.completed", occurredAt: new Date(Date.parse(NOW) + 3_600_000).toISOString(), receivedAt: NOW, idempotencyKey: "lightspeed:later", payload: {} });
    const later = await createCoverageReader({ memory, organizationId: ORG, enabled: [], scheduled: [], now: () => new Date(NOW) })();
    expect(ids(later.feeds.sales)).toEqual(["lightspeed", "shopify", "square"]);
  });

  it("runs with COVERAGE_LOOKBACK_DAYS, bounded, and lists it for support", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).COVERAGE_LOOKBACK_DAYS).toBe(90);
    expect(loadInstanceConfig({ ...base, COVERAGE_LOOKBACK_DAYS: "7" }).COVERAGE_LOOKBACK_DAYS).toBe(7);
    expect(loadInstanceConfig({ ...base, COVERAGE_LOOKBACK_DAYS: "730" }).COVERAGE_LOOKBACK_DAYS).toBe(730);
    for (const bad of ["6", "731", "30.5", "soon"]) expect(() => loadInstanceConfig({ ...base, COVERAGE_LOOKBACK_DAYS: bad }), bad).toThrow();
    expect(instanceLimits(loadInstanceConfig(base)).COVERAGE_LOOKBACK_DAYS).toEqual({ value: 90, default: 90, isDefault: true });
    expect(instanceLimits(loadInstanceConfig({ ...base, COVERAGE_LOOKBACK_DAYS: "180" })).COVERAGE_LOOKBACK_DAYS).toEqual({ value: 180, default: 90, isDefault: false });
  });
});
