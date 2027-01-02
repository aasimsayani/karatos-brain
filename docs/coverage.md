# Not connected, never 0

A count of 0 means a system that would count it is connected, has synced, and nothing happened. A count that no connected system could make is never shown as 0. It is shown as **not connected**, with the kinds of system that would count it named, for example "Leads: not connected: lead forms, Quo, booking, messages."

This matters because a 0 that only means "nothing is connected" reads as a real problem. An instance with no store, lead form or phone connector once reported 0 orders and 0 leads. The Slack agents then went looking for a lead problem, while the store had taken 9 online orders that week. Now that instance says "Orders and sales: not connected: Shopify, point of sale" and "Leads: not connected: lead forms, Quo, booking, messages", and the agents are told that a figure that is not connected is unknown.

Working it out is read-only. It reads the instance's settings, its sync runs, its webhook health and every system that has sent records of each kind, with when its newest one occurred. No vendor is called and no scope changes.

## What feeds what

Each set of figures (a **feed**) is fed by kinds of system. Each kind lists the connectors that count for it.

| Feed | Kinds of system that feed it |
| --- | --- |
| Orders and sales | Shopify (any storefront: Shopify, WooCommerce, BigCommerce, Wix, Squarespace, Etsy, Amazon, eBay, Whatnot, WatchTraderHub), point of sale (Square, Clover, Lightspeed, inventory and POS exports, Cin7, Acumatica JewelShop) |
| Leads | lead forms (custom forms), Quo (OpenPhone, RingCentral, Twilio), booking (Calendly, Acuity), messages (Meta, Gmail, IMAP, Outlook, Gorgias, Attentive) |
| Money list | every kind its sources read: the store and point of sale, lead forms, Quo, booking, messages, the books, CRM, repair tickets, quotes and custom orders, review sites, Google Analytics |
| Marketing return | ad platforms, Shopify, Google Analytics, email marketing |
| Custom deals | the lead kinds above, and quotes and custom orders (custom forms, DocuSign, QuickBooks, Xero, HubSpot) |
| Reviews | review sites (Google Business Profile, Judge.me, Yotpo, Trustpilot, Birdeye, Yext) |
| Online products | Google Analytics, Shopify |
| Appointments | booking (Acuity Scheduling, Calendly) |
| Audiences | Shopify (any storefront), point of sale, repair tickets |
| Returns | Shopify (any storefront), point of sale |
| Repairs | repair tickets (RepairShopr, inventory and POS exports, custom forms) |
| Gold buying | refiner statements; gold purchases sent to `POST /v1/events` count as connected by themselves |

| Vendors | purchase orders or supplier invoices (Cin7 Core, NetSuite, supplier invoice files) |

| Gift cards | a store or point of sale that reports gift cards (Shopify, Square, Lightspeed X-Series, point-of-sale and SFTP exports, Squarespace, WooCommerce, BigCommerce or Clover). The [gift card desk](gift-cards.md) also names the connected platforms that say nothing of gift cards |
| Website funnel | Google Analytics, a website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace) |
| Campaign sends | Mailchimp or Attentive (campaign sends that say who they reached) |

The labels use the store's own names where there is one: "Shopify" stands for any storefront, and "Quo" for any phone system. The lists live in `packages/retail/src/coverage.ts` (`SOURCE_GROUPS` and `FEEDS`), and a test checks that every connector named there exists and that each feed's event kinds are the ones its report reads.

## The states

Each connector that feeds a figure is in one of these states. A feed takes the best state among its connectors.

| State | Means | Shown as |
| --- | --- | --- |
| `not_connected` | Nothing that feeds it is turned on in `ENABLED_INTEGRATIONS` and syncing or taking webhooks, and no record of its kind has come in another way (such as `POST /v1/events`) within `COVERAGE_LOOKBACK_DAYS`. | "not connected: …", then the lookback ("A system that has sent nothing for it in the last 90 days counts as not connected.", or the silent system by name). No figure, not 0. |
| `not_synced` | A connector is connected, but it hasn't finished a sync, or no webhook delivery from it has been accepted. | "connected, not synced yet: …". No figure, not 0. |
| `sync_failed` | The connector's last sync failed. | "connected, last sync failed: …". The figures are shown if it has synced before, with that said. Otherwise none. |
| `stale` | The connector's last sync finished more than 24 hours ago, or twice the sync interval if that is longer. For a webhook connector, no delivery has been accepted in 7 days. These are the same rules as [readiness](deployment/instances.md#going-live). | "connected, sync stale: …". The figures are shown, with that said. |
| `synced` | It synced recently. | "connected and synced (Shopify), so a 0 is a real 0." |

A connector that finished its first sync before a restart still counts as synced, because the instance keeps its import checkpoint. Kinds that are still not connected are named too ("Also not connected: point of sale."), so a 0 from the store alone is not read as 0 in-store sales.

## Records sent another way

Records can come in without a connector: sent to `POST /v1/events`, or from an import. Each system that sent records of a feed's kinds counts as connected for that feed. Every such system counts, not only the one that sent the latest record. So a store that sells on both Shopify and Square has its website figures and website goals connected even when its last sale came from Square.

A system counts for `COVERAGE_LOOKBACK_DAYS` (default 90, 7 to 730) after its newest record of the feed's kinds. A system that has sent none of them in that time counts as not connected. Where its kind isn't otherwise connected, the line names it: "Also not connected: point of sale. Square's newest records are from 2026-08-19, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected." A feed nothing feeds says the rule: "A system that has sent nothing for it in the last 90 days counts as not connected." The same words go in `missing`. Each feed's coverage carries `silent` (the systems named, each with its newest record's time) and `lookbackDays`.

The lookback counts by when records occurred, up to the end of the day under way. A record dated later than that isn't counted.

`ENABLED_INTEGRATIONS` still decides for a connector that syncs or takes webhooks here. It is judged by its syncs and deliveries, never by its records, so a turned-on connector whose first sync failed stays "not synced" whatever came in another way. A system that isn't turned on can still count through its records, within the lookback.

How it is read: one read per coverage check, `eventSources` on the memory store. For every event type a feed reads, it gives each system that sent events of that type and the newest one's time. On Postgres that is a skip scan over the index `events_org_type_source_idx` (`organization_id, type, source, occurred_at desc`, migration `20261231000003_coverage_sources.sql`). It costs one index probe per type and system, never a pass over the events, however many a store has. It reads only names, types and times, which raw-data retention never clears, so a system still counts after its records' payloads are gone. The [durable history test](../packages/server/test/durable-history.test.ts) works coverage out before and after retention and checks it is the same. At most `COVERAGE_MAX_SOURCES` (2,000) type-and-system pairs are read, so a flood of made-up sources can't make coverage slow.

## How each report shows it

When a feed is `not_connected`, or `not_synced` with nothing synced before, every figure in its report is `null`. Its `status` is `not_connected` or `not_synced`, and its `text` is the coverage line. Settings stay as they are. Otherwise the report is served as worked out, and the coverage sentences go first in its `missing` list. This is the same pattern [marketing return](marketing-return.md) and [product performance](product-performance.md) already used.

A feed that compares two kinds of system (`needsEvery`, today only `catalog`, [catalog gaps](catalog-gaps.md): a website store against a point of sale or inventory system) is `not_connected` when either side is, whatever the other has, and its text names the missing side and says the connected one alone can't say. The money list's `catalog_unlisted` and `catalog_sold_out_online` sources (`MONEY_SOURCE_NEEDS_EVERY`) are null when either the storefront or the point of sale isn't connected, not only when both aren't. So is `channel_value` when either the ad platforms or the store and point of sale aren't: a channel's value-to-cost needs both its spend and its customers. A report with `status: no_data` from a connected, synced feed says it is a real 0 ("Review desk: 0 reviews in the last year.").

Each route also returns the feed's `coverage`: its state, the connected systems with their state and last time, the kinds not connected, the `missing` sentences and the text.

- `GET /v1/sales/pace`: the pace, fed by orders and sales.
- `GET /v1/leads` (its `summary`) and `GET /v1/leads/scorecard`: fed by leads.
- `GET /v1/money-list`: each source whose kinds are all not connected shows `opportunities: null` and `valueCents: null` and lists them under `notConnected`, so the list doesn't claim no lapsed customers when nothing could find one.
- `GET /v1/money-list/results` and the value report's `moneyList` line: when nothing the money list reads is connected, every figure is `null` and the text says so; otherwise each source whose kinds are all not connected and that had nothing marked or shown is listed under `notConnected` (`coverMoneyResultSources`), so it isn't read as actions that didn't work.
- `GET /v1/season`: the [season plan](season-plan.md), fed by orders and sales; with no ad platform connected, its ads figures and the ads step's value are `null` and `adsCoverage` says so, never $0 of spend. The money list's `season_prep` source reads the store and point of sale.
- `GET /v1/open-to-buy`: [open to buy](open-to-buy.md), fed by orders and sales (`open_to_buy`). With no sales system connected every figure is null with the not-connected line. With no stock system or website catalog connected (`stock`), beginning stock, weeks of supply, sell-through and aged stock are `null` and `stockCoverage` says so, never 0. With neither Cin7 Core nor NetSuite (`on_order`) connected and no purchase order in, on order is `null` and `onOrderCoverage` says "on order not read", never $0; connected and synced with nothing on order, it is a real 0. The money list's `otb_reorder` and `aged_stock` sources read the store and point of sale.
- `GET /v1/memo`: [the memo desk](memo-desk.md), fed by the systems that mark memo stock (`memo`: inventory_pos, sftp_exports and supplier_invoices, or memo events sent in). With none connected every figure is null with the not-connected line; with one connected and synced and nothing on memo, a real 0. With Google Analytics not connected, a piece's views are null and `viewsCoverage` says so, never 0.
- `GET /v1/customers/value`: [customer value](customer-value.md), fed by orders and sales (`customer_value`). With no sales system connected every figure is null with the not-connected line, never 0. Ad spend is its own feed (`ad_spend`, the ad platforms): with none connected, cost per new customer and every value-to-cost ratio are `null` and `adSpendCoverage` says "not known, not $0.00"; connected and synced, a month with no spend is a real $0. The money list's `channel_value` source needs both the ad platforms and the store.
- `GET /v1/pairings`: [pairings](pairings.md), fed by orders and sales; with no point of sale or inventory system connected, `stock` is `null` and `stockCoverage` says so, never "none out". Connected and synced with no sale, the text says so as a real 0. Whether a piece's page already shows its partner is fed by Shopify (`product_details`): not connected, `crossSellsAlreadyShown` is null and `pagesCoverage` says so, never 0. The money list's `pairing` source and the `ready_for_next_piece` audience read the store and point of sale.
- `GET /v1/review`: the [year review](year-review.md), each section on its own feed: sales and customers on orders and sales, leads on leads, custom work on custom deals, marketing on marketing, and reviews, returns and gift cards on theirs. A section whose feed isn't shown is withheld (every figure null with the not-connected line, never 0); one partly connected carries its `coverage` line. The Markdown prints the same lines.
- `GET /v1/goals`: [store goals](store-goals.md), each goal on its own feed: website sales and online revenue on a website store; store sales, total revenue, average order and repeat share on a website store or a point of sale; lead goals on the lead sources; deals won on the custom deal sources. A goal nothing feeds is `not_connected`, its figures, pace, trailing periods and gap `null` with the coverage words in `notConnected`, never 0; the brief's Goals section and ask say the same.
- `GET /v1/funnel`: the [website funnel](website-funnel.md), fed by Google Analytics and a website store. With neither connected the report is withheld. With no Google Analytics (or one never synced), sessions, product views and adds to cart are `null` with the coverage words, and so are the rates that need them and the splits (`splitsCoverage`), never 0; checkouts started and purchases stand from the website store. With no website store, they are Google Analytics' and `missing` says so. Connected and synced with nothing, the text says so as a real 0. The money list's `funnel_fix` source reads Google Analytics and the store.
- `GET /v1/prices`: [the price check](price-check.md), fed by the website store or the stock system (`prices`); with neither connected every figure is null with the not-connected line, never 0. Its metal values are fed by a metal price feed (`metal_prices`: Metals-API or nFusion): with none connected and no spot price in, every metal value is null and `metalCoverage` says "not connected", never $0, while the cost and margin flags stand. Its website details are fed by Shopify (`product_details`): not connected, `counts.madeKnown` is null and `detailsCoverage` says so, never 0. The money list's `price_fix` source reads the store and point of sale.
- `GET /v1/marketing/return`, `GET /v1/custom/funnel`, `GET /v1/reviews`, `GET /v1/appointments`, `GET /v1/audiences` (each segment whose own systems aren't connected, and its results when neither Mailchimp nor Attentive is), `GET /v1/returns`, `GET /v1/repairs`, `GET /v1/gold-buying`, `GET /v1/vendors`, `GET /v1/gift-cards`, `GET /v1/products/performance` and `GET /v1/catalog/gaps`.
- The [daily brief](daily-brief.md): each section is `null` and prints its coverage line, and the brief ends with "What is connected". Four sections are left out altogether instead: Today's appointments when no booking system is connected, Returns when neither a store nor a point of sale is, Gift cards when nothing that reports gift cards is, and Catalog gaps when either the website store or the stock system isn't.
- [Ask](ask.md): a question whose feed is not connected is answered `not_connected` or `not_synced` with the coverage line, and no 0.
- The [agent runtime](agent-runtime.md): every request starts with the coverage snapshot, and a report whose feed isn't shown is replaced by its coverage line.

If coverage can't be read, each report is served as it was before, with no coverage.

## Code

- `packages/retail/src/coverage.ts`: the groups, feeds and states, `instanceCoverage`, `coverageSnapshot`, `coverageMissing` and `withhold`.
- `packages/server/src/coverage.ts`: `createCoverageReader` (settings, sync runs, checkpoints, webhook health and every system each feed's records came from, within `COVERAGE_LOOKBACK_DAYS`), `coverReport`, `coverMoneySources`, `coverMoneyResultSources`, and the agent context.
