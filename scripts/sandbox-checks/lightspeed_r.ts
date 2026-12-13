import type { SandboxCheck } from "@karatos/core";
import { lightspeedRConnector, memoryTokenStore } from "@karatos/connectors";
import { randomBytes } from "node:crypto";

// A Lightspeed R-Series trial store connected to a test developer app with the three read scopes only
// (employee:inventory_read employee:customers_read employee:register_read), never a client's store.
// Lightspeed replaces the refresh token on each refresh and the run can't save the new one, so the secret needs
// updating after every run; until a way to store it exists, expect this check to fail on its second run, as
// the X-Series and Xero checks do. Each run makes its own customer reference key, as nothing it stores is kept.
export default {
  integration: "lightspeed_r",
  name: "Lightspeed Retail R-Series",
  credentials: ["SANDBOX_LIGHTSPEED_R_ACCOUNT_ID", "SANDBOX_LIGHTSPEED_R_CLIENT_ID", "SANDBOX_LIGHTSPEED_R_CLIENT_SECRET", "SANDBOX_LIGHTSPEED_R_REFRESH_TOKEN"],
  connector: (c) =>
    lightspeedRConnector({
      accountId: c.SANDBOX_LIGHTSPEED_R_ACCOUNT_ID!,
      clientId: c.SANDBOX_LIGHTSPEED_R_CLIENT_ID!,
      clientSecret: c.SANDBOX_LIGHTSPEED_R_CLIENT_SECRET!,
      customerKey: randomBytes(32).toString("hex"),
      tokens: memoryTokenStore(c.SANDBOX_LIGHTSPEED_R_REFRESH_TOKEN!),
      historyYears: 1,
    }),
} satisfies SandboxCheck;
