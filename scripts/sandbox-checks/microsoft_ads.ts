import type { SandboxCheck } from "@karatos/core";
import { memoryTokenStore, microsoftAdsConnector } from "@karatos/connectors";

// A Microsoft Advertising sandbox customer and account, with its own sandbox user signed in to a test Entra app, read
// with the universal sandbox developer token. The sandbox makes test performance data only for the day an entity was
// added or changed, so the report is empty or small.
export default {
  integration: "microsoft_ads",
  name: "Microsoft Advertising",
  credentials: ["SANDBOX_MICROSOFT_ADS_CLIENT_ID", "SANDBOX_MICROSOFT_ADS_CLIENT_SECRET", "SANDBOX_MICROSOFT_ADS_REFRESH_TOKEN", "SANDBOX_MICROSOFT_ADS_CUSTOMER_ID", "SANDBOX_MICROSOFT_ADS_ACCOUNT_ID"],
  connector: (c) =>
    microsoftAdsConnector({
      clientId: c.SANDBOX_MICROSOFT_ADS_CLIENT_ID!,
      clientSecret: c.SANDBOX_MICROSOFT_ADS_CLIENT_SECRET!,
      tokens: memoryTokenStore(c.SANDBOX_MICROSOFT_ADS_REFRESH_TOKEN!),
      // Microsoft's universal sandbox developer token, published for everyone.
      developerToken: "BBD37VB98",
      customerId: c.SANDBOX_MICROSOFT_ADS_CUSTOMER_ID!,
      accountId: c.SANDBOX_MICROSOFT_ADS_ACCOUNT_ID!,
      environment: "sandbox",
    }),
} satisfies SandboxCheck;
