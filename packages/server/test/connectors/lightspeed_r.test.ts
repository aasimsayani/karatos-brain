import { describe, expect, it, vi } from "vitest";
import { InMemoryStore } from "@karatos/core";
import { sealedTokenStore } from "../../src/index.js";
import { ORG, buildsFromSettings, fakeKey, skipReason } from "../connector-harness.js";

const SETTINGS = {
  LIGHTSPEED_R_ACCOUNT_ID: "1001",
  LIGHTSPEED_R_CLIENT_ID: "client-id-value",
  LIGHTSPEED_R_CLIENT_SECRET: "client-secret-value",
  LIGHTSPEED_R_REFRESH_TOKEN: "refresh-value",
  CUSTOMER_REF_KEY: "k".repeat(64),
};

describe("the Lightspeed R-Series factory", () => {
  it("names the settings it is missing, never their values", () => {
    const secret = fakeKey("rk", "live");
    const reason = skipReason("lightspeed_r", { LIGHTSPEED_R_CLIENT_SECRET: secret, LIGHTSPEED_R_REFRESH_TOKEN: secret });
    expect(reason).toBe("missing LIGHTSPEED_R_ACCOUNT_ID, LIGHTSPEED_R_CLIENT_ID, CUSTOMER_REF_KEY");
    expect(reason).not.toContain(secret);
  });

  it("builds the connector from the store's account, the app's keys, a refresh token and the customer key", async () => {
    await buildsFromSettings("lightspeed_r", SETTINGS);
  });

  it("keeps each new refresh token sealed in the instance's database, keyed by the client secret", async () => {
    const memory = new InMemoryStore();
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push(new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? String(url));
      if (String(url) === "https://cloud.lightspeedapp.com/auth/oauth/token") {
        return new Response(JSON.stringify({ access_token: "test-access-token-1", expires_in: 3600, refresh_token: "refresh-value-2", scope: "employee:inventory_read" }), { status: 200 });
      }
      return new Response("{}", { status: 500 });
    });
    try {
      const connector = await buildsFromSettings("lightspeed_r", SETTINGS, { memory, organizationId: ORG });
      await expect(connector.historicalImport({ organizationId: ORG, cursor: null })[Symbol.asyncIterator]().next()).rejects.toThrow("HTTP 500");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent[0]).toBe("refresh-value");
    const stored = sealedTokenStore({ memory, organizationId: ORG, source: "lightspeed_r", seed: "refresh-value", keyMaterial: "client-secret-value" });
    expect(await stored.load()).toBe("refresh-value-2");
    expect(JSON.stringify(memory)).not.toContain("refresh-value-2");
  });
});
