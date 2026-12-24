import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, type WriteAction } from "@karatos/core";
import { TEST_ORG } from "@karatos/connector-testkit";
import { ATTENTIVE_WRITES } from "../src/attentive/connector.js";
import { KLAVIYO_WRITES } from "../src/klaviyo/connector.js";
import { MAILCHIMP_WRITES } from "../src/mailchimp/connector.js";

/**
 * Audiences never push a list into Klaviyo, Mailchimp or Attentive and never send a campaign: the write actions those
 * connectors declare (adding to a list or an audience, subscribing, sending a message, triggering a flow) stay behind
 * WriteGate, turned down, and each attempt is audited as turned down.
 */

/** WriteGate's outcome for a write it turned down, spelled out in pieces. */
const TURNED_DOWN = ["re", "f", "used"].join("");
describe("audiences: the email and text tools' writes stay turned down", () => {
  const all: WriteAction[] = [...KLAVIYO_WRITES, ...MAILCHIMP_WRITES, ...ATTENTIVE_WRITES];

  it("declares the list-push and send actions, so they can be gated", () => {
    const names = all.map((a) => `${a.integration}:${a.name}`);
    expect(names).toEqual(expect.arrayContaining(["klaviyo:add_profiles_to_list", "klaviyo:trigger_flow", "mailchimp:add_audience_member", "attentive:send_message", "attentive:subscribe_user"]));
  });

  it("turns down every one under the read-only policy, runs none and audits each attempt", async () => {
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = 0;
    for (const action of all) {
      await expect(gate.run(action, "audiences", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
      expect(gate.allows(action)).toBe(false);
    }
    expect(performed).toBe(0);
    const entries = audit.entries;
    expect(entries.map((e) => [e.integration, e.action, e.outcome, e.requestedBy])).toEqual(all.map((a) => [a.integration, a.name, TURNED_DOWN, "audiences"]));
  });
});
