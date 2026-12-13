import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  testWith: "sandbox",
  webhooks: false,
  note: "Lightspeed Retail R-Series (formerly Lightspeed Retail and Merchant OS), not X-Series. Read scopes only (employee:inventory_read, employee:customers_read, employee:register_read); the connector checks the scopes Lightspeed reports on every token and stops on any other. Sales, items, stock and customers use the same events as X-Series, Square and Shopify. No changelog is watched: Lightspeed's R-Series developer site turns automated readers away",
  capabilities: [
    "Imports five years of sales and refunds from every shop, with every item, stock level and customer, then keeps them current",
    "Sales sees every R-Series sale and refund with its SKUs and how it was paid, the same way as X-Series, Square and Shopify sales",
    "Inventory sees each item with its SKU, price and category, and the stock on hand at each shop",
    "Links a customer's purchases together without keeping their name, email address, phone number, birthday or address",
    "Read-only: KaratOS connects with three read scopes only and stops if the connection could change anything",
  ],
  settings: ["LIGHTSPEED_R_ACCOUNT_ID", "LIGHTSPEED_R_CLIENT_ID", "LIGHTSPEED_R_CLIENT_SECRET", "LIGHTSPEED_R_REFRESH_TOKEN", "CUSTOMER_REF_KEY"],
} satisfies ConnectorCatalogEntry;
