# Catalog gaps

Catalog gaps tells the owner what is in the case but not on the website, and what the website lists wrongly, so more of the store's stock can sell online. For each piece, matched by SKU, it names the gap, why, what it is worth and a plain next step, with rollups by category and by metal and totals of the stock with a gap at retail and at cost.

It is worked out from what the connectors already read. There is **no new vendor scope**, and KaratOS **never creates or edits a listing**: no product, price, photo, description, quantity or publishing change, and nothing is sent to a customer or a vendor. Shopify's write actions stay declared behind the [write gate](architecture/write-back.md) and turned down, and none of them touches a listing. Every next step is a suggestion for a person to make at the website.

## The four gaps

| Gap | When | Reasons | Next step |
| --- | --- | --- | --- |
| **In stock but not online** (`gaps.unlisted`) | The store's own systems have it on hand and no website shows it live | `no_listing` (no listing at all), `draft`, `archived`, `hidden` (a website's own off status, or Squarespace's `visible: false`), `unpublished` (active on Shopify but not published to the Online Store) | List it with a photo, a title that names its metal and stones, its price and a description; publish it; or review the draft or archived listing and set it active |
| **Sold out online but in the case** (`gaps.soldOutOnline`) | Live online, showing no more than the tolerance (below), while the store has it | `online_zero` | Set its quantity on the website to what is in the case, and check the stock sync for it |
| **Listed with gaps** (`gaps.listingIncomplete`) | Live online with stock in the store, but missing what sells it | `no_image`, `no_price` (no price or $0), `no_description`, `no_metal` and `no_category` (the store's own system names one, and the listing's title, type, tags, Shopify taxonomy category and metal metafield don't) | Add what it lacks |
| **Online but not in stock anywhere** (`gaps.oversell`) | Live online with stock the website shows, while the store's newest count is 0 | `not_in_stock` | Count it; if it is gone, set its quantity to 0 or mark it made to order |

Marketplaces (Etsy, Amazon, eBay, Whatnot, WatchTraderHub) are neither the website nor the store's own count, and are left out: an Etsy listing doesn't make a piece "online". A SKU a connector makes up for a record that has none (such as `shopify-variant-<id>`) can't be matched to another system and is left out.

### Which systems are which

| Side | Systems | What is read |
| --- | --- | --- |
| The website | Shopify, WooCommerce, BigCommerce, Wix, Squarespace | `product.updated`: each variant's SKU, price and the quantity the website shows, the listing's status, and the counts those storefronts send as `inventory.counted`. From Shopify also `published`, `imageCount` and `described` (below) |
| The store's stock | Every point of sale and inventory system (the POS export, Square, Clover, Lightspeed, Cin7 Core, Acumatica, Katana, NetSuite, Business Central, GemLogic and the rest) | `inventory.counted` (by location, and by bin and batch where Cin7 Core splits them, added up), `inventory.received` (retail price, cost, category, metal) and their own `product.updated` catalogs |
| Sales | Any | `sale.completed` over the last 14 days, only to tell a count that hasn't caught up with a sale from a real one |

The catalog and stock readings are read over a year; the store's price, cost, category and metal come from its own system first, then from the website's listing.

### What Shopify's connector reads for this

The Shopify products query also asks for three fields the `read_products` scope it already has covers ([Product](https://shopify.dev/docs/api/admin-graphql/latest/objects/Product)):

- `onlineStoreUrl`: null when the product isn't published to the Online Store channel. Kept only as `published: true | false`; the URL isn't kept.
- `mediaCount { count }`: kept as `imageCount`.
- `description(truncateAt: 40)`: kept only as `described: true | false`; the text isn't kept.

A products webhook carries the REST shape ([Product, REST](https://shopify.dev/docs/api/admin-rest/latest/resources/product)), read the same way: `published_at` (null when unpublished from the Online Store), the `images` list and `body_html` with its tags dropped. A record read before these fields were asked for says nothing about them, so no gap is claimed from it. A shop with no product published to the Online Store at all sells some other way (a headless storefront), so "not published" isn't held against it.

The other storefront connectors read a listing's status and quantities only. A photo, description or publishing gap is checked on Shopify listings only, and `missing` says so when another website is connected.

### Matching and timing

- SKUs are matched as the [stock agreement rule](departments/README.md) matches the systems' counts: case, spaces, dashes and underscores ignored, so `EAR-C`, `ear c` and `EAR_C` are one piece.
- **Tolerance.** The website "shows none" when its quantity is at or under 5% of the store's count, at most 2 units (`settings.toleranceShare`, `settings.toleranceMaxUnits`), the share the stock agreement rule allows. An oversell needs none: with 0 in the store, any quantity online is more than the tolerance.
- **Sync lag.** The website and the store are compared only when the store's count is no more than 24 hours older than the website's reading (`settings.syncLagHours`, the stock agreement rule's window). Otherwise the piece is held (`held`) with why, until both sync again.
- **Sales not counted yet.** Units sold after a count are taken off it, on both sides, so a piece sold online an hour ago isn't reported as in the case. One left at none because of a sale since the count is held, not reported.
- **Days not online.** For a piece in stock but not online, the whole days since the later of the piece coming into stock and the listing going off (or the first reading, for one never listed).

## Value

Each gap's dollar value is a base times a named rate (`rates`), with the formula written out, the way the [money list](money-list.md) values its entries:

| Gap | Base | Rate |
| --- | --- | --- |
| In stock but not online, sold out online | The store's stock at its retail price | `catalogOnlineSale`: the chance a piece listed online and in stock sells online within 30 days. **5%** as a planning figure |
| Listed with gaps | The same | `catalogOnlineSale` × **50%** (`catalogListingFix`: of that chance, what a missing photo, price, description or attribute costs a listing) |
| Online but not in stock | The website's quantity at its price | `catalogOnlineSale`, as what it **protects**: an order that would have nothing to ship |

**The store's own rate.** Once [product performance](product-performance.md) counts **20 or more** units sold online over the last 28 days, `catalogOnlineSale` becomes the store's own: online units ÷ (online units + the pieces in stock and live online) × 30/28, kept between 0.5% and 50%. `rates.catalogOnlineSale.from` says `store` or `default`, and `sellThrough` gives the figures.

A piece with no retail price in any system isn't valued or listed, and `missing` counts it.

`totals` counts every piece with a gap once, whatever its kinds: `pieces`, its stock at retail (`retailValueCents`) and at cost (`costValueCents`, over the `costKnown` pieces with a cost), and `valueCents`. `rollups.category` and `rollups.metal` total the same by the piece's category and metal (from the store's system, else whole words in the title, product type, tags, and for a Shopify listing read with its [product details](integrations/shopify.md#product-details), its taxonomy category and its metal metafield).

## The catalog gap rule

With the inventory department on, each reasoning run works out the report and, for each piece in stock but not online whose stock is worth `CATALOG_GAP_MIN_CENTS` or more at retail and that has been off the website for **7 days** or more, records an `inventory.catalog_unlisted` signal (`sig_inventory.catalog_unlisted_<sku>_<day>`) and raises a finding, `inventory.catalog-gap` (`rec_inventory_catalog_unlisted_<sku>_<day>`), with the gap's value as what it makes and its next step. Once per piece a day. The finding shows in the [daily brief](daily-brief.md) under what is waiting.

## CATALOG_GAP_MIN_CENTS

`CATALOG_GAP_MIN_CENTS` (5000 to 1000000 cents, $50 to $10,000; 50000, $500, by default) is the retail value of stock at or over which a piece in stock but not online for 7 days is raised. It is set like the other [thresholds](thresholds.md) (the instance's secrets, the [instance manifest](deployment/instances.md) and `instance.json`), shown on the support status, and calibrated from the store's own history: the 10th percentile of what the pieces it sold online sold for over the period, rounded to $10, so the rule raises the pieces worth as much as most of what sells online.

## Where it shows

| Where | What |
| --- | --- |
| `GET /v1/catalog/gaps` | The whole report as `{ catalog }`. Instance key only: the support key gets 403 before anything is read, no key 401, and any method but GET 405 |
| [Daily brief](daily-brief.md) | **Catalog gaps**: the counts of each kind and the five gaps with the most at stake (`brief.catalog`). Shown only when both a website and a stock system are connected |
| [Money list](money-list.md) | `catalog_unlisted` and `catalog_sold_out_online` entries, the ten of each worth the most, with stable ids keyed by SKU and week |
| [Ask](ask.md) | "What's not on the website?", "Which pieces should we list online?", "What's sold out online?", "Which listings are missing photos?": a catalog phrase, or a piece word with a listing word (listing, unlisted, draft, publish), with the counts as cited facts. "Which products should we push?" stays with product performance, and stock and sync questions where they were |
| [Slack agents](agent-runtime.md) | A request about what isn't online, what to list or what a listing is missing gets the report as context |
| [Dashboards](dashboards.md) | The `listings` measure: the website's products at the end of the period, each at its latest status, by system and status |

## Reading it

```
GET /v1/catalog/gaps
Authorization: Bearer <instance key>
```

`catalog.gaps.<kind>` holds `items` (the 25 worth the most), `count`, `valueCents`, `retailValueCents` and `costValueCents` for all of them. Each gap has a stable `id` (`cg_` and a digest of its kind and SKU), `kind`, `sku`, `title`, `category`, `metal`, `reasons`, `why`, `nextStep`, `storeOnHand`, `onlineOnHand`, `priceCents`, `costCents`, `retailValueCents`, `costValueCents`, `baseCents`, `rate`, `valueCents`, `impact`, `formula`, `daysNotOnline`, `listing` (its system, product and variant ids, status and whether it is live), `stockSystem` and `eventIds`. `pieces`, `totals`, `rollups`, `sellThrough`, `rates`, `settings`, `sources`, `held`, `missing`, `notes`, `citation` and `text`, the report in words, sit beside them.

## Missing and partial data

`status` is `no_data` when no website catalog or no stock system has sent anything, and `partial` when a read hit its cap (50,000 events of a kind). `missing` says what is absent: no website catalog, no stock system, pieces with no price, and photo and description checks for Shopify only.

Catalog gaps compares two kinds of system, so it needs both ([Not connected, never 0](coverage.md)). With no website store or no point of sale or inventory system connected, `status` is `not_connected`, every figure is `null`, and the text names the side that isn't connected: "Catalog gaps: not connected: point of sale or inventory. No figure is shown, not 0: it compares one kind of system with another, and Shopify alone can't say." The money list's catalog sources are null the same way. The route returns the feed's `coverage`.

## Limits

- Only Shopify's connector reads photos, descriptions and Online Store publishing. WooCommerce's, BigCommerce's, Wix's and Squarespace's listings are judged by status and quantity only, until each connector reads those fields from its vendor's documented product shape.
- A piece is matched by SKU only. A website product whose variants carry no SKU, or a different one from the POS, shows as a gap on both sides until the SKUs agree.
- An oversell needs a store count of 0. A SKU the store's systems never counted isn't called an oversell; it is simply not compared.
- The store's own rate counts every online unit against the stock live online now, so a store that just listed many pieces reads low until they have had time to sell.
- The report reads a year of catalog and stock readings, longer than the default raw-data window (`RAW_RETENTION_DAYS`, 30). When retention clears one, it keeps the fields the report reads (a listing's product id, title, status, visibility, published flag, photo count, described flag, product type, taxonomy category, tags, variant ids, SKUs, prices, quantities and metals; a count's SKU, quantity, location, bin, batch and on-order count; a receipt's cost), and nothing personal; see [durable history](architecture/data-retention.md#durable-history).

## Code

`packages/retail/src/catalog-gaps.ts` (the report, pure), `packages/server/src/catalog-gaps.ts` (reading it from the store, the rule and the agents' context) and `listingFacts` in `packages/connectors/src/shopify/normalize.ts`.
