import { describe, expect, it, vi } from "vitest";
import lightspeedR from "./lightspeed_r.js";

describe("the Lightspeed R-Series sandbox check", () => {
  it("refreshes at Lightspeed's token URL with the test app's id, secret and refresh token, and nowhere else", async () => {
    expect(lightspeedR.credentials).toEqual(["SANDBOX_LIGHTSPEED_R_ACCOUNT_ID", "SANDBOX_LIGHTSPEED_R_CLIENT_ID", "SANDBOX_LIGHTSPEED_R_CLIENT_SECRET", "SANDBOX_LIGHTSPEED_R_REFRESH_TOKEN"]);
    // Shaped like an app's id and secret, assembled so no scanner mistakes them for real ones.
    const id = ["test", "0".repeat(20)].join("");
    const secret = ["test", "1".repeat(28)].join("");
    const sent: { url: string; method: string; body: string }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push({ url: String(url), method: init?.method ?? "", body: String(init?.body) });
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    });
    try {
      const connector = lightspeedR.connector({ SANDBOX_LIGHTSPEED_R_ACCOUNT_ID: "1001", SANDBOX_LIGHTSPEED_R_CLIENT_ID: id, SANDBOX_LIGHTSPEED_R_CLIENT_SECRET: secret, SANDBOX_LIGHTSPEED_R_REFRESH_TOKEN: "test-refresh" });
      const batches = connector.historicalImport({ organizationId: "demo-store", cursor: null });
      await expect(batches[Symbol.asyncIterator]().next()).rejects.toThrow("invalid_grant");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent.map((s) => [s.method, s.url])).toEqual([["POST", "https://cloud.lightspeedapp.com/auth/oauth/token"]]);
    expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({ grant_type: "refresh_token", refresh_token: "test-refresh", client_id: id, client_secret: secret });
  });
});
