import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, instanceCoverage, MEMO_MAX_EVENTS, RETAIL_DEPARTMENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import { coveredContext, createBrainApp, createMemoDesk, createMoneyList, createMoneyResults, inMemoryDiagnostics, instanceLimits, loadInstanceConfig, memoDeskContext, memoDeskProbe, readMemoDesk, readThresholdSuggestions, StaticDocumentationSource, SUPPORT_KEY_REFUSAL } from "../src/index.js";
import { at, ev, memoEvents, NOW, ORG, TZ } from "../../retail/test/memo-desk-fixture.js";

/**
 * The memo desk on a running instance: memo pieces from two vendors, with and without their own due-back days, sales,
 * a booking and a quote naming a piece, and owned stock, sent to POST /v1/events as the connectors write them, read
 * back through GET /v1/memo, ask, the brief, the money list and its results, the agents' context, report readiness and
 * threshold calibration, against the figures worked out by hand in packages/retail/test/memo-desk-fixture.ts. Every
 * reference is made up.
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
/** The fixture's events, with its quotes sent as the CRM's custom_quote.sent. */
const everything = () => {
  const e = memoEvents();
  const quotes = [
    ev("custom_quote.sent", "2026-12-11", { quoteId: "Q-1", leadId: "lead-1", amountCents: 150_000, sentAt: at("2026-12-11"), skus: ["M-3"] }, "example_crm"),
    ev("custom_quote.sent", "2026-12-12", { quoteId: "Q-2", leadId: "lead-2", amountCents: 20_000, sentAt: at("2026-12-12"), description: "Resize like M-30." }, "example_crm"),
  ];
  return [...e.stock, ...e.memos, ...e.sales, ...e.appointments, ...quotes];
};

/** Coverage with these integrations turned on, scheduled and synced just now. */
const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => async () => {
  const now = clock.now.toISOString();
  return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
};

type Options = { memory?: MemoryStore; memo?: false; coverage?: string[]; env?: Record<string, string>; stores?: { actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", ...(options.env ?? {}) });
  const hours = storeHours(TZ, "mon-sat 10:00-18:00; sun closed");
  const coverage = options.coverage ? covered(options.coverage, clock) : undefined;
  const memo = createMemoDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, settings: { termDays: config.MEMO_TERM_DAYS }, ...(coverage ? { coverage } : {}) });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(options.memo === false ? {} : { memo: () => memo.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    support: { instanceName: "Example Jewelers", version: "0.1.0", startedAt: new Date(NOW), retentionDays: 30, departments: [], enabledIntegrations: options.coverage ?? [], skipped: [], diagnostics: inMemoryDiagnostics(memory as InMemoryStore), now: () => clock.now },
    readiness: { setup: { settings: [], webhooks: {} }, departmentsExplicit: false, syncIntervalMinutes: 60, selfHosted: false },
    marketing: { storeHours: hours },
    moneyList,
    moneyResults,
    ...(options.memo === false ? {} : { memo }),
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
  return { call, send, clock, memory, memo, actions, resultStore };
}

const piece = (r: any, sku: string) => r.pieces.find((p: any) => p.sku === sku);
const memoOpps = (list: any) => list.items.flatMap((i: any) => i.opportunities).filter((o: any) => o.source === "memo_action");

describe("GET /v1/memo", () => {
  it("serves the desk worked out by hand", async () => {
    const t = await start();
    await t.send(everything());
    expect((t.memory as InMemoryStore).deadLetters).toEqual([]);
    const res = await t.call("GET", "/v1/memo");
    expect(res.status).toBe(200);
    const r = res.body.memo;
    expect(r.totals).toEqual({ pieces: 4, units: 4, costCents: 230_000, costUnknown: 0, vendors: 2, overdue: 1, dueSoon: 1, estimatedDue: 2, buy: 1, extend: 1, return: 2 });
    expect(r.pieces.map((p: any) => [p.sku, p.vendor, p.dueDay, p.dueFrom, p.daysLeft, p.decision, p.valueCents])).toEqual([
      ["M-2", "Example Memo Co", "2026-12-14", "term", -18, "return", 40_000],
      ["M-1", "Example Gem House", "2027-01-05", "system", 4, "buy", 150_000],
      ["M-3", "Example Gem House", "2027-02-15", "system", 45, "extend", null],
      ["M-4", "Example Memo Co", "2027-02-18", "term", 48, "return", 60_000],
    ]);
    // The quote reached the desk through the CRM's custom_quote.sent and its skus; the one naming "M-30" didn't count.
    expect(piece(r, "M-3").interest).toMatchObject({ appointments: 1, quotes: 1 });
    expect(r.sellThrough.owned).toEqual({ d90: { sold: 2, onHand: 1, rate: 0.667 }, d365: { sold: 3, onHand: 1, rate: 0.75 } });
    expect(r.value).toMatchObject({ marginGainedCents: 150_000, cashAvoidedCents: 100_000 });
    expect(res.body.coverage).toBeUndefined();
  });

  it("reads the same across a restart", async () => {
    const t = await start();
    await t.send(everything());
    const before = (await t.call("GET", "/v1/memo")).body.memo;
    const again = await start({ memory: t.memory, clock: t.clock });
    expect((await again.call("GET", "/v1/memo")).body.memo).toEqual(before);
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
    const res = await t.call("GET", "/v1/memo", undefined, SUPPORT);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/memo", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/memo", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/memo", {})).status, method).toBe(405);
    const none = await start({ memo: false });
    expect(await none.call("GET", "/v1/memo")).toEqual({ status: 503, body: { error: "the memo desk isn't set up on this instance" } });
  });

  it("withholds the desk when nothing that marks memo stock is connected, and says views aren't connected, never 0", async () => {
    const off = await start({ coverage: [] });
    const r = (await off.call("GET", "/v1/memo")).body;
    expect(r.coverage.state).toBe("not_connected");
    expect(r.memo.status).toBe("not_connected");
    expect(r.memo.totals.pieces).toBeNull();
    expect(r.memo.text).toMatch(/^Memo stock: not connected: a point-of-sale or inventory export that marks memo pieces, or supplier memo exports/);
    // The point of sale connected and synced: the desk stands, a piece's views aren't known, and say so.
    const pos = await start({ coverage: ["inventory_pos"] });
    await pos.send(everything());
    const p = (await pos.call("GET", "/v1/memo")).body;
    expect(p.coverage.state).toBe("synced");
    expect(p.memo.totals.pieces).toBe(4);
    expect(piece(p.memo, "M-2").interest.views).toBeNull();
    // No calendar or CRM connected: bookings and quotes aren't read, so they are unknown, not 0 and not counted.
    expect(p.memo.known).toMatchObject({ appointments: false, quotes: false });
    expect(piece(p.memo, "M-3").interest).toMatchObject({ appointments: null, quotes: null });
    expect(p.memo.viewsCoverage).toBe("Product views: not connected: Google Analytics. A memo piece's views are not known, not 0.");
    expect(p.memo.text).toContain(p.memo.viewsCoverage);
    // Nothing on memo from a connected, synced system: a real 0, said as one.
    const empty = await start({ coverage: ["inventory_pos"] });
    const e = (await empty.call("GET", "/v1/memo")).body.memo;
    expect(e.status).toBe("no_data");
    expect(e.text).toContain("Memo desk: 0 pieces have come in on memo, so there is nothing to buy or send back.");
  });

  it("says plainly nothing has come in on memo", async () => {
    const t = await start();
    const r = (await t.call("GET", "/v1/memo")).body.memo;
    expect(r.status).toBe("no_data");
    expect(r.text).toBe("Nothing has come in on memo yet.");
  });

  it("takes MEMO_TERM_DAYS for the estimate", async () => {
    const t = await start({ env: { MEMO_TERM_DAYS: "90" } });
    await t.send(everything());
    const r = (await t.call("GET", "/v1/memo")).body.memo;
    expect(r.settings.termDays).toBe(90);
    // M-2: 2026-10-15 + 90 = 2027-01-13, no longer overdue; M-1's own day is unchanged.
    expect([piece(r, "M-2").dueDay, piece(r, "M-2").state, piece(r, "M-1").dueDay]).toEqual(["2027-01-13", "due_soon", "2027-01-05"]);
    expect(piece(r, "M-2").dueLabel).toBe("due back 2027-01-13 (estimated: memo date + 90 days)");
  });
});

describe("the memo desk in config", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  it("bounds MEMO_TERM_DAYS (60, 7 to 365 whole days), and lists it for support", () => {
    expect(loadInstanceConfig(base).MEMO_TERM_DAYS).toBe(60);
    expect(loadInstanceConfig({ ...base, MEMO_TERM_DAYS: "7" }).MEMO_TERM_DAYS).toBe(7);
    expect(loadInstanceConfig({ ...base, MEMO_TERM_DAYS: "365" }).MEMO_TERM_DAYS).toBe(365);
    for (const bad of ["6", "366", "30.5", "lots"]) expect(() => loadInstanceConfig({ ...base, MEMO_TERM_DAYS: bad }), bad).toThrow(/MEMO_TERM_DAYS/);
    expect(instanceLimits(loadInstanceConfig({ ...base, MEMO_TERM_DAYS: "45" })).MEMO_TERM_DAYS).toEqual({ value: 45, default: 60, isDefault: false });
  });
});

describe("the memo desk in ask, the brief, the money list, the agents' context and readiness", () => {
  it("answers what memo is due back and which pieces to buy", async () => {
    const t = await start();
    await t.send(everything());
    const due = (await t.call("POST", "/v1/ask", { question: "What memo is due back?" })).body.answer;
    expect([due.intent, due.status]).toEqual(["memo", "answered"]);
    expect(due.text.split("\n")[0]).toBe("4 pieces on memo from 2 vendors, $2,300.00 at cost: 1 overdue, 1 due within 14 days; 1 to buy, 1 to ask to extend, 2 to send back.");
    expect(due.facts[0]).toMatchObject({ label: "pieces on memo", value: 4 });
    const buy = (await t.call("POST", "/v1/ask", { question: "Which memo pieces should we buy?" })).body.answer;
    expect(buy.intent).toBe("memo");
    expect(buy.text.split("\n")[0]).toBe("1 piece on memo to buy:");
    expect(buy.text).toContain("M-1 (M-1 piece) from Example Gem House");
    expect((await t.call("POST", "/v1/ask", { question: "How much should we buy for February?" })).body.answer.intent).toBe("open_to_buy");
    const none = await start({ memo: false });
    expect((await none.call("POST", "/v1/ask", { question: "What memo is due back?" })).body.answer.text).toBe("The memo desk isn't set up on this instance.");
  });

  it("puts pieces due within a week or overdue in the brief, and nothing when none are", async () => {
    const t = await start();
    await t.send(everything());
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(brief.memo).toMatchObject({ overdue: 1, dueThisWeek: 1, costCents: 140_000 });
    expect(brief.text).toContain("\nMemo due back\n1 overdue and 1 due back within 7 days on memo, $1,400.00 at cost.");
    // Earlier, before anything was due: no section.
    t.clock.now = new Date("2026-10-20T15:00:00.000Z");
    expect((await t.call("GET", "/v1/brief?date=2026-10-19")).body.brief.memo ?? null).toBeNull();
  });

  it("gives the money list its returns and conversions with stable ids, and follows each by the piece leaving memo", async () => {
    const t = await start();
    await t.send(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const opps = memoOpps(list);
    expect(opps.map((o: any) => [o.record.id, o.baseCents, o.valueCents])).toEqual([
      ["M-2|", 40_000, 40_000],
      ["M-1|", 150_000, 75_000],
    ]);
    const again = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    expect(memoOpps(again).map((o: any) => o.id)).toEqual(opps.map((o: any) => o.id));
    for (const o of opps) expect((await t.call("POST", `/v1/money-list/${o.id}/done`, { actor: "Sam" })).status).toBe(200);
    // The next day M-2 goes back and M-1 is received as the store's own; the day after, the results.
    t.clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    await t.send([
      { ...ev("inventory.adjusted", "2027-01-02", { sku: "M-2", delta: -1, reason: "returned_to_vendor" }), id: "m2-back", idempotencyKey: "m2-back" },
      { ...ev("inventory.received", "2027-01-02", { sku: "M-1", title: "M-1 piece", quantity: 1, costCents: 100_000, retailPriceCents: 250_000, category: "ring", onMemo: false }), id: "m1-bought", idempotencyKey: "m1-bought" },
    ]);
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(r.credited.map((c: any) => [c.source, c.record.id, c.outcome.kind, c.outcome.cents]).sort()).toEqual([
      ["memo_action", "M-1|", "memo_left", 0],
      ["memo_action", "M-2|", "memo_left", 0],
    ]);
    const desk = (await t.call("GET", "/v1/memo")).body.memo;
    expect(desk.pieces.map((p: any) => p.sku)).toEqual(["M-3", "M-4"]);
    expect(desk.left).toEqual({ sold: 0, bought: 2, returned: 2 });
    // A restart reads the same.
    const restarted = await start({ memory: t.memory, stores: { actions: t.actions, results: t.resultStore }, clock: t.clock });
    expect((await restarted.call("GET", "/v1/money-list/results")).body.results.credited).toEqual(r.credited);
  });

  it("gives Slack agents the desk for a memo question, and the coverage line when nothing marks memo stock", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = memoDeskContext(t.memo);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("What's overdue on memo?"))!;
    expect(text.split("\n")[0]).toBe("4 pieces on memo from 2 vendors, $2,300.00 at cost: 1 overdue, 1 due within 14 days; 1 to buy, 1 to ask to extend, 2 to send back.");
    expect(text).not.toContain("@example.test");
    const withViews = memoDeskContext(t.memo, covered(["inventory_pos"], t.clock));
    expect(await withViews("What's overdue on memo?")).toContain("A memo piece's views are not known, not 0.");
    const missing = coveredContext("memo", covered([], t.clock), ctx);
    expect(await missing("What's overdue on memo?")).toMatch(/^Memo stock: not connected/);
  });

  it("probes its readiness: due-back days known, costs, views and open to buy", async () => {
    const t = await start();
    await t.send(everything());
    const probe = memoDeskProbe((await t.call("GET", "/v1/memo")).body.memo, undefined);
    expect(probe.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([
      ["coverage", "not_applicable", null],
      ["due_dates", "warn", 0.5],
      ["costs", "pass", 1],
      ["views", "warn", 0],
      ["open_to_buy", "warn", 0],
    ]);
    expect(probe.valueCents).toBe(250_000);
    const empty = memoDeskProbe((await (await start()).call("GET", "/v1/memo")).body.memo, undefined);
    expect(empty.inputs.filter((i) => i.id === "due_dates" || i.id === "costs").map((i) => i.status)).toEqual(["not_applicable", "not_applicable"]);
    const readiness = (await t.call("GET", "/v1/readiness/reports")).body.reports.reports.find((x: any) => x.id === "memo_desk");
    expect(readiness).toMatchObject({ name: "Memo desk", route: "GET /v1/memo", doc: "docs/memo-desk.md" });
  });
});

describe("the memo desk's reads", () => {
  it("says partial when a read reaches its cap", async () => {
    // A store with more sales than the desk reads: the read asks for one past the cap, and the desk says it is partial.
    const limits: number[] = [];
    const memory = {
      async eventsBetween(_org: string, types: readonly string[], _from: string, _to: string, limit: number) {
        limits.push(limit);
        if (types.includes("inventory.received")) return [{ ...ev("inventory.received", "2026-12-20", { sku: "M-4", quantity: 1, costCents: 60_000, category: "ring", memoVendor: "Example Memo Co", onMemo: true }), organizationId: ORG }];
        if (!types.includes("sale.completed") || limit === 1) return [];
        return Array.from({ length: limit }, (_, i) => ({ id: `s-${i}`, organizationId: ORG, source: "square", type: "sale.completed", occurredAt: "2026-12-01T17:00:00.000Z", receivedAt: "2026-12-01T17:00:00.000Z", idempotencyKey: `s-${i}`, payload: { saleId: `s-${i}`, lines: [] } }));
      },
      async recentSignals() {
        return [];
      },
    } as unknown as MemoryStore;
    const desk = await readMemoDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    expect(limits).toContain(MEMO_MAX_EVENTS + 1);
    expect(desk.status).toBe("partial");
  });
});

describe("MEMO_TERM_DAYS's threshold calibration", () => {
  it("suggests the short tail of the vendors' own terms", async () => {
    const t = await start();
    // 20 memo lines, terms of 30 to 87 days (3 apart): the 10th percentile (nearest rank, the 2nd) is 33 days.
    const lines: StoredEvent[] = [];
    for (let i = 0; i < 20; i++) {
      const day = new Date(Date.parse("2026-09-01T17:00:00.000Z") + i * DAY).toISOString().slice(0, 10);
      const due = new Date(Date.parse(`${day}T00:00:00Z`) + (30 + 3 * i) * DAY).toISOString().slice(0, 10);
      lines.push({ ...ev("memo.received", day, { memoId: `T-${i}`, vendorId: "Example Memo Co", sku: `T-${i}`, costCents: 1_000, dueBack: due }, "supplier_invoices"), id: `t-${i}`, idempotencyKey: `t-${i}` });
    }
    await t.send(lines);
    const settings = { storeHours: storeHours(TZ), memoTermDays: 60, memoTerms: (from: string, to: string) => t.memo.termDays(from, to) };
    const report = await readThresholdSuggestions(t.memory, ORG, settings, NOW, 180);
    const s = report.suggestions.find((x) => x.setting === "MEMO_TERM_DAYS")!;
    expect(s).toMatchObject({ unit: "days", current: 60, suggested: 33, change: "lower", sample: 20, distribution: { median: 57, max: 87, p10: 33 } });
    // At 60, 10 of the 20 memos (30 to 57 days) ran shorter than the estimate would put them; at 33, 1 (30 days).
    expect(s.wouldRaise).toMatchObject({ current: 10, suggested: 1, of: 20 });
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 180);
    expect(empty.suggestions.find((x) => x.setting === "MEMO_TERM_DAYS")).toMatchObject({ current: 60, suggested: null, sample: 0 });
  });
});
