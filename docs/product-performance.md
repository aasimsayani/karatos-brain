# Product performance

Product performance tells the owner which pieces to push, which product pages to fix and which strong sellers to restock, so the store sells more online. For each piece it gives the last 7 and the last 28 whole days against the period before each: views, add-to-cart rate, purchase rate, units and revenue (the store's own figures beside Google Analytics'), stock on hand, days of cover and days since the last sale, with rollups by category and by metal.

It is worked out from what the connectors already read. There is **no new vendor scope**, and KaratOS **changes nothing**: no listing, price, photo, collection, email or ad, and nothing is sent to a customer or a vendor. Shopify's write actions stay declared behind the [write gate](architecture/write-back.md) and turned down, and the [Google Analytics](integrations/google_analytics.md) connector declares none. Every next step is a suggestion for a person to make at the storefront.

## What it reads

| Figure | What it is | Where it comes from |
| --- | --- | --- |
| Views, adds to cart, purchases, item revenue | Google Analytics 4's own item figures for each day, at the latest version GA4 sent | `analytics.product_views_reported` from [Google Analytics](integrations/google_analytics.md) (`itemsViewed`, `itemsAddedToCart`, `itemsPurchased`, `itemRevenue` by `date`, `itemId` and `itemName`) |
| Units and revenue | The store's own completed sales, every channel and online apart, after line discounts. Each order is counted once | `sale.completed`: the same orders the sales department turns into `sale.line` and `sale.customer_purchase` signals |
| Stock, price, listed or not, category, metal | The latest stock reading, the catalog's price and status, and words in the title, product type and tags (or the category and metal a receipt names) | `product.updated` (Shopify and the other storefronts), `inventory.counted` and `inventory.received` |
| Already raised | Open findings of the inventory department's [reorder and aged-stock rules](departments/README.md) | Recommendations `rec_inventory_reorder_<sku>_<day>` and `rec_inventory_aged_<sku>_<day>` in the brief's lookback |

GA4 reads the last 56 days (and a day either side, since a row is dated on its property's own day); sales and the catalog a year.

### Matching GA4 items to SKUs

GA4 holds whatever the storefront's tag sends as `item_id`. Each item is matched to the catalog the way [sales pace](sales-pace.md) now matches its high-intent pieces, case ignored, trying in turn:

1. the SKU;
2. a variant id, alone or in Shopify's Google & YouTube channel form `shopify_<country>_<product id>_<variant id>`;
3. a product id (the whole product, every variant's SKU);
4. the item's name, when exactly one product has that title.

A product GA4 reports as a whole (by its id or title) with more than one SKU is one piece, `product:<system>:<product id>`. An item that matches nothing is its own piece, `item:<item id>`, with no stock or store sales beside it, and `missing` names it. `matchedBy` says which way each piece was matched.

## Too few to judge

A rate resting on fewer than **5 purchases** or **100 views** carries `tooFewToJudge: true` and "(too few to judge)" in words, and the piece isn't called out to push. When the whole store has fewer than that over the last 28 days, no piece is called out to push or fix, and `missing` says why.

## Callouts

Each callout has a plain next step and a dollar estimate: a base amount times a named rate (`rates`), with the formula written out, the way the [money list](money-list.md) values its entries. The rates are planning figures until the store's own data can say.

| Callout | When | Estimate | Next step |
| --- | --- | --- | --- |
| **Push** (`callouts.push`) | Its purchase rate is 1.5 times the store's or more, on enough views and purchases to judge, but it had fewer views than the median piece. Not when it is sold out | Online sales over the last 28 days (or GA4's item revenue) × 25% (`productPush`) | Feature it on the home page and its collection, put it in the next email, and put ad budget behind it |
| **Fix the page** (`callouts.fixPage`) | 100 views or more and at least the median, 10 adds to cart or more, an add-to-cart rate at or above the store's, and a purchase rate at or under half the store's | Adds not bought × its price × 10% (`productFixPage`) | Check its price against similar pieces, its photos, sizing and ring-size help, and the shipping cost and time at checkout |
| **Restock before it sells out** (`callouts.restock`) | A strong seller (5 or more sold in every channel over 28 days) with under `PRODUCT_COVER_DAYS` days of cover at that pace (14 by default) | A month of sales at that pace (units × price) × 50% (`productRestock`) | Reorder or remake it now; until it is back, mark it made to order or show when it ships |
| **Dead weight online** (`callouts.deadWeight`) | Listed on a storefront, viewed in the last 28 days, with stock, and no sale in 60 days (or none on record, when the sales history reaches back 60 days and the piece was first seen that long ago) | Stock on hand × its price × 20% (`productDeadWeight`, the carrying rate the inventory department uses) | Refresh the listing (photos, title, price), move it to the case or another channel, or mark it down |

A piece the reorder rule has an open finding for carries `alsoRaisedBy: ["inventory.reorder"]` on its restock callout, and one the aged-stock rule raised `["inventory.aged-stock"]` on its dead-weight callout, and the next step says one decision covers both. Each list holds the 10 with the most at stake, with `count` and `valueCents` for all of them.

## The selling-out rule

With the inventory department on, each reasoning run works out the report and, for every restock callout, records an `inventory.selling_out` signal (`sig_inventory.selling_out_product_<piece>_<day>`) and raises a finding, `inventory.selling-out` (`rec_inventory_selling_out_<piece>_<day>`), with the estimate as what it makes. Once per piece a day. A piece the reorder rule raises, in the same run or in an open finding, is left to that rule, so the owner isn't told twice. The finding shows in the [daily brief](daily-brief.md) under what is waiting and in [ask](ask.md)'s stock answers as `selling_out`.

## PRODUCT_COVER_DAYS

`PRODUCT_COVER_DAYS` (3 to 90, 14 by default) is the days of cover under which a strong seller is called out to restock. It is set like the other [thresholds](thresholds.md) (the instance's secrets, the [instance manifest](deployment/instances.md) and `instance.json`), shown on the support status, and calibrated from the store's own history: the 90th percentile of the whole days a piece stayed sold out, from a stock reading at or under zero to the next above it, over the period, so a reorder placed with that much cover arrives before the piece sells out.

## Where it shows

| Where | What |
| --- | --- |
| `GET /v1/products/performance` | The whole report as `{ products }`. Instance key only: the support key gets 403, no key 401, and any method but GET 405 |
| [Daily brief](daily-brief.md) | **Online products**: the last 28 days in a line and the five callouts with the most at stake (`brief.products`). Left out when neither GA4 nor an online storefront has data |
| [Money list](money-list.md) | `product_push` and `product_restock` entries, one per piece, with stable ids: a push is keyed by its month and a restock by its week, so marking one done hides it for that month or week |
| [Ask](ask.md) | "Which products should we push?", "What's selling online?", "Which pieces convert best?", "Which product pages need fixing?": a piece word (product, piece, item, SKU, listing, style) with push, promote, feature, perform, convert, views, online, website, best, worst, fix or selling, or a phrase such as "selling online" or "product performance", with views, purchases, online units and online revenue as cited facts. "Which pieces are low on stock?" and "what should we restock?" stay with stock |
| [Slack agents](agent-runtime.md) | A request about which pieces to push, fix or restock, or how pieces sell online, gets the report as context |
| [Pairings](pairings.md) | What sells with each piece, from the same completed sales and catalog: the cross-sells to show on a piece's page, valued at its online orders × the attach rate × the partner's price, and a top pair's partner out of stock |
| [Open to buy](open-to-buy.md) | The top movers with low cover as reorders inside each month's budget at cost, alongside the season plan's gaps; a piece this report already lists to restock is left to its `product_restock` entry on the money list |
| [Dashboards](dashboards.md) | The `product_views` and `product_adds_to_cart` measures, by system and GA4 item id (`sku`), each item's day at its latest version |

## Reading it

```
GET /v1/products/performance
Authorization: Bearer <instance key>
```

`products.periods` names the days of each period. `products.store` holds the store's `last7` and `last28`, each `current` and `previous`, with `views`, `addedToCart`, `purchased`, `analyticsRevenueCents`, `units`, `onlineUnits`, `revenueCents`, `onlineRevenueCents`, `addToCartRate`, `purchaseRate` and `tooFewToJudge`. `products.pieces` lists the 100 best sellers (`count` is all of them), each with those periods and its `skus`, `itemIds`, `matchedBy`, `title`, `category`, `metal`, `priceCents`, `onHand`, `daysOfCover`, `lastSaleAt`, `daysSinceLastSale`, `listed` and `eventIds`. `rollups.category` and `rollups.metal` total the last 28 days against the 28 before. `callouts`, `medianViews`, `rates`, `settings`, `sources`, `missing`, `notes`, `citation` and `text`, the report in words, sit beside them.

## Missing and partial data

`status` is `no_data` with no GA4 product rows, no online sales and no storefront catalog at all, and `partial` when a read hit its cap (50,000 events of a kind). `missing` says in words what is absent: no GA4 product views, no online sales, no storefront catalog, items that matched no SKU, a store with too few views or purchases to judge, rows GA4 withheld to protect small groups of visitors (its figures are then a floor), and rows that couldn't be read.

When neither Google Analytics nor a storefront is connected, or neither has synced, `status` is `not_connected` or `not_synced` and every figure is `null` ([Not connected, never 0](coverage.md)). Otherwise what is not connected goes first in `missing`. The route returns the feed's `coverage`.


## Limits

- GA4's purchases and item revenue are its own: they miss shoppers who block analytics and count on GA4's day. Units and revenue are the store's own orders, shown beside them, never mixed.
- A piece is matched only as well as the storefront's tag names it. Items sent with an id the catalog doesn't hold (a custom id, a feed id) stay unmatched until the tag sends the SKU or variant id.
- Days of cover use every channel's sales over 28 days, so a piece that sells mostly in the case runs low online too.
- Category and metal come from the receipt when it names them, otherwise from whole words in the title, product type and tags; a piece with none says `other` or `unknown`.
- The report reads 56 days of GA4 rows and a year of sales and catalog, longer than the default raw-data window (`RAW_RETENTION_DAYS`, 30). When retention clears one, it keeps the fields the report reads (a GA4 row's property, day, item, counts and revenue; a product's id, status, variant ids, SKUs, prices and stock; a receipt's category and metal), so the earlier weeks don't fall away; see [durable history](architecture/data-retention.md#durable-history).

## Code

`packages/retail/src/product-performance.ts` (the report, pure), `packages/retail/src/sales-pace.ts` (`analyticsItemIndex`, matching GA4 items to SKUs) and `packages/server/src/product-performance.ts` (reading it from the store, the selling-out rule and the agents' context).
