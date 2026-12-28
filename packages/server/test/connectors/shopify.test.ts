import { describe, expect, it } from "vitest";
import { scheduledConnectors } from "../../src/index.js";
import { buildsFromSettings, skipReason } from "../connector-harness.js";

describe("the Shopify factory", () => {
  it("accepts either Shopify sign-in and lists both client settings when neither is set", () => {
    const client = scheduledConnectors(["shopify"], { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "secret" });
    expect(client.connectors.map((c) => c.id)).toEqual(["shopify"]);
    const half = scheduledConnectors(["shopify"], { SHOPIFY_CLIENT_ID: "id-value" });
    expect(half.skipped).toEqual([{ id: "shopify", reason: "missing SHOPIFY_SHOP_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET" }]);
  });

  it("builds the connector from the client credentials or an admin token", async () => {
    await buildsFromSettings("shopify", { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "secret", SHOPIFY_API_VERSION: "2026-07" });
    await buildsFromSettings("shopify", { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_ADMIN_ACCESS_TOKEN: "t" });
  });

  it("links customers only when asked, and then needs CUSTOMER_REF_KEY", async () => {
    const env = { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_ADMIN_ACCESS_TOKEN: "t" };
    expect(skipReason("shopify", { ...env, SHOPIFY_LINK_CUSTOMERS: "on" })).toBe("missing CUSTOMER_REF_KEY");
    expect(skipReason("shopify", { ...env, SHOPIFY_LINK_CUSTOMERS: "off" })).toBeNull();
    await buildsFromSettings("shopify", { ...env, SHOPIFY_LINK_CUSTOMERS: "on", CUSTOMER_REF_KEY: "c".repeat(40) });
    await buildsFromSettings("shopify", { ...env, SHOPIFY_LINK_CUSTOMERS: "off", CUSTOMER_REF_KEY: "short" });
    // The key is handed over only when linking is on, so a short one is turned down then.
    await expect(buildsFromSettings("shopify", { ...env, SHOPIFY_LINK_CUSTOMERS: "on", CUSTOMER_REF_KEY: "short" })).rejects.toThrow("CUSTOMER_REF_KEY must be at least 32 characters");
    await expect(buildsFromSettings("shopify", { ...env, SHOPIFY_LINK_CUSTOMERS: "yes" })).rejects.toThrow("SHOPIFY_LINK_CUSTOMERS must be on or off");
  });

  it("reads SHOPIFY_DETAIL_METAFIELDS, the defaults when empty, and turns down a bad one naming the setting", async () => {
    const env = { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_ADMIN_ACCESS_TOKEN: "t" };
    await buildsFromSettings("shopify", env);
    await buildsFromSettings("shopify", { ...env, SHOPIFY_DETAIL_METAFIELDS: "specs.metal=metal,specs.gold_weight=weightGrams" });
    await expect(buildsFromSettings("shopify", { ...env, SHOPIFY_DETAIL_METAFIELDS: "specs.metal=colour" })).rejects.toThrow(/SHOPIFY_DETAIL_METAFIELDS fields are metal, karat, weightGrams/);
  });
});
