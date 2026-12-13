import { lightspeedRConnector, memoryTokenStore } from "@karatos/connectors";
import { missing, setting, type ConnectorFactory } from "../connector-factory.js";
import { sealedTokenStore } from "../token-store.js";

export default {
  needs: (env) => missing(env, ["LIGHTSPEED_R_ACCOUNT_ID", "LIGHTSPEED_R_CLIENT_ID", "LIGHTSPEED_R_CLIENT_SECRET", "LIGHTSPEED_R_REFRESH_TOKEN", "CUSTOMER_REF_KEY"]),
  make: async (env, store) => {
    const seed = setting(env, "LIGHTSPEED_R_REFRESH_TOKEN")!;
    const clientSecret = setting(env, "LIGHTSPEED_R_CLIENT_SECRET")!;
    return lightspeedRConnector({
      accountId: setting(env, "LIGHTSPEED_R_ACCOUNT_ID")!,
      clientId: setting(env, "LIGHTSPEED_R_CLIENT_ID")!,
      clientSecret,
      customerKey: setting(env, "CUSTOMER_REF_KEY")!,
      // Lightspeed replaces the refresh token on every refresh; the newest is kept, encrypted, in the instance's database.
      tokens: store ? sealedTokenStore({ ...store, source: "lightspeed_r", seed, keyMaterial: clientSecret }) : memoryTokenStore(seed),
    });
  },
} satisfies ConnectorFactory;
