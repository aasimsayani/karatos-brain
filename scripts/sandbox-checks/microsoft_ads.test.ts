import { describe, expect, it, vi } from "vitest";
import microsoftAds from "./microsoft_ads.js";

describe("the Microsoft Advertising sandbox check", () => {
  it("builds the connector for the sandbox account, with the universal sandbox developer token", async () => {
    expect(microsoftAds.credentials).toEqual(["SANDBOX_MICROSOFT_ADS_CLIENT_ID", "SANDBOX_MICROSOFT_ADS_CLIENT_SECRET", "SANDBOX_MICROSOFT_ADS_REFRESH_TOKEN", "SANDBOX_MICROSOFT_ADS_CUSTOMER_ID", "SANDBOX_MICROSOFT_ADS_ACCOUNT_ID"]);
    const sent: { url: string; developer: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      sent.push({ url: String(url), developer: new Headers(init?.headers).get("developertoken") });
      if (sent.length === 1) return new Response(JSON.stringify({ access_token: "AT", expires_in: 3600, scope: "https://ads.microsoft.com/msads.manage" }), { status: 200 });
      return new Response(JSON.stringify({ OperationErrors: [{ Code: 1001, Message: "stop" }] }), { status: 400 });
    });
    try {
      const connector = microsoftAds.connector({
        SANDBOX_MICROSOFT_ADS_CLIENT_ID: "00000000-0000-4000-8000-000000000000",
        SANDBOX_MICROSOFT_ADS_CLIENT_SECRET: "s".repeat(40),
        SANDBOX_MICROSOFT_ADS_REFRESH_TOKEN: "r".repeat(40),
        SANDBOX_MICROSOFT_ADS_CUSTOMER_ID: "123456789",
        SANDBOX_MICROSOFT_ADS_ACCOUNT_ID: "987654321",
      });
      expect(connector.source).toBe("microsoft_ads");
      const batches = connector.historicalImport({ organizationId: "demo-store", cursor: null });
      await expect(batches[Symbol.asyncIterator]().next()).rejects.toThrow("Microsoft Advertising answered HTTP 400 (code 1001) for the report submit");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent).toEqual([
      { url: "https://login.microsoftonline.com/common/oauth2/v2.0/token", developer: null },
      { url: "https://reporting.api.sandbox.bingads.microsoft.com/Reporting/v13/GenerateReport/Submit", developer: "BBD37VB98" },
    ]);
  });
});
