import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  note: "Connects through a Microsoft Entra app the store owns, a developer token and a Microsoft Advertising user with the read-only Viewer role. Microsoft's one API scope, msads.manage, can change campaigns, so the client keeps the connection read-only: its only requests are the Reporting service's report submit and poll for the one account in the settings, built from one fixed report, and the download of the report file",
  settings: ["MICROSOFT_ADS_CLIENT_ID", "MICROSOFT_ADS_CLIENT_SECRET", "MICROSOFT_ADS_REFRESH_TOKEN", "MICROSOFT_ADS_DEVELOPER_TOKEN", "MICROSOFT_ADS_CUSTOMER_ID", "MICROSOFT_ADS_ACCOUNT_ID", "MICROSOFT_ADS_ENVIRONMENT", "MICROSOFT_ADS_REPORT_TIME_ZONE"],
  capabilities: [
    "Imports two years of daily Bing ad spend, impressions, clicks, conversions and revenue for every campaign",
    "Reads the last 30 days again on every sync, as Microsoft keeps attributing conversions to past clicks",
    "Sits beside the other ad connectors, so marketing return sets Bing spend against store-traced orders",
    "Pausing a campaign and changing its budget are declared but turned off; each would need a named person's approval",
  ],
} satisfies ConnectorCatalogEntry;
