import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryAudienceExportLog, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import {
  coveredContext,
  createAudiences,
  createBrainApp,
  createMoneyList,
  createMoneyResults,
  createPairings,
  loadInstanceConfig,
  pairingsContext,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { C, fixture, NOW, ORG, sale, TZ } from "../../retail/test/pairing-fixture.js";

/**
 * Pairings on a running instance: a year of sales, the catalog and stock, and two customers' consent, sent to
 * POST /v1/events as the connectors write them, read back through GET /v1/pairings, ask, the brief, the money list and
 * its results, the agents' context and threshold calibration, against the figures worked out by hand in
 * packages/retail/test/pairing-fixture.ts. Every reference is made up.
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
  const f = fixture();
  return [...f.sales, ...f.catalog, ...f.profiles];
};

const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => {
  return async () => {
    const now = clock.now.toISOString();
    return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
  };
};

type Options = { memory?: MemoryStore; pairings?: false; coverage?: string[]; env?: Record<string, string>; stores?: { actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", ...(options.env ?? {}) });
  const pairing = { minOrders: config.PAIRING_MIN_ORDERS, windowDays: config.PAIRING_WINDOW_DAYS };
  const audiences = createAudiences({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, log: new InMemoryAudienceExportLog(), pairing });
  const pairings = createPairings({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, settings: pairing, audiences: () => audiences.report() });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const on = options.pairings !== false;
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(on ? { pairings: () => pairings.forMoneyList() } : {}) });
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
    audiences,
    ...(on ? { pairings } : {}),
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
  const send = async (events: StoredEvent[]) => {
    for (const e of events) {
      const res = await call("POST", "/v1/events", envelope(e));
      expect([202, 200], JSON.stringify(res.body)).toContain(res.status);
    }
  };
  return { call, send, clock, memory, pairings, actions, resultStore };
}

const pairingOpps = (list: any) => list.items.flatMap((i: any) => i.opportunities).filter((o: any) => o.source === "pairing");

describe("GET /v1/pairings", () => {
  it("serves the pairs, follow-ons, cross-sells, stock flags and segment worked out by hand", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("GET", "/v1/pairings");
    expect(res.status).toBe(200);
    const p = res.body.pairings;
    expect([p.status, p.visits, p.settings.minOrders, p.settings.windowDays]).toEqual(["ok", 44, 5, 365]);
    expect(p.basket.products.map((x: any) => [x.a.sku, x.b.sku, x.together, x.support, x.confidence, x.lift])).toEqual([["EAR-1", "PEND-1", 6, 0.136, { aToB: 0.75, bToA: 0.6 }, 3.3]]);
    expect(p.basket.hidden).toEqual({ belowMinimum: 2, belowLift: 0 });
    expect(p.followOn.pairs.map((f: any) => [f.from, f.to, f.medianDays, f.fromDays, f.toDays, f.rate, f.lift])).toEqual([["engagement_ring", "wedding_band", 50, 40, 70, 0.714, 2.71]]);
    expect(p.crossSells.map((c: any) => [c.level, c.from.key, c.valueCents, c.listing])).toEqual([
      ["category", "earrings", 120_000, "not_read"],
      ["product", "EAR1", 120_000, "not_read"],
      ["product", "PEND1", 108_000, "not_read"],
      ["category", "pendant", 108_000, "not_read"],
    ]);
    expect(p.stock.map((s: any) => [s.partner.key, s.onHand, s.valueCents])).toEqual(expect.arrayContaining([["EAR1", 0, 180_000], ["earrings", 0, 180_000]]));
    expect(p.segment).toMatchObject({ id: "ready_for_next_piece", size: 1, valueCents: 107_100, exportPath: "/v1/audiences/ready_for_next_piece/export.csv" });
    // The report never names a customer: the segment is in audiences, behind its consent and export rules.
    expect(JSON.stringify(res.body)).not.toContain("pos_customer");
    expect(JSON.stringify(res.body)).not.toContain("@example.test");
    const a = (await t.call("GET", "/v1/audiences")).body.audiences.segments.find((s: any) => s.id === "ready_for_next_piece");
    expect([a.size, a.valueCents, a.excluded.no_consent, a.members.map((m: any) => m.customer)]).toEqual([1, 107_100, 1, [C("e7")]]);
    const csv = await t.call("GET", "/v1/audiences/ready_for_next_piece/export.csv?by=Sam");
    expect(csv.status).toBe(200);
    expect(csv.body.text).toContain("e7@example.test");
    expect(csv.body.text).not.toContain("e10@example.test");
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
    const res = await t.call("GET", "/v1/pairings", undefined, SUPPORT);
    expect(res).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/pairings", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/pairings", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/pairings", {})).status, method).toBe(405);
    const none = await start({ pairings: false });
    expect(await none.call("GET", "/v1/pairings")).toEqual({ status: 503, body: { error: "pairings aren't set up on this instance" } });
  });

  it("withholds the pairs when no sales system is connected, and the stock flags when no stock system is, never 0", async () => {
    const off = await start({ coverage: [] });
    await off.send(everything());
    const r = (await off.call("GET", "/v1/pairings")).body;
    expect(r.coverage.state).toBe("not_connected");
    // Every figure is null, never 0: the shared coverage helper's rule.
    expect(r.pairings.basket.products.map((x: any) => [x.together, x.support, x.lift])).toEqual([[null, null, null]]);
    expect(r.pairings.crossSells.every((c: any) => c.valueCents === null)).toBe(true);
    expect(r.pairings.status).toBe("not_connected");
    expect(r.pairings.text).toMatch(/not connected/);
    const shop = await start({ coverage: ["shopify"] });
    await shop.send(everything());
    const s = (await shop.call("GET", "/v1/pairings")).body.pairings;
    expect(s.basket.products).toHaveLength(1);
    expect(s.stock).toBeNull();
    expect(s.stockCoverage).toMatch(/^Partner stock: not connected: .*No stock flag is shown, not "none out"\.$/);
    expect(s.text).toContain(s.stockCoverage);
    const pos = await start({ coverage: ["shopify", "inventory_pos"] });
    await pos.send(everything());
    expect((await pos.call("GET", "/v1/pairings")).body.pairings.stock).toHaveLength(2);
  });

  it("reads the window from its first day, in the store's time zone, to now", async () => {
    const t = await start();
    // 2026-01-25 is the window's first day: 00:30 that morning in New York counts; 23:30 the night before doesn't.
    const first = { ...sale("2026-01-25", ["PEND-1", "EAR-1"]), id: "pr-first", idempotencyKey: "pr-first", occurredAt: "2026-01-25T05:30:00.000Z", receivedAt: "2026-01-25T05:30:00.000Z" };
    const before = { ...sale("2026-01-24", ["PEND-1", "EAR-1"]), id: "pr-before", idempotencyKey: "pr-before", occurredAt: "2026-01-25T04:30:00.000Z", receivedAt: "2026-01-25T04:30:00.000Z" };
    const now = { ...sale("2027-01-25", ["PEND-1", "EAR-1"]), id: "pr-now", idempotencyKey: "pr-now", occurredAt: NOW, receivedAt: NOW };
    await t.send([...everything(), first, before, now]);
    const p = (await t.call("GET", "/v1/pairings")).body.pairings;
    expect([p.visits, p.basket.products[0].together]).toEqual([46, 8]);
  });

  it("says plainly there is no history yet", async () => {
    const t = await start();
    const p = (await t.call("GET", "/v1/pairings")).body.pairings;
    expect([p.status, p.text]).toEqual(["no_data", "Pairings: no sales have synced, so nothing is known to sell together yet."]);
    // Connected and synced with no sales is a real 0, said so.
    const empty = await start({ coverage: ["shopify", "inventory_pos"] });
    expect((await empty.call("GET", "/v1/pairings")).body.pairings.text).toMatch(/^Pairings: 0 completed sales in the window, so nothing sells together yet\.\n/);
  });

  it("takes PAIRING_MIN_ORDERS and PAIRING_WINDOW_DAYS", async () => {
    const t = await start({ env: { PAIRING_MIN_ORDERS: "7" } });
    await t.send(everything());
    const p = (await t.call("GET", "/v1/pairings")).body.pairings;
    expect([p.settings.minOrders, p.basket.products.length, p.followOn.pairs.length]).toEqual([7, 0, 0]);
    // The audience follows the same settings: no measured pair, no one ready.
    expect((await t.call("GET", "/v1/audiences")).body.audiences.segments.find((s: any) => s.id === "ready_for_next_piece").size).toBe(0);
    const short = await start({ env: { PAIRING_WINDOW_DAYS: "120", PAIRING_MIN_ORDERS: "2" } });
    await short.send(everything());
    const s = (await short.call("GET", "/v1/pairings")).body.pairings;
    expect([s.settings.fromDay, s.basket.products.map((x: any) => [x.a.sku, x.together])]).toEqual(["2026-09-27", [["EAR-1", 2]]]);
  });
});

describe("pairings in config", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  it("bounds PAIRING_MIN_ORDERS (5, 2 to 100) and PAIRING_WINDOW_DAYS (365, 30 to 1096)", () => {
    const c = loadInstanceConfig(base);
    expect([c.PAIRING_MIN_ORDERS, c.PAIRING_WINDOW_DAYS]).toEqual([5, 365]);
    expect(loadInstanceConfig({ ...base, PAIRING_MIN_ORDERS: "2", PAIRING_WINDOW_DAYS: "30" })).toMatchObject({ PAIRING_MIN_ORDERS: 2, PAIRING_WINDOW_DAYS: 30 });
    expect(loadInstanceConfig({ ...base, PAIRING_MIN_ORDERS: "100", PAIRING_WINDOW_DAYS: "1096" })).toMatchObject({ PAIRING_MIN_ORDERS: 100, PAIRING_WINDOW_DAYS: 1096 });
    for (const bad of ["1", "101", "2.5", "lots"]) expect(() => loadInstanceConfig({ ...base, PAIRING_MIN_ORDERS: bad }), bad).toThrow(/PAIRING_MIN_ORDERS/);
    for (const bad of ["29", "1097", "2.5", "a year"]) expect(() => loadInstanceConfig({ ...base, PAIRING_WINDOW_DAYS: bad }), bad).toThrow(/PAIRING_WINDOW_DAYS/);
  });
});

describe("pairings in ask, the brief, the money list and the agents' context", () => {
  it("answers what-sells-with questions from the report, and leaves the rest where they were", async () => {
    const t = await start();
    await t.send(everything());
    const a = (await t.call("POST", "/v1/ask", { question: "What sells with this pendant?" })).body.answer;
    expect([a.intent, a.status]).toEqual(["pairings", "answered"]);
    expect(a.text).toContain("earrings + pendant");
    expect(a.facts[0].value).toBe(6);
    // Narrowed to the pendant: its pairs, not the follow-on that has nothing to do with it.
    expect([a.pairings.focus, a.pairings.followOn.pairs.length]).toEqual([{ level: "category", key: "pendant", name: "pendant" }, 0]);
    expect((await t.pairings.report()).focus).toBeNull();
    const x = (await t.call("POST", "/v1/ask", { question: "What should we cross-sell?" })).body.answer;
    expect(x.intent).toBe("pairings");
    expect((await t.call("POST", "/v1/ask", { question: "What sold yesterday?" })).body.answer.intent).toBe("sales");
    expect((await t.call("POST", "/v1/ask", { question: "Who should we email?" })).body.answer.intent).toBe("audiences");
    const none = await start({ pairings: false });
    expect((await none.call("POST", "/v1/ask", { question: "What sells with this pendant?" })).body.answer.text).toBe("Pairings aren't set up on this instance.");
  });

  it("puts a Pairings this week section in Monday's brief, and none on other days", async () => {
    const t = await start();
    await t.send(everything());
    // The brief dated Sunday 2027-01-24 is read on Monday morning.
    const brief = (await t.call("GET", "/v1/brief?date=2027-01-24")).body.brief;
    expect(brief.pairings).toMatchObject({ date: "2027-01-25", topPair: { a: "earrings", b: "pendant", together: 6, lift: 3.3 }, segment: { size: 1, valueCents: 107_100 } });
    expect(brief.text).toContain("\nPairings this week\nTop pair: earrings + pendant: 6 of 44 visits together, lift 3.3.");
    const tue = (await t.call("GET", "/v1/brief?date=2027-01-25")).body.brief;
    expect(tue.pairings ?? null).toBeNull();
    expect(tue.text).not.toContain("Pairings this week");
  });

  it("gives the money list pairing entries with stable ids, and follows them to the order with both and the customer's band, across a restart", async () => {
    const t = await start();
    await t.send(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const opps = pairingOpps(list);
    expect(opps.map((o: any) => [o.record.id, o.baseCents, o.rate, o.valueCents, o.customerRef ?? null])).toEqual([
      ["category:earrings>category:pendant", 160_000, 0.75, 120_000, null],
      ["sku:EAR-1>sku:PEND-1", 160_000, 0.75, 120_000, null],
      ["sku:PEND-1>sku:EAR-1", 180_000, 0.6, 108_000, null],
      ["category:pendant>category:earrings", 180_000, 0.6, 108_000, null],
      ["category:engagement_ring>category:wedding_band", 150_000, 0.714, 107_100, C("e7")],
    ]);
    const again = pairingOpps((await t.call("GET", "/v1/money-list?limit=50")).body.moneyList);
    expect(again.map((o: any) => o.id)).toEqual(opps.map((o: any) => o.id));
    const sku = opps.find((o: any) => o.record.id === "sku:PEND-1>sku:EAR-1");
    const follow = opps[4];
    expect((await t.call("POST", `/v1/money-list/${sku.id}/done`, { actor: "Sam" })).status).toBe(200);
    expect((await t.call("POST", `/v1/money-list/${follow.id}/done`, { actor: "Sam" })).status).toBe(200);
    // A day on: an online order with both, and e7's wedding band.
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    const both = { ...sale("2027-01-26", ["PEND-1", "EAR-1"], "online"), id: "pr-both", idempotencyKey: "pr-both" };
    const band = { ...sale("2027-01-26", ["WB-1"], "store", C("e7")), id: "pr-band", idempotencyKey: "pr-band" };
    await t.send([both, band]);
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    const credited = r.credited.filter((c: any) => c.source === "pairing").map((c: any) => [c.record.id, c.outcome.kind, c.outcome.cents]);
    expect(credited).toEqual(expect.arrayContaining([
      ["sku:PEND-1>sku:EAR-1", "sale", 30_000],
      ["category:engagement_ring>category:wedding_band", "sale", 150_000],
    ]));
    expect(credited).toHaveLength(2);
    // A restart reads the same results, and the report moves with the new order: 7 of 46 visits.
    const restarted = await start({ memory: t.memory, stores: { actions: t.actions, results: t.resultStore }, clock: t.clock });
    expect((await restarted.call("GET", "/v1/money-list/results")).body.results.credited).toEqual(r.credited);
    const p = (await restarted.call("GET", "/v1/pairings")).body.pairings;
    expect(p.basket.products.map((x: any) => [x.together, x.visits, x.lift])).toEqual([[7, 46, 3.25]]);
    // e7 bought the band: no longer ready for the next piece.
    expect(p.segment.size).toBe(0);
  });

  it("gives Slack agents the pairs for a what-sells-with question, and the coverage line when sales aren't connected", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = pairingsContext(t.pairings);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("What sells with this pendant?"))!;
    expect(text).toContain("KaratOS lists, links and sends nothing");
    expect(text).toContain("earrings + pendant");
    expect(text).not.toContain("pos_customer");
    const noStock = pairingsContext(t.pairings, covered(["shopify"], t.clock));
    expect(await noStock("What should we cross-sell?")).toContain("Partner stock: not connected");
    const missing = coveredContext("sales", covered([], t.clock), ctx);
    expect(await missing("What sells with this pendant?")).toMatch(/^Orders and sales: not connected/);
  });
});

describe("pairings in threshold calibration", () => {
  it("suggests PAIRING_MIN_ORDERS and PAIRING_WINDOW_DAYS from the store's own sales", async () => {
    const t = await start();
    await t.send(everything());
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), pairingMinOrders: 5, pairingWindowDays: 365 }, NOW, 365);
    const min = report.suggestions.find((x) => x.setting === "PAIRING_MIN_ORDERS")!;
    const win = report.suggestions.find((x) => x.setting === "PAIRING_WINDOW_DAYS")!;
    expect(min).toMatchObject({ current: 5 });
    expect(win).toMatchObject({ current: 365 });
    // 8 customers came back (e1..e6 and c1, c2): under the 20 a suggestion needs.
    expect([win.sample, win.suggested]).toEqual([8, null]);
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 180);
    expect(empty.suggestions.find((x) => x.setting === "PAIRING_MIN_ORDERS")).toMatchObject({ current: 5, suggested: null, sample: 0 });
    expect(empty.suggestions.find((x) => x.setting === "PAIRING_WINDOW_DAYS")).toMatchObject({ current: 365, suggested: null, sample: 0 });
  });

  it("suggests a longer window when customers come back later than it", async () => {
    const t = await start();
    // 20 customers each come back 105 to 295 days after their first purchase: the 90th percentile (nearest rank, the
    // 18th) is 275, twice that is 550, rounded up to 30 days: 570. With 365 days, the 12 who came back after more than
    // 182 days would be missed twice over; with 570, the one after 295.
    const events: StoredEvent[] = [];
    for (let i = 0; i < 20; i++) {
      const first = new Date(Date.parse("2025-06-01T15:00:00.000Z") + i * DAY).toISOString().slice(0, 10);
      const next = new Date(Date.parse(`${first}T15:00:00.000Z`) + (105 + 10 * i) * DAY).toISOString().slice(0, 10);
      events.push({ ...sale(first, ["RING-1"], "store", C(`w${i}`)), id: `w${i}a`, idempotencyKey: `w${i}a` }, { ...sale(next, ["RING-1"], "store", C(`w${i}`)), id: `w${i}b`, idempotencyKey: `w${i}b` });
    }
    await t.send(events);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), pairingWindowDays: 365 }, NOW, 730);
    expect(report.suggestions.find((x) => x.setting === "PAIRING_WINDOW_DAYS")).toMatchObject({ current: 365, sample: 20, suggested: 570, wouldRaise: { current: 12, suggested: 1, of: 20 } });
  });

  it("suggests PAIRING_MIN_ORDERS one over the coincidences nine in ten stay within", async () => {
    const t = await start();
    // Over 2026-01-26 to 2027-01-25 (halves split at 2026-07-27), 20 pairs of pieces of no known category bought
    // together only in the first half: 10 twice, 5 three times, 3 four times, 2 six times. The 90th percentile is 4: 5.
    // One more pair together 3 times in each half held, and isn't a coincidence. 30 visits of one piece keep the lift up.
    const counts = [...Array(10).fill(2), ...Array(5).fill(3), ...Array(3).fill(4), ...Array(2).fill(6)];
    const events: StoredEvent[] = [];
    let n = 0;
    const visit = (day: string, skus: string[]) => {
      n++;
      events.push({ ...sale(day, ["RING-1"]), id: `co${n}`, idempotencyKey: `co${n}`, payload: { saleId: `pos:order:co${n}`, channel: "store", totalCents: skus.length * 1_000, payments: [{ method: "card", amountCents: skus.length * 1_000 }], lines: skus.map((sku) => ({ sku, quantity: 1, unitPriceCents: 1_000, discountCents: 0 })) } });
    };
    counts.forEach((c, i) => {
      for (let j = 0; j < c; j++) visit(`2026-0${2 + (j % 5)}-1${i % 10}`, [`K${i}-A`, `K${i}-B`]);
    });
    for (let j = 0; j < 3; j++) visit(`2026-03-2${j}`, ["H-A", "H-B"]), visit(`2026-10-2${j}`, ["H-A", "H-B"]);
    for (let j = 0; j < 30; j++) visit(`2026-${j % 2 ? "05" : "11"}-${String(1 + (j % 28)).padStart(2, "0")}`, [`ONE-${j}`]);
    await t.send(events);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), pairingMinOrders: 3 }, NOW, 365);
    // With 3, the 10 coincidences bought together 3 or more times would show; with 5, the 2 bought together 6 times.
    expect(report.suggestions.find((x) => x.setting === "PAIRING_MIN_ORDERS")).toMatchObject({ current: 3, sample: 20, suggested: 5, wouldRaise: { current: 10, suggested: 2, of: 21 } });
  });

  it("marks the report partial when a read reaches its cap, asking for one over the cap", async () => {
    const memory = new InMemoryStore();
    const limits: number[] = [];
    const { sales } = fixture();
    const capped = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween")
          return async (_org: string, types: readonly string[], _from: string, _to: string, limit: number) => {
            limits.push(limit);
            return types.includes("sale.completed") ? Array.from({ length: limit }, (_, i) => ({ ...sales[0]!, id: `cap-${i}`, organizationId: ORG })) : [];
          };
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const report = await createPairings({ memory: capped, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }).report();
    expect([report.status, limits]).toEqual(["partial", [50_001, 50_001]]);
    // The same sale, read 50,000 times, is one visit.
    expect(report.visits).toBe(1);
    const exact = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween") return async (_org: string, types: readonly string[]) => (types.includes("sale.completed") ? Array.from({ length: 50_000 }, (_, i) => ({ ...sales[0]!, id: `cap-${i}`, organizationId: ORG })) : []);
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect((await createPairings({ memory: exact, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }).report()).status).toBe("ok");
  });
});
