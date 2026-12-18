import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryLeadStore, InMemoryStore, InMemoryWorkStore, type Lead, type LeadStore, type MemoryStore } from "@karatos/core";
import { combineDepartments, RETAIL_DEPARTMENTS, storeHours } from "@karatos/retail";
import { loadMigrations, migrate, PostgresLeadStore, PostgresMemoryStore, type SqlClient } from "@karatos/store-postgres";
import {
  createBrainApp,
  createLeadDesk,
  instanceLeadDeskSettings,
  LEAD_CLOSE_MAX_BODY_BYTES,
  LEAD_REFRESH_MS,
  leadDeskContext,
  LeadDeskError,
  loadInstanceConfig,
  pastDueSignal,
  readDailyBrief,
  StaticDocumentationSource,
} from "../src/index.js";

/**
 * The lead desk on a running instance: worked out from what was ingested,
 * merged with what was saved, served at /v1/leads, in the brief, in ask and
 * as a task. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
// Wednesday 2026-11-18, 10:00 in New York, when the store opens.
const OPEN = "2026-11-18T15:00:00.000Z";
const at = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
const ref = (name: string) => `form_customer:${name}`;

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function postgres(): Promise<{ memory: MemoryStore; leads: LeadStore }> {
  const db = new PGlite();
  const client: SqlClient = {
    async query<T>(text: string, params?: unknown[]) {
      if (!params?.length) return { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] };
      return { rows: (await db.query<T>(text, params)).rows };
    },
  };
  await migrate(client, await loadMigrations(new URL("../../../supabase/migrations", import.meta.url).pathname));
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
  return { memory: new PostgresMemoryStore(client), leads: new PostgresLeadStore(client) };
}

async function start(options: { memory?: MemoryStore; leads?: LeadStore | false; settings?: Parameters<typeof createLeadDesk>[0]["settings"] } = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const store = options.leads === false ? undefined : (options.leads ?? new InMemoryLeadStore());
  const clock = { now: new Date(at(OPEN, 30)) };
  const logs: string[] = [];
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const desk = store ? createLeadDesk({ memory, store, organizationId: ORG, now: () => clock.now, log: (l) => void logs.push(l), ...(options.settings ? { settings: options.settings } : {}) }) : undefined;
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    brief: { timeZone: TZ, now: () => clock.now },
    work: { store: new InMemoryWorkStore(), now: () => clock.now },
    ...(desk ? { leads: desk } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    return call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
  };
  return { call, send, clock, desk: desk!, memory, store: store!, logs };
}

/** A custom design form, an Instagram message and a text the store answered, as the connectors write them. */
async function inquiries(t: Awaited<ReturnType<typeof start>>) {
  expect((await t.send("custom_forms", "forms.submission_received", { submissionId: "webhook:site:1", provider: "webhook", formId: "site", kind: "custom_order_request", customerRef: ref("ana"), contactRefs: [ref("ana")] }, OPEN)).status).toBe(202);
  await t.send("meta", "communication.message_logged", { system: "Instagram", channel: "instagram", messageId: "meta:message:1", direction: "inbound", customerRefs: ["meta_customer:ben"] }, at(OPEN, 20));
  await t.send("quo", "communication.message_logged", { system: "Quo", channel: "sms", messageId: "quo:message:1", direction: "inbound", customerRefs: [ref("cy")] }, at(OPEN, -24 * 60));
  await t.send("quo", "communication.message_logged", { system: "Quo", channel: "sms", messageId: "quo:message:2", direction: "outbound", customerRefs: [ref("cy")] }, at(OPEN, -24 * 60 + 45));
}

const byRef = (leads: Lead[]) => Object.fromEntries(leads.map((l) => [l.customerRef, l]));

describe("the lead desk over HTTP", () => {
  it("lists leads as they come in, goes past due on the store's clock, signals it once, and closes when an order arrives", async () => {
    const t = await start();
    await inquiries(t);
    const first = await t.call("GET", "/v1/leads");
    expect(first.status).toBe(200);
    expect(first.body.settings).toEqual({ replyTargetHours: 2, quietDays: 3, lookbackDays: 60 });
    const leads = byRef(first.body.leads);
    expect(first.body.leads.map((l: Lead) => l.customerRef)).toEqual(["meta_customer:ben", ref("ana"), ref("cy")]);
    expect(leads[ref("ana")]).toMatchObject({ status: "waiting", kind: "custom_design", source: "web form", pastDue: false, replyDueAt: "2026-11-18T17:00:00.000Z" });
    expect(leads["meta_customer:ben"]).toMatchObject({ status: "waiting", source: "Instagram", replyDueAt: "2026-11-18T17:20:00.000Z" });
    expect(leads[ref("cy")]).toMatchObject({ status: "replied", firstReplyBusinessHours: 0.75 });
    expect(first.body.summary.counts).toEqual({ waiting: 2, replied: 1, gone_quiet: 0, won: 0, closed: 0 });
    expect(first.body.summary.pastDueCount).toBe(0);
    expect((await t.memory.recentSignals(ORG, 100, ["lead.past_due"])).length).toBe(0);

    // Two open hours after the form came in, it is past due, and signalled once.
    t.clock.now = new Date(at(OPEN, 125));
    const due = await t.call("GET", "/v1/leads?status=waiting");
    expect(due.body.leads.map((l: Lead) => [l.customerRef, l.pastDue])).toEqual([
      ["meta_customer:ben", false],
      [ref("ana"), true],
    ]);
    const ana = due.body.leads[1] as Lead;
    expect(ana.pastDueSignaledAt).toBe(at(OPEN, 125));
    expect(due.body.summary.pastDue.map((l: { id: string }) => l.id)).toEqual([ana.id]);
    expect(t.logs).toEqual(["lead desk: 1 lead went past due"]);
    t.clock.now = new Date(at(OPEN, 135));
    await t.call("GET", "/v1/leads");
    const signals = await t.memory.recentSignals(ORG, 100, ["lead.past_due"]);
    expect(signals).toEqual([pastDueSignal({ ...ana, pastDueSignaledAt: at(OPEN, 125) })]);
    expect(signals[0]).toMatchObject({ subject: { kind: "lead", id: ana.id }, observedAt: "2026-11-18T17:00:00.000Z", derivedFromEventIds: ["evt_custom_forms_1"], value: { leadId: ana.id, kind: "custom_design", source: "web form" } });
    expect((await t.call("GET", `/v1/signals?kind=lead.past_due`)).body.signals).toHaveLength(1);

    // The store answers Ben; Ana's custom order is opened and her deposit paid: won.
    await t.send("meta", "communication.message_logged", { system: "Instagram", channel: "instagram", messageId: "meta:message:2", direction: "outbound", customerRefs: ["meta_customer:ben"] }, at(OPEN, 140));
    await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:7001", name: "Synthetic", marketingConsent: false, contactRefs: [ref("ana")] }, at(OPEN, 141));
    await t.send("shopify", "order.updated", { orderId: "shopify:order:5001", financialStatus: "PARTIALLY_PAID", totalCents: 350_000, customerId: "shopify:customer:7001" }, at(OPEN, 145));
    t.clock.now = new Date(at(OPEN, 160));
    const after = byRef((await t.call("GET", "/v1/leads")).body.leads);
    expect(after[ref("ana")]).toMatchObject({ status: "won", won: { kind: "sale", recordId: "shopify:order:5001", cents: 350_000 }, pastDue: false, pastDueSignaledAt: at(OPEN, 125) });
    expect(after["meta_customer:ben"]).toMatchObject({ status: "replied", firstReplyBusinessHours: 2 });
    expect((await t.call("GET", "/v1/leads?status=won")).body.leads.map((l: Lead) => l.customerRef)).toEqual([ref("ana")]);

    // One lead by its id.
    expect((await t.call("GET", `/v1/leads/${ana.id}`)).body.lead).toMatchObject({ id: ana.id, status: "won" });
    expect((await t.call("GET", "/v1/leads/lead_0123456789abcdef")).status).toBe(404);
  });

  it("lists 50 leads unless asked for another number, and closing a past-due lead takes it off the clock", async () => {
    const t = await start();
    for (let i = 0; i < 52; i++) {
      await t.send("meta", "communication.message_logged", { system: "Instagram", channel: "instagram", messageId: `meta:message:n${i}`, direction: "inbound", customerRefs: [`meta_customer:n${i}`] }, at(OPEN, i % 20));
    }
    expect((await t.call("GET", "/v1/leads")).body.leads).toHaveLength(50);
    expect((await t.call("GET", "/v1/leads?limit=52")).body.leads).toHaveLength(52);
    t.clock.now = new Date(at(OPEN, 300));
    const due = (await t.call("GET", "/v1/leads?limit=1")).body.leads[0] as Lead;
    expect(due.pastDue).toBe(true);
    expect((await t.call("POST", `/v1/leads/${due.id}/close`, { actor: "Sam" })).body.lead).toMatchObject({ status: "closed", pastDue: false });
  });

  it("opens a lead it had closed on its own when the customer writes again", async () => {
    const t = await start();
    await inquiries(t);
    const [lead] = await t.desk.refresh().then(() => t.store.listLeads(ORG, { status: ["replied"] }, 1));
    await t.store.saveLeads(ORG, [{ ...lead!, status: "closed", closedBy: "auto", closedAt: at(OPEN, 10) }]);
    expect((await t.call("GET", `/v1/leads/${lead!.id}`)).body.lead).toMatchObject({ status: "replied", closedBy: null, closedAt: null });
  });

  it("closes a lead in the instance's own record when a person says so, and keeps it closed until the customer buys", async () => {
    const t = await start();
    await inquiries(t);
    const { body } = await t.call("GET", "/v1/leads?status=waiting&limit=1");
    expect(body.leads).toHaveLength(1);
    const ben = body.leads[0] as Lead;
    const closed = await t.call("POST", `/v1/leads/${ben.id}/close`, { actor: "Sam", note: "Spam account" });
    expect(closed.status).toBe(200);
    expect(closed.body.lead).toMatchObject({ status: "closed", statusReason: "closed by Sam", closedBy: "Sam", closeNote: "Spam account", closedAt: at(OPEN, 30), pastDue: false });
    // It stays closed as the desk is worked out again, even past its reply time.
    t.clock.now = new Date(at(OPEN, 300));
    expect((await t.call("GET", `/v1/leads/${ben.id}`)).body.lead).toMatchObject({ status: "closed", closedBy: "Sam", pastDueSignaledAt: null });
    expect((await t.memory.recentSignals(ORG, 100, ["lead.past_due"])).map((s) => s.subject.id)).not.toContain(ben.id);
    // Closing again changes nothing.
    expect((await t.call("POST", `/v1/leads/${ben.id}/close`, { actor: "Lee" })).body.lead).toMatchObject({ closedBy: "Sam", closedAt: at(OPEN, 30) });
    // A sale after the close wins it all the same.
    await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:7002", name: "Synthetic", marketingConsent: false, contactRefs: ["meta_customer:ben"] }, at(OPEN, 301));
    await t.send("shopify", "sale.completed", { saleId: "shopify:order:5002", customerId: "shopify:customer:7002", channel: "online", lines: [{ sku: "R1", quantity: 1, unitPriceCents: 90_000 }], totalCents: 90_000, payments: [{ method: "card", amountCents: 90_000 }] }, at(OPEN, 302));
    t.clock.now = new Date(at(OPEN, 310));
    const won = (await t.call("GET", `/v1/leads/${ben.id}`)).body.lead as Lead;
    expect(won).toMatchObject({ status: "won", closedBy: null });
    expect((await t.call("POST", `/v1/leads/${ben.id}/close`, { actor: "Sam" }))).toEqual({ status: 409, body: { error: "this lead was won, so it can't be closed" } });
  });

  it("turns down a bad filter, a bad close and an unknown lead, and answers 503 without a lead desk", async () => {
    const t = await start();
    await inquiries(t);
    for (const q of ["status=open", "status=", "status=waiting,,won", "limit=0", "limit=201", "limit=ten", "limit=1.5"]) expect((await t.call("GET", `/v1/leads?${q}`)).status, q).toBe(400);
    expect((await t.call("GET", "/v1/leads?status=open")).body.error).toBe("status must be one or more of waiting, replied, gone_quiet, won, closed, separated by commas");
    expect((await t.call("GET", "/v1/leads?limit=200")).status).toBe(200);
    const id = ((await t.call("GET", "/v1/leads")).body.leads[0] as Lead).id;
    for (const bad of [{}, { actor: " " }, { actor: "Sam", note: "x".repeat(501) }, { actor: "Sam", extra: 1 }, { actor: "x".repeat(101) }]) {
      expect((await t.call("POST", `/v1/leads/${id}/close`, bad)).status, JSON.stringify(bad).slice(0, 40)).toBe(400);
    }
    expect((await t.call("POST", `/v1/leads/${id}/close`, { actor: "Sam", note: "x".repeat(LEAD_CLOSE_MAX_BODY_BYTES) })).status).toBe(413);
    expect((await t.call("POST", "/v1/leads/lead_0123456789abcdef/close", { actor: "Sam" })).status).toBe(404);
    expect((await t.call("DELETE", `/v1/leads/${id}`)).status).toBe(405);
    const none = await start({ leads: false });
    for (const [method, path] of [
      ["GET", "/v1/leads"],
      ["GET", `/v1/leads/${id}`],
      ["POST", `/v1/leads/${id}/close`],
    ] as const) {
      expect(await none.call(method, path, method === "POST" ? { actor: "Sam" } : undefined), path).toEqual({ status: 503, body: { error: "the lead desk isn't set up on this instance" } });
    }
    const res = await fetch(`http://127.0.0.1:${(servers[0]!.address() as AddressInfo).port}/v1/leads`);
    expect(res.status).toBe(401);
  });

  it("puts the leads in the brief, in ask and in the leads task", async () => {
    const t = await start();
    await inquiries(t);
    t.clock.now = new Date(at(OPEN, 125));
    const brief = (await t.call("GET", "/v1/brief?date=2026-11-18")).body.brief;
    expect(brief.leads.counts).toEqual({ waiting: 2, replied: 1, gone_quiet: 0, won: 0, closed: 0 });
    expect(brief.text).toContain("Leads\n3 open leads: 2 waiting for a first reply (1 past the 2 business hours target)");
    expect(brief.text).toContain("Past due, answer these first:\n- custom design lead from a known customer on web form");
    const ask = (await t.call("POST", "/v1/ask", { question: "What leads are waiting?" })).body.answer;
    expect(ask).toMatchObject({ intent: "leads", status: "answered" });
    expect(ask.text).toBe(brief.leads.text);
    expect(ask.facts[0]).toMatchObject({ label: "leads past due for a first reply", value: 1, citation: { eventIds: ["evt_custom_forms_1"], systems: ["web form"] } });
    const session = await t.call("POST", "/v1/sessions", { subject: "What is waiting?", actor: "owner" });
    expect(session.status).toBe(201);
    const run = async (input: Record<string, unknown>) => {
      const task = await t.call("POST", "/v1/tasks", { sessionId: session.body.session.id, kind: "leads", input, actor: "console" });
      expect(task.status, JSON.stringify(task.body)).toBe(201);
      const claim = await t.call("POST", `/v1/tasks/${task.body.task.id}/claim`, { agent: "agent-a" });
      const ran = await t.call("POST", `/v1/tasks/${task.body.task.id}/run`, { leaseId: claim.body.leaseId });
      expect(ran.body.task.status).toBe("succeeded");
      return ran.body.task.result;
    };
    expect((await run({ status: ["waiting"], limit: 5 })).leads.map((l: Lead) => l.status)).toEqual(["waiting", "waiting"]);
    expect((await run({})).leads).toHaveLength(3);
    expect((await run({ limit: 1 })).leads).toHaveLength(1);
  });

  it("keeps the brief going without its Leads section when the desk can't be read", async () => {
    const memory = new InMemoryStore();
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => void errors.push(line);
    try {
      const brief = await readDailyBrief(
        {
          memory,
          organizationId: ORG,
          timeZone: TZ,
          now: () => new Date(OPEN),
          leads: async () => {
            throw new TypeError("no store");
          },
        },
        "2026-11-17",
      );
      expect(brief.leads).toBeUndefined();
      expect(brief.text).not.toContain("Leads");
      expect(errors).toEqual(["brief 2026-11-17: the lead desk couldn't be read (TypeError), so the Leads section is left out"]);
    } finally {
      console.error = original;
    }
  });
});

describe("the lead desk service", () => {
  it("keeps saved leads, writes only what changed, and closes open leads that aged out of the lookback", async () => {
    const t = await start();
    await inquiries(t);
    await t.desk.refresh();
    const saved = await t.store.listLeads(ORG, {}, 10);
    expect(saved).toHaveLength(3);
    const writes: number[] = [];
    const counting: LeadStore = {
      listLeads: (o, f, l) => t.store.listLeads(o, f, l),
      getLead: (o, id) => t.store.getLead(o, id),
      saveLeads: async (o, leads) => {
        writes.push(leads.length);
        return t.store.saveLeads(o, leads);
      },
    };
    const desk = createLeadDesk({ memory: t.memory, store: counting, organizationId: ORG, now: () => t.clock.now, log: () => {} });
    await desk.refresh();
    expect(writes).toEqual([]);
    // An open lead saved long ago, no longer worked out from signals, is closed as aged out; a closed one stays as it is.
    const old: Lead = { ...saved[0]!, id: "lead_00aa00bb00cc00dd", firstSeenAt: "2026-08-01T15:00:00.000Z", status: "waiting" };
    const oldClosed: Lead = { ...old, id: "lead_00aa00bb00cc00de", status: "closed", closedBy: "Sam" };
    const recent: Lead = { ...old, id: "lead_00aa00bb00cc00df", firstSeenAt: "2026-11-01T15:00:00.000Z" };
    await t.store.saveLeads(ORG, [old, oldClosed, recent]);
    const leads = await desk.refresh();
    expect(writes).toEqual([1]);
    const aged = leads.find((l) => l.id === old.id)!;
    expect(aged).toMatchObject({ status: "closed", closedBy: "auto", statusReason: "first seen more than 60 days ago and never closed", closedAt: at(OPEN, 30), updatedAt: at(OPEN, 30) });
    expect(leads.find((l) => l.id === oldClosed.id)).toEqual(oldClosed);
    expect(leads.find((l) => l.id === recent.id)).toEqual(recent);
    // The summary covers the lookback only.
    expect((await desk.summary()).counts).toEqual({ waiting: 3, replied: 1, gone_quiet: 0, won: 0, closed: 0 });
  });

  it("joins a refresh in progress, and refreshes on a timer once started", async () => {
    const t = await start();
    await inquiries(t);
    const one = t.desk.refresh();
    expect(t.desk.refresh()).toBe(one);
    await one;
    const timers: { run: () => void; ms: number }[] = [];
    let cleared = 0;
    const logs: string[] = [];
    let fail = true;
    const memory: MemoryStore = Object.create(t.memory);
    memory.recentSignals = async (...args) => {
      if (fail) throw new RangeError("store down");
      return t.memory.recentSignals(...args);
    };
    const desk = createLeadDesk({ memory, store: t.store, organizationId: ORG, now: () => t.clock.now, log: (l) => void logs.push(l), setTimer: (run, ms) => timers.push({ run, ms }), clearTimer: () => void cleared++ });
    desk.start();
    desk.start();
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    expect(logs).toEqual(["lead desk refresh failed: RangeError"]);
    expect(timers.map((x) => x.ms)).toEqual([LEAD_REFRESH_MS]);
    fail = false;
    t.clock.now = new Date(at(OPEN, 200));
    timers[0]!.run();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(logs).toEqual(["lead desk refresh failed: RangeError", "lead desk: 2 leads went past due"]);
    expect(timers).toHaveLength(2);
    await desk.stop();
    expect(cleared).toBe(1);
    // Stopped: a timer that still fires schedules nothing more.
    timers[1]!.run();
    await new Promise((r) => setImmediate(r));
    expect(timers).toHaveLength(2);
    await desk.stop();
  });

  it("answers an agent's question about leads with the desk's summary, and nothing for anything else", async () => {
    const t = await start();
    await inquiries(t);
    const context = leadDeskContext(t.desk);
    expect(await context("which bracelets sold?")).toBeNull();
    const text = await context("<@U0BOT> what leads are waiting?");
    expect(text).toContain(`The lead desk as of ${at(OPEN, 30)} (reply target 2 business hours, gone quiet after 3 days):\n3 open leads`);
  });

  it("reads its settings from the instance's", () => {
    const config = loadInstanceConfig({
      INSTANCE_NAME: "Example",
      ORGANIZATION_ID: ORG,
      INSTANCE_API_KEY: KEY,
      SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres",
      STORE_TIME_ZONE: "America/Phoenix",
      STORE_HOURS: "mon-fri 09:00-17:00",
      LEAD_REPLY_TARGET_HOURS: "4",
      LEAD_QUIET_DAYS: "5",
    });
    expect(instanceLeadDeskSettings(config)).toEqual({ storeHours: storeHours("America/Phoenix", "mon-fri 09:00-17:00"), replyTargetHours: 4, quietDays: 5 });
    const defaults = loadInstanceConfig({ INSTANCE_NAME: "Example", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: KEY, SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" });
    expect(instanceLeadDeskSettings(defaults)).toMatchObject({ replyTargetHours: 2, quietDays: 3 });
    for (const [name, value] of [
      ["LEAD_REPLY_TARGET_HOURS", "0"],
      ["LEAD_REPLY_TARGET_HOURS", "73"],
      ["LEAD_QUIET_DAYS", "30"],
      ["LEAD_QUIET_DAYS", "1.5"],
    ]) {
      expect(() => loadInstanceConfig({ INSTANCE_NAME: "Example", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: KEY, SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", [name!]: value }), `${name}=${value}`).toThrow(name);
    }
  });

  it("works the same on Postgres", async () => {
    const pg = await postgres();
    const t = await start({ memory: pg.memory, leads: pg.leads, settings: { storeHours: storeHours(TZ, "mon-sun 00:00-24:00"), replyTargetHours: 1 } });
    await inquiries(t);
    t.clock.now = new Date(at(OPEN, 61));
    const { body } = await t.call("GET", "/v1/leads?status=waiting");
    expect(body.leads.map((l: Lead) => [l.customerRef, l.pastDue])).toEqual([
      ["meta_customer:ben", false],
      [ref("ana"), true],
    ]);
    expect(body.settings.replyTargetHours).toBe(1);
    const ana = body.leads[1] as Lead;
    expect((await t.call("POST", `/v1/leads/${ana.id}/close`, { actor: "Sam" })).body.lead.status).toBe("closed");
    expect(await pg.leads.getLead(ORG, ana.id)).toMatchObject({ status: "closed", closedBy: "Sam", pastDueSignaledAt: at(OPEN, 61) });
    expect(await pg.memory.recentSignals(ORG, 10, ["lead.past_due"])).toHaveLength(1);
  });

  it("is a LeadDeskError with its status", () => {
    const error = new LeadDeskError(409, "no");
    expect([error.name, error.status, error.message]).toEqual(["LeadDeskError", 409, "no"]);
  });
});
