# Sales pace

Sales pace tells a store each day how its online sales are going against what is normal for it, and which sales could still be won back. It answers three questions:

1. **Are we on pace?** Today so far and this week so far, against the same weekday and the same part of the week over the last 8 weeks, and against the same day and week a year earlier when the history reaches that far. Online comes first, and every other channel and all channels together are shown too.
2. **What can we recover?** Abandoned checkouts, orders still waiting on payment, pieces shoppers keep adding to their carts without buying, and best customers who have gone quiet.
3. **What is moving?** The best sellers and the pieces whose sales dropped, beside their stock, so a fast seller running low and a slow piece with stock both show.

It only reads what the instance has synced and never estimates a missing figure. **Every item is a suggestion. KaratOS sends nothing**: no email, text, draft order or discount. Anything it could do for the store stays behind the [write gate](architecture/write-back.md) and a named person's approval, as every outbound action does.

## Pace

A sale is a `sale.completed` event, dated by when it happened, on the store's calendar in `STORE_TIME_ZONE`. Returns aren't part of pace; the [daily brief](daily-brief.md) counts them on their own day.

- **Today** is from local midnight to now. Its normal is the same weekday in each of the last 8 weeks, cut at the same time of day, so a morning is compared with mornings. A day that is over is compared whole.
- **This week** is from Monday to now, against the same stretch of each of the last 8 weeks.
- **Last year** is the same weekday 52 weeks back (364 days, so a Friday is compared with a Friday), cut the same way, and the same part of that week.
- A week only counts toward the normal when it is on or after the first sale the instance has, so a store that started syncing three weeks ago has a three-week normal, not an eight-week one with five empty weeks in it. Last year is shown only when the history reaches back that far.

For each, the report gives the orders, gross, average order, and how many orders came from new customers, returning customers and guests. A customer is new when they have no earlier purchase in the last 1,096 days of sales read, in any system: references [identity matching](departments/README.md#customers-waiting-on-a-reply) links to the same person count as one customer. An order with no customer is a guest's.

Each comparison has a status:

| Status | When |
| --- | --- |
| `not_enough_history` | Fewer than 3 of the baseline weeks are in the history. No percentage is given |
| `ahead` | At 110% of normal or more |
| `on_pace` | From 90% to 110% |
| `behind` | Below 90% |
| `well_below` | Below `SALES_PACE_ALERT_PERCENT` (50% by default), when a normal day has at least 3 orders by this time |

A normal with no sales at all is never `behind`: anything sold is `ahead`, and nothing sold is `on_pace`.

### The alert

When online sales today are `well_below` normal, reasoning raises one finding a day, `sales.online-pace` (`rec_sales_pace_online_<day>`), and records a `sales.pace_below_normal` signal for the online channel, once. The finding says how far below normal sales are, with the orders and gross behind it, and suggests checking the site, checkout and payments, and that ads and emails went out. It cites the sale events it counted. The daily brief lists it under anything unusual.

The 3-order floor keeps a quiet store from being alerted every time one order is late. Set `SALES_PACE_ALERT_PERCENT` lower for fewer alerts or higher for earlier ones. [Threshold calibration](thresholds.md) suggests a value from the store's own days.

## Recoverable sales

| List | What is in it | Read from |
| --- | --- | --- |
| Abandoned checkouts | Checkouts started in the last 7 days, not completed, with a total above zero. `recoveredSince` counts those completed since, or whose customer bought afterward | `checkout.abandoned`, each checkout at its latest version. Only [Shopify](integrations/shopify.md) reports these |
| Orders waiting on payment | Orders placed in the last 14 days whose latest state is pending, authorized, partly paid, unpaid, on hold or awaiting payment, and not cancelled, with no sale recorded for them | `order.updated`, each order at its latest version |
| Added to cart, not bought | Pieces added to carts at least 3 more times than they were bought in the last 7 days | `analytics.product_views_reported` from [Google Analytics](integrations/google_analytics.md) |
| Lapsed best customers | Customers who spent $5,000 or more across the sales read and haven't bought in `VIP_LAPSED_DAYS` (365 by default) | `sale.completed`, linked across systems by identity matching |

Each list shows its 10 largest items, with how many qualified in all and their value. Each item carries the event it came from and a suggested next step. A lapsed best customer's suggestion is a personal note or an invitation, if they agreed to hear from the store; clienteling's lapsed-VIP rule is the one that checks marketing consent.

Abandoned checkouts and carts say `available: false` when nothing of their kind synced in their window, which usually means the source isn't connected, and the answer in words leaves them out rather than reporting zero.

## Movers

- **Best sellers** are the 10 SKUs with the most units sold in the last 28 days, then by revenue, each with the 28 days before for comparison.
- **Dropped** are SKUs that sold at least 3 in the 28 days before and half that or fewer since.
- Each mover has its stock on hand and how many days that lasts at its pace. One with 1 or none left, or under 14 days of cover, is `running_low`; one with stock that is selling slower than before is `slow_with_stock`.
- **Slow with stock** lists pieces on hand that haven't sold in `INVENTORY_AGED_DAYS` (270 by default), the same limit as the aged-stock rule, largest value on hand first. A piece that has never sold is listed only once the history reaches that far back and it has been seen that long.

Stock comes from the latest `product.updated` variant, `inventory.counted` or `inventory.received` for each SKU in the last year.

## Reading it

`GET /v1/sales/pace?date=YYYY-MM-DD` needs the instance API key. The support key gets 403, because it holds business data. With no `date`, it is today so far. A past day is read as a whole day. A day after today in the store's time zone, or one that isn't a day, gets 400. The route only reads.

The response is `{ "pace": { ... } }`:

- `date`, `timeZone`, `asOf`, `generatedAt`, `dayComplete` and `status`: `ok`, `partial` (more than 50,000 sales in one read, so figures are a floor), or `no_data` when no sale has synced.
- `channels`: `all` first, then online, then every other channel. Each has `today` and `week`, each `{ from, to, current, normal, lastYear, share, status }`. `current` and `lastYear` are `{ orders, grossCents, averageOrderCents, newCustomerOrders, returningCustomerOrders, guestOrders, citation }`; `normal` is `{ weeks, orders, grossCents, averageOrderCents, fullGrossCents? }`, where `fullGrossCents` is a normal whole day or week, to show where today could end up. `share` is current gross over normal gross.
- `alert`: the online alert, or null.
- `recoverable`: `abandonedCheckouts`, `unpaidOrders`, `highIntent` and `lapsedBestCustomers`, each `{ items, count, valueCents, partial }`.
- `movers`: `bestSellers`, `dropped`, `slowWithStock` and `stockKnown`.
- `settings`, `notes` and `text`, the same report in words.

The same report reaches people in three other ways:

- **The daily brief** has a sales pace section for the day it covers, worked out as of the end of that day. See [the daily brief](daily-brief.md).
- **Asking** "how are online sales today?", "are we on pace?", "any abandoned checkouts?" or "what are the best sellers?" through [`/v1/ask`](ask.md) or the Slack `ask` command answers with the pace for the day the question names, today by default.
- **Dashboards** have `abandoned_checkouts` and `abandoned_checkout_value` measures for any period. See [dashboards](dashboards.md).

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `SALES_PACE_ALERT_PERCENT` | `50` | Percent, 10 to 90, of a normal day's online sales by the same time of day below which the alert is raised |
| `INVENTORY_AGED_DAYS` | `270` | Days without a sale before a piece with stock is listed as slow |
| `VIP_LAPSED_DAYS` | `365` | Days without a purchase before a best customer is listed as lapsed |

## Limits

- **Abandoned checkouts come from Shopify only.** WooCommerce, BigCommerce, Wix, Square and the other storefronts aren't read for them, because their APIs either don't offer them or need access the connectors don't ask for. Shopify's need no scope beyond `read_orders`, but do need the app's protected customer data access; without it, the stream is skipped and the list is unavailable. A checkout's recovery link, email, phone and addresses are never read, so the store follows up from Shopify itself.
- **Carts are per piece, not per shopper.** Web analytics gives adds to cart and purchases for each piece, not who added them, so there is no list of shoppers to contact.
- **New and returning** reach back 1,096 days, so a customer whose last purchase was before that counts as new.
- **Today is cut by time since local midnight.** On a day the clocks change, today's cut is an hour off from the weeks before.
- **Calibration uses whole days.** The alert judges part of a day, which swings more, so the suggested percent can be stricter than the live alert needs.
- **Lapsed best customers aren't checked for consent here.** The suggestion says to reach out only if they agreed to hear from the store.

## Code

- [`packages/retail/src/sales-pace.ts`](../packages/retail/src/sales-pace.ts) holds `buildSalesPace`, a pure function from events to the report, `paceAnswer` for the brief and answers, and `dailyPaceShares` for calibration.
- [`packages/server/src/sales-pace.ts`](../packages/server/src/sales-pace.ts) holds `readSalesPace`, which reads the events through `eventsBetween`, and `salesPaceReasoner`, the alert rule.
- The Shopify `checkouts` stream is in [`packages/connectors/src/shopify`](../packages/connectors/src/shopify).
