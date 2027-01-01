import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type StoredEvent } from "@karatos/core";
import { instanceCoverage, storeHours, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  createBrainApp,
  createInstancePipeline,
  createMoneyList,
  createMoneyResults,
  createRepairDesk,
  loadInstanceConfig,
  readThresholdSuggestions,
  repairDeskContext,
  repairDeskProbe,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { at, identity, NOW, ORG, repairEvents, reminder, TZ } from "../../retail/test/repair-desk-fixture.js";

/**
 * The repair desk on a running instance: the hand-worked fixture (packages/retail/test/repair-desk-fixture.ts, where
 * every figure is worked out) posted to POST /v1/events through the instance's own pipeline, point-of-sale tickets and
 * RepairShopr's as its connector writes them, the identity link and the follow-up rule's reminder. Then the route,
 * coverage, the brief, ask, the money list and its results, Slack, readiness and the threshold suggestion.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const DAY = 86_400_000;

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => {
  const facts: CoverageFacts = { now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) };
  return async () => instanceCoverage(facts);
};

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

type Stores = { memory: InMemoryStore; actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore };
const stores = (): Stores => ({ memory: new InMemoryStore(), actions: new InMemoryMoneyListStore(), results: new InMemoryMoneyResultStore() });

async function start(options: { repairs?: false; graceDays?: number; coverage?: () => Promise<InstanceCoverage>; stores?: Stores; clock?: { now: Date } } = {}) {
  const { memory, actions, results } = options.stores ?? stores();
  const clock = options.clock ?? { now: new Date(NOW) };
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => clock.now });
  const repairs = createRepairDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.graceDays !== undefined ? { settings: { lateGraceDays: options.graceDays } } : {}) });
  const moneyResults = createMoneyResults({ memory, store: results, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(options.repairs === false ? {} : { repairs: () => repairs.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    moneyList,
    moneyResults,
    ...(options.repairs === false ? {} : { repairs }),
    ...(options.coverage ? { coverage: options.coverage } : {}),
  });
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
  const post = async (e: Pick<StoredEvent, "source" | "type" | "occurredAt" | "payload">) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${e.source}_${n}_${clock.now.getTime()}`, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.occurredAt, idempotencyKey: `${e.source}:${n}:${clock.now.getTime()}`, payload: e.payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, post, clock, memory, repairs, stores: { memory, actions, results } };
}

type T = Awaited<ReturnType<typeof start>>;

async function seed(t: T) {
  const { repairs, sales } = repairEvents();
  for (const e of [...repairs, ...sales]) await t.post(e);
  await t.memory.appendSignals([identity()]);
  await t.memory.saveRecommendations([{ id: reminder.id, organizationId: ORG, summary: "Remind the customer their repair is ready.", confidence: 0.8, expectedImpact: "A pickup", provenance: { eventIds: [], signalIds: [], documentIds: [] }, degraded: false, createdAt: reminder.createdAt, rule: "repairs.follow-up" }]);
}

const opportunities = async (t: T) => (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: Record<string, any>[] }) => i.opportunities) as Record<string, any>[];
const CUSTOMER = /pos:customer|repairshopr:customer|shopify:customer/;

describe("GET /v1/repairs", () => {
  it("gives open jobs by stage, turnaround, pickups, revenue and repair to sale, worked out by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/repairs");
    expect(res.status).toBe(200);
    const r = res.body.repairs;
    expect(r).toMatchObject({ status: "ok", settings: { lateGraceDays: 0, reminderDays: 30, unclaimedDays: 180 } });
    expect(r.open).toMatchObject({ count: 3, valueCents: 8_500, late: { count: 2, valueCents: 6_000, valueUnknown: 1 } });
    expect(r.open.byStage.map((s: Record<string, any>) => [s.stage, s.count, s.late, s.jobs.map((j: { ticketId: string }) => j.ticketId)])).toEqual([
      ["received", 1, 0, ["P2"]],
      ["at_bench", 1, 1, ["P1"]],
      ["sent_out", 0, 0, []],
      ["waiting", 1, 1, ["repairshopr:ticket:12"]],
    ]);
    expect(r.open.byStage[1].jobs[0]).toMatchObject({ type: "sizing", ageDays: 11, promisedDay: "2026-12-28", daysPastPromise: 4, late: true, valueCents: 6_000 });
    expect(r.open.byStage[3].jobs[0]).toMatchObject({ number: "1012", type: "watch", ageDays: 21, daysPastPromise: 15, valueCents: null });
    expect(r.turnaround.last30).toMatchObject({ fromDay: "2026-12-03", finished: 3, medianDays: 8, p90Days: 10, onTime: { judged: 3, onTime: 1, rate: 0.333 }, previous: { finished: 1, medianDays: 8, onTimeRate: 1 } });
    expect(r.turnaround.last30.byType.map((b: Record<string, any>) => [b.type, b.medianDays])).toEqual([["sizing", 8], ["stone_setting", 6], ["chain", 10]]);
    expect(r.turnaround.last90).toMatchObject({ fromDay: "2026-10-04", finished: 5, medianDays: 8, p90Days: 10, onTime: { rate: 0.6 }, previous: { finished: 2, medianDays: 6.5, p90Days: 8, onTimeRate: 1 } });
    expect(r.pickups).toMatchObject({ count: 3, valueWaitingCents: 28_050, reminders: 1, finalNotices: 0 });
    expect(r.pickups.items.map((p: Record<string, any>) => [p.ticketId, p.daysWaiting, p.balanceDueCents, p.followUp.step, p.followUp.recommendationId])).toEqual([
      ["repairshopr:ticket:13", 11, 16_050, null, null],
      ["P5", 144, 8_000, "reminder", "rec_repairs_pickup_P5_2027-01-01"],
      ["P4", 16, 4_000, null, null],
    ]);
    expect(r.revenue.last30).toMatchObject({ jobs: 1, revenueCents: 9_000, previous: { revenueCents: 12_000 } });
    expect(r.revenue.last90).toMatchObject({ jobs: 3, revenueCents: 41_000, averageCents: 13_667, previous: { jobs: 1, revenueCents: 5_500 } });
    expect(r.repairToSale).toMatchObject({ customers: 4, bought: 2, rate: 0.5, revenueCents: 200_000, overall: { customers: 11, bought: 6, rate: 0.545 }, bestTypes: ["sizing"] });
    expect(r.repairToSale.neverBought).toEqual({ count: 5, audience: { segmentId: "repair_never_bought", path: "/v1/audiences/repair_never_bought/export.csv" } });
    expect(r.text).toContain("Repairs: 3 open jobs, 2 late ($60.00); 3 pickups waiting with $280.50 due");
  });

  it("reads the same after a restart on the same store, and a grace of 5 days makes only 1012 late", async () => {
    const shared = stores();
    const first = await start({ stores: shared });
    await seed(first);
    const before = (await first.call("GET", "/v1/repairs")).body.repairs;
    const again = (await (await start({ stores: shared })).call("GET", "/v1/repairs")).body.repairs;
    expect(again).toEqual(before);
    const graced = (await (await start({ stores: shared, graceDays: 5 })).call("GET", "/v1/repairs")).body.repairs;
    expect(graced.settings.lateGraceDays).toBe(5);
    expect(graced.open.late).toEqual({ count: 1, valueCents: 0, valueUnknown: 1 });
    // P4 (5 days past its promise) and 1011 (1 day) are on time within the grace: 3 of 3 in the last 30 days.
    expect(graced.turnaround.last30.onTime).toEqual({ judged: 3, onTime: 3, rate: 1 });
  });

  it("is for the instance key only, GET only, and says when it isn't set up", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/repairs", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/repairs", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/repairs", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await t.call(method, "/v1/repairs", {})).status, method).toBe(405);
    expect((await t.call("GET", "/v1/repairs")).body.repairs.status).toBe("no_data");
    const none = await start({ repairs: false });
    expect(await none.call("GET", "/v1/repairs")).toEqual({ status: 503, body: { error: "the repair desk isn't set up on this instance" } });
  });

  it("says not connected, never 0, with no repair system connected, and a real 0 when one is", async () => {
    const off = (await (await start({ coverage: covered([]) })).call("GET", "/v1/repairs")).body;
    expect(off.repairs.status).toBe("not_connected");
    expect(off.repairs.open.count).toBeNull();
    expect(off.repairs.pickups.valueWaitingCents).toBeNull();
    expect(off.repairs.text).toMatch(/connect/i);
    expect(off.repairs.text).not.toMatch(/\b0 (open|repair)/);
    const zero = (await (await start({ coverage: covered(["repairshopr"]) })).call("GET", "/v1/repairs")).body.repairs;
    expect(zero.text).toContain("Repair desk: 0 repair tickets have come in, so there are no jobs to follow yet.");
  });
});

describe("the repair desk in the brief, ask, the money list and Slack", () => {
  it("gives the brief a Repairs section while jobs are late or pickups wait, and none without", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(brief.repairs).toMatchObject({ late: 2, lateValueCents: 6_000, pickups: 3, valueWaitingCents: 28_050 });
    expect(brief.text).toContain("\nRepairs\n");
    expect(JSON.stringify(brief.repairs)).not.toMatch(CUSTOMER);
    const none = (await (await start()).call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(none.repairs).toBeUndefined();
    expect(none.text).not.toContain("\nRepairs\n");
  });

  it("answers how repairs are and which are late in /v1/ask, with no customer in it", async () => {
    const t = await start();
    await seed(t);
    const how = (await t.call("POST", "/v1/ask", { question: "How are repairs?" })).body.answer;
    expect(how).toMatchObject({ intent: "repairs", status: "answered" });
    expect(how.facts).toContainEqual(expect.objectContaining({ value: 28_050, unit: "cents" }));
    const late = (await t.call("POST", "/v1/ask", { question: "What repairs are late?" })).body.answer;
    expect(late.intent).toBe("repairs");
    expect(late.text).toContain("1012");
    expect(late.text).toContain("P1");
    for (const a of [how, late]) expect(JSON.stringify(a)).not.toMatch(CUSTOMER);
    // The rest keep their own: a repair question about email is audiences', sales stay sales.
    expect((await t.call("POST", "/v1/ask", { question: "Who should we email about repairs?" })).body.answer.intent).toBe("audiences");
    expect((await t.call("POST", "/v1/ask", { question: "How were sales last month?" })).body.answer.intent).not.toBe("repairs");
  });

  it("lists the largest pickups the follow-up rule hasn't raised and the late jobs, with stable ids, and credits what came of them", async () => {
    const clock = { now: new Date(NOW) };
    const t = await start({ clock });
    await seed(t);
    const first = await opportunities(t);
    // P4 is repair_ready's and P5 has the rule's reminder, so 1013 alone is a repair_pickup.
    const pickups = first.filter((o) => o.source === "repair_pickup");
    expect(pickups.map((o) => [o.record.id, o.valueCents])).toEqual([["repairshopr:ticket:13", Math.round(16_050 * 0.9)]]);
    expect(first.filter((o) => o.source === "repair_ready").map((o) => o.record.id)).toContain("P4");
    const late = first.filter((o) => o.source === "repair_late");
    expect(late.map((o) => o.record.id).sort()).toEqual(["P1", "repairshopr:ticket:12"]);
    expect(late.find((o) => o.record.id === "P1")!.valueCents).toBe(Math.round(6_000 * 0.3));
    // 1012 has no value of its own: the last 90 days' average ticket, $136.67.
    expect(late.find((o) => o.record.id === "repairshopr:ticket:12")!.valueCents).toBe(Math.round(13_667 * 0.3));
    // Keyed customers only, for matching what came of it, as every source has; never a name or contact.
    expect(pickups[0]!.customerRef).toBe("repairshopr:customer:9");
    clock.now = new Date(Date.parse(NOW) + 3_600_000);
    const again = await opportunities(t);
    expect(again.filter((o) => o.source.startsWith("repair_p") || o.source === "repair_late").map((o) => o.id).sort()).toEqual([...pickups, ...late].map((o) => o.id).sort());
    // Marked done, then 1013's invoice is paid (a pickup) and P1 is ready (the job completing).
    for (const o of [pickups[0]!, late.find((x) => x.record.id === "P1")!]) expect((await t.call("POST", `/v1/money-list/${o.id}/done`, { actor: "Sam" })).status).toBe(200);
    clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    await t.post({ source: "repairshopr", type: "repair.invoice_updated", occurredAt: at("2027-01-02"), payload: { system: "RepairShopr", invoiceId: "repairshopr:invoice:13", ticketId: "repairshopr:ticket:13", customerId: null, subtotalCents: 15_000, taxCents: 1_050, totalCents: 16_050, paid: true, verifiedPaid: false, techMarkedPaid: false } });
    await t.post({ source: "inventory_pos", type: "repair.status_changed", occurredAt: at("2027-01-02"), payload: { ticketId: "P1", status: "ready" } });
    const results = (await t.call("GET", "/v1/money-list/results")).body.results;
    // The pickup collects the job's value before tax, $150; the late job finishing is an outcome with no money.
    expect(results.last30.current).toMatchObject({ done: 2, converted: 2, collectedCents: 15_000 });
    const bySource = Object.fromEntries(results.last30.current.bySource.map((s: Record<string, any>) => [s.source, s]));
    expect(bySource.repair_pickup).toMatchObject({ outcome: "the repair picked up", converted: 1, collectedCents: 15_000 });
    expect(bySource.repair_late).toMatchObject({ outcome: "the repair finished", converted: 1, collectedCents: 0 });
    expect(results.credited.map((c: Record<string, any>) => [c.source, c.outcome.kind, c.days])).toEqual([
      ["repair_pickup", "repair_picked_up", 1],
      ["repair_late", "repair_completed", 1],
    ]);
    // Without the desk, both sources say so.
    const bare = (await (await start({ repairs: false })).call("GET", "/v1/money-list")).body.moneyList;
    for (const source of ["repair_pickup", "repair_late"]) expect(bare.sources.find((s: { source: string }) => s.source === source)).toMatchObject({ available: false });
  });

  it("gives Slack counts and dollars only, and only for a repairs question", async () => {
    const t = await start();
    await seed(t);
    const context = repairDeskContext(t.repairs);
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    expect(await context("<@U0BOT> is RepairShopr connected?")).toBeNull();
    const said = (await context("<@U0BOT> how are repairs going?"))!;
    expect(said).toContain("3 open jobs, 2 late ($60.00)");
    expect(said).toContain("$280.50");
    expect(said).not.toMatch(CUSTOMER);
  });

  it("gives report readiness its inputs and value waiting", async () => {
    const t = await start();
    await seed(t);
    const probe = repairDeskProbe(await t.repairs.report(), undefined);
    expect(probe.valueCents).toBe(28_050);
    expect(probe.inputs.map((i) => i.id)).toEqual(["coverage", "promised_dates", "values", "job_types"]);
  });
});

describe("REPAIR_LATE_GRACE_DAYS", () => {
  it("is bounded 0 to 30, 0 by default, and the manifest agrees", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).REPAIR_LATE_GRACE_DAYS).toBe(0);
    for (const ok of [0, 7, 30]) expect(loadInstanceConfig({ ...base, REPAIR_LATE_GRACE_DAYS: String(ok) }).REPAIR_LATE_GRACE_DAYS).toBe(ok);
    for (const bad of ["-1", "31", "2.5", "week"]) expect(() => loadInstanceConfig({ ...base, REPAIR_LATE_GRACE_DAYS: bad }), bad).toThrow(/REPAIR_LATE_GRACE_DAYS/);
    const manifest = JSON.parse(readFileSync(new URL("../../../secrets/manifest/instance.json", import.meta.url), "utf8")) as { entries: { name: string; pattern?: string }[] };
    const pattern = new RegExp(manifest.entries.find((e) => e.name === "REPAIR_LATE_GRACE_DAYS")!.pattern!);
    for (const ok of ["0", "9", "10", "29", "30"]) expect(pattern.test(ok), ok).toBe(true);
    for (const bad of ["-1", "31", "40", "300", "00x"]) expect(pattern.test(bad), bad).toBe(false);
  });

  it("is suggested from the desk's own late repairs, and never from too few", async () => {
    const t = await start();
    await seed(t);
    const sample = await t.repairs.lateness("2026-01-01T05:00:00.000Z", "2027-01-01T05:00:00.000Z");
    // P4 5 days late, 1011 1 day.
    expect([...sample].sort((a, b) => a - b)).toEqual([1, 5]);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), repairLateness: (from, to) => t.repairs.lateness(from, to) }, NOW, 90);
    expect(report.suggestions.find((s) => s.setting === "REPAIR_LATE_GRACE_DAYS")).toMatchObject({ current: 0, suggested: null, sample: 2, wouldRaise: { current: 2, of: 2 } });
  });

  it("never changes a ticket or messages anyone: the repair desk code reaches no vendor", () => {
    for (const file of ["../src/repair-desk.ts", "../../retail/src/repair-desk.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "writeGate", "http.request", "sendMessage", "perform("]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
