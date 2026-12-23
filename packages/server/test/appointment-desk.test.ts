import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryStore } from "@karatos/core";
import { storeHours } from "@karatos/retail";
import {
  APPOINTMENT_FOLLOW_UP_RULE,
  APPOINTMENT_NO_FOLLOW_UP_SIGNAL,
  appointmentDeskContext,
  appointmentFollowUpReasoner,
  createAppointmentDesk,
  createBrainApp,
  createInstancePipeline,
  createMoneyList,
  loadInstanceConfig,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";

/**
 * The appointment desk on a running instance: Calendly and Acuity bookings, sales and a custom quote sent as the
 * connectors and POST /v1/events write them, then the route, the rule, the money list, the brief, ask, Slack and the
 * threshold suggestion, checked against figures worked out by hand. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const ago = (days: number, hours = 0) => new Date(Date.parse(NOW) - days * DAY + hours * HOUR).toISOString();

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { desk?: false; departments?: string[]; conversionDays?: number } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = createInstancePipeline({
    memory,
    documentation: new StaticDocumentationSource([]),
    departments: options.departments ?? [],
    appointmentDesk: { timeZone: TZ, ...(options.conversionDays ? { conversionDays: options.conversionDays } : {}) },
    now: () => clock.now,
  });
  const desk = createAppointmentDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.conversionDays ? { conversionDays: options.conversionDays } : {}) });
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.desk === false ? {} : { appointmentDesk: () => desk.forMoneyList() }) });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, supportApiKey: SUPPORT, brief: { timeZone: TZ, now: () => clock.now }, moneyList, ...(options.desk === false ? {} : { appointments: desk }) });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string, receivedAt = occurredAt) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, memory, desk, pipeline };
}

type T = Awaited<ReturnType<typeof start>>;

/** A Calendly booking as its normalizer writes it: dated when it was booked, cancelled or marked a no-show. */
const calendly = (t: T, type: "booked" | "canceled" | "no_show", id: string, start: string, fields: Record<string, unknown>, at: string) =>
  t.send(
    "calendly",
    `appointment.${type}`,
    { system: "Calendly", appointmentId: id, startAt: start, endAt: new Date(Date.parse(start) + HOUR).toISOString(), durationMinutes: 60, location: "in_person", status: type, rescheduled: false, bookedAt: ago(30), ...fields },
    at,
  );
const sale = (t: T, id: string, customer: string, cents: number, at: string) =>
  t.send("shopify", "sale.completed", { saleId: `shopify:order:${id}`, customerId: customer, channel: "store", totalCents: cents, lines: [{ sku: "RING-1", quantity: 1, unitPriceCents: cents, discountCents: 0 }], payments: [{ method: "card", amountCents: cents }] }, at);

/**
 * k1 bridal kept 12-01, customer 1 bought $4,000 on 12-05. k2 custom kept 12-10, customer 2, nothing since. ns bridal
 * a no-show 12-12, customer 3. k4 custom kept 12-05, customer 4 quoted $2,500 on 12-07. up, Acuity, tomorrow 10:00 for
 * customer 1.
 */
async function seed(t: T) {
  await calendly(t, "booked", "k1", "2026-12-01T15:00:00.000Z", { kind: "bridal", title: "Engagement ring consult", customerRefs: ["shopify:customer:1"] }, ago(30));
  await sale(t, "5001", "shopify:customer:1", 400_000, "2026-12-05T15:00:00.000Z");
  await calendly(t, "booked", "k2", "2026-12-10T15:00:00.000Z", { kind: "custom_design", title: "Custom design consult", customerRefs: ["shopify:customer:2"] }, ago(20));
  await calendly(t, "booked", "ns", "2026-12-12T15:00:00.000Z", { kind: "bridal", title: "Consultation", customerRefs: ["shopify:customer:3"] }, ago(20));
  await calendly(t, "no_show", "ns", "2026-12-12T15:00:00.000Z", { kind: "bridal", title: "Consultation", customerRefs: ["shopify:customer:3"], noShowAt: "2026-12-12T16:00:00.000Z" }, "2026-12-12T16:00:00.000Z");
  await calendly(t, "booked", "k4", "2026-12-05T15:00:00.000Z", { kind: "custom_design", title: "Custom design consult", customerRefs: ["shopify:customer:4"] }, ago(20));
  await t.send("manual", "custom_quote.sent", { quoteId: "Q-4", customerId: "shopify:customer:4", amountCents: 250_000, sentAt: "2026-12-07T15:00:00.000Z" }, "2026-12-07T15:00:00.000Z");
  await t.send(
    "acuity",
    "appointment.booked",
    { system: "Acuity Scheduling", appointmentId: "up", startAt: "2026-12-19T15:00:00.000Z", endAt: "2026-12-19T15:30:00.000Z", durationMinutes: 30, kind: "appraisal", title: "Appraisal", status: "booked", canceled: false, customerRefs: ["shopify:customer:1"], bookedOn: "2026-12-10" },
    "2026-12-19T15:00:00.000Z",
    ago(5),
  );
}

describe("GET /v1/appointments", () => {
  it("gives who is coming, how consults went and what to do, by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/appointments");
    expect(res.status).toBe(200);
    const d = res.body.appointments;
    expect(d).toMatchObject({ organizationId: ORG, generatedAt: NOW, status: "ok", minimumSample: 5, settings: { conversionDays: 14 } });
    expect(d.last30.current).toMatchObject({ booked: 4, kept: 3, noShow: 1, cancelled: 0, settled: 2, converted: 2, convertedToSale: 1, convertedToQuote: 1, conversion: null, noShowRate: null });
    expect(d.upcoming.items.map((u: { appointmentId: string; who: string; system: string }) => [u.appointmentId, u.system, u.who])).toEqual([["up", "Acuity Scheduling", "a past customer who has spent $4,000.00"]]);
    expect(d.actions.rebook.map((a: { appointmentId: string; valueCents: number }) => [a.appointmentId, a.valueCents])).toEqual([["ns", 150_000]]);
    expect(d.actions.followUp.map((a: { appointmentId: string; valueCents: number }) => [a.appointmentId, a.valueCents])).toEqual([["k2", 105_000]]);
    expect(d.actions.prepare).toEqual([]);
    expect(d.text).toContain("conversion to a sale or quote too few to judge (2 settled)");
    // Nothing that names, reaches or describes a person.
    expect(JSON.stringify(d)).not.toMatch(/example\.test|555-01|firstName|email/);
  });

  it("is for the instance key only, GET only, and says when the desk isn't set up or nothing has come in", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/appointments", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/appointments", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/appointments", undefined, "wrong")).status).toBe(401);
    expect((await t.call("POST", "/v1/appointments", {})).status).toBe(405);
    expect((await t.call("DELETE", "/v1/appointments")).status).toBe(405);
    expect((await t.call("GET", "/v1/appointments")).body.appointments).toMatchObject({ status: "no_data", actions: { rebook: [], followUp: [], prepare: [] } });
    const none = await start({ desk: false });
    expect(await none.call("GET", "/v1/appointments")).toEqual({ status: 503, body: { error: "the appointment desk isn't set up on this instance" } });
  });

  it("takes the instance's APPOINTMENT_CONVERSION_DAYS", async () => {
    const t = await start({ conversionDays: 3 });
    await seed(t);
    const d = (await t.call("GET", "/v1/appointments")).body.appointments;
    expect(d.settings.conversionDays).toBe(3);
    // k1 bought 4 days after: outside 3 days. k4 was quoted 2 days after: inside.
    expect(d.last30.current).toMatchObject({ settled: 3, converted: 1, convertedToSale: 0, convertedToQuote: 1 });
  });
});

describe("the consult follow-up rule", () => {
  it("signals a kept custom consult with no follow-up once and raises it daily, until it is followed up", async () => {
    const t = await start();
    await seed(t);
    const ours = (await t.pipeline.reason(ORG)).filter((r) => r.rule === APPOINTMENT_FOLLOW_UP_RULE);
    expect(ours.map((r) => r.id)).toEqual(["rec_clienteling_consult_follow_up_calendly-k2_2026-12-18"]);
    expect(ours[0]!.summary).toContain('A custom design appointment ("Custom design consult") on Calendly was kept on 2026-12-10');
    expect(ours[0]!.summary).toContain("KaratOS sends nothing.");
    expect(ours[0]!.impact).toMatchObject({ kind: "makes", cents: 105_000 });
    const signals = await t.memory.recentSignals(ORG, 50, [APPOINTMENT_NO_FOLLOW_UP_SIGNAL]);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ id: "sig_appointment.no_follow_up_appointment_calendly-k2", subject: { kind: "appointment", id: "calendly:k2" }, observedAt: "2026-12-12T15:00:00.000Z", value: { type: "custom", daysWaiting: 8, valueCents: 105_000 } });
    await t.pipeline.reason(ORG);
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    const next = (await t.pipeline.reason(ORG)).filter((r) => r.rule === APPOINTMENT_FOLLOW_UP_RULE).map((r) => r.id);
    expect(next).toEqual(["rec_clienteling_consult_follow_up_calendly-k2_2026-12-19"]);
    expect(await t.memory.recentSignals(ORG, 50, [APPOINTMENT_NO_FOLLOW_UP_SIGNAL])).toHaveLength(1);
    // Quoted: nothing more.
    await t.send("manual", "custom_quote.sent", { quoteId: "Q-2", customerId: "shopify:customer:2", amountCents: 300_000, sentAt: ago(-0.5) }, ago(-0.5));
    expect((await t.pipeline.reason(ORG)).filter((r) => r.rule === APPOINTMENT_FOLLOW_UP_RULE)).toEqual([]);
  });

  it("runs with clienteling or custom orders only, and never for a repair or a general visit", async () => {
    const t = await start({ departments: ["sales"] });
    await seed(t);
    expect((await t.pipeline.reason(ORG)).filter((r) => r.rule === APPOINTMENT_FOLLOW_UP_RULE)).toEqual([]);
    const memory = new InMemoryStore();
    const rule = appointmentFollowUpReasoner({ memory, timeZone: TZ });
    expect(rule.name).toBe("clienteling.consult-follow-up");
    expect(await rule.reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
    const r = await start();
    await calendly(r, "booked", "rep", "2026-12-10T15:00:00.000Z", { kind: "repair", title: "Repair drop-off", customerRefs: ["shopify:customer:9"] }, ago(20));
    await calendly(r, "booked", "gen", "2026-12-10T15:00:00.000Z", { kind: "general", title: "Visit", customerRefs: ["shopify:customer:8"] }, ago(20));
    expect((await r.pipeline.reason(ORG)).filter((x) => x.rule === APPOINTMENT_FOLLOW_UP_RULE)).toEqual([]);
    // The general visit is still a follow-up on the desk; only bridal and custom consults raise the rule.
    expect((await r.desk.report()).actions.followUp.map((a) => a.appointmentId)).toEqual(["gen"]);
  });
});

describe("the appointment desk across the instance", () => {
  it("puts the consults to rebook and follow up on the money list", async () => {
    const t = await start();
    await seed(t);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const all = list.items.flatMap((i: { opportunities: unknown[] }) => i.opportunities) as { source: string; valueCents: number; record: { id: string } }[];
    expect(all.filter((o) => o.source.startsWith("consult_")).map((o) => [o.source, o.record.id, o.valueCents]).sort()).toEqual([
      ["consult_follow_up", "k2", 105_000],
      ["consult_rebook", "ns", 150_000],
    ]);
    const bare = (await (await start({ desk: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "consult_rebook")).toMatchObject({ available: false });
  });

  it("has Today's appointments in the brief, answers ask, and gives Slack the desk", async () => {
    const t = await start();
    await seed(t);
    // The brief for Friday 12-18 is read on Saturday morning: its appointments are those of 12-19.
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-18")).body.brief;
    expect(brief.appointments).toMatchObject({ date: "2026-12-19", count: 1, actionCount: 2, actionValueCents: 255_000 });
    expect(brief.text).toContain("\nToday's appointments\n1 appointment on 2026-12-19:\n- 2026-12-19 10:00 AM: appraisal appointment (\"Appraisal\") on Acuity Scheduling");
    const who = (await t.call("POST", "/v1/ask", { question: "Who's coming in tomorrow?" })).body.answer;
    expect(who).toMatchObject({ intent: "appointments", status: "answered" });
    expect(who.text.split("\n")[0]).toBe("1 appointment in the next 7 days:");
    const how = (await t.call("POST", "/v1/ask", { question: "How do consultations convert?" })).body.answer;
    expect(how.text).toBe((await t.call("GET", "/v1/appointments")).body.appointments.text);
    const context = appointmentDeskContext(() => t.desk.report());
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    const said = (await context("<@U0BOT> who's coming in this week?"))!;
    expect(said.split("\n")[0]).toBe(`The appointment desk as of ${NOW} (bookings from Acuity Scheduling and Calendly; shares and averages under 5 are too few to judge; every next step is a suggestion, KaratOS never books, cancels or messages anyone):`);
    expect(said.split("\n")[1]).toBe("1 appointment in the next 7 days:");
    // Who is coming, who to prepare for, then the desk's line: not the whole desk.
    expect(said).toContain("\nNo upcoming consults to prepare for right now.\nConsults, last 30 days: 4 bookings");
    expect((await context("how do consults convert?"))!).toContain("Consults, last 30 days");
  });

  it("leaves the brief section out when no booking has come in", async () => {
    const t = await start();
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-18")).body.brief;
    expect(brief.appointments).toBeUndefined();
    expect(brief.text).not.toContain("Today's appointments");
    expect((await t.call("POST", "/v1/ask", { question: "How do consultations convert?" })).body.answer).toMatchObject({ intent: "appointments", status: "no_data" });
    expect(await appointmentDeskContext(() => t.desk.report())("any appointments today?")).toContain("no bookings have come in");
    // Nothing to hand the money list: its consult sources weren't read.
    const sources = (await t.call("GET", "/v1/money-list")).body.moneyList.sources as { source: string; available: boolean }[];
    expect(sources.filter((x) => x.source.startsWith("consult_")).map((x) => x.available)).toEqual([false, false]);
  });

  it("suggests APPOINTMENT_CONVERSION_DAYS from the days kept consults took to convert", async () => {
    const t = await start();
    // Twenty kept consults, each followed by a sale 1 to 10 days later.
    for (let i = 0; i < 20; i++) {
      const start = ago(70 - i * 2);
      await calendly(t, "booked", `t${i}`, start, { kind: "bridal", customerRefs: [`shopify:customer:t${i}`] }, ago(80));
      await sale(t, `9${String(i).padStart(3, "0")}`, `shopify:customer:t${i}`, 100_000, new Date(Date.parse(start) + ((i % 10) + 1) * DAY + HOUR).toISOString());
    }
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), appointmentConversionDays: 5 }, NOW, 90);
    const s = report.suggestions.find((x) => x.setting === "APPOINTMENT_CONVERSION_DAYS")!;
    expect(s).toMatchObject({ current: 5, sample: 20, suggested: 9, change: "raise", distribution: { median: 5, p90: 9, max: 10 } });
    expect(s.wouldRaise).toMatchObject({ current: 10, suggested: 2, of: 20 });
    const few = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 90);
    expect(few.suggestions.find((x) => x.setting === "APPOINTMENT_CONVERSION_DAYS")).toMatchObject({ current: 14, suggested: null, sample: 0 });
  });

  it("bounds APPOINTMENT_CONVERSION_DAYS, 14 by default", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).APPOINTMENT_CONVERSION_DAYS).toBe(14);
    expect(loadInstanceConfig({ ...base, APPOINTMENT_CONVERSION_DAYS: "1" }).APPOINTMENT_CONVERSION_DAYS).toBe(1);
    expect(loadInstanceConfig({ ...base, APPOINTMENT_CONVERSION_DAYS: "60" }).APPOINTMENT_CONVERSION_DAYS).toBe(60);
    for (const bad of ["0", "61", "2.5", "two"]) expect(() => loadInstanceConfig({ ...base, APPOINTMENT_CONVERSION_DAYS: bad }), bad).toThrow(/APPOINTMENT_CONVERSION_DAYS/);
  });

  it("never books, cancels or sends anything, and the desk's code reaches no vendor", () => {
    for (const file of ["../src/appointment-desk.ts", "../../retail/src/appointment-desk.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "WriteGate", "writeGate", "http.request", "sendMessage", "model"]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
