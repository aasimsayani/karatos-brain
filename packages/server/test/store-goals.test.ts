import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryCustomDealStore, InMemoryLeadStore, InMemoryStore, type MemoryStore } from "@karatos/core";
import { instanceCoverage, storeHours, zonedInstant, type InstanceCoverage } from "@karatos/retail";
import {
  createBrainApp,
  createCustomFunnel,
  createInstancePipeline,
  createLeadDesk,
  createStoreGoals,
  instanceLimits,
  loadInstanceConfig,
  percentile,
  storeGoalsContext,
  THRESHOLD_LOW_PERCENTILE,
  suggestThresholds,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";

/**
 * Store goals on a running instance: website and store sales, custom order requests with budgets, a quote and a won
 * custom order, ingested through the pipeline and read back through GET /v1/goals, ask, the brief, the agents' context
 * and threshold calibration, against figures worked out by hand. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const at = (day: string, hh: number) => new Date(zonedInstant(day, hh, TZ)).toISOString();
/** Wednesday 2026-12-16 at noon in New York: half the day, 2.5 of 7 days of the week and half of December gone. */
const NOW = at("2026-12-16", 12);
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const BASE_ENV = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
const HOURS = storeHours(TZ);
const GOALS = "web_sales_per_day=1..5; online_revenue_per_month=25000; store_sales_per_week=3; quality_custom_leads_per_week=6; custom_deals_won_per_month=2";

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
    return pipeline.ingest({ id: `evt_sg_${n}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:sg:${n}`, payload });
  };
  const sale = (source: string, channel: string, occurredAt: string, cents: number) =>
    send(source, "sale.completed", occurredAt, { saleId: `${source}:order:sg${n + 1}`, channel, lines: [{ sku: "SKU-RING", quantity: 1, unitPriceCents: cents }], totalCents: cents, payments: [{ method: "card", amountCents: cents }] });
  // Website: two today, one yesterday, one last Thursday. In the store: one on Monday.
  await sale("shopify", "online", at("2026-12-16", 10), 20_000);
  await sale("shopify", "online", at("2026-12-16", 11), 30_000);
  await sale("shopify", "online", at("2026-12-15", 14), 50_000);
  await sale("shopify", "online", at("2026-12-10", 12), 40_000);
  await sale("square", "store", at("2026-12-14", 9), 100_000);
  // Custom order requests this week: an engagement ring budgeting $5,000 (quality), earrings at $500 to $1,000 (not),
  // and a pendant whose $3,200 quote makes it quality.
  const form = (id: string, occurredAt: string, extra: Record<string, unknown>) =>
    send("custom_forms", "forms.submission_received", occurredAt, { submissionId: `webhook:site:${id}`, kind: "custom_order_request", customerRef: `form_customer:${id}`, contactRefs: [`form_customer:${id}`], ...extra });
  await form("f1", at("2026-12-15", 10), { itemType: "Engagement ring", budgetAmount: 5000 });
  await form("f2", at("2026-12-14", 11), { itemType: "Earrings", budgetRange: "$500 - $1,000" });
  await form("f3", at("2026-12-16", 9), { itemType: "Pendant", contactRefs: ["form_customer:f3", "pos_customer:f3"] });
  await send("manual", "custom_quote.sent", at("2026-12-16", 10), { quoteId: "Q-S1", customerId: "pos_customer:f3", amountCents: 320_000, sentAt: at("2026-12-16", 10) });
  // A custom order won this month: its deposit came in on 4 December.
  await send("manual", "custom_order.created", at("2026-12-03", 12), { orderId: "CO-S1", customerId: "pos_customer:w1", description: "Band", quotedCents: 400_000, dueBy: "2027-01-20" });
  await send("manual", "custom_order.payment_received", at("2026-12-04", 12), { orderId: "CO-S1", amountCents: 100_000 });
}

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => async () =>
  instanceCoverage({ now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) });

type Options = { memory?: MemoryStore; env?: Record<string, string>; off?: true; coverage?: string[]; now?: string };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = () => new Date(options.now ?? NOW);
  const config = loadInstanceConfig({ ...BASE_ENV, STORE_GOALS: GOALS, ...(options.env ?? {}) });
  const leadDesk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: clock, log: () => undefined });
  const funnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: clock, log: () => undefined, leads: () => leadDesk.refresh() });
  const lines: string[] = [];
  const storeGoals = createStoreGoals({
    memory,
    organizationId: ORG,
    timeZone: TZ,
    goals: config.STORE_GOALS,
    settings: { qualityLeadMinCents: config.QUALITY_LEAD_MIN_CENTS },
    now: clock,
    leads: () => leadDesk.refresh(),
    deals: () => funnel.deals(),
    ...(options.coverage ? { coverage: covered(options.coverage) } : {}),
    log: (line) => lines.push(line),
  });
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: clock });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, supportApiKey: SUPPORT, brief: { timeZone: TZ, now: clock }, ...(options.off ? {} : { storeGoals }) });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, key: string | null = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: key === null ? {} : { authorization: `Bearer ${key}` } });
    const text = await res.text();
    return { status: res.status, body: (text.startsWith("{") ? JSON.parse(text) : { text }) as Record<string, any> };
  };
  return { call, memory, storeGoals, config, lines };
}

const goal = (body: any, metric: string) => body.goals.goals.find((g: any) => g.metric === metric);

describe("GET /v1/goals", () => {
  it("serves each goal's figures, pace, streak, status and gap worked out by hand, the same after a restart", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const res = await t.call("GET", "/v1/goals");
    expect(res.status).toBe(200);
    const r = res.body;
    expect(r.goals).toMatchObject({ status: "ok", asOf: NOW, settings: { qualityLeadMinCents: 300_000 } });
    expect(r.goals.goals.map((g: any) => [g.metric, g.status])).toEqual([
      ["web_sales_per_day", "met"],
      ["online_revenue_per_month", "behind"],
      ["store_sales_per_week", "behind"],
      ["quality_custom_leads_per_week", "behind"],
      ["custom_deals_won_per_month", "on_pace"],
    ]);
    const web = goal(r, "web_sales_per_day");
    expect([web.today.value, web.thisWeek.value, web.thisMonth.value, web.pace.projected]).toEqual([2, 3, 4, 4]);
    expect(web.trailing.map((p: any) => [p.label, p.value, p.met])).toEqual([
      ["2026-12-15", 1, true],
      ["2026-12-14", 0, false],
      ["2026-12-13", 0, false],
      ["2026-12-12", 0, false],
    ]);
    expect(web.streak.periods).toBe(1);
    // December online: $200 + $300 + $500 + $400 = $1,400, half the month gone: $2,800 by its end, $22,200 short.
    const online = goal(r, "online_revenue_per_month");
    expect(online.thisMonth.value).toBe(140_000);
    expect(online.pace.formula).toBe("$1,400.00 so far ÷ 50% of the month gone = $2,800.00 by the end of the month");
    expect(online.gap).toMatchObject({ units: 2_220_000, cents: 2_220_000, stillNeeded: 2_360_000 });
    // One store sale in 2.5 of 7 days: 2.8 by Sunday night, 0.2 short at the $1,000 average store sale.
    const store = goal(r, "store_sales_per_week");
    expect(store.pace.projected).toBe(2.8);
    expect(store.gap).toMatchObject({ units: 0.2, cents: 20_000 });
    // Quality custom leads: the ring by its budget and the pendant by its quote; the earrings' $500 floor is under.
    const quality = goal(r, "quality_custom_leads_per_week");
    expect(quality.thisWeek.value).toBe(2);
    expect(quality.pace.projected).toBe(5.6);
    expect(quality.gap.units).toBe(0.4);
    const why = Object.fromEntries(quality.leads.map((l: any) => [l.quality ? l.reasons[0] : l.notMet[0], l.quality]));
    expect(why).toEqual({
      "its form stated a budget of $5,000.00, at or above $3,000.00": true,
      "its quote Q-S1 is $3,200.00, at or above $3,000.00": true,
      "its form's budget, $500.00, is under $3,000.00": false,
    });
    // One deal won in December (CO-S1's deposit on the 4th), half the month gone: on pace for 2.
    const won = goal(r, "custom_deals_won_per_month");
    expect([won.thisMonth.value, won.pace.projected]).toEqual([1, 2]);
    expect(won.gap).toEqual({ units: 0, stillNeeded: 1, cents: 0, formula: "on pace: no gap at this pace (1 deal still to come by the end of the month)" });
    // No won deal came from a quality lead, so a short lead has no dollar value: null, not $0.
    expect(quality.gap).toMatchObject({ cents: null, formula: "0.4 leads short at this pace; no dollar value: nothing in the store's own won deals to value one by" });
    // A restart on the same history reads the same figures.
    const again = await start({ memory });
    const after = (await again.call("GET", "/v1/goals")).body;
    expect(after.goals.goals).toEqual(r.goals.goals);
    // Nothing is sent or changed: reading the goals adds no event.
    const events = (memory as InMemoryStore).events.length;
    await again.call("GET", "/v1/goals");
    expect((memory as InMemoryStore).events.length).toBe(events);
  });

  it("matches a customer across systems for the repeat-customer share", async () => {
    const memory = new InMemoryStore();
    const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => new Date(NOW) });
    const sale = (id: string, occurredAt: string, customerId: string) =>
      pipeline.ingest({ id, organizationId: ORG, source: "shopify", type: "sale.completed", occurredAt, receivedAt: occurredAt, idempotencyKey: `shopify:${id}`, payload: { saleId: `shopify:order:${id}`, channel: "online", customerId, lines: [{ sku: "SKU-RING", quantity: 1, unitPriceCents: 10_000 }], totalCents: 10_000, payments: [{ method: "card", amountCents: 10_000 }] } });
    await sale("rc1", at("2026-11-20", 12), "square:customer:x9");
    await sale("rc2", at("2026-12-15", 12), "shopify:customer:x9");
    await memory.appendSignals([{ id: "sig_identity_x9", organizationId: ORG, kind: "customer.identity", subject: { kind: "customer", id: "x9" }, value: { refs: ["square:customer:x9", "shopify:customer:x9"] }, confidence: 1, derivedFromEventIds: ["rc1"], observedAt: NOW }]);
    const t = await start({ memory, env: { STORE_GOALS: "repeat_customer_share=50" } });
    // The December sale's customer bought in November under the point of sale's reference: a repeat, 1 of 1.
    expect(goal((await t.call("GET", "/v1/goals")).body, "repeat_customer_share").thisMonth.value).toBe(1);
  });

  it("leaves out a gap source that can't be read, and a coverage read that fails, and says so in the log", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const lines: string[] = [];
    const goals = createStoreGoals({
      memory,
      organizationId: ORG,
      timeZone: TZ,
      goals: loadInstanceConfig({ ...BASE_ENV, STORE_GOALS: GOALS }).STORE_GOALS,
      now: () => new Date(NOW),
      moneyList: async () => {
        throw new TypeError("boom");
      },
      coverage: async () => {
        throw new Error("coverage down");
      },
      log: (line) => lines.push(line),
    });
    const r = await goals.report();
    expect(r.goals.find((g) => g.metric === "online_revenue_per_month")).toMatchObject({ status: "behind", closeTheGap: [] });
    expect(lines).toEqual(["store goals: the money list couldn't be read (TypeError), so its items are left out"]);
  });

  it("takes QUALITY_LEAD_MIN_CENTS", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory, env: { QUALITY_LEAD_MIN_CENTS: "400000" } });
    const r = (await t.call("GET", "/v1/goals")).body;
    expect(r.goals.settings.qualityLeadMinCents).toBe(400_000);
    // The ring's $5,000 budget still counts; the pendant's $3,200 quote no longer does.
    expect(goal(r, "quality_custom_leads_per_week").thisWeek.value).toBe(1);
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
    expect(await t.call("GET", "/v1/goals", SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/goals", null)).status).toBe(401);
    expect((await t.call("GET", "/v1/goals", "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/goals")).status, method).toBe(405);
    const off = await start({ off: true });
    expect(await off.call("GET", "/v1/goals")).toEqual({ status: 503, body: { error: "store goals aren't set up on this instance" } });
  });

  it("says no goals are set when STORE_GOALS is empty, and hides the brief's section", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory, env: { STORE_GOALS: "" } });
    const r = (await t.call("GET", "/v1/goals")).body;
    expect(r.goals).toMatchObject({ status: "no_goals", goals: [], text: "No store goals are set: STORE_GOALS is empty. Set it to see each goal's pace here and in the brief." });
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-16")).body;
    expect(brief.brief.goals).toBeUndefined();
    expect(brief.brief.text).not.toContain("\nGoals\n");
    expect(await t.storeGoals.brief("2026-12-16")).toBeNull();
  });

  it("shows a goal nothing feeds as not connected, never 0", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    // Only the point of sale: website goals and lead goals aren't fed.
    const t = await start({ memory, coverage: ["square"] });
    const r = (await t.call("GET", "/v1/goals")).body;
    const web = goal(r, "web_sales_per_day");
    expect(web).toMatchObject({ status: "not_connected", today: { value: null }, pace: { projected: null }, gap: { units: null, cents: null } });
    expect(web.notConnected).toMatch(/not connected/);
    expect(goal(r, "quality_custom_leads_per_week").status).toBe("not_connected");
    expect(goal(r, "store_sales_per_week")).toMatchObject({ status: "behind", thisWeek: { value: 1 } });
  });
});

describe("store goals in the brief, ask, the agents and calibration", () => {
  it("puts Goals at the top of the brief, judged at the end of the day it covers", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory, now: at("2026-12-17", 9) });
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-16")).body.brief;
    const text = brief.text.split("\n");
    expect(text.indexOf("Goals")).toBeGreaterThan(0);
    expect(text.indexOf("Goals")).toBeLessThan(text.indexOf("Sales"));
    // The whole of the 16th is over: two website sales, met; the day's pace is the day itself.
    expect(brief.goals.lines[0]).toBe("- Website sales a day (1 to 5 orders a day): 2 orders on 2026-12-16; met.");
    expect(brief.goals.counts.met).toBe(1);
  });

  it("answers are we on track and how many quality leads, and gives the agents counts and dollars", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    const answer = (await t.call("GET", "/v1/ask?q=Are+we+on+track%3F")).body.answer;
    expect(answer).toMatchObject({ intent: "store_goals", status: "answered" });
    expect(answer.text).toContain("Online revenue a month");
    const leads = (await t.call("GET", "/v1/ask?q=how+many+quality+leads+this+week%3F")).body.answer;
    expect(leads.intent).toBe("store_goals");
    expect(leads.facts.find((f: any) => f.label === "Quality custom leads a week: this week so far")).toMatchObject({ value: 2 });
    // Pace questions with a period stay with the sales pace.
    expect((await t.call("GET", "/v1/ask?q=are+we+on+track+this+week")).body.answer.intent).toBe("pace");
    const context = storeGoalsContext(t.storeGoals);
    expect(await context("what's the weather")).toBeNull();
    const text = (await context("are we hitting our goals?"))!;
    expect(text).toContain("this month so far $1,400.00");
    expect(text).not.toMatch(/form_customer|pos_customer/);
  });

  it("calibrates QUALITY_LEAD_MIN_CENTS from the store's own won deals", async () => {
    const memory = new InMemoryStore();
    await seed(memory);
    const t = await start({ memory });
    expect(await t.storeGoals.wonDealValues("2026-12-01T00:00:00.000Z", NOW)).toEqual([400_000]);
    expect(await t.storeGoals.wonDealValues("2026-12-05T00:00:00.000Z", NOW)).toEqual([]);
    // 25 wins from $2,050 to $14,050: the 10th percentile is $3,050ish, rounded down to $3,000.
    const won = Array.from({ length: 25 }, (_, i) => 205_000 + i * 50_000);
    const report = suggestThresholds({ replySignals: [], benchSignals: [], stockSignals: [], settings: { storeHours: HOURS, qualityLeadMinCents: 500_000 }, now: NOW, days: 180, wonDealValues: won });
    const s = report.suggestions.find((x) => x.setting === "QUALITY_LEAD_MIN_CENTS")!;
    expect(s).toMatchObject({ unit: "cents", current: 500_000, sample: 25, change: "lower" });
    // The 10th percentile of the sorted wins, rounded down to $100.
    expect(s.suggested).toBe(Math.floor(percentile([...won].sort((a, b) => a - b), THRESHOLD_LOW_PERCENTILE) / 10_000) * 10_000);
    expect(s.suggested! % 10_000).toBe(0);
    expect(s.suggested).toBeLessThan(500_000);
    const few = suggestThresholds({ replySignals: [], benchSignals: [], stockSignals: [], settings: { storeHours: HOURS }, now: NOW, days: 180, wonDealValues: won.slice(0, 5) });
    expect(few.suggestions.find((x) => x.setting === "QUALITY_LEAD_MIN_CENTS")).toMatchObject({ suggested: null, current: 300_000, sample: 5 });
  });
});

describe("STORE_GOALS and QUALITY_LEAD_MIN_CENTS in config", () => {
  it("stops an instance on a value it can't read, naming the setting", () => {
    for (const bad of ["web_sales=3", "web_sales_per_day=5..2", "web_sales_per_day=1; web_sales_per_day=2", "repeat_customer_share=150"]) {
      expect(() => loadInstanceConfig({ ...BASE_ENV, STORE_GOALS: bad }), bad).toThrow("STORE_GOALS");
    }
    for (const bad of ["9999", "10000001", "abc", "30000.5"]) expect(() => loadInstanceConfig({ ...BASE_ENV, QUALITY_LEAD_MIN_CENTS: bad }), bad).toThrow("QUALITY_LEAD_MIN_CENTS");
    const config = loadInstanceConfig(BASE_ENV);
    expect([config.STORE_GOALS, config.QUALITY_LEAD_MIN_CENTS]).toEqual([[], 300_000]);
    const set = loadInstanceConfig({ ...BASE_ENV, STORE_GOALS: GOALS });
    expect(set.STORE_GOALS.map((g) => g.metric)).toEqual(["web_sales_per_day", "online_revenue_per_month", "store_sales_per_week", "quality_custom_leads_per_week", "custom_deals_won_per_month"]);
    expect(instanceLimits(set).STORE_GOALS).toMatchObject({ value: { web_sales_per_day: 1, "web_sales_per_day.high": 5, online_revenue_per_month: 2_500_000 }, isDefault: false });
  });
});
