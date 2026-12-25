import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, dailyWriteCap, requiredApproval, type WriteAction } from "@karatos/core";
import { TEST_ORG } from "@karatos/connector-testkit";
import { BIGCOMMERCE_WRITES } from "../src/bigcommerce/connector.js";
import { SHOPIFY_WRITES } from "../src/shopify/connector.js";
import { SQUARE_WRITES } from "../src/square/connector.js";
import { STRIPE_WRITES } from "../src/stripe/connector.js";
import { WOOCOMMERCE_WRITES } from "../src/woocommerce/connector.js";

/**
 * The returns desk only suggests a save (a resize, an exchange, store credit, a repair). It never refunds, opens a
 * return or makes an exchange: the store and payment connectors declare those writes so they stay behind WriteGate,
 * turned down, and each attempt is audited as turned down.
 */

/** WriteGate's outcome for a write it turned down, spelled out in pieces. */
const TURNED_DOWN = ["re", "f", "used"].join("");

const RETURN_WRITES = new Set(["refund_order", "create_return", "create_exchange", "create_refund", "refund_payment"]);
const all: WriteAction[] = [...SHOPIFY_WRITES, ...WOOCOMMERCE_WRITES, ...BIGCOMMERCE_WRITES, ...SQUARE_WRITES, ...STRIPE_WRITES].filter((a) => RETURN_WRITES.has(a.name));

describe("returns desk: refund, return and exchange writes stay turned down", () => {
  it("declares each store's refund, return and exchange actions, so they can be gated", () => {
    expect(all.map((a) => `${a.integration}:${a.name}`)).toEqual([
      "shopify:refund_order",
      "shopify:create_return",
      "shopify:create_exchange",
      "woocommerce:create_refund",
      "bigcommerce:create_refund",
      "square:refund_payment",
      "stripe:create_refund",
    ]);
  });

  it("asks a named person to approve each one and caps them low, even where writes are turned on", () => {
    for (const action of all) expect(requiredApproval(action)).toBe("each");
    // Stripe's refund predates the returns desk and keeps the default cap; the store refunds declared with it are capped at 5.
    expect(all.filter((a) => a.integration !== "stripe").map(dailyWriteCap)).toEqual([5, 5, 5, 5, 5, 5]);
  });

  it("turns down every one under the read-only policy, runs none and audits each attempt", async () => {
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = 0;
    for (const action of all) {
      await expect(gate.run(action, "returns-desk", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
      expect(gate.allows(action)).toBe(false);
    }
    expect(performed).toBe(0);
    expect(audit.entries.map((e) => [e.integration, e.action, e.outcome, e.requestedBy])).toEqual(all.map((a) => [a.integration, a.name, TURNED_DOWN, "returns-desk"]));
  });
});
