import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type StoredEvent } from "@karatos/core";
import { instanceCoverage, storeHours, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  createBrainApp,
  createGoldBuyingDesk,
  createInstancePipeline,
  createMoneyList,
  createMoneyResults,
  goldBuyingContext,
  goldBuyingProbe,
  loadInstanceConfig,
  readThresholdSuggestions,
  REPORTS,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { goldEvents, NOW, ORG, TZ } from "../../retail/test/gold-buying-fixture.js";

/**
 * The gold buying desk on a running instance: the hand-worked fixture (packages/retail/test/gold-buying-fixture.ts,
 * where every figure is worked out) posted to POST /v1/events through the instance's own pipeline. Then the route,
 * coverage, the brief, ask, the money list and its results, Slack, readiness and the threshold suggestion.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const DAY = 86_400_000;
const SELLER = /seller-GP|sellerId/;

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

async function start(options: { gold?: false; holdDays?: number; coverage?: () => Promise<InstanceCoverage>; stores?: Stores; clock?: { now: Date } } = {}) {
  const { memory, actions, results } = options.stores ?? stores();
  const clock = options.clock ?? { now: new Date(NOW) };
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => clock.now });
  const gold = createGoldBuyingDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.holdDays !== undefined ? { settings: { holdDays: options.holdDays } } : {}) });
  const moneyResults = createMoneyResults({ memory, store: results, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(options.gold === false ? {} : { goldBuying: () => gold.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    moneyList,
    moneyResults,
    ...(options.gold === false ? {} : { goldBuying: gold }),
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
  return { call, post, clock, memory, gold, stores: { memory, actions, results } };
}

type T = Awaited<ReturnType<typeof start>>;

async function seed(t: T) {
  const { records, metals } = goldEvents();
  for (const e of [...metals, ...records]) await t.post(e);
}

const opportunities = async (t: T) => (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: Record<string, any>[] }) => i.opportunities) as Record<string, any>[];

describe("GET /v1/gold-buying", () => {
  it("gives purchases, metal on hand, settlements, compliance and actions, worked out by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/gold-buying");
    expect(res.status).toBe(200);
    const g = res.body.goldBuying;
    expect(g).toMatchObject({ status: "ok", settings: { holdDays: 10 } });
    expect(g.purchases.last30).toMatchObject({ purchases: 4, paidCents: 74_000, melt: { valued: 2, meltCents: 88_951, paidCents: 59_000, marginShare: 0.337 }, thin: { count: 1, overCents: 1_672 } });
    expect(g.purchases.last365.melt).toMatchObject({ valued: 3, meltCents: 1_374_981, marginShare: 0.193 });
    expect(g.onHand).toMatchObject({ purchases: 4, valueAtSpotCents: 76_988, expectedPayableCents: 69_810, oldest: { purchaseRef: "GP-1", ageDays: 12 }, pastHold: { purchases: 2, valueAtSpotCents: 69_553, expectedPayableCents: 62_598 } });
    expect(g.settlements.byRefiner.map((r: Record<string, any>) => [r.refiner, r.netCents, r.costCents, r.marginCents, r.payableShare, r.lowPayable])).toEqual([
      ["Example Refining", 1_130_000, 1_050_000, 80_000, 0.899, true],
      ["Second Refining", null, null, null, 0.972, false],
    ]);
    expect(g.settlements.lots.find((l: Record<string, any>) => l.lot === "R-7")).toMatchObject({ costCents: 20_745, costFrom: "average_estimate" });
    expect(g.compliance.last365).toMatchObject({ unverifiedId: { count: 1, purchaseRefs: ["GP-2"] }, cash: { count: 3, atOrOverLine: 1 } });
    expect(g.actions.map((a: Record<string, any>) => [a.rule, a.valueCents])).toEqual([
      ["gold_buying.send_past_hold", 62_598],
      ["gold_buying.second_refiner_quote", 90_852],
      ["gold_buying.review_buy_price", 1_672],
      ["gold_buying.record_seller_id", null],
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(SELLER);
  });

  it("reads the same after a restart on the same store, and a 12-day hold leaves only GP-1 past it", async () => {
    const shared = stores();
    const first = await start({ stores: shared });
    await seed(first);
    const before = (await first.call("GET", "/v1/gold-buying")).body.goldBuying;
    const again = (await (await start({ stores: shared })).call("GET", "/v1/gold-buying")).body.goldBuying;
    expect(again).toEqual(before);
    const held = (await (await start({ stores: shared, holdDays: 12 })).call("GET", "/v1/gold-buying")).body.goldBuying;
    expect(held.settings.holdDays).toBe(12);
    expect(held.onHand.pastHold).toMatchObject({ purchases: 1, byMetal: [{ metal: "gold", fineGrams: 8.83 }] });
  });

  it("is for the instance key only, GET only, and says when it isn't set up", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/gold-buying", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/gold-buying", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/gold-buying", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await t.call(method, "/v1/gold-buying", {})).status, method).toBe(405);
    expect((await t.call("GET", "/v1/gold-buying")).body.goldBuying.status).toBe("no_data");
    const none = await start({ gold: false });
    expect(await none.call("GET", "/v1/gold-buying")).toEqual({ status: 503, body: { error: "the gold buying desk isn't set up on this instance" } });
  });

  it("says not connected, never 0, with nothing feeding it, and a real 0 when refiner statements are connected", async () => {
    const off = (await (await start({ coverage: covered([]) })).call("GET", "/v1/gold-buying")).body;
    expect(off.coverage.state).toBe("not_connected");
    expect(off.goldBuying.status).toBe("not_connected");
    expect(off.goldBuying.purchases.last30.purchases).toBeNull();
    expect(off.goldBuying.onHand.valueAtSpotCents).toBeNull();
    expect(off.goldBuying.text).toBe("Gold buying: not connected: refiner statements. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
    const zero = (await (await start({ coverage: covered(["refiner_statements"]) })).call("GET", "/v1/gold-buying")).body.goldBuying;
    expect(zero.text).toContain("Gold buying desk: 0 gold purchases and 0 refiner settlements have come in, so there is no buy margin or metal on hand yet.");
  });
});

describe("the gold buying desk in the brief, ask, the money list and Slack", () => {
  it("gives the brief a Gold buying section with its actions, and none without", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2027-01-01")).body.brief;
    expect(brief.goldBuying).toMatchObject({ actions: 4, pastHold: 2, valueAtSpotCents: 76_988 });
    expect(brief.text).toContain("\nGold buying\n4 things to do");
    expect(JSON.stringify(brief.goldBuying)).not.toMatch(SELLER);
    const none = (await (await start()).call("GET", "/v1/brief?date=2027-01-01")).body.brief;
    expect(none.goldBuying).toBeUndefined();
    // With refiner statements not connected, the section is withheld, not shown as 0.
    const off = await start({ coverage: covered([]) });
    await seed(off);
    const withheld = (await off.call("GET", "/v1/brief?date=2027-01-01")).body.brief;
    expect(withheld.goldBuying).toBeUndefined();
    expect(withheld.text).not.toContain("\nGold buying\n");
  });

  it("answers the margin on gold buying and the refiner settlement in /v1/ask, with no seller", async () => {
    const t = await start();
    await seed(t);
    const margin = (await t.call("POST", "/v1/ask", { question: "What's our margin on gold buying?" })).body.answer;
    expect(margin).toMatchObject({ intent: "gold_buying", status: "answered" });
    expect(margin.facts).toContainEqual(expect.objectContaining({ label: "buy margin against melt, last 30 days", value: 29_951, unit: "cents" }));
    const refiner = (await t.call("POST", "/v1/ask", { question: "How did the refiner settlement go?" })).body.answer;
    expect(refiner.intent).toBe("gold_buying");
    expect(refiner.text.split("\n")[0]).toContain("Example Refining: 1 lot, payable 89.9%");
    for (const a of [margin, refiner]) expect(JSON.stringify(a)).not.toMatch(SELLER);
    expect((await t.call("POST", "/v1/ask", { question: "Any metal findings?" })).body.answer.intent).toBe("open_recommendations");
    expect((await t.call("POST", "/v1/ask", { question: "Do we need to reprice for gold?" })).body.answer.intent).toBe("price_check");
    const bare = (await (await start({ gold: false })).call("POST", "/v1/ask", { question: "What's our margin on gold buying?" })).body.answer;
    expect(bare).toMatchObject({ status: "no_data", text: "The gold buying desk isn't set up on this instance." });
  });

  it("lists gold past the hold as a gold_send entry with a stable id, and credits the refiner's settlement", async () => {
    const clock = { now: new Date(NOW) };
    const t = await start({ clock });
    await seed(t);
    const first = (await opportunities(t)).filter((o) => o.source === "gold_send");
    expect(first.map((o) => [o.record.kind, o.record.id, o.baseCents, o.valueCents, o.customerRef])).toEqual([["gold_metal", "gold", 5_691, 2_846, null]]);
    clock.now = new Date(Date.parse(NOW) + 3_600_000);
    expect((await opportunities(t)).filter((o) => o.source === "gold_send").map((o) => o.id)).toEqual(first.map((o) => o.id));
    expect((await t.call("POST", `/v1/money-list/${first[0]!.id}/done`, { actor: "Sam" })).status).toBe(200);
    clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    await t.post({ source: "refiner_statements", type: "refining.settlement_line_imported", occurredAt: "2027-01-04T00:00:00.000Z", payload: { lineId: "rl-3", refiner: "Example Refining", lot: "L-100", settledOn: "2027-01-04", metal: "gold", fineGrams: 8.8, fineTroyOunces: 0.283, creditCents: 60_000, feeCents: 1_000, netCents: 59_000, fineWeightCheck: "matches" } });
    const results = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(results.last30.current).toMatchObject({ done: 1, converted: 1, collectedCents: 59_000 });
    expect(results.credited.map((c: Record<string, any>) => [c.source, c.outcome.kind, c.outcome.cents])).toEqual([["gold_send", "metal_settled", 59_000]]);
    // And the lot is settled: GP-1 is no longer on hand.
    const after = (await t.call("GET", "/v1/gold-buying")).body.goldBuying;
    expect(after.onHand.items.map((i: { purchaseRef: string }) => i.purchaseRef)).not.toContain("GP-1");
    const bare = (await (await start({ gold: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "gold_send")).toMatchObject({ available: false });
  });

  it("gives the gold_send entry a new id with a new spot reading, so one marked done comes back when spot moves again", async () => {
    const clock = { now: new Date(NOW) };
    const t = await start({ clock });
    await seed(t);
    const [first] = (await opportunities(t)).filter((o) => o.source === "gold_send");
    expect((await t.call("POST", `/v1/money-list/${first!.id}/done`, { actor: "Sam" })).status).toBe(200);
    clock.now = new Date(Date.parse(NOW) + DAY);
    // Gold up 5% again on 2027-01-03: $2,200 to $2,310.
    await t.post({ source: "metals_api", type: "metal.price_updated", occurredAt: "2027-01-03T15:00:00.000Z", payload: { metal: "gold", spotPerTroyOunceCents: 231_000 } });
    const next = (await opportunities(t)).filter((o) => o.source === "gold_send");
    expect(next).toHaveLength(1);
    expect(next[0]!.id).not.toBe(first!.id);
    expect(next[0]!.record).toMatchObject({ kind: "gold_metal", id: "gold" });
  });

  it("gives Slack grams, counts and dollars only, and only for a gold buying question", async () => {
    const t = await start();
    await seed(t);
    const context = goldBuyingContext(t.gold);
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    expect(await context("<@U0BOT> do we need to reprice for gold?")).toBeNull();
    const said = (await context("<@U0BOT> what's our margin on gold buying?"))!;
    expect(said).toContain("buy margin 33.7% of melt");
    expect(said).not.toMatch(SELLER);
  });

  it("gives report readiness its inputs and the expected payable on hand", async () => {
    const t = await start();
    await seed(t);
    const probe = goldBuyingProbe(await t.gold.report(), undefined);
    expect(probe.valueCents).toBe(69_810);
    // 4 of 5 gold items have a karat; 3 of 5 purchases valued; 1 of 2 lots matched by its lot.
    expect(probe.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([
      ["coverage", "not_applicable", null],
      ["karats", "pass", 0.8],
      ["melt", "warn", 0.6],
      ["lots", "warn", 0.5],
    ]);
    const empty = goldBuyingProbe(await (await start()).gold.report(), undefined);
    expect(empty.inputs.slice(1).map((i) => i.status)).toEqual(["not_applicable", "not_applicable", "not_applicable"]);
    expect(REPORTS.gold_buying_desk).toEqual({ name: "Gold buying desk", route: "GET /v1/gold-buying", doc: "docs/gold-buying-desk.md", settings: ["GOLD_HOLD_DAYS"] });
  });
});

describe("GOLD_HOLD_DAYS", () => {
  it("is bounded 0 to 60, 10 by default, and the manifest agrees", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).GOLD_HOLD_DAYS).toBe(10);
    for (const ok of [0, 7, 60]) expect(loadInstanceConfig({ ...base, GOLD_HOLD_DAYS: String(ok) }).GOLD_HOLD_DAYS).toBe(ok);
    for (const bad of ["-1", "61", "2.5", "week"]) expect(() => loadInstanceConfig({ ...base, GOLD_HOLD_DAYS: bad }), bad).toThrow(/GOLD_HOLD_DAYS/);
    const manifest = JSON.parse(readFileSync(new URL("../../../secrets/manifest/instance.json", import.meta.url), "utf8")) as { entries: { name: string; pattern?: string }[] };
    const pattern = new RegExp(manifest.entries.find((e) => e.name === "GOLD_HOLD_DAYS")!.pattern!);
    for (const ok of ["0", "9", "10", "45", "59", "60"]) expect(pattern.test(ok), ok).toBe(true);
    for (const bad of ["-1", "61", "70", "600", "00x"]) expect(pattern.test(bad), bad).toBe(false);
  });

  it("is suggested from how long the store's own lots were held, and never from too few", async () => {
    const t = await start();
    await seed(t);
    expect(await t.gold.holdDays("2026-01-01T05:00:00.000Z", "2027-01-01T05:00:00.000Z")).toEqual([15]);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), goldHeld: (from, to) => t.gold.holdDays(from, to) }, NOW, 90);
    expect(report.suggestions.find((s) => s.setting === "GOLD_HOLD_DAYS")).toMatchObject({ current: 10, suggested: null, sample: 1, wouldRaise: { current: 0, of: 1 } });
    const many = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), goldHoldDays: 7, goldHeld: async () => [3, 12, 12, 13, 13, 14, 14, 14, 15, 15, 15, 16, 16, 17, 18, 18, 20, 21, 25, 30] }, NOW, 90);
    // The 10th percentile of 20 is the 2nd, 12 days: suggested 12. At 7, 1 lot (3 days) was settled inside the hold.
    expect(many.suggestions.find((s) => s.setting === "GOLD_HOLD_DAYS")).toMatchObject({ current: 7, suggested: 12, change: "raise", sample: 20, distribution: { p10: 12 }, wouldRaise: { current: 1, suggested: 1, of: 20 } });
    const high = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), goldHeld: async () => Array.from({ length: 20 }, () => 90) }, NOW, 90);
    expect(high.suggestions.find((s) => s.setting === "GOLD_HOLD_DAYS")).toMatchObject({ suggested: 60 });
  });

  it("sells, sends and pays nothing: the gold buying desk code reaches no vendor", () => {
    for (const file of ["../src/gold-buying-desk.ts", "../../retail/src/gold-buying-desk.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "writeGate", "http.request", "sendMessage", "perform("]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
