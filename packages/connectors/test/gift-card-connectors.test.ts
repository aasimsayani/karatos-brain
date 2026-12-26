import { describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, runSync } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import { TEST_ORG, checkConnectorSync, lightspeedSale, squareOrder } from "@karatos/connector-testkit";
import {
  SHOPIFY_QUERIES,
  inventoryPosConnector,
  lightspeedSaleEvents,
  memoryFileSource,
  orderEvents,
  orderPayments,
  posGiftCardRef,
  restOrder,
  shopifyConnector,
  squareOrderEvents,
  type ShopifyOrder,
} from "../src/index.js";
import { GENERIC_POS_PROFILE } from "../src/inventory_pos/profile.js";

/**
 * Gift cards as the store and point-of-sale connectors carry them, as non-personal signals for the gift card desk:
 * whether a line sells a gift card, and how much of a sale a gift card paid, never a card's code or number (a POS
 * export's number only as a keyed reference). Shopify: LineItem.isGiftCard and the order's transactions (gateway
 * gift_card); the REST order's line_items[].gift_card in a webhook. Square: OrderLineItem item_type GIFT_CARD, and a
 * SQUARE_GIFT_CARD tender. Lightspeed X-Series: a sale line's gift_card_number. A POS export: its gift card columns.
 */

const RECEIVED = "2026-12-26T12:00:00.000Z";
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });
const gid = (kind: string, n: number) => `gid://shopify/${kind}/${n}`;

function shopifyOrder(n: number, over: Partial<ShopifyOrder> = {}): ShopifyOrder {
  const at = `2026-12-${String(10 + n).padStart(2, "0")}T15:00:00Z`;
  return {
    id: gid("Order", 5000 + n),
    name: `#${5000 + n}`,
    createdAt: at,
    updatedAt: at,
    processedAt: at,
    cancelledAt: null,
    sourceName: "web",
    displayFinancialStatus: "PAID",
    displayFulfillmentStatus: "FULFILLED",
    paymentGatewayNames: ["shopify_payments"],
    currencyCode: "USD",
    totalPriceSet: money("100.00"),
    customer: { id: gid("Customer", 700 + n) },
    lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: gid("LineItem", n), sku: "GIFT-100", quantity: 1, isGiftCard: true, variant: null, originalUnitPriceSet: money("100.00"), totalDiscountSet: money("0.00") }] },
    refunds: [],
    fulfillments: [],
    transactions: [{ gateway: "shopify_payments", kind: "SALE", status: "SUCCESS", amountSet: money("100.00") }],
    customerJourneySummary: null,
    ...over,
  };
}

/** A $300 ring paid $100 by gift card and $200 by card, with a failed gift card attempt that must not count. */
const redeemed = shopifyOrder(2, {
  paymentGatewayNames: ["gift_card", "shopify_payments"],
  totalPriceSet: money("300.00"),
  lineItems: { pageInfo: { hasNextPage: false }, nodes: [{ id: gid("LineItem", 20), sku: "RING-1", quantity: 1, isGiftCard: false, variant: null, originalUnitPriceSet: money("300.00"), totalDiscountSet: money("0.00") }] },
  transactions: [
    { gateway: "gift_card", kind: "SALE", status: "FAILURE", amountSet: money("50.00") },
    { gateway: "gift_card", kind: "SALE", status: "SUCCESS", amountSet: money("100.00") },
    { gateway: "shopify_payments", kind: "AUTHORIZATION", status: "SUCCESS", amountSet: money("200.00") },
    { gateway: "shopify_payments", kind: "CAPTURE", status: "SUCCESS", amountSet: money("200.00") },
  ],
});

const saleOf = (events: { type: string; payload: Record<string, unknown> }[]) => events.find((e) => e.type === "sale.completed")!.payload;


/** A pipeline with the retail departments' extractors, so the sync's signals can be read back. */
function retailPipeline(): { memory: InMemoryStore; pipeline: BrainPipeline } {
  const memory = new InMemoryStore();
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: { current: () => ({ documentIds: [], stale: false }) } });
  return { memory, pipeline };
}
describe("Shopify: gift card lines and gift card payments", () => {
  it("asks for isGiftCard on each line and the order's transactions, under read_orders, and never the GiftCard object", () => {
    expect(SHOPIFY_QUERIES.orders.query).toContain("nodes { id sku quantity isGiftCard variant { id }");
    expect(SHOPIFY_QUERIES.orders.query).toContain("transactions(first: 20) { gateway kind status amountSet { shopMoney { amount currencyCode } } }");
    expect(SHOPIFY_QUERIES.orders.query).not.toMatch(/giftCard\s*\{|giftCards|receiptJson|paymentDetails/);
  });

  it("marks a gift card line and keeps no code", () => {
    const sale = saleOf(orderEvents(shopifyOrder(1), RECEIVED));
    expect(sale.lines).toEqual([{ sku: "GIFT-100", quantity: 1, unitPriceCents: 10_000, discountCents: 0, giftCard: true }]);
    expect(sale.payments).toEqual([{ method: "card", amountCents: 10_000 }]);
    const plain = saleOf(orderEvents(redeemed, RECEIVED));
    expect((plain.lines as Record<string, unknown>[])[0]).not.toHaveProperty("giftCard");
  });

  it("splits a sale paid partly with a gift card by its successful sales and captures", () => {
    expect(saleOf(orderEvents(redeemed, RECEIVED)).payments).toEqual([
      { method: "gift_card", amountCents: 10_000 },
      { method: "card", amountCents: 20_000 },
    ]);
  });

  it("keeps the first gateway for the whole total without transactions, or with no gift card among them", () => {
    expect(orderPayments({ paymentGatewayNames: ["gift_card"] }, 5_000)).toEqual([{ method: "gift_card", amountCents: 5_000 }]);
    expect(orderPayments({ paymentGatewayNames: ["cash"], transactions: [] }, 5_000)).toEqual([{ method: "cash", amountCents: 5_000 }]);
    expect(orderPayments({ paymentGatewayNames: ["cash"], transactions: [{ gateway: "cash", kind: "SALE", status: "SUCCESS", amountSet: money("50.00") }] }, 5_000)).toEqual([{ method: "cash", amountCents: 5_000 }]);
  });

  it("caps the gift card's part at the total, and names the rest by the first other gateway when no other transaction says", () => {
    expect(orderPayments({ paymentGatewayNames: ["gift_card"], transactions: [{ gateway: "gift_card", kind: "SALE", status: "SUCCESS", amountSet: money("80.00") }] }, 5_000)).toEqual([{ method: "gift_card", amountCents: 5_000 }]);
    expect(orderPayments({ paymentGatewayNames: ["gift_card", "cash"], transactions: [{ gateway: "gift_card", kind: "CAPTURE", status: "SUCCESS", amountSet: money("20.00") }] }, 5_000)).toEqual([
      { method: "gift_card", amountCents: 2_000 },
      { method: "cash", amountCents: 3_000 },
    ]);
    // A refund or a pending sale isn't money taken.
    expect(orderPayments({ paymentGatewayNames: ["shopify_payments"], transactions: [{ gateway: "gift_card", kind: "REFUND", status: "SUCCESS", amountSet: money("20.00") }, { gateway: "gift_card", kind: "SALE", status: "PENDING", amountSet: money("20.00") }] }, 5_000)).toEqual([{ method: "card", amountCents: 5_000 }]);
  });

  it("reads a webhook order's line_items[].gift_card", () => {
    const order = restOrder({
      id: 77,
      name: "#77",
      created_at: "2026-12-20T15:00:00Z",
      updated_at: "2026-12-20T15:00:00Z",
      processed_at: "2026-12-20T15:00:00Z",
      financial_status: "paid",
      payment_gateway_names: ["shopify_payments"],
      currency: "USD",
      total_price: "50.00",
      line_items: [{ id: 1, sku: "GIFT-50", quantity: 1, price: "50.00", gift_card: true }, { id: 2, sku: "RING-2", quantity: 1, price: "0.00", gift_card: false }],
    });
    expect(order.lineItems.nodes.map((l) => l.isGiftCard ?? null)).toEqual([true, null]);
  });

  it("syncs gift card orders: a full import, a replay with only duplicates, a resume after a crash and a dead letter", async () => {
    const orders = [shopifyOrder(1), redeemed, shopifyOrder(3, { processedAt: null, createdAt: undefined as unknown as string, updatedAt: "2026-12-14T15:00:00Z" })];
    const pages: Record<string, unknown> = {
      "Orders:": { data: { orders: { pageInfo: { hasNextPage: true, endCursor: "p2" }, nodes: orders.slice(0, 2) } } },
      "Orders:p2": { data: { orders: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: orders.slice(2) } } },
      "Products:": { data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
      "Customers:": { data: { customers: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
      "Checkouts:": { data: { checkouts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
    };
    let failNext = 1;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { after: string | null } };
      // The first request fails once: a retry must carry on.
      if (failNext-- > 0) return new Response("{}", { status: 503 });
      return new Response(JSON.stringify(pages[`${query.match(/^query (\w+)/)![1]}:${variables.after ?? ""}`]), { status: 200, headers: { "content-type": "application/json" } });
    };
    const make = () => shopifyConnector({ shopDomain: "example-store.myshopify.com", accessToken: "shpat_test_not_a_real_token", fetch, now: () => new Date(RECEIVED), sleep: async () => {} });
    const { normalizers, payloadSchemas } = combineDepartments(RETAIL_DEPARTMENTS);
    // Orders 1 and 2: order.updated and sale.completed each; order 3 has no time to its sale, only its update reads.
    const result = await checkConnectorSync({ makeConnector: make, normalizers, payloadSchemas, expected: { ingested: 5, deadLettered: 1 } });
    expect(result.replay.duplicates).toBe(5);
    const { memory, pipeline } = retailPipeline();
    await runSync({ connector: make(), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    const signals = await memory.recentSignals(TEST_ORG, 100, ["sale.credit_redeemed"]);
    expect(signals.map((s) => s.value)).toEqual([{ saleId: "shopify:order:5002", customerId: "shopify:customer:702", amountCents: 10_000 }]);
  });
});

describe("Square: gift card line items and gift card tenders", () => {
  const ctx = { receivedAt: RECEIVED, customerRef: (v: unknown) => (typeof v === "string" ? `square:customer:${v}` : undefined), sku: (v: string) => `square-variation-${v}` };

  it("marks a GIFT_CARD line item (OrderLineItemItemType) and keeps a SQUARE_GIFT_CARD tender as a gift card payment", () => {
    const order = squareOrder.one({
      line_items: [
        { uid: "gc-1", name: "Gift card", quantity: "1", item_type: "GIFT_CARD", base_price_money: { amount: 5_000, currency: "USD" }, total_discount_money: { amount: 0, currency: "USD" }, total_money: { amount: 5_000, currency: "USD" } },
        { uid: "ring-1", name: "Ring", quantity: "1", item_type: "ITEM", catalog_object_id: "VAR1", base_price_money: { amount: 20_000, currency: "USD" }, total_money: { amount: 20_000, currency: "USD" } },
      ],
      tenders: [
        { id: "T1", type: "SQUARE_GIFT_CARD", amount_money: { amount: 15_000, currency: "USD" } },
        { id: "T2", type: "CARD", amount_money: { amount: 10_000, currency: "USD" } },
      ],
      total_money: { amount: 25_000, currency: "USD" },
    });
    const sale = squareOrderEvents(order, ctx).find((e) => e.type === "sale.completed")!.payload;
    expect((sale.lines as Record<string, unknown>[]).map((l) => l.giftCard ?? false)).toEqual([true, false]);
    expect(sale.payments).toEqual([
      { method: "gift_card", amountCents: 15_000 },
      { method: "card", amountCents: 10_000 },
    ]);
    expect(JSON.stringify(sale)).not.toContain("gftc:");
  });
});

describe("Lightspeed X-Series: gift card sale lines", () => {
  const ctx = { receivedAt: RECEIVED, customerRef: (v: unknown) => (typeof v === "string" ? `lightspeed:customer:${v}` : undefined), sku: (id: string) => `lightspeed-product-${id}` };

  it("marks a line with a gift card number, and never keeps the number", () => {
    const base = lightspeedSale.one();
    const line = (base.line_items as Record<string, unknown>[])[0]!;
    const sale = { ...base, line_items: [{ ...line, gift_card_number: "GCTEST0042" }, { ...line, id: `${String(line.id).slice(0, -1)}f`, gift_card_number: null }] };
    const events = lightspeedSaleEvents(sale, ctx);
    const payload = events.find((e) => e.type === "sale.completed")!.payload;
    expect((payload.lines as Record<string, unknown>[]).map((l) => l.giftCard ?? false)).toEqual([true, false]);
    expect(JSON.stringify(events)).not.toContain("GCTEST0042");
  });
});

describe("point-of-sale exports: gift card columns", () => {
  const KEY = ["customer", "ref", "key", "0".repeat(40)].join("-");
  const file = [
    "Sale ID,Date,SKU,Qty,Price,Customer ID,Payment Method,Gift Card Sold,Gift Card Recipient,Gift Card Used,Gift Card Amount",
    "S-1,12/10/2026,GIFT-200,1,200.00,C-1,Card,GCT-0001,C-9,,",
    "S-2,01/05/2027,RING-9,1,350.00,C-9,Card,,,GCT-0001,200.00",
  ].join("\n");
  const run = async (customerKey?: string, csv = file) => {
    const { memory, pipeline } = retailPipeline();
    const connector = inventoryPosConnector({ source: memoryFileSource({ "sales.csv": csv }, "2027-01-06T00:00:00Z"), now: () => new Date("2027-01-06T00:00:00Z"), ...(customerKey ? { customerKey } : {}) });
    const report = await runSync({ connector, mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    const events = await memory.eventsBetween!(TEST_ORG, ["sale.completed"], "2026-01-01T00:00:00Z", "2028-01-01T00:00:00Z", 10);
    const signals = await memory.recentSignals(TEST_ORG, 100, ["sale.credit_redeemed"]);
    return { report, events, signals };
  };

  it("keys the card number under CUSTOMER_REF_KEY, names the recipient and splits the gift card's part of the payment", async () => {
    const { report, events, signals } = await run(KEY);
    expect(report.ingested).toBe(2);
    const ref = posGiftCardRef({ profile: GENERIC_POS_PROFILE, customerKey: KEY }, "GCT-0001")!;
    expect(ref).toMatch(/^pos:generic:gift_card:[0-9a-f]{32}$/);
    const [sold, spent] = events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt)).map((e) => e.payload);
    expect(sold!.lines).toEqual([{ sku: "GIFT-200", quantity: 1, unitPriceCents: 20_000, discountCents: 0, giftCard: true, giftCardRef: ref, recipientId: "pos:generic:customer:C-9" }]);
    expect(spent!.payments).toEqual([
      { method: "gift_card", amountCents: 20_000, giftCardRef: ref },
      { method: "card", amountCents: 15_000 },
    ]);
    expect(signals.map((s) => s.value)).toEqual([{ saleId: "pos:generic:sale:S-2", customerId: "pos:generic:customer:C-9", amountCents: 20_000, giftCardRef: ref }]);
    expect(JSON.stringify(events)).not.toContain("GCT-0001");
  });

  it("caps the gift card's part of a payment at the sale's total, with nothing left under the sale's method", async () => {
    const over = [file.split("\n")[0], "S-3,01/05/2027,CHAIN-1,1,50.00,C-9,Card,,,GCT-0001,80.00"].join("\n");
    const { events, signals } = await run(KEY, over);
    const ref = posGiftCardRef({ profile: GENERIC_POS_PROFILE, customerKey: KEY }, "GCT-0001")!;
    expect(events.map((e) => e.payload.payments)).toEqual([[{ method: "gift_card", amountCents: 5_000, giftCardRef: ref }]]);
    expect(signals.map((s) => (s.value as { amountCents: number }).amountCents)).toEqual([5_000]);
  });

  it("reads the same number the same way however it is spaced or cased, and reads none without a key", async () => {
    const ctx = { profile: GENERIC_POS_PROFILE, customerKey: KEY };
    expect(posGiftCardRef(ctx, " gct 0001 ")).toBe(posGiftCardRef(ctx, "GCT-0001"));
    expect(posGiftCardRef(ctx, "GCT-0002")).not.toBe(posGiftCardRef(ctx, "GCT-0001"));
    expect(posGiftCardRef(ctx, "--")).toBeUndefined();
    expect(posGiftCardRef({ profile: GENERIC_POS_PROFILE }, "GCT-0001")).toBeUndefined();
    const { events } = await run();
    const sold = events.find((e) => e.payload.saleId === "pos:generic:sale:S-1")!.payload;
    expect(sold.lines).toEqual([{ sku: "GIFT-200", quantity: 1, unitPriceCents: 20_000, discountCents: 0, giftCard: true, recipientId: "pos:generic:customer:C-9" }]);
    expect(JSON.stringify(events)).not.toContain("GCT-0001");
  });
});
