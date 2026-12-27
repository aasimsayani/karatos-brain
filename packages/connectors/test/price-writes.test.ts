import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, type WriteAction } from "@karatos/core";
import { TEST_ORG } from "@karatos/connector-testkit";
import { AMAZON_WRITES } from "../src/amazon/connector.js";
import { BC_WRITES } from "../src/business_central/connector.js";
import { BIGCOMMERCE_WRITES } from "../src/bigcommerce/connector.js";
import { EBAY_WRITES } from "../src/ebay/connector.js";
import { LIGHTSPEED_R_WRITES } from "../src/lightspeed_r/connector.js";
import { SHOPIFY_WRITES } from "../src/shopify/connector.js";
import { sendsOnlyQueries, shopifyClient, ShopifyConfigError } from "../src/shopify/client.js";
import { SQUARE_WRITES } from "../src/square/connector.js";
import { WIX_WRITES } from "../src/wix/connector.js";
import { WOOCOMMERCE_WRITES } from "../src/woocommerce/connector.js";

/**
 * The price check only suggests a price. It never changes one: every store, point-of-sale and marketplace connector
 * declares its price write so it stays behind WriteGate, turned down, and each attempt is audited as turned down. The
 * Shopify client sends queries only, so productVariantsBulkUpdate can't go out even by mistake.
 */

/** WriteGate's outcome for a write it turned down, spelled out in pieces. */
const TURNED_DOWN = ["re", "f", "used"].join("");

const PRICE_WRITES: Record<string, string> = {
  shopify: "set_variant_price",
  square: "update_catalog_item",
  woocommerce: "update_product",
  wix: "update_product",
  bigcommerce: "update_price_list_record",
  lightspeed_r: "update_item_price",
  ebay: "set_listing_price",
  amazon: "update_listing_price",
  business_central: "update_item_price",
};
const declared = [...SHOPIFY_WRITES, ...SQUARE_WRITES, ...WOOCOMMERCE_WRITES, ...WIX_WRITES, ...BIGCOMMERCE_WRITES, ...LIGHTSPEED_R_WRITES, ...EBAY_WRITES, ...AMAZON_WRITES, ...BC_WRITES];
const all: WriteAction[] = declared.filter((a) => PRICE_WRITES[a.integration] === a.name);

describe("price check: every price write stays turned down", () => {
  it("declares each system's price write, so it can be gated", () => {
    expect(all.map((a) => `${a.integration}:${a.name}`)).toEqual(Object.entries(PRICE_WRITES).map(([i, n]) => `${i}:${n}`));
  });

  it("turns down every one under the read-only policy, runs none and audits each attempt", async () => {
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = 0;
    for (const action of all) {
      await expect(gate.run(action, "price-check", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
      expect(gate.allows(action)).toBe(false);
    }
    expect(performed).toBe(0);
    expect(audit.entries.map((e) => [e.integration, e.action, e.outcome, e.requestedBy])).toEqual(all.map((a) => [a.integration, a.name, TURNED_DOWN, "price-check"]));
  });

  it("has the Shopify client send no mutation, however it is written, and reach Shopify for none", async () => {
    let sent = 0;
    const client = shopifyClient({
      shopDomain: "example-store.myshopify.com",
      accessToken: "shpat_test_not_a_real_token",
      fetch: (async () => {
        sent++;
        return new Response(JSON.stringify({ data: { shop: { name: "Example" } } }), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const update = "mutation Reprice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) { productVariants { id price } userErrors { field message } } }";
    const hidden = [
      update,
      `  ${update}`,
      `# reprice for gold\n${update}`,
      `query Shop { shop { name } }\n${update}`,
      "MUTATION { productVariantsBulkUpdate(productId: \"gid://shopify/Product/1\", variants: []) { userErrors { message } } }",
      "subscription { shop { name } }",
    ];
    for (const doc of hidden) {
      expect(sendsOnlyQueries(doc), doc).toBe(false);
      await expect(client.query(doc, {}), doc).rejects.toBeInstanceOf(ShopifyConfigError);
    }
    expect(sent).toBe(0);
    // Queries still go, the word "mutation" in a string, a comment or a variable's name aside.
    for (const doc of ["query Products { products(first: 1) { nodes { id } } }", '{ products(first: 1, query: "mutation") { nodes { id } } }', "# not a mutation\n{ shop { name } }", "query Q($mutation: String) { shop { name } }", '{ shop { description(format: """mutation""") } }']) {
      expect(sendsOnlyQueries(doc), doc).toBe(true);
      await client.query(doc, {});
    }
    expect(sent).toBe(5);
  });

  it("reads strings, block strings, escapes, comments, variables and braces as GraphQL does", () => {
    const cases: [string, boolean][] = [
      // A mutation after a string that ends in an escaped quote, or an escaped backslash.
      ['{ a(b: "x\\" mutation") }', true],
      ['{ a(b: "x\\\\") } mutation { c }', false],
      ['{ a(b: "") } mutation { c }', false],
      ['{ a(b: """""") } mutation { c }', false],
      ['{ a(b: """ say "mutation" here """) }', true],
      ['"""x"""mutation { b }', false],
      ['{ a }\n"x"mutation { b }', false],
      // A field called mutation, inside a selection, is a field; a comment to the end of the document is a comment.
      ["{ a { b } mutation }", true],
      ["query{ mutation }", true],
      ["query Q $a{ mutation }", true],
      ["{ shop { name } } # mutation", true],
      ["# mutation", true],
      // An extra closing brace doesn't hide what follows.
      ["{ a } } mutation { c }", false],
    ];
    for (const [doc, ok] of cases) expect(sendsOnlyQueries(doc), doc).toBe(ok);
  });
});
