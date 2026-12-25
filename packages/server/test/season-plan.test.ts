import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, SEASON_EVENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import {
  coveredContext,
  createBrainApp,
  createMoneyList,
  createMoneyResults,
  createSeasonPlan,
  loadInstanceConfig,
  readThresholdSuggestions,
  seasonPlanContext,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { at, fixture, NOW, ORG, TZ } from "../../retail/test/season-fixture.js";

/**
 * The season plan on a running instance: last year's Valentine's Day sales, the stock and listings now and the ad
 * rows, sent to POST /v1/events as the connectors write them, read back through GET /v1/season, ask, the brief, the
 * money list and its results, the agents' context and threshold calibration, against the figures worked out by hand
 * in packages/retail/test/season-fixture.ts. Every reference is made up.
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
const everything = () => {
  const { sales, catalog, input } = fixture();
  return [...sales, ...catalog, ...input.marketing!.ads.events];
};

/** Coverage with these integrations turned on, scheduled and synced just now. */
const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => {
  return async () => {
    const now = clock.now.toISOString();
    return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
  };
};

type Options = { memory?: MemoryStore; season?: false; coverage?: string[]; env?: Record<string, string>; stores?: { actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", ...(options.env ?? {}) });
  const hours = storeHours(TZ, "mon-sat 10:00-18:00; sun closed");
  const season = createSeasonPlan({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, settings: { leadDays: config.SEASON_LEAD_DAYS, shipDays: config.SEASON_SHIP_DAYS }, events: config.SEASON_EVENTS, storeHours: hours });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(options.season === false ? {} : { season: () => season.forMoneyList() }) });
  const coverage = options.coverage ? covered(options.coverage, clock) : undefined;
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    marketing: { storeHours: hours },
    moneyList,
    moneyResults,
    ...(options.season === false ? {} : { season }),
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
  return { call, send, clock, memory, season, actions, resultStore, coverage };
}

const seasonOpps = (list: any) => list.items.flatMap((i: any) => i.opportunities).filter((o: any) => o.source === "season_prep");

describe("GET /v1/season", () => {
  it("serves the plan worked out by hand", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("GET", "/v1/season");
    expect(res.status).toBe(200);
    const s = res.body.season;
    expect(s.event).toMatchObject({ id: "valentines", peak: "2027-02-14", daysToGo: 20, inLeadWindow: true, lastShipBy: "2027-02-09" });
    expect([s.lastSeason.revenueCents, s.lastSeason.orders, s.lastSeason.lift, s.pace.share, s.plan.revenueCents]).toEqual([440_000, 8, 12.57, 1.25, 550_000]);
    expect(s.gaps.map((g: any) => [g.kind, g.sku, g.valueCents])).toEqual([
      ["short_cover", "RING-1", 250_000],
      ["out_of_stock", "PEND-2", 100_000],
      ["unlisted", "EAR-3", 61_364],
    ]);
    expect(s.actions.map((a: any) => [a.kind, a.dueDay, a.valueCents])).toEqual([
      ["reorder_by", "2027-01-04", 350_000],
      ["list_by", "2027-01-11", 61_364],
      ["ads_by", "2027-01-18", 374_850],
      ["campaign_by", "2027-02-02", 75_150],
      ["last_ship_by", "2027-02-09", 450_000],
    ]);
    expect(res.body.calendar.map((e: any) => e.id)).toEqual(SEASON_EVENTS.map((e) => e.id));
    expect(res.body.calendar[1]).toEqual({ id: "mothers_day", name: "Mother's Day", dateWords: "the second Sunday of May", daysBefore: 20, daysAfter: 0, deliverBy: true, builtIn: true });
    // One peak by id.
    const mom = (await t.call("GET", "/v1/season?event=mothers_day")).body.season;
    expect(mom.event).toMatchObject({ id: "mothers_day", peak: "2027-05-09", daysToGo: 104 });
    expect((await t.call("GET", "/v1/season?event=easter")).status).toBe(400);
    expect((await t.call("GET", "/v1/season?event=easter")).body.error).toContain("event must be one of valentines, mothers_day");
    expect(await t.call("GET", "/v1/season?event=Bad%20Id")).toEqual({ status: 400, body: { error: "event must be an event id, such as valentines or mothers_day" } });
    expect((await t.call("GET", `/v1/season?event=a${"b".repeat(40)}`)).body.error).toBe("event must be an event id, such as valentines or mothers_day");
    expect((await t.call("GET", "/v1/season?event=ab")).body.error).toContain("event must be one of");
  });

  it("is for the instance key only: the support key is turned down before anything is read, no key is 401, and only GET", async () => {
    const memory = new InMemoryStore();
    let reads = 0;
    const counting = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween") reads++;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const t = await start({ memory: counting });
    const res = await t.call("GET", "/v1/season", undefined, SUPPORT);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/season", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/season", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/season", {})).status, method).toBe(405);
    const none = await start({ season: false });
    expect(await none.call("GET", "/v1/season")).toEqual({ status: 503, body: { error: "the season plan isn't set up on this instance" } });
  });

  it("withholds the plan when no sales system is connected, and the ads figures when no ad platform is, never 0", async () => {
    const off = await start({ coverage: [] });
    await off.send(everything());
    const r = (await off.call("GET", "/v1/season")).body;
    expect(r.coverage.state).toBe("not_connected");
    expect(r.season.plan.revenueCents).toBeNull();
    expect(r.season.lastSeason.revenueCents).toBeNull();
    const shop = await start({ coverage: ["shopify", "inventory_pos"] });
    await shop.send(everything());
    const s = (await shop.call("GET", "/v1/season")).body.season;
    expect(s.plan.revenueCents).toBe(550_000);
    expect(s.marketing).toBeNull();
    expect(s.actions.find((a: any) => a.kind === "ads_by")).toMatchObject({ valueCents: null });
    expect(s.adsCoverage).toMatch(/^Ads: not connected: .*No spend is shown, not \$0\.00\.$/);
    expect(s.text).toContain(s.adsCoverage);
    // With the ad platform, the figures show.
    const ads = await start({ coverage: ["shopify", "inventory_pos", "google_ads"] });
    await ads.send(everything());
    expect((await ads.call("GET", "/v1/season")).body.season.marketing.lastSeason.spendCents).toBe(40_000);
  });

  it("says plainly there is no history yet", async () => {
    const t = await start();
    const s = (await t.call("GET", "/v1/season")).body.season;
    expect(s.status).toBe("no_data");
    expect(s.plan.revenueCents).toBeNull();
    expect(s.plan.formula).toContain("doesn't make up a forecast");
  });

  it("takes SEASON_LEAD_DAYS, SEASON_SHIP_DAYS and SEASON_EVENTS", async () => {
    const t = await start({ env: { SEASON_LEAD_DAYS: "19", SEASON_SHIP_DAYS: "7", SEASON_EVENTS: "-valentines; trunk_show=2027-02-01/14" } });
    await t.send(everything());
    const r = (await t.call("GET", "/v1/season")).body;
    expect(r.season.event).toMatchObject({ id: "trunk_show", peak: "2027-02-01", daysToGo: 7, inLeadWindow: true, lastShipBy: "2027-01-25" });
    expect(r.calendar.map((e: any) => e.id)).not.toContain("valentines");
    const mom = (await t.call("GET", "/v1/season?event=graduation")).body.season;
    expect(mom.event.inLeadWindow).toBe(false);
  });
});

describe("the season plan in config", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  it("bounds SEASON_LEAD_DAYS (45) and SEASON_SHIP_DAYS (5), and reads SEASON_EVENTS", () => {
    const c = loadInstanceConfig(base);
    expect([c.SEASON_LEAD_DAYS, c.SEASON_SHIP_DAYS, c.SEASON_EVENTS]).toEqual([45, 5, { added: [], removed: [] }]);
    expect(loadInstanceConfig({ ...base, SEASON_LEAD_DAYS: "14", SEASON_SHIP_DAYS: "21" })).toMatchObject({ SEASON_LEAD_DAYS: 14, SEASON_SHIP_DAYS: 21 });
    expect(loadInstanceConfig({ ...base, SEASON_LEAD_DAYS: "120", SEASON_SHIP_DAYS: "1" })).toMatchObject({ SEASON_LEAD_DAYS: 120, SEASON_SHIP_DAYS: 1 });
    for (const bad of ["13", "121", "2.5", "soon"]) expect(() => loadInstanceConfig({ ...base, SEASON_LEAD_DAYS: bad }), bad).toThrow(/SEASON_LEAD_DAYS/);
    for (const bad of ["0", "22", "2.5", "soon"]) expect(() => loadInstanceConfig({ ...base, SEASON_SHIP_DAYS: bad }), bad).toThrow(/SEASON_SHIP_DAYS/);
    for (const bad of ["-birthday", "sale=13-01", "sale"]) expect(() => loadInstanceConfig({ ...base, SEASON_EVENTS: bad }), bad).toThrow(/SEASON_EVENTS/);
    expect(loadInstanceConfig({ ...base, SEASON_EVENTS: "-graduation" }).SEASON_EVENTS.removed).toEqual(["graduation"]);
  });
});

describe("the season plan in ask, the brief, the money list and the agents' context", () => {
  it("answers getting-ready questions from the plan, and leaves the rest where they were", async () => {
    const t = await start();
    await t.send(everything());
    const a = (await t.call("POST", "/v1/ask", { question: "Are we ready for Valentine's?" })).body.answer;
    expect([a.intent, a.status]).toEqual(["season_plan", "answered"]);
    expect(a.facts.find((f: any) => f.label === "planned revenue").value).toBe(550_000);
    const m = (await t.call("POST", "/v1/ask", { question: "What should we stock for Mother's Day?" })).body.answer;
    expect(m.text).toContain("Mother's Day is in 104 days (2027-05-09).");
    expect((await t.call("POST", "/v1/ask", { question: "What's low on stock?" })).body.answer.intent).toBe("stock");
    expect((await t.call("POST", "/v1/ask", { question: "What sold on Valentine's Day?" })).body.answer.intent).toBe("sales");
    const none = await start({ season: false });
    expect((await none.call("POST", "/v1/ask", { question: "Are we ready for Valentine's?" })).body.answer.text).toBe("The season plan isn't set up on this instance.");
  });

  it("puts a Season plan section in the brief every day of the lead window, and none outside it", async () => {
    const t = await start();
    await t.send(everything());
    const brief = (await t.call("GET", "/v1/brief?date=2027-01-24")).body.brief;
    expect(brief.season).toMatchObject({ eventId: "valentines", daysToGo: 20, planCents: 550_000, gaps: 3 });
    expect(brief.text).toContain("\nSeason plan\nValentine's Day is in 20 days (2027-02-14). Plan: $5,500.00");
    // The brief for today has it too.
    expect((await t.call("GET", "/v1/brief?date=2027-01-25")).body.brief.season.daysToGo).toBe(20);
    // A day later the section moves on with the clock.
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    expect((await t.call("GET", "/v1/brief?date=2027-01-25")).body.brief.season.daysToGo).toBe(19);
    // Before the lead window: no section.
    // 2026-09-01: the next peak is Black Friday (2026-11-27), whose lead window opens on 2026-10-13.
    const early = await start({ clock: { now: new Date("2026-09-01T15:00:00.000Z") } });
    await early.send(everything().filter((e) => e.occurredAt < "2026-09-01"));
    const b = (await early.call("GET", "/v1/brief?date=2026-08-31")).body.brief;
    expect(b.season ?? null).toBeNull();
    expect(b.text).not.toContain("\nSeason plan\n");
  });

  it("gives the money list season entries with stable ids, and follows one marked done to its restock", async () => {
    const t = await start();
    await t.send(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const opps = seasonOpps(list);
    expect(opps.map((o: any) => [o.record.id, o.baseCents, o.valueCents])).toEqual([
      ["RING-1", 250_000, 125_000],
      ["PEND-2", 100_000, 50_000],
      ["EAR-3", 61_364, 30_682],
    ]);
    const again = seasonOpps((await t.call("GET", "/v1/money-list?limit=50")).body.moneyList);
    expect(again.map((o: any) => o.id)).toEqual(opps.map((o: any) => o.id));
    // Marked done; two days on 6 pendants come in.
    expect((await t.call("POST", `/v1/money-list/${opps[1].id}/done`, { actor: "Sam" })).status).toBe(200);
    t.clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    await t.send([{ ...fixture().catalog[1]!, id: "recv-pend-2", idempotencyKey: "recv-pend-2", occurredAt: at("2027-01-26"), receivedAt: at("2027-01-26"), payload: { sku: "PEND-2", title: "PEND-2 title", category: "pendant", retailPriceCents: 20_000, costCents: 0, quantity: 6 } }, { ...fixture().catalog[4]!, id: "count-pend-2", idempotencyKey: "count-pend-2", occurredAt: at("2027-01-26", 16), receivedAt: at("2027-01-26", 16), payload: { sku: "PEND-2", onHand: 6 } }]);
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(r.credited.map((c: any) => [c.source, c.outcome.kind])).toEqual([["season_prep", "stock_received"]]);
    // A restart reads the same.
    const restarted = await start({ memory: t.memory, stores: { actions: t.actions, results: t.resultStore }, clock: t.clock });
    expect((await restarted.call("GET", "/v1/money-list/results")).body.results.credited).toEqual(r.credited);
    // Restocked, PEND-2 has 6 of the 5 it needs: no longer out, but still not on the website, where 81.8% of last
    // season's sales came from: $800 × 1.25 × 0.818 = $818.18.
    expect((await restarted.call("GET", "/v1/season")).body.season.gaps.map((g: any) => [g.kind, g.sku, g.valueCents])).toEqual([
      ["short_cover", "RING-1", 250_000],
      ["unlisted", "PEND-2", 81_818],
      ["unlisted", "EAR-3", 61_364],
    ]);
  });

  it("gives Slack agents the plan for a getting-ready question, and the coverage line when sales aren't connected", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = seasonPlanContext(t.season);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("Are we ready for Valentine's?"))!;
    expect(text).toContain("KaratOS orders, lists and sends nothing");
    expect(text).toContain("Valentine's Day is in 20 days (2027-02-14). Plan: $5,500.00");
    expect(text).not.toContain("@example.test");
    const missing = coveredContext("sales", covered([], t.clock), ctx);
    expect(await missing("Are we ready for Valentine's?")).toMatch(/^Orders and sales: not connected/);
  });

  it("suggests SEASON_LEAD_DAYS once 20 season orders say how far ahead they come in", async () => {
    const t = await start();
    // 20 orders 8 to 27 days before Valentine's Day 2026. The 90th percentile is 25 days: 25 + 14 = 39. With a 30-day
    // lead, the 11 orders more than 16 days ahead came in before a reorder placed when the plan showed up could arrive;
    // with 39, the 2 more than 25 days ahead.
    const leads = Array.from({ length: 20 }, (_, i) => 8 + i);
    const { sales } = fixture();
    await t.send(leads.map((d, i) => ({ ...sales[1]!, id: `lead-${i}`, idempotencyKey: `lead-${i}`, occurredAt: new Date(Date.parse("2026-02-14T17:00:00.000Z") - d * DAY).toISOString(), receivedAt: new Date(Date.parse("2026-02-14T17:00:00.000Z") - d * DAY).toISOString(), payload: { ...sales[1]!.payload, saleId: `lead-${i}` } })));
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), seasonLeadDays: 30, seasonCalendar: SEASON_EVENTS }, "2026-03-01T15:00:00.000Z", 90);
    const s = report.suggestions.find((x) => x.setting === "SEASON_LEAD_DAYS")!;
    expect(s).toMatchObject({ current: 30, suggested: 39, sample: 20, wouldRaise: { current: 11, suggested: 2, of: 20 } });
  });

  it("marks the plan partial when a read reaches its cap", async () => {
    const { sales } = fixture();
    const memory = new InMemoryStore();
    const capped = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween") return async (_org: string, types: readonly string[], _from: string, _to: string, limit: number) => (!types.includes("sale.completed") ? [] : limit === 1 ? [sales[0]!] : Array.from({ length: limit }, (_, i) => ({ ...sales[4]!, id: `cap-${i}` })));
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const season = createSeasonPlan({ memory: capped, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    const plan = await season.report();
    expect(plan.status).toBe("partial");
    // The same order, 50,001 times in each read, is one order.
    expect(plan.lastSeason?.orders).toBe(1);
  });

  it("suggests SEASON_LEAD_DAYS from how far ahead of each peak season orders come in", async () => {
    const t = await start();
    await t.send(everything());
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), seasonLeadDays: 45, seasonCalendar: SEASON_EVENTS }, "2026-03-01T15:00:00.000Z", 365);
    const s = report.suggestions.find((x) => x.setting === "SEASON_LEAD_DAYS")!;
    // Leads before each peak: 1, 2, 4, 9, 13, 14, 15, 15, 20, 23, 24, 25 days.
    expect(s).toMatchObject({ current: 45, sample: 12 });
    expect(s.basis).toContain("plus the 14 days a reorder needs");
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 180);
    expect(empty.suggestions.find((x) => x.setting === "SEASON_LEAD_DAYS")).toMatchObject({ current: 45, suggested: null, sample: 0 });
  });
});
