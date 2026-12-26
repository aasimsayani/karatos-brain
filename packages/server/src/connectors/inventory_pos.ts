import { directorySource, inventoryPosConnector, resolvePosProfile } from "@karatos/connectors";
import { missing, setting, type ConnectorFactory } from "../connector-factory.js";

export default {
  needs: (env) => missing(env, ["POS_IMPORT_DIR"]),
  make: async (env) =>
    inventoryPosConnector({
      source: directorySource(setting(env, "POS_IMPORT_DIR")!),
      profile: await resolvePosProfile(env.POS_MAPPING_PROFILE),
      // Gift card numbers in the export's gift card columns are keyed under CUSTOMER_REF_KEY when it is set, never kept.
      ...(setting(env, "CUSTOMER_REF_KEY") ? { customerKey: setting(env, "CUSTOMER_REF_KEY")! } : {}),
    }),
} satisfies ConnectorFactory;
