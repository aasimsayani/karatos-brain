import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryLeadStore, InMemoryMoneyListStore, InMemoryStore, InMemoryWriteAuditLog, runSync, WriteGate, WritesDisabledError, writePolicy, type MemoryStore, type Recommendation, type StoredEvent } from "@karatos/core";
import { ga4ItemRow, googleAnalyticsDocMock, testPipeline } from "@karatos/connector-testkit";
import { GA4_WRITES, googleAnalyticsConnector, memoryTokenStore, SHOPIFY_WRITES } from "@karatos/connectors";
import { STORE_HOURS } from "@karatos/retail";
import {
  createBrainApp,
  createInstancePipeline,
  createLeadDesk,
  createMoneyList,
  loadInstanceConfig,
  PRODUCT_SELLING_OUT_RULE,
  PRODUCT_SELLING_OUT_SIGNAL,
  productPerformanceContext,
  productSellingOutReasoner,
  productsForMoneyList,
  readBriefProducts,
  readProductPerformance,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { at, counted, ga4, NOW, ORG, product, resetIds, sale, storeEvents, TZ } from "../../retail/test/product-fixture.js";

/**
 * Product performance on a running instance: GA4 product rows, Shopify and point-of-sale orders, the Shopify catalog
 * and a stock count sent to POST /v1/events as the connectors write them, read back through the route, ask, the
 * brief, the money list and the selling-out rule, with the figures worked out by hand in the retail tests
 * (product-performance.test.ts and the comment on storeEvents). Every reference is made up.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const TODAY = "2026-12-17";

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

const everything = () => {
  const e = storeEvents();
  return [...e.catalog, ...e.analytics, ...e.sales];
};
const envelope = (e: StoredEvent) => ({ id: e.id, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });

async function start(options: { memory?: MemoryStore; departments?: string[]; coverDays?: number } = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const cover = options.coverDays !== undefined ? { coverDays: options.coverDays } : {};
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: options.departments ?? [], productPerformance: { timeZone: TZ, ...cover }, now: () => clock.now });
  const desk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const sources = { memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...cover };
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, productPerformance: () => productsForMoneyList(sources) });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, supportApiKey: SUPPORT, brief: { timeZone: TZ, now: () => clock.now }, leads: desk, moneyList, products: cover });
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
  return { call, send, clock, memory, sources };
}

describe("GET /v1/products/performance", () => {
  it("reports each piece's views, rates, sales, stock and callouts, worked out from the events as sent", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("GET", "/v1/products/performance");
    expect(res.status).toBe(200);
    const r = res.body.products;
    expect(r.status).toBe("ok");
    expect(r.store.last28.current).toMatchObject({ views: 1_820, addedToCart: 148, purchased: 25, units: 28, onlineUnits: 22, revenueCents: 2_420_000, onlineRevenueCents: 1_940_000, addToCartRate: 0.081, purchaseRate: 0.014 });
    const ear = r.pieces.find((p: { id: string }) => p.id === "EAR-D");
    expect(ear).toMatchObject({ onHand: 2, daysOfCover: 4, category: "earrings", metal: "platinum" });
    expect(r.callouts.push.items.map((c: { piece: string; valueCents: number }) => [c.piece, c.valueCents])).toEqual([["RING-A", 300_000]]);
    expect(r.callouts.fixPage.items.map((c: { piece: string; valueCents: number }) => [c.piece, c.valueCents])).toEqual([["BAND-B", 490_000]]);
    expect(r.callouts.restock.items.map((c: { piece: string; valueCents: number }) => [c.piece, c.valueCents])).toEqual([["EAR-D", 560_000]]);
    expect(r.callouts.deadWeight).toMatchObject({ count: 2, valueCents: 72_000 });
    expect(r.settings.coverDays).toBe(14);
  });

  it("takes PRODUCT_COVER_DAYS", async () => {
    const t = await start({ coverDays: 4 });
    await t.send(everything());
    const r = (await t.call("GET", "/v1/products/performance")).body.products;
    expect(r.settings.coverDays).toBe(4);
    expect(r.callouts.restock.count).toBe(0);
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
    const res = await t.call("GET", "/v1/products/performance", undefined, SUPPORT);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/products/performance", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/products/performance", undefined, "wrong")).status).toBe(401);
    expect((await t.call("POST", "/v1/products/performance", {})).status).toBe(405);
    expect((await t.call("DELETE", "/v1/products/performance")).status).toBe(405);
  });

  it("says there is nothing to go on for an empty store", async () => {
    const t = await start();
    const r = (await t.call("GET", "/v1/products/performance")).body.products;
    expect(r.status).toBe("no_data");
    expect(r.text.split("\n")[0]).toBe("Product performance: nothing to go on yet.");
  });
});

describe("product performance in ask, the brief, the money list and Slack agents' context", () => {
  it("answers \"which products should we push?\" and \"what's selling online?\" from the report, cited", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("POST", "/v1/ask", { question: "Which products should we push?" });
    expect(res.status).toBe(200);
    const a = res.body.answer;
    expect(a).toMatchObject({ intent: "product_performance", status: "answered" });
    expect(a.facts.map((f: { label: string; value: number }) => [f.label, f.value])).toEqual([
      ["product views, last 28 days", 1_820],
      ["purchases Google Analytics reports, last 28 days", 25],
      ["units sold online, last 28 days", 22],
      ["online revenue the store recorded, last 28 days", 1_940_000],
    ]);
    expect(a.text).toContain("Push: 1 piece, about $3,000.00.");
    expect((await t.call("POST", "/v1/ask", { question: "What's selling online?" })).body.answer.intent).toBe("product_performance");
    expect((await t.call("POST", "/v1/ask", { question: "which pieces are low on stock?" })).body.answer.intent).toBe("stock");
    const empty = await (await start()).call("POST", "/v1/ask", { question: "Which products should we push?" });
    expect(empty.body.answer.status).toBe("no_data");
  });

  it("puts an online products section in the brief, and leaves it out without GA4 or online sales", async () => {
    const t = await start();
    await t.send(everything());
    const brief = await t.call("GET", "/v1/brief?date=2026-12-16");
    expect(brief.body.brief.products.counts).toEqual({ push: 1, fix_page: 1, restock: 1, dead_weight: 2 });
    expect(brief.body.brief.text).toContain("\nOnline products\nOnline products, last 28 days: 1820 views");
    const quiet = await start();
    const e = storeEvents();
    await quiet.send([...e.catalog, ...e.sales.filter((s) => s.payload.channel !== "online")]);
    expect((await quiet.call("GET", "/v1/brief?date=2026-12-16")).body.brief.products).toBeUndefined();
    expect(await readBriefProducts(quiet.sources)).toBeNull();
  });

  it("puts pieces to push and to restock on the money list, with stable ids", async () => {
    const t = await start();
    await t.send(everything());
    type Entry = { id: string; opportunities: { id: string; source: string }[] };
    const entries = (list: { items: Entry[] }, source: string) => list.items.filter((i) => i.opportunities.some((o) => o.source === source));
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const push = entries(list, "product_push")[0]!.opportunities[0];
    const restockEntry = entries(list, "product_restock")[0]!;
    const restock = restockEntry.opportunities[0];
    expect(push).toMatchObject({ record: { kind: "product", id: "RING-A" }, baseCents: 1_200_000, rate: 0.25, valueCents: 300_000, urgency: { level: "open" } });
    expect(restock).toMatchObject({ record: { kind: "product", id: "EAR-D" }, baseCents: 1_120_000, rate: 0.5, valueCents: 560_000, urgency: { level: "this_week" } });
    const again = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    expect(entries(again, "product_restock")[0]!.opportunities[0]!.id).toBe(restock!.id);
    expect(list.sources.map((s: { source: string }) => s.source)).toEqual(expect.arrayContaining(["product_push", "product_restock"]));
    // Marked done, it stays hidden through the week, and comes back the next week if it still qualifies.
    expect((await t.call("POST", `/v1/money-list/${restockEntry.id}/done`, { actor: "owner" })).status).toBe(200);
    t.clock.now = new Date("2026-12-19T15:00:00.000Z");
    expect(entries((await t.call("GET", "/v1/money-list?limit=50")).body.moneyList, "product_restock")).toEqual([]);
    t.clock.now = new Date("2026-12-21T15:00:00.000Z");
    expect(entries((await t.call("GET", "/v1/money-list?limit=50")).body.moneyList, "product_restock")).toHaveLength(1);
  });

  it("gives Slack agents the report for a question about products, and nothing for anything else", async () => {
    const t = await start();
    await t.send(everything());
    const context = productPerformanceContext(() => readProductPerformance(t.sources));
    expect(await context("what time does the store open?")).toBeNull();
    const text = (await context("Which pieces should we promote?"))!;
    expect(text.startsWith(`Product performance as of ${NOW} (GA4 views and purchases beside the store's own sales;`)).toBe(true);
    expect(text).toContain("Products, last 28 days: 1820 views");
    expect(text).toContain("Restock before it sells out: 1 piece");
  });
});

describe("the selling-out rule", () => {
  it("signals a strong seller about to sell out once a day, with a finding to restock it", async () => {
    const t = await start();
    await t.send(everything());
    expect((await t.call("POST", "/v1/reason")).status).toBe(200);
    const recs = (await t.call("GET", "/v1/recommendations?limit=100")).body.recommendations as Recommendation[];
    const rec = recs.find((r) => r.id === `rec_inventory_selling_out_EAR-D_${TODAY}`)!;
    expect(rec.summary).toContain("Platinum Diamond Studs (EAR-D) sold 14 in 28 days and has 2 on hand: about 4 days of cover, under the 14-day limit.");
    expect(rec.impact).toMatchObject({ kind: "makes", cents: 560_000 });
    expect(rec.provenance.signalIds).toEqual([`sig_${PRODUCT_SELLING_OUT_SIGNAL}_product_EAR-D_${TODAY}`]);
    const signals = (await t.call("GET", `/v1/signals?kind=${PRODUCT_SELLING_OUT_SIGNAL}`)).body.signals;
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ subject: { kind: "product", id: "EAR-D" }, value: { skus: ["EAR-D"], units28: 14, onHand: 2, daysOfCover: 4, coverDays: 14, priceCents: 80_000 }, confidence: 0.78 });
    await t.call("POST", "/v1/reason");
    expect((await t.call("GET", `/v1/signals?kind=${PRODUCT_SELLING_OUT_SIGNAL}`)).body.signals).toHaveLength(1);
    t.clock.now = new Date("2026-12-17T16:00:00.000Z");
    const brief = await t.call("GET", `/v1/brief?date=${TODAY}`);
    expect(brief.body.brief.waiting.map((w: { recommendationId: string }) => w.recommendationId)).toContain(`rec_inventory_selling_out_EAR-D_${TODAY}`);
  });

  it("leaves a piece the reorder rule raised to that rule, and is off without the inventory department", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    await t.send(everything());
    const reorder: Recommendation = { id: `rec_inventory_reorder_EAR-D_${TODAY}`, organizationId: ORG, summary: "Reorder", confidence: 0.7, expectedImpact: "", provenance: { eventIds: [], signalIds: [], documentIds: [] }, degraded: false, createdAt: at(TODAY, 8) };
    await memory.saveRecommendations([reorder]);
    const rule = productSellingOutReasoner({ memory, timeZone: TZ });
    expect(rule.name).toBe(PRODUCT_SELLING_OUT_RULE);
    expect(await rule.reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
    expect(await memory.recentSignals(ORG, 10, [PRODUCT_SELLING_OUT_SIGNAL])).toEqual([]);
    const report = await readProductPerformance({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    expect(report.callouts.restock.items[0]!.alsoRaisedBy).toEqual(["inventory.reorder"]);

    const off = await start({ departments: ["sales"] });
    await off.send(everything());
    await off.call("POST", "/v1/reason");
    expect((await off.call("GET", `/v1/signals?kind=${PRODUCT_SELLING_OUT_SIGNAL}`)).body.signals).toEqual([]);
    expect(await productSellingOutReasoner({ memory: new InMemoryStore(), timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
  });

  it("leaves a piece the reorder rule raises in the same run to that rule", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    await t.send(everything());
    // The reorder rule reads stock signals: EAR-D received, 2 sold in its window and 1 left.
    const sig = (id: string, kind: string, value: Record<string, unknown>, observedAt: string) => ({ id, organizationId: ORG, kind, subject: { kind: "sku", id: "EAR-D" }, value, confidence: 0.9, derivedFromEventIds: [], observedAt });
    const signals = [
      sig("s1", "inventory.received", { sku: "EAR-D", title: "Platinum Diamond Studs", quantity: 3, retailPriceCents: 80_000, category: "earrings", onMemo: false }, at("2026-11-01")),
      sig("s2", "sale.line", { sku: "EAR-D", quantity: 1 }, at("2026-12-10")),
      sig("s3", "sale.line", { sku: "EAR-D", quantity: 1 }, at("2026-12-11")),
    ];
    const recs = await productSellingOutReasoner({ memory, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals, documents: [] } as never);
    expect(recs).toEqual([]);
  });
});

describe("every piece to restock, past the ten the report lists", () => {
  it("goes on the money list and to the rule, a product GA4 reports as a whole among them", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    resetIds();
    // Twelve rings, one left of each and six sold in the last 28 days: about 4.7 days of cover. A chain GA4 reports by its
    // product id, one of each length left and eight sold: 7 days.
    const events: StoredEvent[] = [];
    for (let i = 0; i < 12; i++) {
      events.push(product(`7${i}`, `Stack Ring ${i}`, [{ variantId: `8${i}`, sku: `S-${i}`, priceCents: 10_000, inventoryQuantity: 1 }]));
      for (let k = 0; k < 6; k++) events.push(sale(addDays("2026-11-20", k * 3 + (i % 3)), `S-${i}`, 1, 10_000));
    }
    events.push(product("900", "Rope Chain", [{ variantId: "901", sku: "C-16", priceCents: 20_000, inventoryQuantity: 1 }, { variantId: "902", sku: "C-18", priceCents: 20_000, inventoryQuantity: 1 }]));
    events.push(ga4("2026-12-12", "900", { views: 50, adds: 5, bought: 2, itemName: "Rope Chain" }));
    for (let k = 0; k < 8; k++) events.push(sale(addDays("2026-11-21", k * 3), "C-16", 1, 20_000));
    await t.send(events);
    const report = await readProductPerformance(t.sources);
    expect(report.callouts.restock).toMatchObject({ count: 13 });
    expect(report.callouts.restock.items).toHaveLength(10);
    const money = await productsForMoneyList(t.sources);
    expect(money!.restock).toHaveLength(13);
    const recs = await productSellingOutReasoner({ memory, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never);
    expect(recs).toHaveLength(13);
    expect(recs.map((r) => r.id)).toContain(`rec_inventory_selling_out_product-shopify-shopify-product-900_${TODAY}`);
    const signals = await memory.recentSignals(ORG, 100, [PRODUCT_SELLING_OUT_SIGNAL]);
    expect(signals.find((x) => x.subject.id === "product:shopify:shopify:product:900")?.id).toBe(`sig_${PRODUCT_SELLING_OUT_SIGNAL}_product_product-shopify-shopify-product-900_${TODAY}`);
  });
});

describe("PRODUCT_COVER_DAYS", () => {
  it("is bounded, 14 by default", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).PRODUCT_COVER_DAYS).toBe(14);
    expect(loadInstanceConfig({ ...base, PRODUCT_COVER_DAYS: "90" }).PRODUCT_COVER_DAYS).toBe(90);
    expect(loadInstanceConfig({ ...base, PRODUCT_COVER_DAYS: "3" }).PRODUCT_COVER_DAYS).toBe(3);
    expect(() => loadInstanceConfig({ ...base, PRODUCT_COVER_DAYS: "2" })).toThrow(/PRODUCT_COVER_DAYS/);
    expect(() => loadInstanceConfig({ ...base, PRODUCT_COVER_DAYS: "91" })).toThrow(/PRODUCT_COVER_DAYS/);
  });

  it("is calibrated from how long the store's pieces stayed sold out", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    resetIds();
    // Twenty pieces sold out in the period and came back 2 to 21 days later, one is still out (16 days), and one sold out
    // before the period.
    const spells = Array.from({ length: 20 }, (_, i) => [counted("2026-09-01", `P-${i}`, 0), counted(addDays("2026-09-01", 2 + i), `P-${i}`, 3)]).flat();
    await t.send([...spells, counted("2026-12-01", "P-OUT", 0), counted("2026-03-01", "P-OLD", 0), counted("2026-03-20", "P-OLD", 1), sale("2026-06-01", "P-0", 1, 10_000)]);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: { ...STORE_HOURS, timeZone: TZ }, productCoverDays: 14 }, NOW);
    const s = report.suggestions.find((x) => x.setting === "PRODUCT_COVER_DAYS")!;
    expect(s.sample).toBe(20);
    expect(s.distribution).toEqual({ median: 11, p90: 19, max: 21 });
    expect(s).toMatchObject({ current: 14, suggested: 19, change: "raise" });
    // Over 14 days: the seven of 15 to 21 days and the one still out 16 days; over 19: two.
    expect(s.wouldRaise).toMatchObject({ current: 8, suggested: 2, of: 21 });
    const none = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: { ...STORE_HOURS, timeZone: TZ } }, NOW);
    expect(none.suggestions.find((x) => x.setting === "PRODUCT_COVER_DAYS")).toMatchObject({ current: 14, suggested: null, sample: 0 });
  });
});

function addDays(day: string, k: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + k * 86_400_000).toISOString().slice(0, 10);
}

describe("from the GA4 connector's own sync (doc-derived mock)", () => {
  it("reads the product rows a historical sync stored, matched to the catalog", async () => {
    ga4ItemRow.reset();
    const items = [
      ga4ItemRow.one({ date: "20261214", itemId: "RING-A", itemName: "Gold Solitaire Engagement Ring", itemsViewed: "120", itemsAddedToCart: "20", itemsPurchased: "12", itemRevenue: "12000" }),
      ga4ItemRow.one({ date: "20261212", itemId: "shopify_US_200_201", itemName: "14k Gold Wedding Band", itemsViewed: "1000", itemsAddedToCart: "100", itemsPurchased: "2", itemRevenue: "1000" }),
    ];
    const mock = googleAnalyticsDocMock({ propertyId: "123456789", traffic: [], items, refreshToken: `1//${"r".repeat(40)}` });
    const { memory, pipeline } = testPipeline();
    const connector = googleAnalyticsConnector({ clientId: "client.apps.googleusercontent.example.test", clientSecret: "c".repeat(24), propertyId: "123456789", tokens: memoryTokenStore(`1//${"r".repeat(40)}`), fetch: mock.fetch, sleep: async () => {}, now: () => new Date(NOW) });
    const result = await runSync({ connector, mode: "historical", pipeline, memory, organizationId: ORG });
    expect(result.deadLettered).toBe(0);
    expect(result.ingested).toBe(2);
    resetIds();
    for (const e of [
      product("100", "Gold Solitaire Engagement Ring", [{ variantId: "101", sku: "RING-A", priceCents: 100_000, inventoryQuantity: 100 }]),
      product("200", "14k Gold Wedding Band", [{ variantId: "201", sku: "BAND-B", priceCents: 50_000, inventoryQuantity: 50 }]),
    ]) {
      await memory.appendEvent(e);
    }
    const r = await readProductPerformance({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    expect(r.sources.analytics).toEqual(["google_analytics"]);
    const ring = r.pieces.find((p) => p.id === "RING-A")!;
    expect(ring).toMatchObject({ matchedBy: "sku" });
    expect(ring.periods.last28.current).toMatchObject({ views: 120, addedToCart: 20, purchased: 12, analyticsRevenueCents: 1_200_000 });
    expect(r.pieces.find((p) => p.id === "BAND-B")).toMatchObject({ matchedBy: "variant" });
    // A second sync of the same rows stores nothing new and changes nothing.
    await runSync({ connector, mode: "incremental", pipeline, memory, organizationId: ORG });
    expect((await readProductPerformance({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) })).store).toEqual(r.store);
    // GA4 is read-only: the connector declares no write at all.
    expect(GA4_WRITES).toEqual([]);
    expect(connector.writes ?? []).toEqual([]);
  });
});

describe("read-only toward the storefront and GA4", () => {
  it("leaves every Shopify write turned down, and reading the report or running the rule calls no vendor", async () => {
    const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" });
    expect(config.ENABLED_WRITES).toEqual([]);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: ORG, policy: writePolicy(config.ENABLED_WRITES), audit });
    const writes = [...SHOPIFY_WRITES, ...GA4_WRITES];
    expect(writes.length).toBeGreaterThan(0);
    let performed = 0;
    for (const action of writes) await expect(gate.run(action, "product-performance", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
    expect(performed).toBe(0);
    expect(audit.entries.some((e) => e.outcome === "performed" || e.outcome === "failed")).toBe(false);
    const memory = new InMemoryStore();
    const t = await start({ memory });
    await t.send(everything());
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched++;
      throw new Error("no vendor call expected");
    }) as typeof fetch;
    try {
      await readProductPerformance(t.sources);
      await productsForMoneyList(t.sources);
      await productSellingOutReasoner({ memory, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetched).toBe(0);
  });
});
