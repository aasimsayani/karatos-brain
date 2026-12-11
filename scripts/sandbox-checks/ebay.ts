import type { SandboxCheck } from "@karatos/core";
import { ebayConnector } from "@karatos/connectors";

// eBay's sandbox, with a sandbox app's keys and the refresh token of a sandbox test user who agreed to
// sell.fulfillment.readonly and sell.inventory.readonly only. Sandbox orders and listings exist only if the test user
// sold or listed something there, so the read may be empty; a token without the listings scope skips them.
export default {
  integration: "ebay",
  name: "eBay",
  credentials: ["SANDBOX_EBAY_CLIENT_ID", "SANDBOX_EBAY_CLIENT_SECRET", "SANDBOX_EBAY_REFRESH_TOKEN"],
  connector: (c) => ebayConnector({ clientId: c.SANDBOX_EBAY_CLIENT_ID!, clientSecret: c.SANDBOX_EBAY_CLIENT_SECRET!, refreshToken: c.SANDBOX_EBAY_REFRESH_TOKEN!, environment: "sandbox" }),
} satisfies SandboxCheck;
