import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  testWith: "paid_account",
  webhooks: false,
  note: "Business Central online by its standard API v2.0, signed in service to service by a Microsoft Entra app, or NAV and Business Central on-premises by the OData v4 web services the store publishes, signed in with a web service access key. Entra has no read-only permission for Business Central, so the app or user is given read-only permission sets and the connector only ever sends GETs. Service names and change fields are settings, for ERPs built on NAV, such as Adaptive, that publish their own pages",
  capabilities: [
    "Imports every item, customer and vendor and five years of sales invoices, credit memos and purchase invoices, then what changed on each sync",
    "Shows each item's price, cost, category and units on hand, and counts them in the stock agreement check",
    "Reads Business Central's books like e-Jewelry, NetSuite, QuickBooks and Xero, so finance sees one set of invoices, credits and bills",
    "Links a customer's documents together without keeping their name, address, email or phone",
    "Read-only: KaratOS only reads, and posting invoices or changing prices and stock stay declined",
  ],
  settings: ["BC_MODE", "CUSTOMER_REF_KEY"],
  // Online (BC_MODE=online) or on-premises (BC_MODE=onprem).
  signIn: [
    ["BC_TENANT_ID", "BC_ENVIRONMENT", "BC_COMPANY_ID", "BC_CLIENT_ID", "BC_CLIENT_SECRET"],
    ["BC_ODATA_URL", "BC_USERNAME", "BC_WEB_SERVICE_ACCESS_KEY"],
  ],
} satisfies ConnectorCatalogEntry;
