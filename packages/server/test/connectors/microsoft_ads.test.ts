import { describe, expect, it } from "vitest";
import { buildsFromSettings, fakeKey, skipReason } from "../connector-harness.js";

const SETTINGS = {
  MICROSOFT_ADS_CLIENT_ID: "00000000-0000-4000-8000-000000000000",
  MICROSOFT_ADS_CLIENT_SECRET: "s".repeat(40),
  MICROSOFT_ADS_REFRESH_TOKEN: "r".repeat(60),
  MICROSOFT_ADS_DEVELOPER_TOKEN: "d".repeat(16),
  MICROSOFT_ADS_CUSTOMER_ID: "123456789",
  MICROSOFT_ADS_ACCOUNT_ID: "987654321",
};

describe("the Microsoft Advertising factory", () => {
  it("names the settings it is missing, never their values", () => {
    const secret = fakeKey("rk", "live");
    const { MICROSOFT_ADS_REFRESH_TOKEN: _r, ...noToken } = SETTINGS;
    expect(skipReason("microsoft_ads", { ...noToken, MICROSOFT_ADS_CLIENT_SECRET: secret })).toBe("missing MICROSOFT_ADS_REFRESH_TOKEN");
    expect(skipReason("microsoft_ads", { MICROSOFT_ADS_REFRESH_TOKEN: secret })).toBe("missing MICROSOFT_ADS_CLIENT_ID, MICROSOFT_ADS_CLIENT_SECRET, MICROSOFT_ADS_DEVELOPER_TOKEN, MICROSOFT_ADS_CUSTOMER_ID, MICROSOFT_ADS_ACCOUNT_ID");
    expect(skipReason("microsoft_ads", { ...noToken, MICROSOFT_ADS_CLIENT_SECRET: secret })).not.toContain(secret);
  });

  it("builds the connector from its settings, in production or the sandbox, with a report time zone", async () => {
    await buildsFromSettings("microsoft_ads", SETTINGS);
    await buildsFromSettings("microsoft_ads", { ...SETTINGS, MICROSOFT_ADS_ENVIRONMENT: "Sandbox", MICROSOFT_ADS_REPORT_TIME_ZONE: "EasternTimeUSCanada" });
  });

  it("won't build for an account number in place of its ID, an environment or a time zone it doesn't know", async () => {
    await expect(buildsFromSettings("microsoft_ads", { ...SETTINGS, MICROSOFT_ADS_ACCOUNT_ID: "F123ABCD" })).rejects.toThrow("MICROSOFT_ADS_ACCOUNT_ID must be the ad account's numeric ID (aid), not its account number");
    await expect(buildsFromSettings("microsoft_ads", { ...SETTINGS, MICROSOFT_ADS_ENVIRONMENT: "staging" })).rejects.toThrow("MICROSOFT_ADS_ENVIRONMENT must be production or sandbox");
    await expect(buildsFromSettings("microsoft_ads", { ...SETTINGS, MICROSOFT_ADS_REPORT_TIME_ZONE: "America/New_York" })).rejects.toThrow("MICROSOFT_ADS_REPORT_TIME_ZONE must be one of Microsoft's report time zones");
  });
});
