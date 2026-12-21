import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  note: "Connects the store's Pinterest ad account through the same Pinterest app as the Pinterest connector, with its own refresh token holding ads:read only; the connector stops if the token holds ads:write or any other scope. Its only API requests are GETs of the ad account, its campaign list and its campaign analytics. Pinterest's campaign analytics reach back 90 days, so the first import reads 90 days. Its API changes are in the Pinterest changelog, already watched for the Pinterest connector",
  settings: ["PINTEREST_CLIENT_ID", "PINTEREST_CLIENT_SECRET", "PINTEREST_ADS_REFRESH_TOKEN", "PINTEREST_ADS_AD_ACCOUNT_ID"],
  capabilities: [
    "Imports the 90 days Pinterest keeps of daily ad spend, impressions, clicks, checkouts and their value per campaign",
    "Reads the last 30 days again on every sync, as Pinterest keeps attributing checkouts to past clicks",
    "Sits beside the other ad connectors, so marketing return sets Pinterest spend against store-traced orders",
    "Pausing a campaign and changing its spend cap are declared but turned off; each would need a named person's approval",
  ],
} satisfies ConnectorCatalogEntry;
