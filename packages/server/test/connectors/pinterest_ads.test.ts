import { describe, expect, it } from "vitest";
import { buildsFromSettings, fakeKey, skipReason } from "../connector-harness.js";

const SETTINGS = { PINTEREST_CLIENT_ID: "1234567", PINTEREST_CLIENT_SECRET: "s".repeat(40), PINTEREST_ADS_REFRESH_TOKEN: `pinr.${"r".repeat(60)}`, PINTEREST_ADS_AD_ACCOUNT_ID: "549755885175" };

describe("the Pinterest Ads factory", () => {
  it("names the settings it is missing, never their values", () => {
    const secret = fakeKey("rk", "live");
    expect(skipReason("pinterest_ads", { PINTEREST_CLIENT_ID: "1", PINTEREST_CLIENT_SECRET: secret, PINTEREST_ADS_AD_ACCOUNT_ID: "1" })).toBe("missing PINTEREST_ADS_REFRESH_TOKEN");
    expect(skipReason("pinterest_ads", { PINTEREST_ADS_REFRESH_TOKEN: secret })).toBe("missing PINTEREST_CLIENT_ID, PINTEREST_CLIENT_SECRET, PINTEREST_ADS_AD_ACCOUNT_ID");
    // The organic connector's token doesn't stand in for the ads connection's.
    expect(skipReason("pinterest_ads", { PINTEREST_CLIENT_ID: "1", PINTEREST_CLIENT_SECRET: secret, PINTEREST_REFRESH_TOKEN: secret, PINTEREST_ADS_AD_ACCOUNT_ID: "1" })).toBe("missing PINTEREST_ADS_REFRESH_TOKEN");
    expect(skipReason("pinterest_ads", { PINTEREST_CLIENT_ID: "1", PINTEREST_CLIENT_SECRET: secret })).not.toContain(secret);
  });

  it("builds the connector from its settings", async () => {
    await buildsFromSettings("pinterest_ads", SETTINGS);
  });

  it("won't build for an ad account ID that isn't a number, or without the app's id and secret", async () => {
    await expect(buildsFromSettings("pinterest_ads", { ...SETTINGS, PINTEREST_ADS_AD_ACCOUNT_ID: "my-store" })).rejects.toThrow("PINTEREST_ADS_AD_ACCOUNT_ID must be the ad account's numeric ID");
    await expect(buildsFromSettings("pinterest_ads", { ...SETTINGS, PINTEREST_CLIENT_ID: "has space" })).rejects.toThrow("set PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET");
  });
});
