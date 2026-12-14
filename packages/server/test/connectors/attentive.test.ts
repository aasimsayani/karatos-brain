import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildsFromSettings, skipReason } from "../connector-harness.js";

// Assembled at runtime so no secret-shaped string sits in the repository.
const signingKey = ["attn", "test", "0".repeat(24)].join("-");

describe("the Attentive factory", () => {
  it("names the settings it is missing, never their values", () => {
    const reason = skipReason("attentive", { ATTENTIVE_WEBHOOK_SECRET: signingKey });
    expect(reason).toBe("missing CUSTOMER_REF_KEY");
    expect(reason).not.toContain(signingKey);
    expect(skipReason("attentive", {})).toBe("missing ATTENTIVE_WEBHOOK_SECRET, CUSTOMER_REF_KEY");
    expect(skipReason("attentive", { ATTENTIVE_WEBHOOK_SECRET: "  ", CUSTOMER_REF_KEY: "0".repeat(64) })).toBe("missing ATTENTIVE_WEBHOOK_SECRET");
  });

  it("builds the connector from its settings, with nothing to sync and the webhook checked with the secret", async () => {
    const connector = (await buildsFromSettings("attentive", { ATTENTIVE_WEBHOOK_SECRET: ` ${signingKey} `, CUSTOMER_REF_KEY: "0".repeat(64) })) as unknown as {
      verifyWebhook(raw: string, header: string | undefined): { ok: boolean; reason?: string };
      historicalImport(c: { organizationId: string; cursor: null }): AsyncIterable<unknown>;
    };
    expect(connector.verifyWebhook("{}", undefined)).toEqual({ ok: false, reason: "missing" });
    // Checked with ATTENTIVE_WEBHOOK_SECRET, trimmed, and nothing else.
    const body = JSON.stringify({ type: "sms.sent", timestamp: Date.now() });
    expect(connector.verifyWebhook(body, createHmac("sha256", signingKey).update(body).digest("hex"))).toEqual({ ok: true });
    expect(connector.verifyWebhook(body, createHmac("sha256", "0".repeat(64)).update(body).digest("hex"))).toEqual({ ok: false, reason: "mismatch" });
    const batches: unknown[] = [];
    for await (const b of connector.historicalImport({ organizationId: "test-jeweler", cursor: null })) batches.push(b);
    expect(batches).toEqual([]);
  });
});
