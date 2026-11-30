import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrainPipeline,
  InMemoryDashboardStore,
  InMemoryStore,
  MAX_DASHBOARDS,
  runSync,
  type ClaudeClient,
  type Connector,
  type DashboardStore,
  type EventEnvelope,
  type MemoryStore,
  type SourceBatch,
} from "@karatos/core";
import { loadMigrations, migrate, PostgresDashboardStore, PostgresMemoryStore, type SqlClient } from "@karatos/store-postgres";
import type { ClaudeViewComposer } from "@karatos/retail";
import {
  createBrainApp,
  createDashboardRefresher,
  createDashboardService,
  createSyncRunner,
  DASHBOARD_MAX_BODY_BYTES,
  instanceViewComposer,
  SUPPORT_KEY_REFUSAL,
  StaticDocumentationSource,
  type BrainDashboardOptions,
  type SyncRunOutcome,
} from "../src/index.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
const newKey = (prefix: string) => `${prefix}${randomBytes(32).toString("hex")}`;
const KEY = newKey("i");
const SUPPORT_KEY = newKey("s");
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../supabase/migrations", import.meta.url));
// Friday 2026-11-20, 10:00 in New York.
const NOW = new Date("2026-11-20T15:00:00.000Z");
const ALL_DEPARTMENTS = ["sales", "inventory", "repairs", "finance", "clienteling", "custom_orders", "bench"];

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

let seq = 0;
function saleEvent(totalCents: number, occurredAt: string, source = "shopify", channel = "online"): EventEnvelope {
  const id = `sale_${++seq}`;
  return {
    id,
    organizationId: ORG,
    source,
    type: "sale.completed",
    occurredAt,
    receivedAt: occurredAt,
    idempotencyKey: `${source}:${id}`,
    payload: { saleId: id, channel, totalCents, lines: [{ sku: "R1", quantity: 1, unitPriceCents: totalCents }], payments: [{ method: "card", amountCents: totalCents }] },
  };
}

interface Started {
  call: (method: string, path: string, body?: unknown, auth?: string | false) => Promise<{ status: number; body: any }>;
  memory: MemoryStore;
  store: DashboardStore;
}

async function start(options: { memory?: MemoryStore; store?: DashboardStore; dashboards?: Partial<BrainDashboardOptions> | false } = {}): Promise<Started> {
  const memory = options.memory ?? new InMemoryStore();
  const store = options.store ?? new InMemoryDashboardStore();
  let n = 0;
  const app = createBrainApp({
    pipeline: new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]) }),
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT_KEY,
    brief: { timeZone: TZ, now: () => NOW },
    ...(options.dashboards === false ? {} : { dashboards: { store, departments: ALL_DEPARTMENTS, newId: () => `dash_${++n}`, ...options.dashboards } }),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, auth: string | false = KEY) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (auth !== false) headers.authorization = `Bearer ${auth}`;
    const res = await fetch(base + path, { method, headers, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  return { call, memory, store };
}

const GROSS = { version: 1, title: "Gross sales", measures: ["gross_sales"], period: { kind: "relative", name: "this_week" }, grain: "total", chart: "number" };

describe("views over HTTP", () => {
  it("builds a view from a question and works it out from synced events", async () => {
    const { call, memory } = await start();
    await memory.appendEvent(saleEvent(10_000, "2026-11-16T15:00:00.000Z"));
    await memory.appendEvent(saleEvent(2500, "2026-11-17T15:00:00.000Z", "square", "store"));
    const res = await call("POST", "/v1/views", { question: "gross sales by channel this week" });
    expect(res.status).toBe(200);
    expect(res.body.view).toMatchObject({ source: "rules", question: "gross sales by channel this week", spec: { measures: ["gross_sales"], dimension: "channel", chart: "bar" } });
    expect(res.body.result.totals).toEqual({ gross_sales: 12_500 });
    expect(res.body.result.rows.map((r: any) => [r.key, r.values.gross_sales, r.systems])).toEqual([
      ["online", 10_000, ["shopify"]],
      ["store", 2500, ["square"]],
    ]);
    expect(res.body.result.period.label).toBe("this week (2026-11-16 to 2026-11-20)");
  });

  it("counts an event dated later today, as the day under way", async () => {
    const { call, memory } = await start();
    // An hour after now, still today in New York: synced, and in this week.
    await memory.appendEvent(saleEvent(700, "2026-11-20T16:00:00.000Z"));
    const res = await call("POST", "/v1/views/evaluate", { spec: GROSS });
    expect(res.status).toBe(200);
    expect(res.body.result.totals).toEqual({ gross_sales: 700 });
  });

  it("says why the organization's data can't answer a view, never zeros", async () => {
    const { call } = await start();
    const res = await call("POST", "/v1/views", { question: "open repairs by status" });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/^this organization's data can't answer that view yet: nothing has synced for open repairs yet/);
    expect(res.body.problems).toEqual([expect.objectContaining({ measure: "open_repairs", code: "no_data" })]);
    expect(res.body.view.spec.measures).toEqual(["open_repairs"]);
  });

  it("says when a department is turned off", async () => {
    const { call, memory } = await start({ dashboards: { departments: ["sales"] } });
    await memory.appendEvent({ ...saleEvent(1, "2026-11-16T15:00:00.000Z"), type: "repair.received", payload: { ticketId: "T1" } });
    const res = await call("POST", "/v1/views", { question: "repairs this week" });
    expect(res.status).toBe(422);
    expect(res.body.problems).toEqual([expect.objectContaining({ code: "department_off" })]);
  });

  it("answers a question it can't read with 422 and examples, and a malformed body with 400", async () => {
    const { call } = await start();
    const res = await call("POST", "/v1/views", { question: "what's the weather" });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/^I couldn't tell what to show/);
    expect(res.body.details.examples.length).toBeGreaterThan(0);
    expect((await call("POST", "/v1/views", { question: "sales on 11/12" })).body.error).toMatch(/^I couldn't read the period/);
    expect((await call("POST", "/v1/views", { question: "" })).status).toBe(400);
    expect((await call("POST", "/v1/views", { question: "x".repeat(501) })).status).toBe(400);
    expect((await call("POST", "/v1/views", { question: "sales", sql: "select 1" })).status).toBe(400);
    expect((await call("POST", "/v1/views", "not json")).status).toBe(400);
    expect((await call("POST", "/v1/views", { question: "x".repeat(DASHBOARD_MAX_BODY_BYTES) })).status).toBe(413);
  });

  it("works out a spec sent by hand, checked the same way", async () => {
    const { call, memory } = await start();
    await memory.appendEvent(saleEvent(4000, "2026-11-18T15:00:00.000Z"));
    const ok = await call("POST", "/v1/views/evaluate", { spec: GROSS });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ view: { spec: GROSS }, result: { totals: { gross_sales: 4000 } } });
    const bad = await call("POST", "/v1/views/evaluate", { spec: { ...GROSS, measures: ["drop table events"] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("the view spec isn't valid");
    expect(bad.body.details[0].message).toMatch(/^measures\.0:/);
    const future = await call("POST", "/v1/views/evaluate", { spec: { ...GROSS, period: { kind: "fixed", from: "2026-12-01", to: "2026-12-02" } } });
    expect(future.status).toBe(422);
    expect(future.body.problems).toEqual([{ measure: "period", code: "period", message: "the period can't be read: 2026-12-01 hasn't come yet in the store's time zone (today is 2026-11-20)" }]);
    expect((await call("POST", "/v1/views/evaluate", { question: "x" })).status).toBe(400);
  });

  it("lists the catalog with what this organization's data can answer now", async () => {
    const { call, memory } = await start({ dashboards: { departments: ["sales", "repairs"] } });
    await memory.appendEvent(saleEvent(1, "2026-11-16T15:00:00.000Z"));
    const res = await call("GET", "/v1/views/catalog");
    expect(res.status).toBe(200);
    const by = Object.fromEntries(res.body.measures.map((m: any) => [m.id, m]));
    expect(by.gross_sales).toMatchObject({ available: true, latestEventAt: "2026-11-16T15:00:00.000Z" });
    expect(by.open_repairs).toMatchObject({ available: false, unavailable: "no_data", latestEventAt: null });
    expect(by.open_repairs.connect.length).toBeGreaterThan(0);
    expect(by.payouts).toMatchObject({ available: false, unavailable: "department_off" });
    expect(res.body.claude).toBe(false);
    expect(res.body.examples.length).toBeGreaterThan(0);
  });

  it("answers 503 when dashboards aren't set up", async () => {
    const { call } = await start({ dashboards: false });
    for (const [method, path, body] of [
      ["GET", "/v1/views/catalog"],
      ["POST", "/v1/views", { question: "sales" }],
      ["GET", "/v1/dashboards"],
      ["POST", "/v1/dashboards", { name: "x", views: [{ question: "sales" }] }],
    ] as const) {
      const res = await call(method, path, body);
      expect(res.status, path).toBe(503);
      expect(res.body.error).toBe("dashboards aren't set up on this instance");
    }
  });
});

describe("views built by Claude (mocked)", () => {
  const usage = { inputTokens: 900, outputTokens: 120, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
  const composer = (result: Awaited<ReturnType<ClaudeViewComposer["compose"]>>, seen: string[] = []): Pick<ClaudeViewComposer, "compose"> => ({
    compose: async (question) => {
      seen.push(question);
      return result;
    },
  });

  it("is asked only when the words don't match, and its view is checked and worked out like any other", async () => {
    const seen: string[] = [];
    const { call, memory } = await start({ dashboards: { composer: composer({ status: "built", spec: GROSS as any, model: "claude-test", usage }, seen) } });
    await memory.appendEvent(saleEvent(700, "2026-11-19T15:00:00.000Z"));
    // Matched by its words: Claude isn't asked.
    expect((await call("POST", "/v1/views", { question: "gross sales this week" })).body.view.source).toBe("rules");
    expect(seen).toEqual([]);
    const res = await call("POST", "/v1/views", { question: "how is the shop doing money-wise?" });
    expect(res.status).toBe(200);
    expect(res.body.view).toMatchObject({ source: "claude", model: { name: "claude-test", inputTokens: 900, outputTokens: 120 } });
    expect(res.body.result.totals).toEqual({ gross_sales: 700 });
    expect(seen).toEqual(["how is the shop doing money-wise?"]);
    expect((await call("GET", "/v1/views/catalog")).body.claude).toBe(true);
  });

  it("says why when Claude finds nothing or fails, and never asks it about a period it can't read", async () => {
    const seen: string[] = [];
    const declined = await start({ dashboards: { composer: composer({ status: "declined", reason: "No weather in the catalog.", model: "m", usage }, seen) } });
    const res = await declined.call("POST", "/v1/views", { question: "weather" });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/Claude found nothing in the catalog for it: No weather in the catalog\.\.$/);
    expect((await declined.call("POST", "/v1/views", { question: "sales on 11/12" })).body.error).toMatch(/^I couldn't read the period/);
    expect(seen).toEqual(["weather"]);
    const failed = await start({ dashboards: { composer: composer({ status: "failed", reason: "Claude didn't answer in time" }) } });
    expect((await failed.call("POST", "/v1/views", { question: "weather" })).body.error).toMatch(/Claude didn't answer in time\.$/);
  });

  it("is on only with CLAUDE_REASONER and a key, which is never returned", async () => {
    const settings = { CLAUDE_REASONER: true, CLAUDE_REASONER_MAX_TOKENS: 40_000, CLAUDE_REASONER_TIMEOUT_SECONDS: 30 };
    expect(instanceViewComposer({ ...settings, CLAUDE_REASONER: false }, { ANTHROPIC_API_KEY: "k" })).toEqual({ composer: null, status: expect.stringContaining("CLAUDE_REASONER is not on") });
    expect(instanceViewComposer(settings, { ANTHROPIC_API_KEY: " " })).toEqual({ composer: null, status: expect.stringContaining("ANTHROPIC_API_KEY is not set") });
    const keys: string[] = [];
    const reply: ClaudeClient = async () => ({ text: "{}", stopReason: "end_turn", model: "m", usage });
    const on = instanceViewComposer(settings, { ANTHROPIC_API_KEY: "test-key-value" }, { makeClient: (key) => (keys.push(key), reply) });
    expect(on.composer).not.toBeNull();
    expect(keys).toEqual(["test-key-value"]);
    expect(on.status).not.toContain("test-key-value");
    expect(await on.composer!.compose("x", { now: NOW, timeZone: TZ })).toEqual({ status: "failed", reason: "Claude's answer wasn't a view spec" });
    // The default client is the Anthropic SDK's; building it sends nothing.
    expect(instanceViewComposer(settings, { ANTHROPIC_API_KEY: "test-key-value" }).composer).not.toBeNull();
  });
});

describe("saved dashboards over HTTP", () => {
  it("creates a dashboard from questions and specs, works it out, and lists, reads, renames and deletes it", async () => {
    const { call, memory } = await start();
    await memory.appendEvent(saleEvent(5000, "2026-11-18T15:00:00.000Z"));
    const created = await call("POST", "/v1/dashboards", { name: "Weekly", views: [{ question: "gross sales this week" }, { spec: GROSS }, { question: "open repairs" }] });
    expect(created.status).toBe(201);
    const d = created.body.dashboard;
    expect(d).toMatchObject({ id: "dash_1", name: "Weekly", version: 1, refreshedAt: NOW.toISOString(), stale: false });
    expect(d.views.map((v: any) => [v.source, v.status])).toEqual([
      ["rules", "ok"],
      ["spec", "ok"],
      ["rules", "unanswerable"],
    ]);
    expect(d.views[0].question).toBe("gross sales this week");
    expect(d.views[0].result.totals).toEqual({ gross_sales: 5000 });
    expect(d.views[2].problems[0].code).toBe("no_data");

    const list = await call("GET", "/v1/dashboards");
    expect(list.body.dashboards).toEqual([{ id: "dash_1", name: "Weekly", version: 1, views: 3, updatedAt: NOW.toISOString(), refreshedAt: NOW.toISOString(), failedViews: 1 }]);
    expect((await call("GET", "/v1/dashboards/dash_1")).body.dashboard).toEqual(d);

    const renamed = await call("PATCH", "/v1/dashboards/dash_1", { name: "Week", version: 1 });
    expect(renamed.status).toBe(200);
    expect(renamed.body.dashboard).toMatchObject({ name: "Week", version: 2, stale: false });
    expect(renamed.body.dashboard.views.map((v: any) => v.id)).toEqual(d.views.map((v: any) => v.id));

    // Keep the first view by id, drop the others, add one.
    const changed = await call("PATCH", "/v1/dashboards/dash_1", { views: [{ id: d.views[0].id }, { question: "sales count this week" }] });
    expect(changed.body.dashboard.views.map((v: any) => v.status)).toEqual(["ok", "ok"]);
    expect(changed.body.dashboard.views[0].id).toBe(d.views[0].id);
    expect(changed.body.dashboard.views[1].result.totals).toEqual({ sales_count: 1 });

    expect((await call("DELETE", "/v1/dashboards/dash_1")).body).toEqual({ deleted: true });
    expect((await call("DELETE", "/v1/dashboards/dash_1")).status).toBe(404);
    expect((await call("GET", "/v1/dashboards/dash_1")).status).toBe(404);
    expect((await call("GET", "/v1/dashboards")).body.dashboards).toEqual([]);
  });

  it("rejects a dashboard whose view can't be built, saving nothing", async () => {
    const { call, store } = await start();
    const res = await call("POST", "/v1/dashboards", { name: "x", views: [{ question: "sales this week" }, { question: "weather" }] });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatch(/^views\.1: I couldn't tell what to show/);
    const bad = await call("POST", "/v1/dashboards", { name: "x", views: [{ spec: { ...GROSS, chart: "pie" } }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("views.0: the view spec isn't valid");
    expect(await store.list(ORG, 50)).toEqual([]);
  });

  it("checks the body of a create and a change", async () => {
    const { call } = await start();
    expect((await call("POST", "/v1/dashboards", { name: "", views: [{ spec: GROSS }] })).status).toBe(400);
    expect((await call("POST", "/v1/dashboards", { name: "x", views: [] })).status).toBe(400);
    expect((await call("POST", "/v1/dashboards", { name: "x", views: Array.from({ length: 13 }, () => ({ spec: GROSS })) })).status).toBe(400);
    expect((await call("POST", "/v1/dashboards", { name: "x", views: [{ spec: GROSS, question: "sales" }] })).status).toBe(400);
    await call("POST", "/v1/dashboards", { name: "x", views: [{ spec: GROSS }] });
    expect((await call("PATCH", "/v1/dashboards/dash_1", {})).body.details[0].message).toBe("send a name, views or both");
    expect((await call("PATCH", "/v1/dashboards/dash_1", { views: [{ id: "view_nope" }] })).body.error).toBe("views.0: this dashboard has no view view_nope");
    const id = (await call("GET", "/v1/dashboards/dash_1")).body.dashboard.views[0].id;
    expect((await call("PATCH", "/v1/dashboards/dash_1", { views: [{ id }, { id }] })).body.error).toBe(`views.1: view ${id} is listed twice`);
    expect((await call("PATCH", "/v1/dashboards/dash_2", { name: "y" })).status).toBe(404);
    expect((await call("POST", "/v1/dashboards/dash_2/refresh")).status).toBe(404);
    expect((await call("GET", "/v1/dashboards?limit=0")).status).toBe(400);
    expect((await call("GET", "/v1/dashboards?limit=abc")).status).toBe(400);
    expect((await call("GET", `/v1/dashboards?limit=${MAX_DASHBOARDS + 1}`)).status).toBe(400);
    expect((await call("GET", "/v1/dashboards?limit=1")).body.dashboards).toHaveLength(1);
    expect((await call("GET", "/v1/dashboards/%E0%A4%A")).status).toBe(400);
  });

  it("rejects a change made against an old version with 409", async () => {
    const { call } = await start();
    await call("POST", "/v1/dashboards", { name: "x", views: [{ spec: GROSS }] });
    await call("PATCH", "/v1/dashboards/dash_1", { name: "y" });
    const res = await call("PATCH", "/v1/dashboards/dash_1", { name: "z", version: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("the dashboard changed since version 1; it is at version 2");
  });

  it("keeps an organization to its cap", async () => {
    const store = new InMemoryDashboardStore();
    const { call } = await start({ store });
    for (let i = 0; i < MAX_DASHBOARDS; i++) expect((await call("POST", "/v1/dashboards", { name: `d${i}`, views: [{ spec: GROSS }] })).status).toBe(201);
    const res = await call("POST", "/v1/dashboards", { name: "one too many", views: [{ spec: GROSS }] });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(`an organization keeps at most ${MAX_DASHBOARDS} dashboards; delete one first`);
  });

  it("marks a dashboard stale when it changed after its last refresh", async () => {
    const { call, store } = await start();
    const created = await call("POST", "/v1/dashboards", { name: "Weekly", views: [{ spec: GROSS }] });
    expect(created.body.dashboard.stale).toBe(false);
    await store.update(ORG, "dash_1", null, { name: "Changed", views: [{ id: "view_x", spec: GROSS, source: "spec" }], updatedAt: NOW.toISOString() });
    const read = (await call("GET", "/v1/dashboards/dash_1")).body.dashboard;
    expect(read).toMatchObject({ name: "Changed", version: 2, refreshedAt: NOW.toISOString(), stale: true });
    expect(read.views.map((v: any) => [v.id, v.status])).toEqual([["view_x", "pending"]]);
  });

  it("refreshes one dashboard on request", async () => {
    const { call, memory } = await start();
    await call("POST", "/v1/dashboards", { name: "x", views: [{ spec: GROSS }] });
    expect((await call("GET", "/v1/dashboards/dash_1")).body.dashboard.views[0].status).toBe("unanswerable");
    await memory.appendEvent(saleEvent(900, "2026-11-19T15:00:00.000Z"));
    const res = await call("POST", "/v1/dashboards/dash_1/refresh");
    expect(res.body.dashboard.views[0]).toMatchObject({ status: "ok", result: { totals: { gross_sales: 900 } } });
  });
});

describe("dashboards: who can reach them", () => {
  it("turns the support key down on every dashboards route, before it does anything", async () => {
    const { call, store } = await start();
    for (const [method, path] of [
      ["GET", "/v1/views/catalog"],
      ["POST", "/v1/views"],
      ["POST", "/v1/views/evaluate"],
      ["GET", "/v1/dashboards"],
      ["POST", "/v1/dashboards"],
      ["GET", "/v1/dashboards/dash_1"],
      ["PATCH", "/v1/dashboards/dash_1"],
      ["DELETE", "/v1/dashboards/dash_1"],
      ["POST", "/v1/dashboards/dash_1/refresh"],
    ] as const) {
      const res = await call(method, path, method === "GET" ? undefined : { name: "x", views: [{ spec: GROSS }] }, SUPPORT_KEY);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
      expect((await call(method, path, undefined, false)).status, `${method} ${path}`).toBe(401);
    }
    expect(await store.list(ORG, 50)).toEqual([]);
  });
});

describe("dashboards: refreshing after each sync", () => {
  const outcome = (ingested: number, error?: string): SyncRunOutcome => ({
    id: "shopify",
    mode: "incremental",
    ...(error ? { error } : { report: { ingested, duplicates: 0, deadLettered: 0, batches: 1 } as any }),
  });

  it("refreshes after a round that brought new events, and not after an empty or failed one", async () => {
    let calls = 0;
    const lines: string[] = [];
    const r = createDashboardRefresher({ refreshAll: async () => (calls++, { dashboards: 2, failed: calls === 2 ? 1 : 0 }), log: (l) => lines.push(l) });
    expect(r.afterSync([outcome(0), outcome(0, "Error: down")])).toBeNull();
    expect(r.afterSync([])).toBeNull();
    expect(calls).toBe(0);
    expect(r.lastRefreshedAt()).toBeNull();
    await r.afterSync([outcome(0), outcome(3)]);
    expect(calls).toBe(1);
    expect(r.lastRefreshedAt()).not.toBeNull();
    await r.trigger();
    expect(lines).toEqual(["dashboards: 2 refreshed", "dashboards: 2 refreshed, 1 failed"]);
  });

  it("never runs two refreshes at once, and a burst costs one more at most", async () => {
    let calls = 0;
    let active = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const r = createDashboardRefresher({
      refreshAll: async () => {
        calls++;
        active++;
        most = Math.max(most, active);
        await new Promise<void>((res) => releases.push(res));
        active--;
        return { dashboards: 0, failed: 0 };
      },
      log: () => {},
    });
    const first = r.trigger();
    const second = r.trigger();
    const third = r.trigger();
    expect(second).toBe(third);
    releases.shift()!();
    await first;
    await new Promise((res) => setTimeout(res, 0));
    releases.shift()!();
    await second;
    expect(calls).toBe(2);
    expect(most).toBe(1);
  });

  it("logs a failed refresh by its error's name only", async () => {
    const lines: string[] = [];
    const err = new TypeError("detail that could hold data");
    const r = createDashboardRefresher({ refreshAll: async () => Promise.reject(err), log: (l) => lines.push(l) });
    await r.trigger();
    expect(lines).toEqual(["dashboards: refresh failed (TypeError)"]);
  });

  it("is told by the sync runner, and saved dashboards then show the new events", async () => {
    const memory = new InMemoryStore();
    const store = new InMemoryDashboardStore();
    const { call } = await start({ memory, store });
    await memory.appendEvent(saleEvent(1000, "2026-11-16T15:00:00.000Z"));
    await call("POST", "/v1/dashboards", { name: "x", views: [{ spec: GROSS }] });
    expect((await call("GET", "/v1/dashboards/dash_1")).body.dashboard.views[0].result.totals).toEqual({ gross_sales: 1000 });

    let round = 0;
    const later = saleEvent(2000, "2026-11-19T15:00:00.000Z");
    const connector: Connector = {
      source: "shopify",
      async *historicalImport(): AsyncIterable<SourceBatch> {
        yield { events: [later], cursor: "h1" };
      },
      async *incrementalSync(): AsyncIterable<SourceBatch> {
        yield { events: [later], cursor: "i1" };
      },
    };
    const service = createDashboardService({ store, memory, organizationId: ORG, timeZone: TZ, departments: ALL_DEPARTMENTS, now: () => new Date(NOW.getTime() + ++round * 60_000), log: () => {} });
    const refresher = createDashboardRefresher({ refreshAll: () => service.refreshAll(), log: () => {} });
    const pending: Promise<void>[] = [];
    const sync = createSyncRunner({
      connectors: [{ id: "shopify", make: async () => connector }],
      pipeline: new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]) }),
      memory,
      organizationId: ORG,
      intervalMs: 60_000,
      log: () => {},
      sync: (options) => runSync({ ...options, sleep: async () => {} }),
      afterRound: (outcomes) => {
        const p = refresher.afterSync(outcomes);
        if (p) pending.push(p);
      },
    });
    await sync.runOnce();
    await Promise.all(pending);
    expect(pending).toHaveLength(1);
    const after = (await call("GET", "/v1/dashboards/dash_1")).body.dashboard;
    expect(after.views[0].result.totals).toEqual({ gross_sales: 3000 });
    expect(Date.parse(after.refreshedAt)).toBeGreaterThan(NOW.getTime());
    // The same event again brings nothing new, so nothing is refreshed.
    await sync.runOnce();
    expect(pending).toHaveLength(1);
  });

  it("refreshes every dashboard, logging one that fails and going on", async () => {
    const memory = new InMemoryStore();
    const store = new InMemoryDashboardStore();
    const lines: string[] = [];
    const service = createDashboardService({ store, memory, organizationId: ORG, timeZone: TZ, departments: ALL_DEPARTMENTS, now: () => NOW, log: (l) => lines.push(l) });
    await service.create("a", [{ spec: GROSS }]);
    await service.create("b", [{ spec: GROSS }]);
    const broken = Object.create(store) as InMemoryDashboardStore;
    let first = true;
    broken.saveResults = async (...args) => {
      if (first) {
        first = false;
        throw new RangeError("x");
      }
      return store.saveResults(...args);
    };
    const flaky = createDashboardService({ store: broken, memory, organizationId: ORG, timeZone: TZ, departments: ALL_DEPARTMENTS, now: () => NOW, log: (l) => lines.push(l) });
    expect(await flaky.refreshAll()).toEqual({ dashboards: 2, failed: 1 });
    expect(lines.some((l) => /couldn't be refreshed \(RangeError\)$/.test(l))).toBe(true);
  });

  it("marks a view failed, by its error's name, when the store can't be read, and leaves results of a changed dashboard alone", async () => {
    const memory = new InMemoryStore();
    const failing = Object.create(memory) as InMemoryStore;
    failing.eventsBetween = async () => {
      throw new SyntaxError("raw detail");
    };
    await memory.appendEvent(saleEvent(1, "2026-11-16T15:00:00.000Z"));
    const store = new InMemoryDashboardStore();
    const lines: string[] = [];
    const service = createDashboardService({ store, memory: failing, organizationId: ORG, timeZone: TZ, departments: ALL_DEPARTMENTS, now: () => NOW, log: (l) => lines.push(l) });
    const d = await service.create("a", [{ spec: GROSS }]);
    expect(d.results).toEqual([{ viewId: d.views[0]!.id, status: "failed", error: "the view couldn't be worked out (SyntaxError)" }]);
    expect(lines).toEqual(["dashboards: a view couldn't be worked out (SyntaxError)"]);

    // A refresh that finishes after the dashboard changed keeps the change's results.
    const racing = Object.create(store) as InMemoryDashboardStore;
    racing.saveResults = async (org, id, version, results, at) => {
      await store.update(org, id, null, { name: "changed", views: d.views, updatedAt: NOW.toISOString() });
      return store.saveResults(org, id, version, results, at);
    };
    const raced = createDashboardService({ store: racing, memory, organizationId: ORG, timeZone: TZ, departments: ALL_DEPARTMENTS, now: () => NOW, log: () => {} });
    const out = await raced.refresh(d.id);
    expect(out).toMatchObject({ name: "changed", version: 2, refreshedVersion: 1 });
  });
});

describe("dashboards: kept in Postgres over a restart", () => {
  async function database(): Promise<SqlClient> {
    const db = new PGlite();
    const client: SqlClient = {
      async query<T>(text: string, params?: unknown[]) {
        if (!params?.length) return { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] };
        return { rows: (await db.query<T>(text, params)).rows };
      },
    };
    await migrate(client, await loadMigrations(MIGRATIONS_DIR));
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
    return client;
  }

  it("serves a saved dashboard and its last results from a new instance on the same database", async () => {
    const client = await database();
    const memory = new PostgresMemoryStore(client);
    await memory.appendEvent(saleEvent(4200, "2026-11-17T15:00:00.000Z"));
    const first = await start({ memory, store: new PostgresDashboardStore(client) });
    const created = await first.call("POST", "/v1/dashboards", { name: "Weekly", views: [{ question: "gross sales by channel this week" }] });
    expect(created.status).toBe(201);
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));

    // A restart: a new app, a new store, the same database.
    const second = await start({ memory: new PostgresMemoryStore(client), store: new PostgresDashboardStore(client) });
    const read = await second.call("GET", "/v1/dashboards/dash_1");
    expect(read.status).toBe(200);
    expect(read.body.dashboard).toEqual(created.body.dashboard);
    expect(read.body.dashboard.views[0].result.totals).toEqual({ gross_sales: 4200 });
  });
});
