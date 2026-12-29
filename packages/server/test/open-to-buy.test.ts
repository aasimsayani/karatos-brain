import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type StoredEvent } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import { coveredContext, createBrainApp, createMoneyList, createMoneyResults, createOpenToBuy, instanceLimits, loadInstanceConfig, onOrderSynced, openToBuyContext, readThresholdSuggestions, StaticDocumentationSource, SUPPORT_KEY_REFUSAL } from "../src/index.js";
import { at, counted, ev, NOW, otbEvents, partnersOut, restock, sale, season, TZ } from "../../retail/test/open-to-buy-fixture.js";
import { ORG } from "../../retail/test/product-fixture.js";

/**
 * Open to buy on a running instance: a year of sales by category, stock with costs and on-order counts, a supplier
 * invoice, purchase orders, aged pieces and a season peak, sent to POST /v1/events as the connectors write them, read
 * back through GET /v1/open-to-buy, ask, the brief, the money list and its results, the agents' context and threshold
 * calibration, against the figures worked out by hand in packages/retail/test/open-to-buy-fixture.ts. Every reference
 * is made up.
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
  const e = otbEvents();
  return [...e.sales, ...e.catalog, ...e.suppliers, ...e.orders];
};

/** Coverage with these integrations turned on, scheduled and synced just now. */
const covered = (ids: string[], clock: { now: Date }): (() => Promise<InstanceCoverage>) => {
  return async () => {
    const now = clock.now.toISOString();
    return instanceCoverage({ now, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: now })), imported: Object.fromEntries(ids.map((id) => [id, now])) });
  };
};

type Options = { memory?: MemoryStore; otb?: false; coverage?: string[]; env?: Record<string, string>; stores?: { actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres", ...(options.env ?? {}) });
  const hours = storeHours(TZ, "mon-sat 10:00-18:00; sun closed");
  const coverage = options.coverage ? covered(options.coverage, clock) : undefined;
  // Product performance's restocks, the season plan and pairings' partners out, as main wires them, here the fixture's.
  const otb = createOpenToBuy({
    memory,
    organizationId: ORG,
    timeZone: TZ,
    now: () => clock.now,
    settings: { months: config.OTB_MONTHS, stockToSales: config.OTB_STOCK_TO_SALES },
    storeHours: hours,
    restock: async () => restock(),
    season: async () => season(),
    partnersOut: async () => partnersOut(),
    ...(coverage ? { coverage } : {}),
  });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(options.otb === false ? {} : { openToBuy: () => otb.forMoneyList() }) });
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
    ...(options.otb === false ? {} : { openToBuy: otb }),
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
  return { call, send, clock, memory, otb, actions, resultStore };
}

const cat = (r: any, c: string) => r.categories.find((x: any) => x.category === c);
const otbOpps = (list: any, source = "otb_reorder") => list.items.flatMap((i: any) => i.opportunities).filter((o: any) => o.source === source);

describe("GET /v1/open-to-buy", () => {
  it("serves the plan worked out by hand", async () => {
    const t = await start();
    await t.send(everything());
    expect(t.memory instanceof InMemoryStore && (t.memory as InMemoryStore).deadLetters).toEqual([]);
    const res = await t.call("GET", "/v1/open-to-buy");
    expect(res.status).toBe(200);
    const r = res.body.openToBuy;
    expect([r.status, r.today, r.months, r.pace.share]).toEqual(["ok", "2027-01-01", ["2027-01", "2027-02", "2027-03"], 1.25]);
    expect(cat(r, "ring").months.map((m: any) => m.otbCents)).toEqual([380_000, -150_000, 350_000]);
    expect(cat(r, "earrings").months.map((m: any) => m.otbCents)).toEqual([362_500, -62_500, 62_500]);
    expect(cat(r, "pendant").months.map((m: any) => m.otbCents)).toEqual([-8_800, -16_500, 16_500]);
    expect(cat(r, "necklace").months.map((m: any) => m.otbCents)).toEqual([-100_000, 0, 0]);
    expect(r.totals.map((m: any) => m.otbCents)).toEqual([633_700, -289_000, 399_000]);
    expect([cat(r, "ring").weeksOfSupply, cat(r, "ring").sellThrough90, cat(r, "earrings").weeksOfSupply, r.agedCostCents, r.reorderBudgetCents]).toEqual([6.4, 0.667, 12.9, 207_800, 160_000]);
    expect(r.reorders.map((o: any) => [o.sku, o.units, o.costCents, o.withinBudget])).toEqual([
      ["R-1", 2, 80_000, true],
      ["E-1", 2, 50_000, true],
      ["P-4", 3, 33_000, false],
      ["E-2", 1, 30_000, true],
    ]);
    expect(r.aged.map((a: any) => [a.sku, a.action, a.markdownPriceCents])).toEqual([
      ["N-1", "markdown", 64_000],
      ["P-1", "markdown", 24_000],
      ["P-3", "move", null],
      ["P-2", "markdown", 19_000],
    ]);
    expect(r.headerOrders.map((h: any) => [h.id, h.month])).toEqual([
      ["PO-1", "2027-02"],
      ["QB-7", "2027-03"],
    ]);
    // A later month: the plan reaches it.
    const may = (await t.call("GET", "/v1/open-to-buy?month=2027-05")).body.openToBuy;
    expect([may.months.length, may.focusMonth]).toEqual([5, "2027-05"]);
    for (const bad of ["2027-13", "Feb", "2026-12", "2027-07", "2027-1"]) {
      const b = await t.call("GET", `/v1/open-to-buy?month=${bad}`);
      expect(b.status, bad).toBe(400);
    }
    expect((await t.call("GET", "/v1/open-to-buy?month=2027-07")).body.error).toBe("month must be from 2027-01 to 5 months after it");
    expect((await t.call("GET", "/v1/open-to-buy?month=Feb")).body.error).toBe("month must be a month written YYYY-MM, such as 2027-02");
  });

  it("reads the same across a restart", async () => {
    const t = await start();
    await t.send(everything());
    const before = (await t.call("GET", "/v1/open-to-buy")).body.openToBuy;
    const again = await start({ memory: t.memory, clock: t.clock });
    expect((await again.call("GET", "/v1/open-to-buy")).body.openToBuy).toEqual(before);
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
    const res = await t.call("GET", "/v1/open-to-buy", undefined, SUPPORT);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/open-to-buy", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/open-to-buy", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/open-to-buy", {})).status, method).toBe(405);
    const none = await start({ otb: false });
    expect(await none.call("GET", "/v1/open-to-buy")).toEqual({ status: 503, body: { error: "open to buy isn't set up on this instance" } });
  });

  it("withholds the plan when no sales system is connected, and says stock and on order aren't connected, never 0", async () => {
    const off = await start({ coverage: [] });
    await off.send(everything());
    const r = (await off.call("GET", "/v1/open-to-buy")).body;
    expect(r.coverage.state).toBe("not_connected");
    expect(r.openToBuy.status).toBe("not_connected");
    expect(r.openToBuy.totals[0].otbCents).toBeNull();
    // A store with only a marketplace's sales: no stock count, no purchase order.
    const e = otbEvents();
    const shop = await start({ coverage: ["etsy"] });
    await shop.send(e.sales);
    const s = (await shop.call("GET", "/v1/open-to-buy")).body.openToBuy;
    expect(s.stockKnown).toBe(false);
    // With no catalog, every piece is "other": last January's $2,000 × 1.25 × keystone 0.5 = $1,250.
    expect(s.categories.map((c: any) => c.category)).toEqual(["other"]);
    expect(cat(s, "other").months[0].beginningCents).toBeNull();
    expect(cat(s, "other").months[0].onOrderCents).toBeNull();
    expect(cat(s, "other").months[0].otbCents).toBeNull();
    expect(cat(s, "other").months[0].plannedSalesCents).toBe(125_000);
    expect(s.stockCoverage).toMatch(/^Stock on hand: not connected: .*not known, not 0\.$/);
    expect(s.onOrderCoverage).toMatch(/^On order: not connected: a stock system that reads purchase orders \(Cin7 Core or NetSuite\)\. On order is not read, not \$0\.00\.$/);
    expect(s.text).toContain(s.onOrderCoverage);
    // Cin7 Core connected and synced with nothing on order: a real $0.
    const cin7 = await start({ coverage: ["etsy", "cin7"] });
    await cin7.send([...e.sales, ...e.catalog.map((x) => (x.type === "inventory.counted" ? { ...x, payload: { ...x.payload, onOrder: undefined } } : x))]);
    const c = (await cin7.call("GET", "/v1/open-to-buy")).body.openToBuy;
    expect(cat(c, "ring").months[0].onOrderCents).toBe(0);
    expect(cat(c, "ring").months[0].otbCents).toBe(420_000);
    expect(c.onOrderCoverage).toBeUndefined();
    // A stock system connected and synced with no count in: stock isn't known, but it isn't "not connected" either.
    const counted0 = await start({ coverage: ["etsy", "cin7"] });
    await counted0.send(e.sales);
    const k = (await counted0.call("GET", "/v1/open-to-buy")).body.openToBuy;
    expect([k.stockKnown, k.stockCoverage]).toEqual([false, undefined]);
    // No Cin7 Core or NetSuite, but the buying desk's purchase orders are in: on order is read.
    const desk = await start({ coverage: ["etsy"] });
    await desk.send([...e.sales, ...e.orders]);
    const d = (await desk.call("GET", "/v1/open-to-buy")).body.openToBuy;
    expect([d.onOrderRead, d.onOrderCoverage]).toEqual([true, undefined]);
  });

  it("says plainly there is no history yet", async () => {
    const t = await start();
    const r = (await t.call("GET", "/v1/open-to-buy")).body.openToBuy;
    expect(r.status).toBe("no_data");
    expect(r.text).toBe("Open to buy: no sale has synced yet, so there is nothing to plan from.");
  });

  it("takes OTB_MONTHS and OTB_STOCK_TO_SALES", async () => {
    const t = await start({ env: { OTB_MONTHS: "2", OTB_STOCK_TO_SALES: "2" } });
    await t.send(everything());
    const r = (await t.call("GET", "/v1/open-to-buy")).body.openToBuy;
    expect(r.months).toEqual(["2027-01", "2027-02"]);
    expect(r.settings).toMatchObject({ months: 2, stockToSales: 2 });
    // Rings in January: $500 + $1,500 × 2 − $800 − $400 = $2,300.
    expect(cat(r, "ring").months[0].otbCents).toBe(230_000);
  });
});

describe("open to buy in config", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
  it("bounds OTB_MONTHS (3, 1 to 6) and OTB_STOCK_TO_SALES (3.0, 0.5 to 12), and lists them for support", () => {
    const c = loadInstanceConfig(base);
    expect([c.OTB_MONTHS, c.OTB_STOCK_TO_SALES]).toEqual([3, 3]);
    expect(loadInstanceConfig({ ...base, OTB_MONTHS: "1", OTB_STOCK_TO_SALES: "0.5" })).toMatchObject({ OTB_MONTHS: 1, OTB_STOCK_TO_SALES: 0.5 });
    expect(loadInstanceConfig({ ...base, OTB_MONTHS: "6", OTB_STOCK_TO_SALES: "12" })).toMatchObject({ OTB_MONTHS: 6, OTB_STOCK_TO_SALES: 12 });
    for (const bad of ["0", "7", "2.5", "soon"]) expect(() => loadInstanceConfig({ ...base, OTB_MONTHS: bad }), bad).toThrow(/OTB_MONTHS/);
    for (const bad of ["0.4", "12.5", "lots"]) expect(() => loadInstanceConfig({ ...base, OTB_STOCK_TO_SALES: bad }), bad).toThrow(/OTB_STOCK_TO_SALES/);
    const limits = instanceLimits(loadInstanceConfig({ ...base, OTB_STOCK_TO_SALES: "2.5" }));
    expect([limits.OTB_MONTHS, limits.OTB_STOCK_TO_SALES]).toEqual([
      { value: 3, default: 3, isDefault: true },
      { value: 2.5, default: 3, isDefault: false },
    ]);
  });
});

describe("open to buy in ask, the brief, the money list and the agents' context", () => {
  it("answers how much to buy for a month and whether the store is overstocked, and leaves the rest where they were", async () => {
    const t = await start();
    await t.send(everything());
    const a = (await t.call("POST", "/v1/ask", { question: "How much should we buy for February?" })).body.answer;
    expect([a.intent, a.status]).toEqual(["open_to_buy", "answered"]);
    expect(a.text.split("\n")[0]).toBe("February 2027: overbought by $2,890.00.");
    expect(a.facts[0]).toMatchObject({ label: "open to buy at cost, 2027-02", value: -289_000 });
    const may = (await t.call("POST", "/v1/ask", { question: "How much should we buy for May?" })).body.answer;
    expect(may.text.split("\n")[0]).toMatch(/^May 2027: /);
    expect(may.openToBuy.months).toHaveLength(5);
    const over = (await t.call("POST", "/v1/ask", { question: "Are we overstocked?" })).body.answer;
    expect(over.text.split("\n")[0]).toContain("Overbought this month: pendant by $88.00, necklace by $1,000.00.");
    expect((await t.call("POST", "/v1/ask", { question: "What's low on stock?" })).body.answer.intent).toBe("stock");
    expect((await t.call("POST", "/v1/ask", { question: "What sold in February?" })).body.answer.intent).toBe("sales");
    const none = await start({ otb: false });
    expect((await none.call("POST", "/v1/ask", { question: "Are we overstocked?" })).body.answer.text).toBe("Open to buy isn't set up on this instance.");
  });

  it("puts the month's plan in the brief on its first open day, an alert when a category goes overbought, and nothing otherwise", async () => {
    const t = await start();
    await t.send(everything());
    // The brief for 2026-12-31, read on Friday 2027-01-01: the first open day of January.
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(brief.openToBuy).toMatchObject({ kind: "monthly", month: "2027-01", otbCents: 633_700 });
    expect(brief.text).toContain("\nOpen to buy for 2027-01\nOpen to buy at cost: January 2027: $6,337.00 to buy;");
    // Three days on, nothing new is overbought: no section.
    t.clock.now = new Date(Date.parse(NOW) + 3 * DAY);
    expect((await t.call("GET", "/v1/brief?date=2027-01-03")).body.brief.openToBuy ?? null).toBeNull();
    // Ten more necklaces come in on the 4th: necklaces were already overbought; rings, with 10 more, go overbought.
    t.clock.now = new Date(Date.parse(NOW) + 4 * DAY);
    await t.send([{ ...counted("R-1", 12, 1, "2027-01-04"), id: "ring-count", idempotencyKey: "ring-count" }]);
    const alert = (await t.call("GET", "/v1/brief?date=2027-01-04")).body.brief;
    expect(alert.openToBuy.kind).toBe("alert");
    expect(alert.openToBuy.newlyOverbought.map((o: any) => o.category)).toEqual(["ring"]);
    // Rings: $500 + $4,500 − 12 × $400 − $400 = −$200.
    expect(alert.openToBuy.text).toContain("ring is overbought for January 2027 by $200.00 at cost");
    expect(alert.text).toContain("\nOpen to buy alert\n");
  });

  it("gives the money list its reorders and aged stock with stable ids, and follows each marked done", async () => {
    const t = await start();
    await t.send(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const opps = otbOpps(list);
    expect(opps.map((o: any) => [o.record.id, o.baseCents, o.valueCents])).toEqual([
      ["R-1", 200_000, 100_000],
      ["E-1", 100_000, 50_000],
      ["E-2", 60_000, 30_000],
    ]);
    const aged = otbOpps(list, "aged_stock");
    expect(aged.map((o: any) => [o.record.id, o.baseCents, o.valueCents])).toEqual([["pendant|P-1|P-3|P-2", 107_800, 26_950]]);
    const again = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    expect(otbOpps(again).map((o: any) => o.id)).toEqual(opps.map((o: any) => o.id));
    // R-1's reorder and the aged pendants marked done; two days on R-1's count goes up and P-3 sells.
    expect((await t.call("POST", `/v1/money-list/${opps[0].id}/done`, { actor: "Sam" })).status).toBe(200);
    expect((await t.call("POST", `/v1/money-list/${aged[0].id}/done`, { actor: "Sam" })).status).toBe(200);
    t.clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    await t.send([{ ...counted("R-1", 4, 0, "2027-01-02"), id: "r1-up", idempotencyKey: "r1-up" }, { ...sale("2027-01-02", "P-3", 15_000), id: "p3-sold", idempotencyKey: "p3-sold" }]);
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(r.credited.map((c: any) => [c.source, c.outcome.kind, c.outcome.cents]).sort()).toEqual([
      ["aged_stock", "sale", 15_000],
      ["otb_reorder", "stock_received", 0],
    ]);
    // A restart reads the same.
    const restarted = await start({ memory: t.memory, stores: { actions: t.actions, results: t.resultStore }, clock: t.clock });
    expect((await restarted.call("GET", "/v1/money-list/results")).body.results.credited).toEqual(r.credited);
    // Marked done, R-1's reorder stays off the list for January.
    expect(otbOpps((await restarted.call("GET", "/v1/money-list?limit=50")).body.moneyList).map((o: any) => o.record.id)).not.toContain("R-1");
  });

  it("gives Slack agents the plan for a buying question, and the coverage line when sales aren't connected", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = openToBuyContext(t.otb);
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("How much should we buy for February?"))!;
    expect(text).toContain("KaratOS orders, prices and sends nothing");
    expect(text).toContain("February 2027: overbought by $2,890.00");
    expect(text).not.toContain("@example.test");
    const missing = coveredContext("open_to_buy", covered([], t.clock), ctx);
    expect(await missing("Are we overstocked?")).toMatch(/^Open to buy: not connected/);
  });

  it("knows when a stock system that reads purchase orders is connected and synced", async () => {
    const clock = { now: new Date(NOW) };
    expect(onOrderSynced(await covered(["cin7"], clock)())).toBe(true);
    expect(onOrderSynced(await covered(["netsuite"], clock)())).toBe(true);
    expect(onOrderSynced(await covered(["shopify"], clock)())).toBe(false);
    expect(onOrderSynced(null)).toBe(false);
    // Connected and scheduled, but not synced yet: on order isn't known to be none.
    const pending = instanceCoverage({ now: NOW, enabled: ["cin7"], scheduled: ["cin7"], skipped: [], webhooks: [], runs: [], imported: {} });
    expect(onOrderSynced(pending)).toBe(false);
    // Synced once, but its last sync failed: its figures stand, but may be behind, so none read isn't taken as $0.
    const failed = instanceCoverage({ now: NOW, enabled: ["cin7"], scheduled: ["cin7"], skipped: [], webhooks: [], runs: [{ id: "cin7", outcome: "failed", finishedAt: NOW }], imported: { cin7: "2026-12-31T15:00:00.000Z" } });
    expect([failed.feeds.on_order.shown, failed.feeds.on_order.state, onOrderSynced(failed)]).toEqual([true, "sync_failed", false]);
  });
});

describe("open to buy's threshold calibration", () => {
  it("suggests OTB_STOCK_TO_SALES from the store's best months and OTB_MONTHS from its purchase orders' lead times", async () => {
    const t = await start();
    // 24 purchase orders, 10 to 79 days from created to received (3 days apart): the 90th percentile is 70 days, so
    // ceil(70 / 30) + 1 = 4 months. At 3 months (90 days) none would arrive after the plan's end; at 4, none either.
    const pos: StoredEvent[] = [];
    for (let i = 0; i < 24; i++) {
      const created = Date.parse("2026-07-01T15:00:00.000Z") + i * DAY;
      pos.push(ev("karatos", "purchase_order.created", new Date(created).toISOString(), { poId: `L-${i}`, vendorId: "vendor-1", expectedBy: "2026-12-01", totalCents: 1_000 }));
      pos.push(ev("karatos", "purchase_order.received", new Date(created + (10 + 3 * i) * DAY).toISOString(), { poId: `L-${i}` }));
    }
    await t.send(pos);
    // A store whose rings are 4 on hand at $1,000 through 2026-03 and 2026-04, with one sale a week in March.
    const catalog = [ev("inventory_pos", "inventory.received", at("2026-02-01"), { sku: "R-9", title: "R-9 title", category: "ring", retailPriceCents: 100_000, costCents: 40_000, quantity: 4 }), counted("R-9", 4, 0, "2026-02-02")];
    const weekly = ["2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23", "2026-03-30"].map((d) => sale(d, "R-9", 100_000));
    await t.send([...catalog.map((e, i) => ({ ...e, id: `cal-${i}`, idempotencyKey: `cal-${i}` })), ...weekly.map((e, i) => ({ ...e, id: `cal-s-${i}`, idempotencyKey: `cal-s-${i}` }))]);
    const settings = { storeHours: storeHours(TZ), otbMonths: 3, otbStockToSales: 3, otbStockToSalesRatios: (fromDay: string, toDay: string, from: string, to: string) => t.otb.stockToSales(fromDay, toDay, from, to), otbLeadDays: (from: string, to: string) => t.otb.leadDays(from, to) };
    const report = await readThresholdSuggestions(t.memory, ORG, settings, NOW, 365);
    const months = report.suggestions.find((x) => x.setting === "OTB_MONTHS")!;
    expect(months).toMatchObject({ unit: "months", current: 3, suggested: 4, change: "raise", sample: 24, distribution: { median: 43, p90: 73, max: 79 } });
    const ssr = report.suggestions.find((x) => x.setting === "OTB_STOCK_TO_SALES")!;
    // March: 4 × $1,000 over (a $1,000 week × 365 / 12 / 7) = 0.92 for its four 7-day weeks; its last 3 days, 0.39.
    expect(ssr).toMatchObject({ unit: "ratio", current: 3, suggested: null, sample: 5, distribution: { median: 0.92, max: 0.92 } });
    expect(ssr.reason).toContain("at least 20 are needed");
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 180);
    expect(empty.suggestions.find((x) => x.setting === "OTB_MONTHS")).toMatchObject({ current: 3, suggested: null, sample: 0 });
    expect(empty.suggestions.find((x) => x.setting === "OTB_STOCK_TO_SALES")).toMatchObject({ current: 3, suggested: null, sample: 0 });
  });
});
