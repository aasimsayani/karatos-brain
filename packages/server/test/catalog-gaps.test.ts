import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryLeadStore, InMemoryMoneyListStore, InMemoryStore, InMemoryWriteAuditLog, WriteGate, WritesDisabledError, writePolicy, type MemoryStore, type Recommendation, type StoredEvent } from "@karatos/core";
import { SHOPIFY_WRITES } from "@karatos/connectors";
import { instanceCoverage, MONEY_SOURCES, STORE_HOURS, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  CATALOG_GAP_RULE,
  CATALOG_UNLISTED_SIGNAL,
  catalogForMoneyList,
  catalogGapReasoner,
  catalogGapsContext,
  coverMoneySources,
  coveredContext,
  createBrainApp,
  createInstancePipeline,
  createLeadDesk,
  createMoneyList,
  loadInstanceConfig,
  readBriefCatalog,
  readCatalogGaps,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { counted, days, ev, NOW, ORG, received, sales, storeEvents, TZ } from "../../retail/test/catalog-fixture.js";

/**
 * Catalog gaps on a running instance: the website's catalog, the POS's and Square's counts and receipts, and a sale,
 * sent to POST /v1/events as the connectors write them, read back through the route, ask, the brief, the money list,
 * the agents' context and the catalog gap rule, with the figures worked out by hand in the retail tests (the comment
 * on storeEvents in catalog-fixture.ts). Every reference is made up.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const TODAY = "2026-12-17";

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

const everything = () => [...storeEvents(), ...sales().events];
const envelope = (e: StoredEvent) => ({ id: e.id, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });

/** Coverage with these integrations turned on, scheduled and synced just now. */
const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => {
  const facts: CoverageFacts = { now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) };
  return async () => instanceCoverage(facts);
};

async function start(options: { memory?: MemoryStore; departments?: string[]; minCents?: number; coverage?: () => Promise<InstanceCoverage> } = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const min = options.minCents !== undefined ? { minCents: options.minCents } : {};
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: options.departments ?? [], catalogGaps: { timeZone: TZ, ...min }, now: () => clock.now });
  const desk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const sources = { memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...min };
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, catalogGaps: () => catalogForMoneyList(sources) });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, supportApiKey: SUPPORT, brief: { timeZone: TZ, now: () => clock.now }, leads: desk, moneyList, catalog: min, ...(options.coverage ? { coverage: options.coverage } : {}) });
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

describe("GET /v1/catalog/gaps", () => {
  it("reports each gap, its value and the totals, worked out from the events as sent", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("GET", "/v1/catalog/gaps");
    expect(res.status).toBe(200);
    const r = res.body.catalog;
    expect(r.status).toBe("ok");
    expect(r.totals).toEqual({ pieces: 8, retailValueCents: 660_000, costValueCents: 167_000, costKnown: 7, valueCents: 34_750 });
    expect(r.gaps.unlisted.items.map((g: { sku: string; reasons: string[]; daysNotOnline: number }) => [g.sku, g.reasons[0], g.daysNotOnline])).toEqual([
      ["RING-A", "no_listing", 60],
      ["BAND-B", "draft", 40],
      ["UNPUB-I", "unpublished", 30],
      ["ARCH-H", "archived", 10],
    ]);
    expect(r.gaps.soldOutOnline.items.map((g: { sku: string }) => g.sku)).toEqual(["EAR-C"]);
    expect(r.gaps.oversell.items.map((g: { sku: string }) => g.sku)).toEqual(["NECK-E"]);
    expect(r.held.count).toBe(2);
    expect(r.settings).toMatchObject({ minCents: 50_000, unlistedDays: 7 });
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
    const res = await t.call("GET", "/v1/catalog/gaps", undefined, SUPPORT);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/catalog/gaps", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/catalog/gaps", undefined, "wrong")).status).toBe(401);
    expect((await t.call("POST", "/v1/catalog/gaps", {})).status).toBe(405);
    expect((await t.call("PUT", "/v1/catalog/gaps", {})).status).toBe(405);
  });

  it("says which side is not connected, never 0 gaps", async () => {
    // Only Shopify: the store's stock isn't connected.
    const site = await start({ coverage: covered(["shopify"]) });
    await site.send(everything());
    const r = (await site.call("GET", "/v1/catalog/gaps")).body;
    expect(r.catalog.status).toBe("not_connected");
    expect(r.catalog.totals.pieces).toBeNull();
    expect(r.catalog.gaps.unlisted.count).toBeNull();
    expect(r.catalog.text).toBe("Catalog gaps: not connected: point of sale or inventory. No figure is shown, not 0: it compares one kind of system with another, and Shopify alone can't say. A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(r.catalog.settings.minCents).toBe(50_000);
    // Only the POS: the website isn't connected.
    const pos = await start({ coverage: covered(["inventory_pos"]) });
    const text = (await pos.call("GET", "/v1/catalog/gaps")).body.catalog.text;
    expect(text).toContain("not connected: a website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace)");
    // Neither.
    expect((await (await start({ coverage: covered([]) })).call("GET", "/v1/catalog/gaps")).body.catalog.text).toBe(
      "Catalog gaps: not connected: a website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace), point of sale or inventory. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.",
    );
    // Both, synced: the figures stand.
    const both = await start({ coverage: covered(["shopify", "inventory_pos"]) });
    await both.send(everything());
    const ok = (await both.call("GET", "/v1/catalog/gaps")).body;
    expect([ok.catalog.status, ok.catalog.totals.pieces, ok.coverage.state]).toEqual(["ok", 8, "synced"]);
    // Both connected and synced, nothing sent: a real 0.
    const empty = await start({ coverage: covered(["shopify", "square"]) });
    expect((await empty.call("GET", "/v1/catalog/gaps")).body.catalog.text.split("\n")[0]).toBe("Catalog gaps: 0 pieces to compare: neither the website nor the store's stock system has sent a piece yet.");
  });

  it("takes CATALOG_GAP_MIN_CENTS", async () => {
    const t = await start({ minCents: 150_000 });
    await t.send(everything());
    expect((await t.call("GET", "/v1/catalog/gaps")).body.catalog.settings.minCents).toBe(150_000);
  });
});

describe("catalog gaps in ask, the brief, the money list and the agents' context", () => {
  it("answers catalog questions and keeps the others where they were", async () => {
    const t = await start();
    await t.send(everything());
    const a = (await t.call("POST", "/v1/ask", { question: "What's not on the website?" })).body.answer;
    expect([a.intent, a.status]).toEqual(["catalog_gaps", "answered"]);
    expect(a.facts.map((f: { label: string; value: number }) => [f.label, f.value])).toEqual([
      ["pieces in stock but not online", 4],
      ["pieces sold out online but in stock in the store", 1],
      ["listings with gaps", 2],
      ["pieces online but not in stock", 1],
      ["stock with a gap, at retail", 660_000],
    ]);
    expect((await t.call("POST", "/v1/ask", { question: "Which pieces should we list online?" })).body.answer.intent).toBe("catalog_gaps");
    expect((await t.call("POST", "/v1/ask", { question: "Which products should we push?" })).body.answer.intent).toBe("product_performance");
    expect((await t.call("POST", "/v1/ask", { question: "Which pieces are low on stock?" })).body.answer.intent).toBe("stock");
    expect((await t.call("POST", "/v1/ask", { question: "Is Shopify syncing?" })).body.answer.intent).toBe("sync_health");
  });

  it("asks say not connected when one side is missing", async () => {
    const t = await start({ coverage: covered(["shopify"]) });
    await t.send(everything());
    const a = (await t.call("POST", "/v1/ask", { question: "What's not on the website?" })).body.answer;
    expect([a.status, a.facts]).toEqual(["not_connected", []]);
    expect(a.text).toContain("Catalog gaps: not connected: point of sale or inventory.");
  });

  it("puts a Catalog gaps section in the brief only when both sides are connected", async () => {
    const t = await start({ coverage: covered(["shopify", "inventory_pos"]) });
    await t.send(everything());
    const brief = (await t.call("GET", `/v1/brief?date=2026-12-16`)).body.brief;
    expect(brief.catalog.counts).toEqual({ unlisted: 4, sold_out_online: 1, listing_incomplete: 2, oversell: 1 });
    expect(brief.text).toContain("\nCatalog gaps\n4 in stock but not online, 1 sold out online but in the case, 2 listed with gaps, 1 online but not in stock");
    const one = await start({ coverage: covered(["shopify"]) });
    await one.send(everything());
    const b = (await one.call("GET", `/v1/brief?date=2026-12-16`)).body.brief;
    expect(b.catalog).toBeUndefined();
    expect(b.text).not.toContain("\nCatalog gaps\n");
    expect(b.text).toContain("- Catalog gaps: not connected: point of sale or inventory.");
    expect(await readBriefCatalog({ memory: new InMemoryStore(), organizationId: ORG, timeZone: TZ })).toBeNull();
  });

  it("feeds the money list the gaps worth the most, with stable ids", async () => {
    const t = await start();
    await t.send(everything());
    const list = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList;
    const ops = list.items.flatMap((i: { opportunities: { source: string; record: { id: string }; valueCents: number; id: string; rateName: string }[] }) => i.opportunities).filter((o: { source: string }) => o.source.startsWith("catalog_"));
    expect(ops.map((o: { source: string; record: { id: string }; valueCents: number }) => [o.source, o.record.id, o.valueCents]).sort()).toEqual([
      ["catalog_sold_out_online", "EAR-C", 12_000],
      ["catalog_unlisted", "ARCH-H", 500],
      ["catalog_unlisted", "BAND-B", 5_000],
      ["catalog_unlisted", "RING-A", 10_000],
      ["catalog_unlisted", "UNPUB-I", 1_000],
    ]);
    expect(new Set(ops.map((o: { rateName: string }) => o.rateName))).toEqual(new Set(["catalogOnlineSale"]));
    const again = (await t.call("GET", "/v1/money-list?limit=50")).body.moneyList.items.flatMap((i: { opportunities: { source: string; id: string }[] }) => i.opportunities).filter((o: { source: string }) => o.source.startsWith("catalog_"));
    expect(again.map((o: { id: string }) => o.id).sort()).toEqual(ops.map((o: { id: string }) => o.id).sort());
    const sources = list.sources.filter((s: { source: string }) => s.source.startsWith("catalog_")).map((s: { source: string; opportunities: number; available: boolean }) => [s.source, s.opportunities, s.available]);
    expect(sources).toEqual([
      ["catalog_unlisted", 4, true],
      ["catalog_sold_out_online", 1, true],
    ]);
    expect(MONEY_SOURCES).toContain("catalog_unlisted");
  });

  it("nulls the money list's catalog sources when either side isn't connected", async () => {
    const list = { sources: [{ source: "catalog_unlisted", opportunities: 0, valueCents: 0 }, { source: "abandoned_checkout", opportunities: 0, valueCents: 0 }] };
    const coverage = (await covered(["shopify"])()).feeds.money_list;
    const out = coverMoneySources(list, coverage);
    expect(out.sources[0]).toMatchObject({ opportunities: null, valueCents: null, notConnected: ["Shopify", "point of sale"] });
    expect(out.sources[1]).toEqual(list.sources[1]);
  });

  it("gives Slack agents the report for a catalog question, and the coverage line when a side is missing", async () => {
    const t = await start();
    await t.send(everything());
    const ctx = catalogGapsContext(() => readCatalogGaps(t.sources));
    expect(await ctx("How were sales yesterday?")).toBeNull();
    const text = (await ctx("Which pieces should we list online?"))!;
    expect(text).toContain("KaratOS never creates or edits a listing");
    expect(text).toContain("Catalog gaps: 4 in stock but not online, 1 sold out online but in the case");
    const missing = coveredContext("catalog", covered(["shopify"]), ctx);
    expect(await missing("What's not on the website?")).toBe("Catalog gaps: not connected: point of sale or inventory. No figure is shown, not 0: it compares one kind of system with another, and Shopify alone can't say. A system that has sent nothing for it in the last 90 days counts as not connected.");
  });
});

describe("the catalog gap rule", () => {
  it("signals a high-value piece off the website for 7 days once a day, with a finding to list it", async () => {
    const t = await start();
    await t.send(everything());
    expect((await t.call("POST", "/v1/reason")).status).toBe(200);
    const recs = (await t.call("GET", "/v1/recommendations?limit=100")).body.recommendations as Recommendation[];
    const ours = recs.filter((r) => r.id.startsWith("rec_inventory_catalog_unlisted_")).map((r) => r.id).sort();
    expect(ours).toEqual([`rec_inventory_catalog_unlisted_BAND-B_${TODAY}`, `rec_inventory_catalog_unlisted_RING-A_${TODAY}`]);
    const ring = recs.find((r) => r.id === `rec_inventory_catalog_unlisted_RING-A_${TODAY}`)!;
    expect(ring.summary).toBe("Oval Solitaire (RING-A) has 1 in stock (the POS export) but has no listing on the website, and hasn't been online for 60 days. List Oval Solitaire (RING-A) on the website: photograph it, give it a title that names its metal and stones, its price and a description.");
    expect(ring.impact).toMatchObject({ kind: "makes", cents: 10_000 });
    expect(ring.provenance.signalIds).toEqual([`sig_${CATALOG_UNLISTED_SIGNAL}_RING-A_${TODAY}`]);
    const signals = (await t.call("GET", `/v1/signals?kind=${CATALOG_UNLISTED_SIGNAL}`)).body.signals;
    expect(signals).toHaveLength(2);
    expect(signals.find((s: { subject: { id: string } }) => s.subject.id === "RING-A")).toMatchObject({ value: { sku: "RING-A", reason: "no_listing", storeOnHand: 1, priceCents: 200_000, retailValueCents: 200_000, daysNotOnline: 60, minCents: 50_000, website: null }, confidence: 0.75 });
    await t.call("POST", "/v1/reason");
    expect((await t.call("GET", `/v1/signals?kind=${CATALOG_UNLISTED_SIGNAL}`)).body.signals).toHaveLength(2);
    t.clock.now = new Date("2026-12-17T16:00:00.000Z");
    const brief = await t.call("GET", `/v1/brief?date=${TODAY}`);
    expect(brief.body.brief.waiting.map((w: { recommendationId: string }) => w.recommendationId)).toContain(`rec_inventory_catalog_unlisted_RING-A_${TODAY}`);
  });

  it("follows CATALOG_GAP_MIN_CENTS, and is off without the inventory department or anything to compare", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory, minCents: 150_000 });
    await t.send(everything());
    const rule = catalogGapReasoner({ memory, timeZone: TZ, minCents: 150_000, now: () => new Date(NOW) });
    expect(rule.name).toBe(CATALOG_GAP_RULE);
    const recs = await rule.reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never);
    expect(recs.map((r) => r.id)).toEqual([`rec_inventory_catalog_unlisted_RING-A_${TODAY}`]);
    expect(await catalogGapReasoner({ memory: new InMemoryStore(), timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
    // Nothing worth raising: a POS and a website with every piece listed.
    const listed = new InMemoryStore();
    const l = await start({ memory: listed });
    await l.send([received(days(30), "OK-1", { retail: 90_000, cost: 1, category: "ring" }), counted(days(1), "OK-1", 1), ev("shopify", "product.updated", days(20), { productId: "shopify:product:ok", title: "Gold Ring", status: "ACTIVE", variants: [{ variantId: "shopify:variant:ok", sku: "OK-1", priceCents: 90_000, inventoryQuantity: 1 }] })]);
    expect(await catalogGapReasoner({ memory: listed, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
    const off = await start({ departments: ["sales"] });
    await off.send(everything());
    await off.call("POST", "/v1/reason");
    expect((await off.call("GET", `/v1/signals?kind=${CATALOG_UNLISTED_SIGNAL}`)).body.signals).toEqual([]);
  });
});

describe("CATALOG_GAP_MIN_CENTS", () => {
  const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: KEY, SUPABASE_DB_URL: "postgres://db.example.test/x" };
  it("defaults to $500 and is bounded $50 to $10,000", () => {
    expect(loadInstanceConfig(base).CATALOG_GAP_MIN_CENTS).toBe(50_000);
    expect(loadInstanceConfig({ ...base, CATALOG_GAP_MIN_CENTS: "5000" }).CATALOG_GAP_MIN_CENTS).toBe(5_000);
    expect(loadInstanceConfig({ ...base, CATALOG_GAP_MIN_CENTS: "1000000" }).CATALOG_GAP_MIN_CENTS).toBe(1_000_000);
    expect(() => loadInstanceConfig({ ...base, CATALOG_GAP_MIN_CENTS: "4999" })).toThrow(/CATALOG_GAP_MIN_CENTS/);
    expect(() => loadInstanceConfig({ ...base, CATALOG_GAP_MIN_CENTS: "1000001" })).toThrow(/CATALOG_GAP_MIN_CENTS/);
    expect(() => loadInstanceConfig({ ...base, CATALOG_GAP_MIN_CENTS: "500.5" })).toThrow(/CATALOG_GAP_MIN_CENTS/);
  });

  it("is calibrated from what the pieces the store sells online sell for", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    // 20 online sales at $100, $200, ..., $2,000 over the last 90 days, and one in the store that doesn't count.
    const sold = Array.from({ length: 20 }, (_, i) => ev("shopify", "sale.completed", days(5 + i * 4), { saleId: `shopify:order:c${i}`, channel: "online", totalCents: (i + 1) * 10_000, lines: [{ sku: `P-${i}`, quantity: 1, unitPriceCents: (i + 1) * 10_000, discountCents: 0 }], payments: [{ method: "card", amountCents: (i + 1) * 10_000 }] }));
    const store = ev("inventory_pos", "sale.completed", days(3), { saleId: "pos:sale:1", channel: "store", totalCents: 9_000_000, lines: [{ sku: "X", quantity: 1, unitPriceCents: 9_000_000, discountCents: 0 }], payments: [{ method: "cash", amountCents: 9_000_000 }] });
    await t.send([...sold, store]);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: { ...STORE_HOURS, timeZone: TZ }, catalogGapMinCents: 50_000 }, NOW);
    const s = report.suggestions.find((x) => x.setting === "CATALOG_GAP_MIN_CENTS")!;
    // The 10th percentile of $100..$2,000 is $200 (nearest rank 2 of 20), already a whole $10.
    expect(s).toMatchObject({ unit: "cents", current: 50_000, sample: 20, suggested: 20_000, change: "lower" });
    expect(s.wouldRaise).toMatchObject({ current: 16, suggested: 19, of: 20 });
    const none = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: { ...STORE_HOURS, timeZone: TZ } }, NOW);
    expect(none.suggestions.find((x) => x.setting === "CATALOG_GAP_MIN_CENTS")).toMatchObject({ current: 50_000, suggested: null, sample: 0 });
  });
});

describe("read-only toward the website", () => {
  it("adds no storefront write, Shopify's declared writes stay turned down, and reading calls no vendor", async () => {
    const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" });
    expect(config.ENABLED_WRITES).toEqual([]);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: ORG, policy: writePolicy(config.ENABLED_WRITES), audit });
    expect(SHOPIFY_WRITES.length).toBeGreaterThan(0);
    let performed = 0;
    for (const action of SHOPIFY_WRITES) await expect(gate.run(action, "catalog-gaps", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
    expect(performed).toBe(0);
    expect(audit.entries.some((e) => e.outcome === "performed" || e.outcome === "failed")).toBe(false);
    expect(SHOPIFY_WRITES.some((w) => /listing|publish|product_status|create_product/.test(w.name))).toBe(false);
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
      await readCatalogGaps(t.sources);
      await catalogForMoneyList(t.sources);
      await catalogGapReasoner({ memory, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetched).toBe(0);
  });
});
