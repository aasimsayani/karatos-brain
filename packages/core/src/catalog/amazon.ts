import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  webhooks: false,
  note: "Connects through a private SP-API app the seller authorizes with the Finance and Accounting, and Amazon Fulfillment, roles. Its only API requests are six GETs (orders, transactions, FBA stock, listings, settlement reports and their documents), a GET of each settlement file and the Login with Amazon token refresh; it never creates a report, and never asks for the buyer or the address. Returns come from refund transactions. Listings are read only when the store adds the Product Listing role and its merchant token, since Amazon has no read-only listings role. Amazon sends notifications through AWS queues rather than signed webhooks, so there is no webhook to verify",
  settings: ["AMAZON_SP_CLIENT_ID", "AMAZON_SP_CLIENT_SECRET", "AMAZON_SP_REFRESH_TOKEN", "AMAZON_SP_MARKETPLACE_ID", "AMAZON_SP_REGION", "AMAZON_SP_ENVIRONMENT", "AMAZON_SP_SELLER_ID"],
  capabilities: [
    "Imports two years of Amazon orders with their status, totals and lines, counted as sales next to the store and website",
    "Reads every sale, fee, refund and transfer Amazon posts to the seller's account, with its breakdown and the order it belongs to",
    "Counts each SKU's stock in Amazon's warehouses: ready to ship, inbound, reserved and unsellable",
    "Counts each refund as a return of its SKUs, the same way as Shopify and eBay returns",
    "Reads each settlement Amazon pays out with every sale, refund and fee in it, so finance can match the deposit",
    "Reads each listing's SKU, price, status and seller-shipped quantity, so a piece sold in store but still offered shows",
    "Without the listings or reports role it still syncs orders, transactions and stock, and says what was skipped",
    "Never asks Amazon for the buyer's name or address",
    "Changing a listing's quantity or price is declared but turned off, and would need a named person's approval",
  ],
} satisfies ConnectorCatalogEntry;
