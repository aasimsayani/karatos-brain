import { memoryTokenStore, pinterestAdsConnector } from "@karatos/connectors";
import { missing, setting, type ConnectorFactory } from "../connector-factory.js";
import { sealedTokenStore } from "../token-store.js";

export default {
  needs: (env) => missing(env, ["PINTEREST_CLIENT_ID", "PINTEREST_CLIENT_SECRET", "PINTEREST_ADS_REFRESH_TOKEN", "PINTEREST_ADS_AD_ACCOUNT_ID"]),
  make: async (env, store) => {
    const seed = setting(env, "PINTEREST_ADS_REFRESH_TOKEN")!;
    const clientSecret = setting(env, "PINTEREST_CLIENT_SECRET")!;
    return pinterestAdsConnector({
      // The same Pinterest app as the Pinterest connector, with a refresh token of its own holding ads:read only.
      clientId: setting(env, "PINTEREST_CLIENT_ID")!,
      clientSecret,
      adAccountId: setting(env, "PINTEREST_ADS_AD_ACCOUNT_ID")!,
      // Pinterest replaces the refresh token on every refresh; the newest is kept, encrypted, in the instance's database.
      tokens: store ? sealedTokenStore({ ...store, source: "pinterest_ads", seed, keyMaterial: clientSecret }) : memoryTokenStore(seed),
    });
  },
} satisfies ConnectorFactory;
