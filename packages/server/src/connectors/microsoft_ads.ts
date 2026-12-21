import { memoryTokenStore, microsoftAdsConnector } from "@karatos/connectors";
import { missing, setting, type ConnectorFactory } from "../connector-factory.js";
import { sealedTokenStore } from "../token-store.js";

export default {
  needs: (env) => missing(env, ["MICROSOFT_ADS_CLIENT_ID", "MICROSOFT_ADS_CLIENT_SECRET", "MICROSOFT_ADS_REFRESH_TOKEN", "MICROSOFT_ADS_DEVELOPER_TOKEN", "MICROSOFT_ADS_CUSTOMER_ID", "MICROSOFT_ADS_ACCOUNT_ID"]),
  make: async (env, store) => {
    const seed = setting(env, "MICROSOFT_ADS_REFRESH_TOKEN")!;
    const clientSecret = setting(env, "MICROSOFT_ADS_CLIENT_SECRET")!;
    return microsoftAdsConnector({
      clientId: setting(env, "MICROSOFT_ADS_CLIENT_ID")!,
      clientSecret,
      developerToken: setting(env, "MICROSOFT_ADS_DEVELOPER_TOKEN")!,
      customerId: setting(env, "MICROSOFT_ADS_CUSTOMER_ID")!,
      accountId: setting(env, "MICROSOFT_ADS_ACCOUNT_ID")!,
      environment: setting(env, "MICROSOFT_ADS_ENVIRONMENT"),
      reportTimeZone: setting(env, "MICROSOFT_ADS_REPORT_TIME_ZONE"),
      // Microsoft may replace the refresh token on a refresh; the newest is kept, encrypted, in the instance's database.
      tokens: store ? sealedTokenStore({ ...store, source: "microsoft_ads", seed, keyMaterial: clientSecret }) : memoryTokenStore(seed),
    });
  },
} satisfies ConnectorFactory;
