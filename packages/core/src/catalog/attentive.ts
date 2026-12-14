import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  testWith: "paid_account",
  departments: ["marketing", "clienteling"],
  historicalImportYears: 0,
  webhooks: true,
  note: "Webhooks only: Attentive's API has no read-only access (an app's permissions are No Access or Write, and even reading custom attributes asks for attributes:write), so KaratOS holds no Attentive API key and sends nothing to Attentive. It takes the signed deliveries Attentive posts, from the day the webhook is turned on; earlier history isn't read. No free sandbox: Attentive accounts are paid, so the tests run on a mock built from Attentive's webhook docs",
  capabilities: [
    "Takes each email and text sign-up and unsubscribe as it happens, as the same consent change Klaviyo gives",
    "Clienteling sees each campaign and journey message a subscriber was sent, opened or clicked, and each text a subscriber sent back",
    "Links a subscriber to the same person's forms, texts, Klaviyo profile and Shopify orders, keeping no email address or phone number",
    "Checks Attentive's signature on every delivery and turns down old or replayed ones",
    "Read-only: KaratOS asks Attentive for no API access at all, so it can't subscribe, unsubscribe or message anyone",
  ],
  settings: ["ATTENTIVE_WEBHOOK_SECRET", "CUSTOMER_REF_KEY"],
} satisfies ConnectorCatalogEntry;
