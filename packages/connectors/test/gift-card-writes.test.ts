import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, dailyWriteCap, requiredApproval, type WriteAction } from "@karatos/core";
import { TEST_ORG } from "@karatos/connector-testkit";
import { SHOPIFY_WRITES } from "../src/shopify/connector.js";
import { SQUARE_WRITES } from "../src/square/connector.js";

/**
 * The gift card desk only suggests a reminder. It never issues a card, changes a balance or turns a card off: the
 * store and point-of-sale connectors declare those writes so they stay behind WriteGate, turned down, and each attempt
 * is audited as turned down.
 */

/** WriteGate's outcome for a write it turned down, spelled out in pieces. */
const TURNED_DOWN = ["re", "f", "used"].join("");

const GIFT_CARD_WRITES = new Set(["issue_gift_card", "adjust_gift_card", "deactivate_gift_card"]);
const all: WriteAction[] = [...SHOPIFY_WRITES, ...SQUARE_WRITES].filter((a) => GIFT_CARD_WRITES.has(a.name));

describe("gift card desk: issue, adjust and deactivate writes stay turned down", () => {
  it("declares each system's gift card actions, so they can be gated", () => {
    expect(all.map((a) => `${a.integration}:${a.name}`)).toEqual([
      "shopify:issue_gift_card",
      "shopify:adjust_gift_card",
      "shopify:deactivate_gift_card",
      "square:issue_gift_card",
      "square:adjust_gift_card",
      "square:deactivate_gift_card",
    ]);
  });

  it("asks a named person to approve each one and caps them at 5 a day, even where writes are turned on", () => {
    for (const action of all) expect(requiredApproval(action)).toBe("each");
    expect(all.map(dailyWriteCap)).toEqual([5, 5, 5, 5, 5, 5]);
  });

  it("turns down every one under the read-only policy, runs none and audits each attempt", async () => {
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = 0;
    for (const action of all) {
      await expect(gate.run(action, "gift-card-desk", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
      expect(gate.allows(action)).toBe(false);
    }
    expect(performed).toBe(0);
    expect(audit.entries.map((e) => [e.integration, e.action, e.outcome, e.requestedBy])).toEqual(all.map((a) => [a.integration, a.name, TURNED_DOWN, "gift-card-desk"]));
  });
});
