import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, runSync, WriteGate, WritesDisabledError, type SourceBatch } from "@karatos/core";
import { TEST_ORG, assertSynthetic, checkConnectorSync, loadRecordings, testPipeline, type Recording } from "@karatos/connector-testkit";
import {
  DETAIL_GRAMS_PER,
  SHOPIFY_DETAIL_DEFAULTS,
  SHOPIFY_DETAIL_MAX_KEYS,
  SHOPIFY_QUERIES,
  SHOPIFY_VARIANT_DETAILS_PAGE,
  SHOPIFY_VARIANT_DETAILS_QUERY,
  SHOPIFY_WRITES,
  ShopifyConfigError,
  ShopifyDetailSettingError,
  detailDigest,
  detailKeys,
  parseDetailCarat,
  parseDetailKarat,
  parseDetailMetal,
  parseDetailText,
  parseDetailWeight,
  parseShopifyDetailMetafields,
  productEvents,
  productReferences,
  readDetails,
  sendsOnlyQueries,
  shopifyClient,
  shopifyConnector,
  shopifyWebhookEvents,
  shopifyWeightGrams,
  type ShopifyConnectorOptions,
  type ShopifyCursor,
} from "../src/index.js";

/**
 * What each Shopify piece is made of, from its product and variant metafields and its shipping weight, against a
 * recorded products page in the GraphQL Admin API's documented shape (Product.metafields(keys:), Product.category,
 * Product.metafield(namespace:, key:) for the standard complementary and related products, and nodes(ids:) for each
 * ProductVariant's inventoryItem.measurement.weight and its own metafields), with values in several units and karat
 * forms, some missing and some malformed.
 */

const recordings = await loadRecordings(fileURLToPath(new URL("./recordings/shopify-details.json", import.meta.url)));
const SHOP = "example-store.myshopify.com";
const NOW = () => new Date("2026-01-10T00:00:00Z");
const PAGES: Record<string, Recording> = {
  Orders: recordings[0]!,
  Products: recordings[1]!,
  ProductDetails: recordings[2]!,
  Customers: recordings[3]!,
  Checkouts: recordings[4]!,
};

interface Sent {
  op: string;
  variables: Record<string, unknown>;
  query: string;
}

/** Answers each operation from its recording, any number of times, and keeps what was sent. */
function router(override: (op: string, variables: Record<string, unknown>) => Response | null = () => null) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    const op = query.match(/^query (\w+)/)![1]!;
    sent.push({ op, variables, query });
    const own = override(op, variables);
    if (own) return own;
    const page = PAGES[op];
    if (!page) throw new Error(`no recorded page for ${op}`);
    return new Response(JSON.stringify(page.response.body), { status: page.response.status, headers: { "content-type": "application/json" } });
  };
  return Object.assign(fetch, { sent });
}

const connector = (fetch: typeof globalThis.fetch, extra: Partial<ShopifyConnectorOptions> = {}) =>
  shopifyConnector({ shopDomain: SHOP, accessToken: "shpat_test_not_a_real_token", fetch, now: NOW, sleep: async () => {}, ...extra });

async function collect(batches: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const b of batches) out.push(b);
  return out;
}

const products = async (extra: Partial<ShopifyConnectorOptions> = {}) => {
  const { memory, pipeline } = testPipeline();
  const report = await runSync({ connector: connector(router(), extra), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
  const byId = (id: string) => memory.events.find((e) => e.type === "product.updated" && e.payload.productId === `shopify:product:${id}`)!;
  return { report, memory, byId };
};

describe("Shopify product details: parsing what the metafields say", () => {
  it("reads a weight with its unit by exact factors, and nothing it can't be sure of", () => {
    expect(DETAIL_GRAMS_PER).toMatchObject({ pennyweight: 1.55517384, troy_ounce: 31.1034768, ounce: 28.349523125, pound: 453.59237, kilogram: 1000 });
    expect(["5.2 g", "5.2g", "5.2 grams", "5.2", " 5.2 GRAMS "].map(parseDetailWeight)).toEqual([5.2, 5.2, 5.2, 5.2, 5.2]);
    // 3.2 dwt × 1.55517384 = 4.976556288 g; 0.25 oz t × 31.1034768 = 7.7758692 g.
    expect(["3.2 dwt", "3.2dwt", "3.2 pennyweight"].map(parseDetailWeight)).toEqual([4.977, 4.977, 4.977]);
    expect(["0.25 oz t", "0.25 ozt", "0.25 troy oz", "0.25 oz troy", "0.25 troy ounces"].map(parseDetailWeight)).toEqual([7.776, 7.776, 7.776, 7.776, 7.776]);
    expect(parseDetailWeight("0.005 kg")).toBe(5);
    // A bare ounce doesn't say troy or avoirdupois; a grain isn't a gram; nothing, zero and text aren't weights.
    for (const bad of ["12 oz", "3 gr", "", "0", "0 g", "abc", "g 5", "-2 g", "5 g gold", "1.2.3 g"]) expect(parseDetailWeight(bad), bad).toBeNull();
    // Shopify's own weights (WeightUnit, and a weight metafield's JSON in either case): avoirdupois ounces and pounds.
    expect([shopifyWeightGrams(20, "GRAMS"), shopifyWeightGrams(1, "OUNCES"), shopifyWeightGrams(0.5, "POUNDS"), shopifyWeightGrams(0.05, "kilograms")]).toEqual([20, 28.35, 226.796, 50]);
    expect([shopifyWeightGrams(0, "GRAMS"), shopifyWeightGrams(-1, "GRAMS"), shopifyWeightGrams("2", "GRAMS"), shopifyWeightGrams(2, "STONES"), shopifyWeightGrams(2, null), shopifyWeightGrams(Number.NaN, "GRAMS")]).toEqual([null, null, null, null, null, null]);
  });

  it("reads a karat in each of its usual forms", () => {
    expect(["14k", "14K", "14kt", "14KT", "14 k", "14 karat", "14-karat", "14", "585", "583", " 14K "].map((k) => parseDetailKarat(k))).toEqual(Array(11).fill(14));
    expect(["18kt", "750", "18 karats"].map((k) => parseDetailKarat(k))).toEqual([18, 18, 18]);
    expect([parseDetailKarat("375"), parseDetailKarat("417"), parseDetailKarat("916"), parseDetailKarat("999"), parseDetailKarat("24k"), parseDetailKarat("10K")]).toEqual([9, 10, 22, 24, 24, 10]);
    // "18ct" is a karat only in a karat metafield: elsewhere ct is a stone's carats.
    expect([parseDetailKarat("18ct", true), parseDetailKarat("18ct")]).toEqual([18, null]);
    for (const bad of ["fourteen", "25k", "0k", "14.5k", "950", "925", "14 carat gold", "", "k14"]) expect(parseDetailKarat(bad), bad).toBeNull();
  });

  it("reads a metal by its name, the karat written with it, and never gold that is only a surface", () => {
    expect(parseDetailMetal("14K Yellow Gold")).toEqual({ metal: "gold", karat: 14 });
    expect(parseDetailMetal("Sterling")).toEqual({ metal: "silver", karat: null });
    expect(parseDetailMetal("18 kt white gold")).toEqual({ metal: "gold", karat: 18 });
    expect(parseDetailMetal("Gold 750")).toEqual({ metal: "gold", karat: 18 });
    expect(parseDetailMetal("Rose gold")).toEqual({ metal: "gold", karat: null });
    expect(parseDetailMetal("2 tone gold")).toEqual({ metal: "gold", karat: null });
    expect(parseDetailMetal("Sterling Silver 925")).toEqual({ metal: "silver", karat: null });
    expect(parseDetailMetal("925")).toEqual({ metal: "silver", karat: null });
    expect(parseDetailMetal("Platinum")).toEqual({ metal: "platinum", karat: null });
    expect(parseDetailMetal("palladium")).toEqual({ metal: "palladium", karat: null });
    expect(parseDetailMetal("Gold vermeil over sterling silver")).toEqual({ metal: "silver", karat: null });
    expect(parseDetailMetal("14k gold plated sterling silver")).toEqual({ metal: "silver", karat: null });
    for (const bad of ["Gold plated", "gold filled", "Gold tone brass", "Two-tone gold and platinum", "Brass", "", "silver and platinum"]) expect(parseDetailMetal(bad), bad).toBeNull();
  });

  it("reads a stone's carats and short words, and names product references by their ids", () => {
    expect(["0.25", "0.25 ct", "0.25ct", "0.25 ctw", "0.25 carats", "0.25 tcw", "0.25 ct tw"].map(parseDetailCarat)).toEqual(Array(7).fill(0.25));
    for (const bad of ["0", "a quarter", "0.25 g", "2000"]) expect(parseDetailCarat(bad), bad).toBeNull();
    expect([parseDetailText(" Diamond "), parseDetailText(""), parseDetailText("x".repeat(61))]).toEqual(["Diamond", null, null]);
    expect(productReferences('["gid://shopify/Product/1","gid://shopify/Product/22","gid://shopify/Collection/3",7]')).toEqual(["shopify:product:1", "shopify:product:22"]);
    for (const bad of [null, undefined, "not json", '{"a":1}', '["gid://shopify/Product/"]']) expect(productReferences(bad as never), String(bad)).toEqual([]);
  });

  it("maps namespace.key to each field by SHOPIFY_DETAIL_METAFIELDS, the defaults being conventions", () => {
    expect(parseShopifyDetailMetafields(undefined)).toBe(SHOPIFY_DETAIL_DEFAULTS);
    expect(parseShopifyDetailMetafields("  ")).toBe(SHOPIFY_DETAIL_DEFAULTS);
    expect(parseShopifyDetailMetafields(" , ")).toBe(SHOPIFY_DETAIL_DEFAULTS);
    expect(detailKeys(SHOPIFY_DETAIL_DEFAULTS)).toEqual(["custom.metal", "custom.metal_type", "custom.karat", "custom.metal_purity", "custom.weight", "custom.metal_weight", "custom.stone", "custom.gemstone", "custom.carat_weight", "custom.total_carat_weight", "custom.ring_size", "custom.size", "custom.finish"]);
    const own = parseShopifyDetailMetafields("specs.metal=metal, specs.gold_weight=weightGrams,specs.net_weight=weightGrams,my-app--x.purity=karat");
    expect(own).toEqual({ metal: ["specs.metal"], karat: ["my-app--x.purity"], weightGrams: ["specs.gold_weight", "specs.net_weight"], stone: [], stoneCarat: [], size: [], finish: [] });
    expect(detailDigest(own)).not.toBe(detailDigest(SHOPIFY_DETAIL_DEFAULTS));
    expect(detailDigest(own)).toBe(detailDigest(parseShopifyDetailMetafields("specs.metal=metal,specs.gold_weight=weightGrams,specs.net_weight=weightGrams,my-app--x.purity=karat")));
    for (const bad of ["custom.metal", "metal=custom.metal", "custom.metal=gold", "custom=metal", "c.metal=metal", "custom.m@tal=metal", "custom.metal=metal,custom.metal=karat"]) {
      expect(() => parseShopifyDetailMetafields(bad), bad).toThrow(ShopifyDetailSettingError);
    }
    const many = Array.from({ length: SHOPIFY_DETAIL_MAX_KEYS + 1 }, (_, i) => `custom.k${i}=stone`).join(",");
    expect(() => parseShopifyDetailMetafields(many)).toThrow(/at most 16/);
    expect(() => parseShopifyDetailMetafields(many.split(",").slice(0, SHOPIFY_DETAIL_MAX_KEYS).join(","))).not.toThrow();
  });

  it("takes each field from its first key that parses, a variant's own over its product's", () => {
    const m = [
      { key: "custom.metal", value: "Brass" },
      { key: "custom.metal_type", value: "18K gold" },
      { key: "custom.weight", value: "heavy" },
      { key: "custom.metal_weight", value: '{"value":3,"unit":"GRAMS"}', type: "weight" },
      { key: "custom.stone", value: '["Ruby"]', type: "list.single_line_text_field" },
      { key: "custom.gemstone", value: "Opal" },
      { key: "custom.carat_weight", value: "12", type: "number_decimal" },
      { key: "custom.finish", value: '["Matte",2]', type: "list.single_line_text_field" },
      { key: "custom.size", value: "[]", type: "list.single_line_text_field" },
      { key: "custom.ring_size", value: "not a list", type: "list.single_line_text_field" },
      { key: "other.unmapped", value: "Platinum" },
    ];
    expect(readDetails(m, SHOPIFY_DETAIL_DEFAULTS)).toEqual({ metal: "gold", karat: 18, weightGrams: 3, stone: "Ruby", stoneCarat: 12, finish: "Matte, 2" });
    // A karat metafield comes before the karat written in the metal.
    expect(readDetails([...m, { key: "custom.karat", value: "14k" }], SHOPIFY_DETAIL_DEFAULTS).karat).toBe(14);
    expect(readDetails(null, SHOPIFY_DETAIL_DEFAULTS)).toEqual({});
    expect(readDetails([{ key: "custom.weight", value: '{"value":', type: "weight" }, null as never], SHOPIFY_DETAIL_DEFAULTS)).toEqual({});
  });
});

describe("Shopify product details against recorded responses", () => {
  it("ships recordings that hold only synthetic data", () => {
    assertSynthetic(recordings);
  });

  it("asks for the mapped metafields by keys, the taxonomy category and the pairing metafields, sends only queries, and stays under the cost cap", async () => {
    const fetch = router();
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: connector(fetch), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(fetch.sent.map((s) => s.op)).toEqual(["Orders", "Products", "ProductDetails", "Customers", "Checkouts"]);
    const keys = detailKeys(SHOPIFY_DETAIL_DEFAULTS);
    expect(fetch.sent[1]!.variables).toMatchObject({ first: SHOPIFY_QUERIES.products.first, detailKeys: keys, detailFirst: keys.length });
    expect(fetch.sent[2]!.variables).toEqual({ ids: [9201, 9202, 9203, 9204, 9205, 9206, 9207].map((n) => `gid://shopify/ProductVariant/${n}`), detailKeys: keys, detailFirst: keys.length });
    // The other streams aren't sent the detail keys.
    expect(fetch.sent[0]!.variables).not.toHaveProperty("detailKeys");
    const q = SHOPIFY_QUERIES.products.query;
    expect(q).toContain("category { name }");
    expect(q).toContain("metafields(first: $detailFirst, keys: $detailKeys) { nodes { key value type } }");
    expect(q).toContain('complementary: metafield(namespace: "shopify--discovery--product_recommendation", key: "complementary_products") { value }');
    expect(q).toContain('related: metafield(namespace: "shopify--discovery--product_recommendation", key: "related_products") { value }');
    expect(SHOPIFY_VARIANT_DETAILS_QUERY).toContain("inventoryItem { measurement { weight { unit value } } }");
    for (const s of fetch.sent) expect(sendsOnlyQueries(s.query), s.op).toBe(true);
    // Requested cost, by Shopify's rules (an object 1, a connection its first × its nodes, scalars 0), at the most keys.
    const k = SHOPIFY_DETAIL_MAX_KEYS;
    const product = 1 + 1 + 1 + (2 + k) + 2 + (2 + 50);
    expect(2 + SHOPIFY_QUERIES.products.first * product).toBeLessThanOrEqual(1000);
    expect(2 + SHOPIFY_VARIANT_DETAILS_PAGE * (1 + 1 + 1 + 1 + (2 + k))).toBeLessThanOrEqual(1000);
  });

  it("keeps what each piece is made of, the variant's own over its product's, and leaves out what is missing or malformed", async () => {
    const { report, byId } = await products();
    // The order's 4 events and 5 products; the product with no updatedAt is dead-lettered with its raw record.
    expect(report).toMatchObject({ ingested: 9, deadLettered: 1 });
    const band = byId("9101");
    // The mapping's digest and when the pass that read every product began, in base 36 milliseconds.
    expect(band.idempotencyKey).toMatch(new RegExp(`^shopify:product:9101:2026-01-02T10:00:00Z:d${detailDigest(SHOPIFY_DETAIL_DEFAULTS)}\\.[0-9a-z]{6,10}$`));
    expect(band.payload).toMatchObject({ detailsRead: true, taxonomyCategory: "Rings", relatedProductIds: ["shopify:product:9102"] });
    expect(band.payload.variants).toEqual([
      // 4.5 g from the product's weight metafield; 6 from the variant's own ring size; 20 g shipping weight.
      { variantId: "shopify:variant:9201", sku: "BAND-6", priceCents: 65_000, inventoryQuantity: 1, metal: "gold", karat: 14, weightGrams: 4.5, stone: "Diamond", stoneCarat: 0.25, finish: "Brushed", size: "6", shippingWeightGrams: 20 },
      // The variant's own 3.2 dwt (4.977 g) over the product's 4.5 g; a 1 oz shipping weight is avoirdupois: 28.35 g.
      { variantId: "shopify:variant:9202", sku: "BAND-7", priceCents: 65_000, inventoryQuantity: 1, metal: "gold", karat: 14, weightGrams: 4.977, stone: "Diamond", stoneCarat: 0.25, finish: "Brushed", shippingWeightGrams: 28.35 },
    ]);
    // Platinum, 0.25 oz t (7.776 g); 950 is no karat; 0.05 kg shipping is 50 g; its page shows the band (related).
    expect(byId("9102").payload).toMatchObject({ taxonomyCategory: "Pendants", relatedProductIds: ["shopify:product:9101"] });
    expect(byId("9102").payload.variants).toEqual([{ variantId: "shopify:variant:9203", sku: "PEND-PT", priceCents: 140_000, inventoryQuantity: 1, metal: "platinum", weightGrams: 7.776, shippingWeightGrams: 50 }]);
    // Sterling: "fourteen", "12 oz" and "abc" don't parse, so no karat or weight; a list of stones is joined; a 0 g
    // shipping weight is none.
    expect(byId("9103").payload.variants).toEqual([{ variantId: "shopify:variant:9204", sku: "HOOP-1", priceCents: 12_000, inventoryQuantity: 1, metal: "silver", stone: "Topaz, Garnet" }]);
    expect(byId("9103").payload.relatedProductIds).toEqual([]);
    // Vermeil is silver underneath; 18KT and 2.1g read as written; no category; no shipping weight.
    expect(byId("9104").payload).not.toHaveProperty("taxonomyCategory");
    expect(byId("9104").payload.variants).toEqual([{ variantId: "shopify:variant:9205", sku: "CHARM-1", priceCents: 9_000, inventoryQuantity: 1, metal: "silver", karat: 18, weightGrams: 2.1 }]);
    // Two metals is none; 585 is 14k; a weight metafield with a non-number value is none; a malformed reference list
    // names nothing; a variant deleted between the reads (null) has no details of its own.
    expect(byId("9105").payload).toMatchObject({ taxonomyCategory: "Necklaces", relatedProductIds: [] });
    expect(byId("9105").payload.variants).toEqual([{ variantId: "shopify:variant:9206", sku: "MYST-1", priceCents: 30_000, inventoryQuantity: 1, karat: 14 }]);
    // Only product facts: no URL, description or anything about a person.
    expect(JSON.stringify(band.payload)).not.toMatch(/myshopify|A test piece|@/);
  });

  it("survives every runSync scenario: full import, replay as duplicates, resume, retry, and the dead letter", async () => {
    const result = await checkConnectorSync({ makeConnector: () => connector(router()), expected: { ingested: 9, deadLettered: 1 } });
    // One batch per stream: orders, products (its variant details inside it), customers, checkouts.
    expect(result.full.batches).toBe(4);
    expect(result.replay.duplicates).toBe(9);
    expect(JSON.parse(result.full.cursor!)).toMatchObject({ stream: "done", details: detailDigest(SHOPIFY_DETAIL_DEFAULTS), latest: { products: "2026-01-02T14:00:00Z" } });
  });

  it("retries the whole products page when its variant details fail, so no piece is stored without them", async () => {
    let failures = 1;
    const fetch = router((op) => (op === "ProductDetails" && failures-- > 0 ? new Response("upstream", { status: 503 }) : null));
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: connector(fetch), mode: "historical", pipeline, memory, organizationId: TEST_ORG, attempts: 3, sleep: async () => {} });
    expect(report).toMatchObject({ ingested: 9, deadLettered: 1, duplicates: 0 });
    expect(fetch.sent.filter((s) => s.op === "Products")).toHaveLength(2);
    expect(memory.events.filter((e) => e.type === "product.updated").every((e) => e.payload.detailsRead === true)).toBe(true);
    // A details answer without nodes is an error, not a page of pieces without details.
    const broken = router((op) => (op === "ProductDetails" ? Response.json({ data: { nodes: null } }) : null));
    await expect(collect(connector(broken).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("Shopify variant details response has no nodes");
  });

  it("keeps the taxonomy category trimmed and short, and none when it is blank", () => {
    const read = { mapping: SHOPIFY_DETAIL_DEFAULTS, digest: "d", variants: new Map() };
    const base = { id: "gid://shopify/Product/1", title: "A", status: "ACTIVE", vendor: null, productType: null, tags: [], updatedAt: "2026-01-02T10:00:00Z", variants: { nodes: [] } };
    const category = (name: string) => productEvents({ ...base, category: { name } }, "2026-01-03T00:00:00Z", read)[0]!.payload.taxonomyCategory;
    expect(category("  Rings  ")).toBe("Rings");
    expect(category(`Rings ${"x".repeat(100)}`)).toHaveLength(80);
    expect(category("   ")).toBeUndefined();
  });

  it("reads variant details 40 at a time", async () => {
    const variants = Array.from({ length: 45 }, (_, i) => ({ id: `gid://shopify/ProductVariant/${7000 + i}`, sku: `BIG-${i}`, price: "10.00", inventoryQuantity: 1 }));
    const node = { id: "gid://shopify/Product/7999", title: "Big", status: "ACTIVE", vendor: null, productType: null, tags: [], updatedAt: "2026-01-02T10:00:00Z", variants: { nodes: variants } };
    const fetch = router((op, v) => {
      if (op === "Products") return Response.json({ data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } } });
      if (op === "ProductDetails") return Response.json({ data: { nodes: (v.ids as string[]).map((id) => ({ id, inventoryItem: { measurement: { weight: { unit: "GRAMS", value: 3 } } }, metafields: { nodes: [] } })) } });
      return null;
    });
    await collect(connector(fetch).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(fetch.sent.filter((s) => s.op === "ProductDetails").map((s) => (s.variables.ids as string[]).length)).toEqual([40, 5]);
  });

  it("reads every product again once details are first read, or when the mapping changes, and not otherwise", async () => {
    const digest = detailDigest(SHOPIFY_DETAIL_DEFAULTS);
    const done = (details?: string): ShopifyCursor => ({
      stream: "done",
      after: null,
      since: { orders: "2026-01-01T00:00:00Z", products: "2026-01-01T00:00:00Z", customers: "2026-01-01T00:00:00Z", checkouts: "2026-01-01T00:00:00Z" },
      latest: { products: "2026-01-05T00:00:00Z" },
      ...(details ? { details } : {}),
    });
    const productsSince = async (cursor: ShopifyCursor, extra: Partial<ShopifyConnectorOptions> = {}) => {
      const fetch = router();
      const batches = await collect(connector(fetch, extra).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify(cursor) }));
      return { query: fetch.sent.find((s) => s.op === "Products")!.variables.query, cursor: JSON.parse(batches.at(-1)!.cursor!) as ShopifyCursor };
    };
    expect(await productsSince(done(digest))).toMatchObject({ query: "updated_at:>='2026-01-05T00:00:00Z'", cursor: { details: digest } });
    // The same mapping keeps the pass that read every product; a new one starts its own.
    expect((await productsSince({ ...done(digest), detailsPass: "abc123" })).cursor.detailsPass).toBe("abc123");
    expect((await productsSince({ ...done(digest), detailsPass: "abc123" }, { detailMetafields: parseShopifyDetailMetafields("specs.metal=metal") })).cursor.detailsPass).toBe(new Date("2026-01-10T00:00:00.000Z").getTime().toString(36));
    expect((await productsSince(done())).query).toBe("updated_at:>='2021-01-10T00:00:00.000Z'");
    const own = parseShopifyDetailMetafields("specs.metal=metal");
    expect(await productsSince(done(digest), { detailMetafields: own })).toMatchObject({ query: "updated_at:>='2021-01-10T00:00:00.000Z'", cursor: { details: detailDigest(own) } });
    // A new mapping stores each product again under its own key, not as a duplicate of the old read.
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: connector(router()), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    const again = await runSync({ connector: connector(router(), { detailMetafields: own }), mode: "historical", pipeline, memory: Object.create(memory, { getCheckpoint: { value: async () => null } }), organizationId: TEST_ORG });
    // The order is the same record (a duplicate); each product is stored again.
    expect(again).toMatchObject({ ingested: 5, duplicates: 4 });
    const latest = memory.events.filter((e) => e.type === "product.updated" && e.payload.productId === "shopify:product:9101").at(-1)!;
    // With only specs.metal mapped, the recorded custom.* metafields aren't read.
    expect((latest.payload.variants as Record<string, unknown>[])[0]).not.toHaveProperty("metal");
    expect((latest.payload.variants as Record<string, unknown>[])[0]).toHaveProperty("shippingWeightGrams", 20);
  });

  it("going back to an earlier mapping stores each product again, so the later mapping's read doesn't stand", async () => {
    const own = parseShopifyDetailMetafields("specs.metal=metal");
    const { memory, pipeline } = testPipeline();
    const at = (iso: string) => ({ now: () => new Date(iso) });
    await runSync({ connector: connector(router(), at("2026-01-10T00:00:00.000Z")), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    await runSync({ connector: connector(router(), { ...at("2026-01-11T00:00:00.000Z"), detailMetafields: own }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    const metal = () => (memory.events.filter((e) => e.type === "product.updated" && e.payload.productId === "shopify:product:9101").at(-1)!.payload.variants as Record<string, unknown>[])[0]!.metal;
    expect(metal()).toBeUndefined();
    const back = await runSync({ connector: connector(router(), at("2026-01-12T00:00:00.000Z")), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(back.ingested).toBeGreaterThanOrEqual(5);
    expect(metal()).toBe("gold");
    // The next sync on the same mapping keeps that pass: nothing is stored again.
    const same = await runSync({ connector: connector(router(), at("2026-01-13T00:00:00.000Z")), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(same.ingested).toBe(0);
  });

  it("stores the sync's copy after a products webhook's, which carries no details", async () => {
    const [hook] = shopifyWebhookEvents({ topic: "products/update", payload: { id: 9101, title: "Test Gold Band", status: "active", updated_at: "2026-01-02T10:00:00Z", variants: [{ id: 9201, sku: "BAND-6", price: "650.00", inventory_quantity: 1 }] } }, "2026-01-02T10:00:05.000Z");
    expect(hook!.payload).not.toHaveProperty("detailsRead");
    expect(hook!.idempotencyKey).toBe("shopify:product:9101:2026-01-02T10:00:00Z");
    const { memory, pipeline } = testPipeline();
    await pipeline.ingest({ ...hook!, organizationId: TEST_ORG, source: "shopify", occurredAt: hook!.occurredAt! });
    const report = await runSync({ connector: connector(router()), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report).toMatchObject({ ingested: 9, duplicates: 0 });
  });
});

describe("Shopify metafield writes stay behind the write gate", () => {
  const TURNED_DOWN = ["re", "f", "used"].join("");

  it("declares metafieldsSet and metafieldsDelete as writes and the read-only gate turns both down", async () => {
    const writes = SHOPIFY_WRITES.filter((w) => w.name.endsWith("_metafields"));
    expect(writes.map((w) => [w.name, w.kind, w.approval, w.dailyCap])).toEqual([
      ["set_product_metafields", "update", "each", 10],
      ["delete_product_metafields", "update", "each", 10],
    ]);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = 0;
    for (const w of writes) await expect(gate.run(w, "product-details", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
    expect(performed).toBe(0);
    expect(audit.entries.map((e) => [e.action, e.outcome])).toEqual([
      ["set_product_metafields", TURNED_DOWN],
      ["delete_product_metafields", TURNED_DOWN],
    ]);
  });

  it("has the client send no metafield mutation, however it is written, and reach Shopify for none", async () => {
    let sent = 0;
    const client = shopifyClient({ shopDomain: SHOP, accessToken: "shpat_test_not_a_real_token", fetch: (async () => (sent++, Response.json({ data: {} }))) as typeof globalThis.fetch });
    for (const doc of [
      'mutation { metafieldsSet(metafields: [{ ownerId: "gid://shopify/Product/1", namespace: "custom", key: "metal", type: "single_line_text_field", value: "gold" }]) { userErrors { message } } }',
      "# a comment\nmutation Del($m: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $m) { userErrors { message } } }",
      'query A { shop { name } } mutation B { productUpdate(product: { id: "gid://shopify/Product/1", metafields: [] }) { userErrors { message } } }',
    ]) {
      await expect(client.query(doc, {})).rejects.toBeInstanceOf(ShopifyConfigError);
    }
    expect(sent).toBe(0);
    expect(sendsOnlyQueries(SHOPIFY_QUERIES.products.query)).toBe(true);
    expect(sendsOnlyQueries(SHOPIFY_VARIANT_DETAILS_QUERY)).toBe(true);
  });
});
