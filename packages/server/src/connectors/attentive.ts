import { attentiveConnector } from "@karatos/connectors";
import { missing, setting, type ConnectorFactory } from "../connector-factory.js";

// Webhooks only: no Attentive API key is ever asked for, as every Attentive API scope can write.
export default {
  needs: (env) => missing(env, ["ATTENTIVE_WEBHOOK_SECRET", "CUSTOMER_REF_KEY"]),
  make: async (env) => attentiveConnector({ webhookSecret: setting(env, "ATTENTIVE_WEBHOOK_SECRET")!, customerKey: setting(env, "CUSTOMER_REF_KEY")! }),
} satisfies ConnectorFactory;
