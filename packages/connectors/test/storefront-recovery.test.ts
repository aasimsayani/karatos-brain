import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, sha256Json, WriteGate, WritesDisabledError, type StoredEvent, type WriteAction } from "@karatos/core";
import { buildSalesPace, unpaidState } from "@karatos/retail";
import {
  CLOVER_TEST_MERCHANT,
  amazonOrder,
  bigCommerceOrder,
  bigCommerceOrderLine,
  cloverOrder,
  ebayOrder,
  etsyReceipt,
  squareOrder,
  squarespaceOrder,
  whatnotOrder,
  whatnotOrderItem,
  wixAbandonedCheckout,
  wixOrder,
  wooOrder,
} from "@karatos/connector-testkit";
import {
  AMAZON_WRITES,
  BIGCOMMERCE_WRITES,
  CLOVER_WRITES,
  EBAY_WRITES,
  ETSY_WRITES,
  SHOPIFY_WRITES,
  SQUARE_WRITES,
  SQUARESPACE_WRITES,
  WHATNOT_WRITES,
  WIX_ROUTES,
  WIX_WRITES,
  WOOCOMMERCE_WRITES,
  amazonOrderEvents,
  bigCommerceCustomerRef,
  bigCommerceOrderEvents,
  cloverNormalizer,
  ebayOrderEvents,
  etsyReceiptEvents,
  squareOrderEvents,
  squarespaceOrderEvent,
  whatnotOrderEvents,
  wixAbandonedCheckoutEvents,
  wixCustomerRef,
  wixOrderEvents,
  wooCommerceCustomerRef,
  wooOrderEvents,
} from "../src/index.js";

/**
 * Recoverable sales across storefronts: each connector's own order.updated, from its doc mock's fixture with the
 * payment state its vendor documents, read by sales pace's per-system rules. A paid order reads as paid in every one.
 */

const RECEIVED = "2026-01-20T00:00:00.000Z";
const KEY = ["customer", "ref", "key", "0".repeat(40)].join("-");
const INSTANCE = "cafe0001-cafe-4abc-8def-abcdef000001";
const clover = cloverNormalizer({ merchantId: CLOVER_TEST_MERCHANT, customerKey: KEY });
const wixCtx = { receivedAt: RECEIVED, customerRef: (id: unknown) => wixCustomerRef(KEY, INSTANCE, id) };
const bcCtx = { receivedAt: RECEIVED, customerRef: (id: unknown) => bigCommerceCustomerRef(KEY, "teststore1", id) };
const wooCtx = { receivedAt: RECEIVED, customerRef: (id: unknown) => wooCommerceCustomerRef(KEY, "shop.example.test", id) };
const squareCtx = { receivedAt: RECEIVED, sku: (v: string) => `SKU-${v}`, customerRef: () => undefined };

type Raw = Record<string, unknown>;
/** Each system's order.updated payload for a record. */
const ORDER_UPDATED: Record<string, (r: Raw) => Raw> = {
  wix: (r) => wixOrderEvents(r, wixCtx)[0]!.payload,
  bigcommerce: (r) => bigCommerceOrderEvents(r, [bigCommerceOrderLine.one()], [], bcCtx)[0]!.payload,
  woocommerce: (r) => wooOrderEvents(r, wooCtx)[0]!.payload,
  square: (r) => squareOrderEvents(r, squareCtx)[0]!.payload,
  clover: (r) => clover.orderEvents(r, RECEIVED, () => undefined)[0]!.payload,
  squarespace: (r) => squarespaceOrderEvent(r, { receivedAt: RECEIVED, customerKey: KEY }).payload,
  ebay: (r) => ebayOrderEvents(r, { receivedAt: RECEIVED })[0]!.payload,
  amazon: (r) => amazonOrderEvents(r, { receivedAt: RECEIVED })[0]!.payload,
  etsy: (r) => etsyReceiptEvents(r, { receivedAt: RECEIVED, shopId: "12345678" })[0]!.payload,
  whatnot: (r) => whatnotOrderEvents(r, [whatnotOrderItem.one()], RECEIVED)[0]!.event.payload,
};

/** The default fixture (paid) and, per documented unpaid state, the change to the raw record and the state shown. */
const CASES: Record<string, { paid: () => Raw; unpaid: [Raw, string][]; notUnpaid: Raw[] }> = {
  wix: {
    paid: () => wixOrder.one(),
    unpaid: [
      [{ paymentStatus: "NOT_PAID" }, "NOT_PAID"],
      [{ status: "PENDING", paymentStatus: "PENDING" }, "PENDING"],
      [{ paymentStatus: "PARTIALLY_PAID" }, "PARTIALLY_PAID"],
      [{ paymentStatus: "PENDING_MERCHANT" }, "PENDING_MERCHANT"],
      [{ paymentStatus: "DECLINED" }, "DECLINED"],
    ],
    notUnpaid: [{ status: "CANCELED", paymentStatus: "NOT_PAID" }, { status: "REJECTED", paymentStatus: "DECLINED" }, { paymentStatus: "FULLY_REFUNDED" }],
  },
  bigcommerce: {
    paid: () => bigCommerceOrder.one(),
    unpaid: [
      [{ status_id: 0, status: "Incomplete" }, "Incomplete"],
      [{ status_id: 1, status: "Pending" }, "Pending"],
      [{ status_id: 7, status: "Awaiting Payment" }, "Awaiting Payment"],
      [{ status_id: 12, status: "Manual Verification Required" }, "Manual Verification Required"],
    ],
    notUnpaid: [{ status_id: 5, status: "Cancelled" }, { status_id: 6, status: "Declined" }, { status_id: 11, status: "Awaiting Fulfillment" }],
  },
  woocommerce: {
    paid: () => wooOrder.one(),
    unpaid: [
      [{ status: "pending", date_paid_gmt: null }, "pending"],
      [{ status: "on-hold", date_paid_gmt: null }, "on-hold"],
      [{ status: "failed", date_paid_gmt: null }, "failed"],
    ],
    notUnpaid: [{ status: "processing" }, { status: "cancelled" }, { status: "refunded" }],
  },
  square: {
    paid: () => squareOrder.one(),
    unpaid: [[{ state: "OPEN", tenders: [], net_amount_due_money: { amount: 120_000, currency: "USD" } }, "awaiting payment"]],
    // Paid online and waiting to be picked up: open, nothing due.
    notUnpaid: [{ state: "OPEN" }, { state: "CANCELED", net_amount_due_money: { amount: 120_000, currency: "USD" } }],
  },
  clover: {
    paid: () => cloverOrder.one(),
    unpaid: [
      [{ paymentState: "OPEN", payments: [] }, "OPEN"],
      [{ paymentState: "PARTIALLY_PAID" }, "PARTIALLY_PAID"],
    ],
    notUnpaid: [{ paymentState: "OPEN", state: null }, { paymentState: "REFUNDED" }],
  },
  squarespace: {
    paid: () => squarespaceOrder.one(),
    unpaid: [
      [{ paymentState: "PENDING" }, "pending"],
      [{ paymentState: "AUTHORIZED" }, "authorized"],
      [{ paymentState: "PARTIALLY_PAID" }, "partially_paid"],
      [{ paymentState: "FAILED" }, "failed"],
    ],
    notUnpaid: [{ paymentState: "PENDING", testmode: true }, { paymentState: "PENDING", fulfillmentStatus: "CANCELED" }, { paymentState: "REFUNDED" }],
  },
  ebay: {
    paid: () => ebayOrder.one(),
    unpaid: [
      [{ orderPaymentStatus: "PENDING", orderFulfillmentStatus: "NOT_STARTED" }, "PENDING"],
      [{ orderPaymentStatus: "FAILED" }, "FAILED"],
    ],
    notUnpaid: [{ orderPaymentStatus: "PENDING", cancelStatus: { cancelState: "CANCELED" } }, { orderPaymentStatus: "FULLY_REFUNDED" }],
  },
  amazon: {
    paid: () => amazonOrder.one(),
    unpaid: [[{ fulfillment: { fulfillmentStatus: "PENDING", fulfilledBy: "MERCHANT" } }, "PENDING"]],
    notUnpaid: [{ fulfillment: { fulfillmentStatus: "PENDING_AVAILABILITY" } }, { fulfillment: { fulfillmentStatus: "CANCELLED" } }],
  },
  etsy: {
    paid: () => etsyReceipt.one(),
    unpaid: [[{ is_paid: false, status: "payment processing" }, "not paid"]],
    notUnpaid: [{ is_paid: false, status: "canceled" }, { status: "completed" }],
  },
  whatnot: {
    paid: () => whatnotOrder.one(),
    unpaid: [
      [{ status: "pending" }, "PENDING"],
      [{ status: "failed" }, "FAILED"],
    ],
    notUnpaid: [{ status: "cancelled" }, { status: "pending_fulfillment" }],
  },
};

function stored(id: string, source: string, type: string, occurredAt: string, payload: Raw): StoredEvent {
  return { id, organizationId: "example-jewelers", source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${id}`, payload, sourceRef: { system: source, recordId: id }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
}

describe("unpaid orders across storefronts", () => {
  for (const [system, c] of Object.entries(CASES)) {
    it(`reads ${system}'s own payment states from its connector's order.updated`, () => {
      const read = ORDER_UPDATED[system]!;
      expect(unpaidState(read(c.paid()), system)).toBeNull();
      for (const [change, state] of c.unpaid) expect(unpaidState(read({ ...c.paid(), ...change }), system), JSON.stringify(change)).toBe(state);
      for (const change of c.notUnpaid) expect(unpaidState(read({ ...c.paid(), ...change }), system), JSON.stringify(change)).toBeNull();
    });
  }

  it("lists each storefront's unpaid order once in sales pace, with the payload its connector writes", () => {
    const asOf = "2026-01-02T12:00:00.000Z";
    const events = Object.entries(CASES).map(([system, c], i) => {
      const payload = { ...ORDER_UPDATED[system]!({ ...c.paid(), ...c.unpaid[0]![0] }), createdAt: "2026-01-02T08:00:00.000Z", totalCents: 10_000 + i };
      return stored(`ev_${system}`, system, "order.updated", "2026-01-02T09:00:00.000Z", payload);
    });
    const none = { events: [], truncated: false };
    const report = buildSalesPace({ organizationId: "example-jewelers", timeZone: "America/New_York", generatedAt: asOf, date: "2026-01-02", asOf, recent: none, lastYear: none, history: none, firstSale: null, orders: { events, truncated: false }, checkouts: none, stock: none, intent: none });
    expect(report.recoverable.unpaidOrders.count).toBe(Object.keys(CASES).length);
    expect(new Set(report.recoverable.unpaidOrders.items.map((i) => i.system))).toEqual(new Set(Object.keys(CASES)));
  });
});

describe("abandoned checkouts across storefronts", () => {
  it("counts a Wix checkout as come back once its buyer pays on Wix, from the connectors' own events", () => {
    const asOf = "2026-01-02T12:00:00.000Z";
    const left = wixAbandonedCheckout.one({ createdDate: "2026-01-02T08:00:00.000Z", updatedDate: "2026-01-02T08:05:00.000Z" });
    const guest = wixAbandonedCheckout.one({ createdDate: "2026-01-02T08:00:00.000Z", updatedDate: "2026-01-02T08:05:00.000Z", buyerInfo: { visitorId: "vivi0009-vivi-4abc-8def-abcdef000009" } });
    const checkouts = [left, guest].map((r) => {
      const e = wixAbandonedCheckoutEvents(r, wixCtx)[0]!;
      return stored(e.id, "wix", e.type, e.occurredAt!, e.payload);
    });
    // The same contact's paid Wix order, placed after the checkout was left.
    const [, sale] = wixOrderEvents(wixOrder.one({ purchasedDate: "2026-01-02T10:00:00.000Z" }), wixCtx);
    const none = { events: [], truncated: false };
    const report = buildSalesPace({
      organizationId: "example-jewelers",
      timeZone: "America/New_York",
      generatedAt: asOf,
      date: "2026-01-02",
      asOf,
      recent: { events: [stored(sale!.id, "wix", sale!.type, sale!.occurredAt!, sale!.payload)], truncated: false },
      lastYear: none,
      history: none,
      firstSale: null,
      orders: none,
      checkouts: { events: checkouts, truncated: false },
      stock: none,
      intent: none,
    });
    const ac = report.recoverable.abandonedCheckouts;
    expect(ac).toMatchObject({ count: 1, recoveredSince: 1, available: true, valueCents: 98_000 });
    expect(ac.items[0]).toMatchObject({ system: "wix", customerId: null, skus: ["SKU-TEST-0002"] });
  });
});

describe("storefront writes stay behind the gate", () => {
  const WRITES: Record<string, WriteAction[]> = {
    shopify: SHOPIFY_WRITES,
    wix: WIX_WRITES,
    bigcommerce: BIGCOMMERCE_WRITES,
    woocommerce: WOOCOMMERCE_WRITES,
    square: SQUARE_WRITES,
    clover: CLOVER_WRITES,
    squarespace: SQUARESPACE_WRITES,
    ebay: EBAY_WRITES,
    amazon: AMAZON_WRITES,
    etsy: ETSY_WRITES,
    whatnot: WHATNOT_WRITES,
  };

  it("keeps every declared write of each storefront that feeds recoverable sales off, and declares none on a checkout's recovery", async () => {
    for (const [source, writes] of Object.entries(WRITES)) {
      const audit = new InMemoryWriteAuditLog();
      const gate = new WriteGate({ organizationId: "example-jewelers", policy: READ_ONLY, audit });
      for (const action of writes) {
        expect(action.integration, `${source} ${action.name}`).toBe(source);
        let performed = false;
        await expect(gate.run(action, "storefront-recovery-test", async () => void (performed = true))).rejects.toBeInstanceOf(WritesDisabledError);
        expect(performed, `${source} ${action.name}`).toBe(false);
        // No connector declares a write on an abandoned checkout or its recovery: following one up is the store's.
        expect(`${action.name} ${action.description}`.toLowerCase(), `${source} ${action.name}`).not.toMatch(/abandon|recover/);
      }
      expect(audit.entries.map((e) => e.action), source).toEqual(writes.map((w) => w.name));
    }
  });

  it("reads Wix's abandoned checkouts only by querying them: no route deletes or changes one", () => {
    const checkoutRoutes = Object.values(WIX_ROUTES).filter((r) => r.path.includes("abandoned-checkout"));
    expect(checkoutRoutes).toEqual([{ method: "POST", path: "/ecom/v1/abandoned-checkout/query", body: ["query"] }]);
  });
});
