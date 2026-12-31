import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, type StoredEvent } from "@karatos/core";
import { SHOPIFY_DETAIL_DEFAULTS } from "@karatos/connectors";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, storeHours, type InstanceCoverage } from "@karatos/retail";
import {
  createBrainApp,
  createPairings,
  createPriceCheck,
  inMemoryDiagnostics,
  instanceProductDetails,
  loadInstanceConfig,
  pairingsContext,
  priceCheckContext,
  StaticDocumentationSource,
  supportStatus,
} from "../src/index.js";
import { at, NOW, ORG, store, TZ } from "../../retail/test/price-check-fixture.js";
import { stored } from "../../retail/test/product-fixture.js";

/**
 * The website's product details on a running instance: SHOPIFY_DETAIL_METAFIELDS and PRICE_USE_SHIPPING_WEIGHT as the
 * instance reads them and the support status lists them, and GET /v1/prices and GET /v1/pairings with the figures the
 * details feed null, never 0, when no Shopify store is connected and synced.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const BASE = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => async () =>
  instanceCoverage({ now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) });

/** WEB-14, only on Shopify: 14k gold, 5 g from its metafields ($208.74 at $2,226.00); its page pairs it with RING-14. */
const web = (): StoredEvent[] => [
  stored("pd1", "product.updated", at("2026-12-01"), {
    productId: "shopify:product:1",
    title: "Web Ring",
    status: "ACTIVE",
    detailsRead: true,
    relatedProductIds: ["shopify:product:2"],
    variants: [{ variantId: "shopify:variant:11", sku: "WEB-14", priceCents: 40_000, inventoryQuantity: 2, metal: "gold", karat: 14, weightGrams: 5, shippingWeightGrams: 9 }],
  }),
];

async function start(env: Record<string, string>, coverage?: string[]) {
  const memory = new InMemoryStore();
  const config = loadInstanceConfig({ ...BASE, ...env });
  const priceCheck = createPriceCheck({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW), settings: { targetMarginPercent: config.PRICE_TARGET_MARGIN_PERCENT, useShippingWeight: config.PRICE_USE_SHIPPING_WEIGHT } });
  const pairings = createPairings({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => new Date(NOW) });
  const s = store();
  for (const e of [...s.catalog, ...s.sales, ...s.suppliers, ...s.metals, ...web()]) {
    await pipeline.ingest({ id: e.id, organizationId: ORG, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });
  }
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, priceCheck, pairings, ...(coverage ? { coverage: covered(coverage) } : {}) });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => (await (await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${KEY}` } })).json()) as Record<string, any>;
  return { get, priceCheck, pairings, coverage: coverage ? covered(coverage) : undefined };
}

describe("the settings", () => {
  it("reads PRICE_USE_SHIPPING_WEIGHT as on or off, off by default, naming it when bad", () => {
    expect(loadInstanceConfig(BASE).PRICE_USE_SHIPPING_WEIGHT).toBe(false);
    expect(loadInstanceConfig({ ...BASE, PRICE_USE_SHIPPING_WEIGHT: "on" }).PRICE_USE_SHIPPING_WEIGHT).toBe(true);
    expect(loadInstanceConfig({ ...BASE, PRICE_USE_SHIPPING_WEIGHT: "off" }).PRICE_USE_SHIPPING_WEIGHT).toBe(false);
    for (const bad of ["yes", "true", "1"]) expect(() => loadInstanceConfig({ ...BASE, PRICE_USE_SHIPPING_WEIGHT: bad }), bad).toThrow(/PRICE_USE_SHIPPING_WEIGHT/);
  });

  it("reads SHOPIFY_DETAIL_METAFIELDS, the conventions by default, naming it when bad, and the support status lists key names only", async () => {
    expect(loadInstanceConfig(BASE).SHOPIFY_DETAIL_METAFIELDS).toBe(SHOPIFY_DETAIL_DEFAULTS);
    expect(instanceProductDetails(loadInstanceConfig(BASE))).toEqual({ shopifyDetailMetafields: { ...SHOPIFY_DETAIL_DEFAULTS }, isDefault: true, priceUseShippingWeight: false });
    const own = loadInstanceConfig({ ...BASE, SHOPIFY_DETAIL_METAFIELDS: "specs.metal=metal", PRICE_USE_SHIPPING_WEIGHT: "on" });
    expect(instanceProductDetails(own)).toEqual({ shopifyDetailMetafields: { metal: ["specs.metal"], karat: [], weightGrams: [], stone: [], stoneCarat: [], size: [], finish: [] }, isDefault: false, priceUseShippingWeight: true });
    // The defaults written out are still the defaults.
    const same = Object.entries(SHOPIFY_DETAIL_DEFAULTS).flatMap(([f, keys]) => keys.map((k) => `${k}=${f}`)).join(",");
    expect(instanceProductDetails(loadInstanceConfig({ ...BASE, SHOPIFY_DETAIL_METAFIELDS: same })).isDefault).toBe(true);
    for (const bad of ["custom.metal", "custom.metal=colour", "x.metal=metal"]) expect(() => loadInstanceConfig({ ...BASE, SHOPIFY_DETAIL_METAFIELDS: bad }), bad).toThrow(/SHOPIFY_DETAIL_METAFIELDS/);
    const memory = new InMemoryStore();
    const status = await supportStatus(
      ORG,
      {
        instanceName: "Example Jewelers",
        version: "0.0.0",
        startedAt: new Date(NOW),
        retentionDays: 30,
        settings: {
          storeHours: storeHours(TZ),
          awaitingReplyHours: 4,
          productDetails: { shopifyDetailMetafields: { metal: ["specs.metal", "not a key", "a@b.cd"], "bad field!": ["specs.x"] }, isDefault: "yes" as never, priceUseShippingWeight: true },
        },
        departments: [],
        enabledIntegrations: [],
        diagnostics: inMemoryDiagnostics(memory),
        now: () => new Date(NOW),
      },
      [],
    );
    expect(status.settings!.productDetails).toEqual({ shopifyDetailMetafields: { metal: ["specs.metal"] }, isDefault: false, priceUseShippingWeight: true });
    // Only true is on: a value that isn't a boolean shows as off.
    const loose = await supportStatus(ORG, { instanceName: "Example Jewelers", version: "0.0.0", startedAt: new Date(NOW), retentionDays: 30, settings: { storeHours: storeHours(TZ), awaitingReplyHours: 4, productDetails: { shopifyDetailMetafields: {}, isDefault: true, priceUseShippingWeight: "on" as never } }, departments: [], enabledIntegrations: [], diagnostics: inMemoryDiagnostics(memory), now: () => new Date(NOW) }, []);
    expect(loose.settings!.productDetails).toEqual({ shopifyDetailMetafields: {}, isDefault: true, priceUseShippingWeight: false });
  });
});

describe("GET /v1/prices and GET /v1/pairings with the website's details", () => {
  it("reads the details, says where each came from and counts what they made known", async () => {
    const t = await start({}, ["shopify", "inventory_pos", "metals_api"]);
    const p = (await t.get("/v1/prices")).prices;
    const w = p.pieces.find((x: any) => x.sku === "WEB-14");
    expect(w).toMatchObject({ metalValueCents: 20_874, detailSources: { metal: "shopify_metafield", karat: "shopify_metafield", weight: "shopify_metafield" }, shippingWeightGrams: 9, shippingWeightUsed: false });
    expect(p.counts.madeKnown).toEqual({ metal: 1, karat: 1, weight: 1, metalValue: 1 });
    expect(p).not.toHaveProperty("detailsCoverage");
    expect(p.text).toContain("The website's details made 1 piece's metal value known.");
  });

  it("weighs by the shipping weight with PRICE_USE_SHIPPING_WEIGHT on, only where nothing better is known", async () => {
    const t = await start({ PRICE_USE_SHIPPING_WEIGHT: "on" }, ["shopify", "inventory_pos", "metals_api"]);
    const w = (await t.get("/v1/prices")).prices.pieces.find((x: any) => x.sku === "WEB-14");
    // Its metafield weight still stands over the 9 g shipping weight.
    expect(w).toMatchObject({ weightGrams: 5, shippingWeightUsed: false, detailSources: { weight: "shopify_metafield" } });
  });

  it("says made known and already shown are not connected, never 0, when no Shopify store is", async () => {
    const t = await start({}, ["inventory_pos", "metals_api"]);
    const p = (await t.get("/v1/prices")).prices;
    expect(p.counts.madeKnown).toBeNull();
    expect(p.counts.details).toBeNull();
    expect(p.detailsCoverage).toBe(
      "Website product details: not connected: Shopify (its product detail and pairing metafields). Metal, karat and weight come from the point of sale's receipts only, and how many pieces the website's details made known is unknown, not 0.",
    );
    expect(p.missing).toContain(p.detailsCoverage);
    const pairings = (await t.get("/v1/pairings")).pairings;
    expect(pairings.crossSellsAlreadyShown).toBeNull();
    expect(pairings.pagesCoverage).toContain("Pages that already show a partner: not connected: Shopify");
    // The agents get the same words.
    expect(await priceCheckContext(t.priceCheck, t.coverage)("Are any pieces underpriced?")).toContain("Website product details: not connected");
    expect(await pairingsContext(t.pairings, t.coverage)("What should we cross-sell?")).toContain("Pages that already show a partner: not connected");
  });

  it("serves the figures as worked out when Shopify is connected and synced, a 0 being a real 0", async () => {
    const t = await start({}, ["shopify", "inventory_pos", "metals_api"]);
    const pairings = (await t.get("/v1/pairings")).pairings;
    expect(pairings.crossSellsAlreadyShown).toBe(0);
    expect(pairings).not.toHaveProperty("pagesCoverage");
  });
});
