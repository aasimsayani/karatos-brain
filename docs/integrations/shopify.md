### Shopify

Reads the GraphQL Admin API (`https://<store>.myshopify.com/admin/api/<version>/graphql.json`). The app must be made in the Shopify Dev Dashboard by the store owner, so the app and store share an organization; otherwise the token request fails with `shop_not_permitted`. The version is pinned to `SHOPIFY_API_VERSION`, or to 2026-07, the version the connector was tested with. The client only sends queries, so a mutation is rejected before it leaves the server.

| Setting | What it is |
| --- | --- |
| `SHOPIFY_SHOP_DOMAIN` | The store's `myshopify.com` domain |
| `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` | The store's Dev Dashboard app, holding only `read_orders`, `read_all_orders`, `read_products`, `read_customers` and `read_inventory`. Without `read_all_orders`, Shopify returns only the last 60 days of orders. The connector exchanges them for an Admin API token (the client credentials grant), which lasts 24 hours, and renews it 5 minutes early or when Shopify revokes it |
| `SHOPIFY_ADMIN_ACCESS_TOKEN` | Instead of the two above, only for a store that already has a custom app made in the admin. Shopify stopped letting merchants create those on 2026-01-01 |
| `SHOPIFY_API_VERSION` | Optional. Shopify supports each quarterly version for 12 months |
| `SHOPIFY_WEBHOOK_SECRET` | Optional. The app's client secret, which signs webhook deliveries |
| `SHOPIFY_LINK_CUSTOMERS` | Optional, `on` or `off`. `on` links customers with the same person in other systems; it needs `CUSTOMER_REF_KEY` and the app's protected customer data access to the email and phone fields |

**What it reads.** Orders with their refunds and fulfillments, then products with their variants and stock, then customers, then abandoned checkouts. Each stream is paged by `updated_at`, oldest first, except abandoned checkouts: Shopify can't sort those by `updated_at`, so they are filtered by it and paged by id. The first import reads five years. The checkpoint records the stream, Shopify's page cursor and the latest `updated_at` seen, so a crash resumes at the next page and each incremental sync starts where the last one got to. An incremental sync with no checkpoint looks back 48 hours. If Shopify throttles a query, the client waits for its cost bucket to refill, using the `throttleStatus` Shopify returns, and gives up to `runSync` after three tries.

**Events.**

| Event | From | Key |
| --- | --- | --- |
| `order.updated` | Every version of an order: status, channel, total, line count | order and `updatedAt` |
| `sale.completed` | An order once it's paid, partly paid or refunded. It's in the sales department's shape, with `pos` orders as `store` and everything else `online` | order, so later edits never count the sale twice |
| `sale.returned` | Each refund that returns lines | refund |
| `fulfillment.updated` | Each fulfillment and its status | fulfillment and status |
| `product.updated` | Products with variant SKUs, prices and total stock | product and `updatedAt` |
| `customer.profile_updated` | Name and email marketing consent, in the clienteling shape | customer and `updatedAt` |
| `checkout.abandoned` | Each abandoned checkout: when it was made and completed, its total, currency, lines and customer id, for [sales pace](../sales-pace.md) | checkout and `updatedAt` |

Only what the departments use is kept: no email addresses, phone numbers or street addresses.

**Where an order came from.** The orders query also reads each order's `customerJourneySummary` (the shopper's first and last visits before the order), under `read_orders`, which the connector already holds. An online order's `order.updated` and `sale.completed` carry `attribution` from its last visit, or its first when it is the only one: the UTM source, medium and campaign, the referring site's host, the landing page's path without its query string, the name of any ad click parameter on it (`gclid`, `fbclid`, `ttclid` and the like, never its value) and the order's source name. A tag or path holding an `@` is dropped. A webhook's order uses its `landing_site` and `referring_site`; point-of-sale orders carry none. [Marketing return](../marketing-return.md) credits each order to one channel from it.

**Abandoned checkouts.** They need no scope beyond `read_orders`, but Shopify also asks for the app's protected customer data access and, for a staff-made app, the abandoned checkouts permission. Where Shopify answers `ACCESS_DENIED`, the connector skips the stream for that sync and the rest of the sync goes on, so a store without that access simply has no abandoned checkouts in sales pace. A checkout's recovery link, email, phone number and addresses are never read. KaratOS never contacts the customer; sales pace only lists the checkout as a suggestion. An instance that upgrades into this stream with a checkpoint already in place reads only the last 48 hours of checkouts on its first pass. Sales pace lists an order waiting on payment when its financial status is `PENDING`, `AUTHORIZED`, `PARTIALLY_PAID` or `EXPIRED` (an authorization that lapsed before it was captured), and it isn't cancelled.

**Linking customers.** With `SHOPIFY_LINK_CUSTOMERS=on`, the customers query and the customer webhooks also read each customer's default email address and phone number, only to hash them into `contactRefs` on `customer.profile_updated`: the `form_customer:` references custom forms, Klaviyo, Quo, WhatsApp and the other systems make for the same details, under `CUSTOMER_REF_KEY`. The details themselves are never kept. Orders keep their `shopify:customer:` id, which the profile links to those references, so clienteling sees a customer's orders beside their texts, messages and email (see [customers waiting on a reply](../departments/README.md#customers-waiting-on-a-reply)). A linked profile's key ends in `:linked`, and the first sync after linking is turned on reads every customer again, so customers read before get their references once. A line with no SKU uses `shopify-variant-<id>` instead. No sale is recorded for an order with more than 50 lines (its `order.updated` says `linesComplete: false`) or with a price that can't be read. A record that arrives without its timestamp is dead-lettered with the raw record kept.

**Webhooks.** `verifyShopifyWebhook` checks `X-Shopify-Hmac-SHA256` against the raw body before it's parsed. `handleWebhook({ topic, payload })` maps the REST-shaped delivery onto the same events the sync produces, so a webhook for a record already synced, or a redelivery, is a duplicate. Topics read: orders, refunds, products and customers. The instance takes them at `PUBLIC_BASE_URL/v1/webhooks/shopify`, through the connector's own check, as [webhooks](../webhooks.md) describes: subscribe the app's webhooks to that URL, with `SHOPIFY_WEBHOOK_SECRET` set.

**Testing.** The tests use synthetic, doc-shaped responses until the nightly sandbox run has a development store. To set one up, create a free development store and an app with the read scopes above in the same Shopify Dev Dashboard organization, then add `SANDBOX_SHOPIFY_SHOP_DOMAIN`, `SANDBOX_SHOPIFY_CLIENT_ID` and `SANDBOX_SHOPIFY_CLIENT_SECRET` as GitHub Actions secrets. Until those exist, the nightly run lists Shopify as skipped. The writes it may do later (adjust inventory, tag customers and orders, create draft orders, change a variant's price, and create a single-use discount code for one customer) are declared, and the write-gate test shows each one is rejected.
