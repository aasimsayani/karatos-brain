import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, type InstanceCoverage } from "@karatos/retail";
import {
  coveredContext,
  createBrainApp,
  createMoneyList,
  createMoneyResults,
  createPriceCheck,
  loadInstanceConfig,
  priceCheckContext,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { storeHours } from "@karatos/retail";
import { listed, NOW, ORG, sale, store, TZ } from "../../retail/test/price-check-fixture.js";

/**
 * The price check on a running instance: the store worked by hand in packages/retail/test/price-check-fixture.ts sent
 * to POST /v1/events as the connectors write it, read back through GET /v1/prices, ask, the brief, the money list and
 * its results, the agents' context and threshold calibration. Every name, SKU and amount is made up.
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
const everything = (metals = true) => {
  const s = store();
  return [...s.catalog, ...s.sales, ...s.suppliers, ...(metals ? s.metals : [])];
};

const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => {
  return async () => {
    const now = clock.now.toISOString();
    return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
  };
};

type Options = { memory?: MemoryStore; priceCheck?: false; coverage?: string[]; env?: Record<string, string>; stores?: { actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", ...(options.env ?? {}) });
  const priceCheck = createPriceCheck({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, settings: { targetMarginPercent: config.PRICE_TARGET_MARGIN_PERCENT } });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const on = options.priceCheck !== false;
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(on ? { priceCheck: () => priceCheck.forMoneyList() } : {}) });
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
    ...(on ? { priceCheck } : {}),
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
  return { call, send, clock, memory, priceCheck, actions, resultStore };
}

const fixOpps = (list: any) => list.items.flatMap((i: any) => i.opportunities).filter((o: any) => o.source === "price_fix");
const piece = (r: any, sku: string) => r.pieces.find((p: any) => p.sku === sku);

describe("GET /v1/prices", () => {
  it("serves every flag, price and value worked out by hand", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("GET", "/v1/prices");
    expect(res.status).toBe(200);
    const p = res.body.prices;
    expect([p.status, p.counts.pieces, p.counts.flagged, p.value.valueCents]).toEqual(["ok", 7, 4, 297_100]);
    expect(p.counts.notKnown).toMatchObject({ metal: 1, weight: 2, karat: 1, cost: 1 });
    expect(p.pieces.filter((x: any) => x.flags.length).map((x: any) => [x.sku, x.flags.map((f: any) => f.kind), x.correctedPriceCents, x.valueCents])).toEqual([
      ["CHAIN-PT", ["below_target_margin"], 160_000, 160_000],
      ["PEND-18", ["below_target_margin"], 140_000, 80_000],
      ["COIN-24", ["below_metal"], 134_200, 44_200],
      ["RING-14", ["metal_rose"], 94_300, 12_900],
    ]);
    expect([piece(p, "RING-14").metalValueCents, piece(p, "PEND-18").metalValueCents, piece(p, "CHAIN-PT").metalValueCents, piece(p, "COIN-24").metalValueCents]).toEqual([41_748, 42_941, 61_086, 107_351]);
    expect(piece(p, "CHAIN-PT")).toMatchObject({ costCents: 80_000, costSource: "stuller" });
    expect(p.sellingWell.map((x: any) => x.sku)).toEqual(["WATCH-1"]);
    expect(p.review.map((x: any) => [x.sku, x.similarMedianCents, x.floorCents])).toEqual([["RING-OLD", 85_000, 60_000]]);
    // Read-only: the report says so and never names a customer.
    expect(p.text).toContain("KaratOS changes no price");
    expect(JSON.stringify(res.body)).not.toContain("customer");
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
    expect(await t.call("GET", "/v1/prices", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/prices", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/prices", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/prices", {})).status, method).toBe(405);
    const none = await start({ priceCheck: false });
    expect(await none.call("GET", "/v1/prices")).toEqual({ status: 503, body: { error: "the price check isn't set up on this instance" } });
  });

  it("withholds the report when no store or stock system is connected, and the metal values when no metal price feed is, never 0", async () => {
    const off = await start({ coverage: [] });
    await off.send(everything(false));
    const r = (await off.call("GET", "/v1/prices")).body;
    expect(r.coverage.state).toBe("not_connected");
    expect(r.prices.status).toBe("not_connected");
    expect(r.prices.text).toMatch(/not connected/);
    expect(r.prices.value.valueCents).toBeNull();
    // A store and stock connected but no metal feed: no metal value, and the report says why, never $0.
    const noMetals = await start({ coverage: ["shopify", "inventory_pos"] });
    await noMetals.send(everything(false));
    const m = (await noMetals.call("GET", "/v1/prices")).body.prices;
    expect(m.metalCoverage).toMatch(/^Metal values: not connected: .*No metal value is shown, not \$0/);
    expect(m.text).toContain(m.metalCoverage);
    expect(m.pieces.every((x: any) => x.metalValueCents === null)).toBe(true);
    expect(m.counts.belowMetal + m.counts.metalRose).toBe(0);
    // Margin flags still stand on cost alone.
    expect(m.counts.belowTargetMargin).toBe(2);
    const all = await start({ coverage: ["shopify", "inventory_pos", "metals_api"] });
    await all.send(everything());
    const a = (await all.call("GET", "/v1/prices")).body.prices;
    expect(a.metalCoverage).toBeUndefined();
    expect(a.counts.flagged).toBe(4);
  });

  it("says plainly there is nothing to check yet", async () => {
    const t = await start();
    const p = (await t.call("GET", "/v1/prices")).body.prices;
    expect(p.status).toBe("no_data");
    expect(p.value.valueCents).toBe(0);
    const empty = await start({ coverage: ["shopify", "inventory_pos", "metals_api"] });
    expect((await empty.call("GET", "/v1/prices")).body.prices.text).toMatch(/^Price check: 0 pieces for sale with a price, so nothing to check yet\./);
    // Asked, it is a real 0, said so.
    const asked = (await empty.call("POST", "/v1/ask", { question: "Are any pieces underpriced?" })).body.answer;
    expect([asked.intent, asked.text.split("\n")[0]]).toEqual(["price_check", "0 pieces for sale with a price have come in, so nothing can be checked yet."]);
  });

  it("takes PRICE_TARGET_MARGIN_PERCENT", async () => {
    const t = await start({ env: { PRICE_TARGET_MARGIN_PERCENT: "25" } });
    await t.send(everything());
    const p = (await t.call("GET", "/v1/prices")).body.prices;
    // At 25% PEND-18 (30%) and CHAIN-PT (27.3%) clear; RING-14 and COIN-24 stay flagged on their metal.
    expect([p.settings.targetMarginPercent, p.counts.belowTargetMargin, p.counts.flagged]).toEqual([25, 0, 2]);
  });
});

describe("the price check's reads", () => {
  it("asks for one event over its cap, and says the report is partial when it gets it", async () => {
    const { readPriceCheck } = await import("../src/price-check.js");
    const { PRICE_MAX_EVENTS } = await import("@karatos/retail");
    const one = store().catalog[1]!;
    const asked: number[] = [];
    const memory = (size: number) => ({ eventsBetween: async (_o: string, types: readonly string[], _f: string, _t: string, limit: number) => (asked.push(limit), types.includes("product.updated") ? Array.from({ length: Math.min(size, limit) }, () => one) : []) }) as unknown as MemoryStore;
    const at = await readPriceCheck({ memory: memory(PRICE_MAX_EVENTS), organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    expect([at.status, asked.every((l) => l === PRICE_MAX_EVENTS + 1)]).toEqual(["ok", true]);
    const over = await readPriceCheck({ memory: memory(PRICE_MAX_EVENTS + 1), organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    expect(over.status).toBe("partial");
    expect(over.notes.at(-1)).toMatch(/^More events were found than were read/);
  });
});

describe("the price check in config", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  it("bounds PRICE_TARGET_MARGIN_PERCENT (50, 10 to 80)", () => {
    expect(loadInstanceConfig(base).PRICE_TARGET_MARGIN_PERCENT).toBe(50);
    expect(loadInstanceConfig({ ...base, PRICE_TARGET_MARGIN_PERCENT: "10" }).PRICE_TARGET_MARGIN_PERCENT).toBe(10);
    expect(loadInstanceConfig({ ...base, PRICE_TARGET_MARGIN_PERCENT: "80" }).PRICE_TARGET_MARGIN_PERCENT).toBe(80);
    for (const bad of ["9", "81", "50.5", "half"]) expect(() => loadInstanceConfig({ ...base, PRICE_TARGET_MARGIN_PERCENT: bad }), bad).toThrow(/PRICE_TARGET_MARGIN_PERCENT/);
  });
});

describe("the price check in ask, the brief, the money list and the agents' context", () => {
  it("answers underpriced and reprice-for-gold questions from the report, and leaves the metals department's where they were", async () => {
    const t = await start();
    await t.send(everything());
    const ask = async (question: string) => (await t.call("POST", "/v1/ask", { question })).body.answer;
    const a = await ask("Are any pieces underpriced?");
    expect([a.intent, a.status]).toEqual(["price_check", "answered"]);
    expect(a.text).toContain("CHAIN-PT");
    expect(a.priceCheck.counts.flagged).toBe(4);
    expect((await ask("Do we need to reprice for gold?")).intent).toBe("price_check");
    expect((await ask("What's the gold price?")).intent ?? null).toBeNull();
    expect((await ask("Any metal findings?")).intent).toBe("open_recommendations");
    expect((await ask("Is the metals sync working?")).intent).toBe("sync_health");
    expect((await ask("What gold pieces sold yesterday?")).intent).toBe("sales");
    const none = await start({ priceCheck: false });
    expect((await none.call("POST", "/v1/ask", { question: "Are any pieces underpriced?" })).body.answer.text).toBe("The price check isn't set up on this instance.");
  });

  it("puts a Price check section in the brief when a metal moved or a piece is newly flagged, and none otherwise", async () => {
    const t = await start();
    await t.send(everything());
    const brief = (await t.call("GET", "/v1/brief?date=2027-01-31")).body.brief;
    expect(brief.priceCheck.moves).toEqual([{ metal: "gold", movePercent: 8.6, fromCents: 205_000, toCents: 222_600 }]);
    expect(brief.priceCheck.newlyFlagged.map((x: any) => x.sku)).toEqual(["RING-14"]);
    expect(brief.text).toContain("\nPrice check\n");
    // Two days on, with nothing new: no section.
    t.clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    const later = (await t.call("GET", "/v1/brief?date=2027-02-02")).body.brief;
    expect(later.priceCheck ?? null).toBeNull();
    expect(later.text).not.toContain("\nPrice check\n");
  });

  it("gives the money list price_fix entries with stable ids, and follows one to the listing's new price and the margin it kept, across a restart", async () => {
    const t = await start();
    await t.send(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const opps = fixOpps(list);
    expect(opps.map((o: any) => [o.record.id, o.record.system, o.valueCents])).toEqual([
      ["CHAIN-PT|110000|160000", "shopify", 160_000],
      ["PEND-18|100000|140000", "inventory_pos", 80_000],
      ["COIN-24|90000|134200", "inventory_pos", 44_200],
      ["RING-14|90000|94300", "shopify", 12_900],
    ]);
    expect(opps[3].nextStep).toBe("Raise RING-14's price on shopify from $900.00 to at least $943.00. KaratOS changes no price.");
    const again = fixOpps((await t.call("GET", "/v1/money-list?limit=50")).body.moneyList);
    expect(again.map((o: any) => o.id)).toEqual(opps.map((o: any) => o.id));
    const ring = opps[3];
    const chain = opps[0];
    expect((await t.call("POST", `/v1/money-list/${ring.id}/done`, { actor: "Sam" })).status).toBe(200);
    expect((await t.call("POST", `/v1/money-list/${chain.id}/done`, { actor: "Sam" })).status).toBe(200);
    // A day on: the ring's listing goes to exactly the $943 suggested and sells there twice; the chain goes to
    // $1,200 only, short of the $1,600 suggested, so it isn't credited.
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    await t.send([{ ...listed("RING-14", 94_300, "2027-02-02"), occurredAt: "2027-02-02T14:00:00.000Z" }, { ...listed("CHAIN-PT", 120_000, "2027-02-02"), occurredAt: "2027-02-02T14:00:00.000Z" }]);
    await t.send([sale("2027-02-02", "RING-14", 94_300), sale("2027-02-02", "RING-14", 94_300)]);
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    const credited = r.credited.filter((c: any) => c.source === "price_fix").map((c: any) => [c.record.id, c.outcome.kind]);
    expect(credited).toEqual([["RING-14|90000|94300", "price_changed"]]);
    expect(r.priceFixes).toMatchObject({ done: 2, raised: 1, unitsSold: 2, marginKeptCents: 8_600 });
    expect(r.text).toContain("Price fixes: 1 of 2 marked done raised to the price suggested; 2 units sold since at the new price kept $86.00 of margin");
    // A restart reads the same results, and the report moves with the new prices: RING-14 clears.
    const restarted = await start({ memory: t.memory, stores: { actions: t.actions, results: t.resultStore }, clock: t.clock });
    const r2 = (await restarted.call("GET", "/v1/money-list/results")).body.results;
    expect([r2.credited, r2.priceFixes]).toEqual([r.credited, r.priceFixes]);
    const p = (await restarted.call("GET", "/v1/prices")).body.prices;
    expect(piece(p, "RING-14")).toMatchObject({ priceCents: 94_300, flags: [] });
    expect(piece(p, "CHAIN-PT")).toMatchObject({ priceCents: 120_000, correctedPriceCents: 160_000 });
  });

  it("gives Slack agents the flagged pieces for a pricing question, and the coverage line when nothing is connected", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = priceCheckContext(t.priceCheck);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("Are any pieces underpriced?"))!;
    expect(text).toContain("CHAIN-PT");
    expect(text).toContain("KaratOS changes no price");
    const noMetal = priceCheckContext(t.priceCheck, covered(["shopify"], t.clock));
    expect(await noMetal("Do we need to reprice for gold?")).not.toContain("Metal values: not connected");
    const missing = coveredContext("prices", covered([], t.clock), ctx);
    expect(await missing("Are any pieces underpriced?")).toMatch(/not connected/);
  });
});

describe("the price check in threshold calibration", () => {
  it("reads the margins the store sold at, and suggests nothing from too few", async () => {
    const t = await start();
    await t.send(everything());
    const settings = { storeHours: storeHours(TZ), priceTargetMarginPercent: 50 };
    const s = (await readThresholdSuggestions(t.memory, ORG, settings, NOW, 180)).suggestions.find((x) => x.setting === "PRICE_TARGET_MARGIN_PERCENT")!;
    // RING-14 3 units (50%, 55.6%, 55.6%), PEND-18 30%, CHAIN-PT 27.3%, WATCH-1 4 at 60%; COIN-24's cost isn't known.
    expect([s.sample, s.suggested, s.current]).toEqual([9, null, 50]);
    expect(s.reason).toMatch(/^only 9 units sold with a known cost/);
    // PEND-18 and CHAIN-PT sold under 50%; RING-14's 50% sale is at the target, not under it.
    expect(s.wouldRaise).toMatchObject({ current: 2, of: 9 });
  });

  it("finds the cost on a receipt from long before the period, up to a year before it", async () => {
    const t = await start();
    // Received 300 days before the 180-day period starts, sold in it.
    const old = (sku: string) => ({ ...store().catalog[0]!, id: `old-${sku}`, idempotencyKey: `old-${sku}`, occurredAt: new Date(Date.parse(NOW) - 480 * DAY).toISOString(), receivedAt: new Date(Date.parse(NOW) - 480 * DAY).toISOString(), payload: { sku, title: sku, category: "ring", quantity: 1, costCents: 10_000, retailPriceCents: 40_000 } });
    await t.send([old("AGED-1"), { ...sale("2027-01-10", "AGED-1", 40_000), id: "aged-sale", idempotencyKey: "aged-sale" }]);
    const settings = { storeHours: storeHours(TZ), priceTargetMarginPercent: 50 };
    const s = (await readThresholdSuggestions(t.memory, ORG, settings, NOW, 180)).suggestions.find((x) => x.setting === "PRICE_TARGET_MARGIN_PERCENT")!;
    expect([s.sample, s.distribution?.median]).toEqual([1, 75]);
  });
});
