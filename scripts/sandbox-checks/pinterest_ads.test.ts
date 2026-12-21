import { describe, expect, it, vi } from "vitest";
import pinterestAds from "./pinterest_ads.js";

describe("the Pinterest Ads sandbox check", () => {
  it("builds the Pinterest Ads connector for the test ad account, checking the token's scopes first", async () => {
    expect(pinterestAds.credentials).toEqual(["SANDBOX_PINTEREST_ADS_CLIENT_ID", "SANDBOX_PINTEREST_ADS_CLIENT_SECRET", "SANDBOX_PINTEREST_ADS_REFRESH_TOKEN", "SANDBOX_PINTEREST_ADS_AD_ACCOUNT_ID"]);
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      sent.push(String(url).split("?")[0]!);
      if (sent.length === 1) return new Response(JSON.stringify({ access_token: "AT", expires_in: 3600, scope: "ads:read" }), { status: 200 });
      return new Response(JSON.stringify({ code: 2, message: "stop" }), { status: 400 });
    });
    try {
      const connector = pinterestAds.connector({ SANDBOX_PINTEREST_ADS_CLIENT_ID: "1234567", SANDBOX_PINTEREST_ADS_CLIENT_SECRET: "s".repeat(40), SANDBOX_PINTEREST_ADS_REFRESH_TOKEN: `pinr.${"r".repeat(40)}`, SANDBOX_PINTEREST_ADS_AD_ACCOUNT_ID: "549755885175" });
      expect(connector.source).toBe("pinterest_ads");
      const batches = connector.historicalImport({ organizationId: "demo-store", cursor: null });
      await expect(batches[Symbol.asyncIterator]().next()).rejects.toThrow("Pinterest answered HTTP 400: stop");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent).toEqual(["https://api.pinterest.com/v5/oauth/token", "https://api.pinterest.com/v5/ad_accounts/549755885175"]);
  });
});
