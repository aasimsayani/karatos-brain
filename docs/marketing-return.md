# Marketing return

Marketing return shows which marketing brings in sales, so a store can put its money where it works. For each channel and each ad campaign it gives the last 7 and the last 28 whole days against the period before each: ad spend, the orders and revenue the store can trace to the channel, return on ad spend (ROAS), cost per order, and for the platforms' own apps the leads that came through them, their cost and the lead desk's win rate.

It is worked out from what the connectors already read. There is **no new vendor scope**, and KaratOS **changes nothing**: no campaign, budget, bid or audience, and nothing is sent to anyone. The ad connectors' write actions (Google Ads, Meta Ads, TikTok Ads, [Pinterest Ads](integrations/pinterest_ads.md) and [Microsoft Advertising](integrations/microsoft_ads.md)) stay declared behind the [write gate](architecture/write-back.md) and turned down, as every outbound action is unless the instance turns it on and a named person approves it. Pausing or changing spend is done in the ad platform.

## Three kinds of figure, side by side

An order bought after a Google search, a Meta ad and a Klaviyo email can be claimed by all three. Marketing return keeps the figures apart and says which is which:

| Figure | What it is | Where it comes from |
| --- | --- | --- |
| **Store-observed** (`store`) | The store's own online orders, each credited to **one** channel from where its visit came from. Each order is counted once | `sale.completed` with its `attribution`, from the [Shopify](integrations/shopify.md) and [WooCommerce](integrations/woocommerce.md) connectors |
| **Platform-reported** (`platforms`, `platformClaims`) | What each platform says it brought in: its own conversions and their value, on its own attribution window. A claim that overlaps the other platforms' claims | `ads.campaign_reported` from Google Ads, Meta Ads, TikTok Ads, Pinterest Ads and Microsoft Advertising; `marketing.campaign_metrics_reported` from Klaviyo and Mailchimp |
| **Web analytics** (`analytics`) | Google Analytics 4's purchases and revenue by session source and medium | `analytics.traffic_reported` from [Google Analytics](integrations/google_analytics.md) |

Platform claims are listed one platform at a time and **never added up** as if they were separate sales. When they come to more than the store took online in the period, the report says so in words (`callouts.claimsOverlap`). The headline ROAS and cost per order are the store-observed ones; each platform's own ROAS sits beside them, labelled as the platform's.

## Where an order's visit came from

The storefront connectors keep, on each online order's `order.updated` and `sale.completed`, an `attribution` object with only what says where the visit came from, never who made it:

| Field | Meaning |
| --- | --- |
| `utmSource`, `utmMedium`, `utmCampaign` | The UTM tags, lowercased. A tag holding an `@` or anything but letters, digits and a few marks is dropped |
| `referrerHost` | The host of the site that sent the visit, without `www.` |
| `landingPath` | The path of the page the shopper landed on, without its query string. A path with an `@` in it isn't kept |
| `clickId` | The name of an ad platform's click parameter on the landing page (`gclid`, `gbraid`, `wbraid`, `fbclid`, `ttclid`, `msclkid`, `epik`, `twclid`, `li_fat_id`), never its value |
| `sourceName` | The storefront's own name for where the order was placed or where the visit came from |

- **Shopify** reads the order's `customerJourneySummary` (the last visit before the order, or the first when it is the only one) in the same orders query, under `read_orders`, which the connector already holds. A webhook's order uses its `landing_site` and `referring_site`. Point-of-sale orders carry none.
- **WooCommerce** reads its own order attribution (WooCommerce 8.5 and later, on by default) from the order's `_wc_order_attribution_*` meta; `(none)` counts as no tag. Other meta is never kept.

Each order is credited to one channel, in this order: an ad click ID (`gclid`, `gbraid`, `wbraid` are Google Ads, `ttclid` TikTok Ads, `epik` Pinterest Ads, `msclkid` Microsoft Ads, the others other paid ads); an email or text medium or source; the UTM source with a paid medium (`cpc`, `paid`, `display` and the like) as that platform's ads, or without one as search, social or another website; `fbclid` alone as social, since Meta adds it to unpaid clicks too; the referring site; and a visit with none of these as direct. An order with nothing at all is **unattributed**. `attributionCoverage` is the share of online orders over the 56 days read that carry where they came from; orders synced before the connectors kept attribution have none.

A campaign's store-observed orders are those whose `utmCampaign` is the campaign's name (case, spaces, dashes and underscores ignored) or its ID.

## Leads

On an instance with the [lead desk](lead-desk.md), `leadSources` lists the leads first seen in each period by the system they came through (Instagram, web form, Gmail), with leads won, the win rate (held back under 5 leads) and won revenue. Leads through Instagram, Messenger, WhatsApp and Facebook count under Meta Ads, and TikTok under TikTok Ads, with `spendPerLeadCents`: the channel's spend over those leads. Every message through those apps counts, from an ad or not, so the real cost of a lead from the ads is **at least** that figure, and the report says so.

A lead is won by what the lead desk counts as won, and that includes a custom order: one the store posts, or one QuickBooks Online writes when an invoice is made from an estimate. Quotes the [custom deal funnel](custom-funnel.md) reads from QuickBooks Online, Xero and HubSpot don't win a lead on their own; the funnel's `bySource` follows each lead source's custom deals from quote to deposit.

## Callouts

`callouts.text` says in plain words, over the last 28 days:

- **Best and lowest return**: the paid channels with the highest and lowest store-observed ROAS, among those with at least $100 of spend and 5 traced orders, when there are at least two.
- **Spend with no sales**: a paid channel with $100 or more of spend and no order traced to it, with what the platform itself claims beside it; and a campaign with $100 or more of spend, no order traced to it and no conversion reported by the platform either.
- **Return fell sharply**: a channel whose ROAS fell by half or more against the 28 days before, when both periods have enough spend and orders to judge.
- **The platforms' claims overlap**, as above.

Small samples are said, not hidden: a ROAS or cost per order resting on fewer than 5 orders carries `smallSample: true` and "only 3 orders, too few to judge" in words, and a channel under it isn't named best or worst.

## Spend running with no sales

When a paid channel has spent every day for `MARKETING_NO_SALES_DAYS` days in a row (7 by default), ending yesterday, with no online order traced to it, reasoning records a `marketing.spend_without_sales` signal for that channel once a day and raises a finding, `marketing.spend-without-sales` (`rec_marketing_spend_without_sales_<channel>_<day>`), with the spend over those days as what it would save. It cites the ad rows it counted, says that KaratOS changes no spend, and names the platform where it is changed. The [daily brief](daily-brief.md) lists it under anything unusual. It runs with the marketing department.

It stays quiet while no online order over the 56 days read says where its visit came from, since then no channel could have an order traced to it. [Threshold calibration](thresholds.md) suggests `MARKETING_NO_SALES_DAYS` from the store's own dry spells that ended in a sale.

## Missing and partial data

The report reads what synced and never estimates a missing figure. `status` is `no_data` when there is no ad spend, online order or email campaign at all, and `no_spend` when there are orders or email but no ad connector reports spend. `missing` says in words what is absent or partial: no ad connector, no storefront orders, orders without attribution, no Google Analytics (and when GA4 withheld rows below its privacy threshold), no email tool, no lead desk, ad, order or email rows that couldn't be read, and a read that hit its cap. A channel without an ad connector shows `spendCents: null`, not zero.

Each ad platform revises a day's figures after the fact; the latest row the connector read for a campaign and day is the one counted. Days are the store's days in `STORE_TIME_ZONE`, and an ad row is counted on the account's own day.

When no ad platform, storefront, Google Analytics or email tool is connected, or none has synced, `status` is `not_connected` or `not_synced` and every figure is `null` ([Not connected, never 0](coverage.md)). Otherwise what is not connected goes first in `missing`, in the same words as the rest of the instance. The route returns the feed's `coverage`.


## Where it shows

| Where | What |
| --- | --- |
| `GET /v1/marketing/return` | The whole report as `{ marketing }`. Instance key only; the support key gets 403 |
| [Daily brief](daily-brief.md) | **Marketing return, weekly** on the store's first open day of the week: last 7 days against the 7 before, the last 28 days by channel, and the callouts; one line on the last 7 days on other days (`brief.marketing`). Left out when no ad or email tool has synced |
| [Ask](ask.md) | "Is our advertising working?", "Which ads bring sales?", "What's our ROAS?", "What's our cost per lead?": a question naming ads, advertising, marketing, campaigns, UTMs, ROAS, ad spend or a cost per order, lead or sale, with ad spend, ad-traced orders and their revenue as cited facts |
| [Slack agents](agent-runtime.md) | A request about ads, campaigns, ROAS or marketing spend gets the report as context |
| [Dashboards](dashboards.md) | The `ad_spend` and `ad_reported_sales` measures, by system and over time |
| [Customer value](customer-value.md) | The same visit credit on each customer's first order, followed for a year and more: each channel's cost per new customer and its 365-day value-to-cost beside its first-order-only ratio, so a channel whose customers come back isn't judged on their first order alone. "Which channel brings the best customers?" goes there, not here |

## Reading it

```
GET /v1/marketing/return
Authorization: Bearer <instance key>
```

`marketing.last7` and `marketing.last28` each hold `current` and `previous`, a period with `totals` (spend, online orders and revenue, orders that carry attribution, orders and revenue traced to paid channels with spend, the store's paid ROAS and cost per paid order, leads and leads won), `channels` (each with `spendCents`, `clicks`, `store`, `platforms`, `analytics`, `leads` and its `campaigns`, the 25 with the most spend), `leadSources`, `platformClaims` and a `citation` of the events behind it. `callouts`, `noSales`, `attributionCoverage`, `sources`, `settings`, `basis` (what each kind of figure means), `missing`, `notes` and `text`, the report in words, sit beside them.

## Limits

- Store-observed figures are last-touch on the storefront's own record of the visit. An order bought on a second device, after a phone call or in the store has no visit to trace, so ads that start a sale finished elsewhere look worse than they are; the platforms' claims are shown beside them for that reason.
- ROAS here is first orders and repeat orders alike, in the 7 and 28 days read. What a channel's new customers go on to spend over a year is [customer value](customer-value.md)'s.
- Ad platforms without a spend connector (X, LinkedIn and the like) show their orders under other paid ads with no spend, so no ROAS.
- Pinterest keeps campaign analytics for 90 days, so Pinterest Ads spend starts 90 days before the connection, and its days are UTC. Microsoft Advertising's days are in the report time zone the connection names (Pacific time unless set), and the store's orders are in the store's time zone, so a day's spend and orders can sit a few hours apart.
- Email and text revenue is the email tool's own claim for campaigns sent in the period, beside the orders the store traced to email and text.
- Orders before the connectors kept attribution have none, so the first weeks after an upgrade show more unattributed orders.
- The report reads 56 days, longer than the default raw-data window (`RAW_RETENTION_DAYS`, 30). When retention clears an ad row, an order, an analytics row or an email campaign's figures, it keeps the fields the report reads (amounts, counts, days, campaign and account ids and names, channels, and an order's attribution), so the earlier weeks don't fall away; see [durable history](architecture/data-retention.md#durable-history). Events cleared before durable history kept nothing and count as unreadable.

## Code

`packages/retail/src/marketing-return.ts` (the report, pure), `packages/server/src/marketing-return.ts` (reading it from the store, the rule and the agents' context) and `packages/connectors/src/shopify/attribution.ts` (what the storefront connectors keep).
