import { describe, expect, it } from "vitest";
import { wooOrder } from "@karatos/connector-testkit";
import {
  attributionTag,
  CLICK_ID_PARAMS,
  orderAttribution,
  orderEvents,
  referrerHost,
  restOrder,
  shopifyWebhookEvents,
  WOO_ATTRIBUTION_KEYS,
  wooCommerceCustomerRef,
  wooOrderAttribution,
  wooOrderEvents,
  type ShopifyOrder,
} from "../src/index.js";

/** Where an online order's visit came from, as the storefront connectors keep it for marketing return. Every value is made up. */

const RECEIVED = "2026-01-10T00:00:00.000Z";

function order(extra: Partial<ShopifyOrder> = {}): ShopifyOrder {
  return {
    id: "gid://shopify/Order/9001",
    name: "#9001",
    createdAt: "2026-01-05T15:00:00Z",
    updatedAt: "2026-01-05T15:00:00Z",
    processedAt: "2026-01-05T15:00:00Z",
    cancelledAt: null,
    sourceName: "web",
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "UNFULFILLED",
    paymentGatewayNames: ["shopify_payments"],
    currencyCode: "USD",
    totalPriceSet: { shopMoney: { amount: "250.00" } },
    customer: null,
    lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", sku: "SKU-TEST-0001", quantity: 1, originalUnitPriceSet: { shopMoney: { amount: "250.00" } }, totalDiscountSet: { shopMoney: { amount: "0.00" } }, variant: null } as never] },
    refunds: [],
    fulfillments: [],
    ...extra,
  };
}

const attributionOf = (o: ShopifyOrder) => orderEvents(o, RECEIVED).map((e) => [e.type, e.payload.attribution]);

describe("orderAttribution", () => {
  it("reads UTM tags, the click parameter's name and the path from the landing page, and the referrer's host", () => {
    expect(
      orderAttribution({
        landingPage: "https://shop.example.test/collections/bridal?utm_source=Google&utm_medium=CPC&utm_campaign=Bridal%20Search&gclid=abc123",
        referrer: "https://www.google.com/search?q=rings",
        sourceName: "web",
      }),
    ).toEqual({ utmSource: "google", utmMedium: "cpc", utmCampaign: "bridal search", referrerHost: "google.com", landingPath: "/collections/bridal", clickId: "gclid", sourceName: "web" });
    // A relative landing page (Shopify's landing_site) reads the same.
    expect(orderAttribution({ landingPage: "/products/solitaire?fbclid=xyz" })).toEqual({ landingPath: "/products/solitaire", clickId: "fbclid" });
    // Tags the storefront parsed itself win over the landing page's.
    expect(orderAttribution({ landingPage: "/?utm_source=a&utm_medium=b&utm_campaign=c", utm: { source: "klaviyo", medium: null, campaign: "" } })).toEqual({ utmSource: "klaviyo", utmMedium: "b", utmCampaign: "c", landingPath: "/" });
  });

  it("looks for click parameters in a fixed order and keeps only the first one's name", () => {
    expect(CLICK_ID_PARAMS[0]).toBe("gclid");
    expect(orderAttribution({ landingPage: "/?ttclid=1&fbclid=2" })!.clickId).toBe("fbclid");
    expect(orderAttribution({ landingPage: "/?msclkid=1" })!.clickId).toBe("msclkid");
    expect(JSON.stringify(orderAttribution({ landingPage: "/?gclid=SecretClickValue" }))).not.toContain("SecretClickValue");
  });

  it("keeps nothing that says who the shopper is", () => {
    // An email address in a tag, the path or the query is dropped.
    const a = orderAttribution({
      landingPage: "https://shop.example.test/account/someone@example.test?utm_source=someone@example.test&utm_medium=email&email=someone@example.test",
      referrer: "https://mail.example.test/inbox?u=someone@example.test",
    })!;
    expect(a).toEqual({ utmMedium: "email", referrerHost: "mail.example.test" });
    expect(orderAttribution({ landingPage: "/account/someone%40example.test" })).toBeUndefined();
    // A bad escape in the path is read as it is.
    expect(orderAttribution({ landingPage: "/bad%E0%A4%A" })).toEqual({ landingPath: "/bad%E0%A4%A" });
    expect(JSON.stringify(a)).not.toContain("someone");
  });

  it("drops what doesn't read as a tag or a web address", () => {
    expect(attributionTag("  Holiday Reels ")).toBe("holiday reels");
    expect(attributionTag("a".repeat(100))).toBe("a".repeat(100));
    expect(attributionTag("a".repeat(101))).toBeUndefined();
    expect(attributionTag("")).toBeUndefined();
    expect(attributionTag("   ")).toBeUndefined();
    expect(attributionTag("drop<script>")).toBeUndefined();
    expect(attributionTag("spring_sale-2026.v2+a:b/c|d(e)")).toBe("spring_sale-2026.v2+a:b/c|d(e)");
    expect(attributionTag(5)).toBeUndefined();
    expect(referrerHost("android-app://com.example.app")).toBeUndefined();
    expect(referrerHost("not a url at all")).toBe(undefined);
    expect(referrerHost("/relative/path")).toBeUndefined();
    expect(referrerHost("http://WWW.Pinterest.com/pin/1")).toBe("pinterest.com");
    expect(referrerHost("https://wwwexample.test/")).toBe("wwwexample.test");
    expect(referrerHost(`https://example.test/${"a".repeat(4100)}`)).toBeUndefined();
    expect(orderAttribution({ landingPage: "javascript:alert(1)" })).toBeUndefined();
    expect(orderAttribution({ landingPage: 7, referrer: null })).toBeUndefined();
    expect(orderAttribution({})).toBeUndefined();
    expect(orderAttribution({ landingPage: `/${"p".repeat(300)}` })!.landingPath).toHaveLength(200);
  });
});

describe("Shopify orders", () => {
  it("puts the last visit's attribution on the order and the sale", () => {
    const o = order({
      customerJourneySummary: {
        firstVisit: { landingPage: "https://shop.example.test/?utm_source=pinterest", referrerUrl: "https://www.pinterest.com/", utmParameters: { source: "pinterest", medium: "social", campaign: null } },
        lastVisit: { landingPage: "https://shop.example.test/collections/bridal?gclid=1", referrerUrl: "https://www.google.com/", utmParameters: { source: "google", medium: "cpc", campaign: "bridal search" } },
      },
    });
    const expected = { utmSource: "google", utmMedium: "cpc", utmCampaign: "bridal search", referrerHost: "google.com", landingPath: "/collections/bridal", clickId: "gclid", sourceName: "web" };
    expect(attributionOf(o)).toEqual([
      ["order.updated", expected],
      ["sale.completed", expected],
    ]);
  });

  it("uses the first visit when it is the only one, and leaves attribution off a store sale and an order with none", () => {
    const only = order({ customerJourneySummary: { firstVisit: { landingPage: "/products/solitaire?utm_source=klaviyo&utm_medium=email", referrerUrl: null, utmParameters: null }, lastVisit: null } });
    expect(attributionOf(only)[1]).toEqual(["sale.completed", { utmSource: "klaviyo", utmMedium: "email", landingPath: "/products/solitaire", sourceName: "web" }]);
    const pos = order({ sourceName: "pos", customerJourneySummary: { firstVisit: { landingPage: "/?utm_source=google" } } });
    expect(attributionOf(pos).map(([, a]) => a)).toEqual([undefined, undefined]);
    // Still being worked out by Shopify, and no source name: nothing to keep.
    expect(attributionOf(order({ sourceName: null, customerJourneySummary: null })).map(([, a]) => a)).toEqual([undefined, undefined]);
    // Only the source name.
    expect(attributionOf(order({ sourceName: "shopify_draft_order" }))[0]![1]).toEqual({ sourceName: "shopify_draft_order" });
  });

  it("reads a webhook order's landing_site and referring_site", () => {
    const rest = { id: 9002, source_name: "web", total_price: "100.00", financial_status: "paid", created_at: "2026-01-05T15:00:00Z", updated_at: "2026-01-05T15:00:00Z", processed_at: "2026-01-05T15:00:00Z", line_items: [{ id: 1, sku: "SKU-TEST-0001", quantity: 1, price: "100.00" }], landing_site: "/collections/gifts?utm_source=facebook&utm_medium=paid&utm_campaign=Holiday%20Reels&fbclid=abc", referring_site: "https://m.facebook.com/" };
    expect(restOrder(rest).customerJourneySummary).toEqual({ firstVisit: { landingPage: rest.landing_site, referrerUrl: rest.referring_site } });
    expect(restOrder({ id: 9003, referring_site: "https://www.bing.com/" }).customerJourneySummary).toEqual({ firstVisit: { landingPage: null, referrerUrl: "https://www.bing.com/" } });
    expect(restOrder({ id: 9004, landing_site: "/" }).customerJourneySummary).toEqual({ firstVisit: { landingPage: "/", referrerUrl: null } });
    expect(restOrder({ id: 9005 }).customerJourneySummary).toBeNull();
    const events = shopifyWebhookEvents({ topic: "orders/paid", payload: rest }, RECEIVED);
    const sale = events.find((e) => e.type === "sale.completed")!;
    expect(sale.payload.attribution).toEqual({ utmSource: "facebook", utmMedium: "paid", utmCampaign: "holiday reels", referrerHost: "m.facebook.com", landingPath: "/collections/gifts", clickId: "fbclid", sourceName: "web" });
  });
});

describe("WooCommerce orders", () => {
  const ctx = { receivedAt: RECEIVED, customerRef: (id: unknown) => wooCommerceCustomerRef("k".repeat(32), "shop.example.test", id) };
  const meta = (pairs: Record<string, string>) => Object.entries(pairs).map(([key, value], i) => ({ id: i + 1, key, value }));

  it("reads WooCommerce's own order attribution from the order's meta", () => {
    const o = wooOrder.one({
      meta_data: meta({
        [WOO_ATTRIBUTION_KEYS.type]: "utm",
        [WOO_ATTRIBUTION_KEYS.source]: "google",
        [WOO_ATTRIBUTION_KEYS.medium]: "cpc",
        [WOO_ATTRIBUTION_KEYS.campaign]: "bridal search",
        [WOO_ATTRIBUTION_KEYS.referrer]: "https://www.google.com/",
        [WOO_ATTRIBUTION_KEYS.landing]: "https://shop.example.test/collections/bridal/?gclid=1",
        _synthetic_meta: "Synthetic gift message",
      }),
    });
    const expected = { utmSource: "google", utmMedium: "cpc", utmCampaign: "bridal search", referrerHost: "google.com", landingPath: "/collections/bridal/", clickId: "gclid", sourceName: "utm" };
    expect(wooOrderAttribution(o)).toEqual(expected);
    const [updated, sale] = wooOrderEvents(o, ctx);
    expect(updated!.payload.attribution).toEqual(expected);
    expect(sale!.payload.attribution).toEqual(expected);
    expect(JSON.stringify([updated, sale])).not.toContain("gift message");
  });

  it("counts \"(none)\" as no tag, and keeps nothing without attribution meta or for a store sale", () => {
    const typein = wooOrder.one({ meta_data: meta({ [WOO_ATTRIBUTION_KEYS.type]: "typein", [WOO_ATTRIBUTION_KEYS.source]: "(direct)", [WOO_ATTRIBUTION_KEYS.medium]: "(none)", [WOO_ATTRIBUTION_KEYS.referrer]: "(none)", [WOO_ATTRIBUTION_KEYS.landing]: "https://shop.example.test/" }) });
    expect(wooOrderAttribution(typein)).toEqual({ utmSource: "(direct)", landingPath: "/", sourceName: "typein" });
    expect(wooOrderAttribution(wooOrder.one())).toBeUndefined();
    expect(wooOrderAttribution(wooOrder.one({ meta_data: undefined }))).toBeUndefined();
    expect(wooOrderAttribution(wooOrder.one({ meta_data: [{ id: 1, key: 5, value: "x" }, { id: 2, key: WOO_ATTRIBUTION_KEYS.medium, value: 7 }] }))).toBeUndefined();
    expect(wooOrderAttribution(wooOrder.one({ meta_data: meta({ [WOO_ATTRIBUTION_KEYS.medium]: "  (none)  " }) }))).toBeUndefined();
    const pos = wooOrder.one({ created_via: "pos-rest-api", meta_data: meta({ [WOO_ATTRIBUTION_KEYS.source]: "google" }) });
    expect(wooOrderEvents(pos, ctx).map((e) => e.payload.attribution)).toEqual(wooOrderEvents(pos, ctx).map(() => undefined));
    expect("attribution" in wooOrderEvents(wooOrder.one(), ctx)[0]!.payload).toBe(false);
  });
});
