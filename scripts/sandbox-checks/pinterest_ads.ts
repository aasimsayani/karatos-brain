import type { SandboxCheck } from "@karatos/core";
import { memoryTokenStore, pinterestAdsConnector } from "@karatos/connectors";

// A test Pinterest ad account, read through a developer app with ads:read only. As with the Pinterest check,
// Pinterest's sandbox doesn't serve analytics, so the check runs against the real API with a test account that has no
// delivery, and the analytics are empty or small.
export default {
  integration: "pinterest_ads",
  name: "Pinterest Ads",
  credentials: ["SANDBOX_PINTEREST_ADS_CLIENT_ID", "SANDBOX_PINTEREST_ADS_CLIENT_SECRET", "SANDBOX_PINTEREST_ADS_REFRESH_TOKEN", "SANDBOX_PINTEREST_ADS_AD_ACCOUNT_ID"],
  connector: (c) =>
    pinterestAdsConnector({
      clientId: c.SANDBOX_PINTEREST_ADS_CLIENT_ID!,
      clientSecret: c.SANDBOX_PINTEREST_ADS_CLIENT_SECRET!,
      adAccountId: c.SANDBOX_PINTEREST_ADS_AD_ACCOUNT_ID!,
      tokens: memoryTokenStore(c.SANDBOX_PINTEREST_ADS_REFRESH_TOKEN!),
    }),
} satisfies SandboxCheck;
