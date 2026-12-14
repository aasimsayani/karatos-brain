import { bcConnector } from "@karatos/connectors";
import { missing, setting, type ConnectorFactory, type Env } from "../connector-factory.js";

const ONLINE = ["BC_TENANT_ID", "BC_ENVIRONMENT", "BC_COMPANY_ID", "BC_CLIENT_ID", "BC_CLIENT_SECRET"] as const;
const ONPREM = ["BC_ODATA_URL", "BC_USERNAME", "BC_WEB_SERVICE_ACCESS_KEY"] as const;

/** online or onprem, as BC_MODE says; anything else reads as neither. */
const modeOf = (env: Env) => setting(env, "BC_MODE")?.toLowerCase();

export default {
  needs: (env) => {
    const mode = modeOf(env);
    // A mode that is neither counts as BC_MODE missing, so the runner never builds it.
    if (mode !== "online" && mode !== "onprem") return ["BC_MODE", ...missing(env, ["CUSTOMER_REF_KEY"])];
    return missing(env, [...(mode === "online" ? ONLINE : ONPREM), "CUSTOMER_REF_KEY"]);
  },
  make: async (env) => {
    const mode = modeOf(env);
    const common = { customerKey: setting(env, "CUSTOMER_REF_KEY")! };
    if (mode === "online") {
      return bcConnector({
        ...common,
        mode: "online",
        tenantId: setting(env, "BC_TENANT_ID")!,
        environment: setting(env, "BC_ENVIRONMENT")!,
        companyId: setting(env, "BC_COMPANY_ID")!,
        clientId: setting(env, "BC_CLIENT_ID")!,
        clientSecret: setting(env, "BC_CLIENT_SECRET")!,
      });
    }
    // needs() lets the runner build this only for online or onprem.
    return bcConnector({
      ...common,
      mode: "onprem",
      url: setting(env, "BC_ODATA_URL")!,
      username: setting(env, "BC_USERNAME")!,
      accessKey: setting(env, "BC_WEB_SERVICE_ACCESS_KEY")!,
      services: setting(env, "BC_ODATA_SERVICES"),
      changeFields: setting(env, "BC_ODATA_CHANGE_FIELDS"),
    });
  },
} satisfies ConnectorFactory;
