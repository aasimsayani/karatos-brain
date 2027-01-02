# Departments

Brain A covers a jewelry business one department at a time. Each department is a module in [`@karatos/retail`](../../packages/retail) that brings four things:

1. **Events** it owns, each with a payload schema. A payload that doesn't match is dead-lettered with the exact problem, never half-stored.
2. **Normalizers** that turn events into entities (customers, products, repair tickets and so on).
3. **Extractors** that turn events into signals in shared memory.
4. **Reasoners** that read signals from any department and raise recommendations with confidence, expected impact and provenance.

Retail comes first. Manufacturing is its own package, [`@karatos/manufacturing`](../../packages/manufacturing), built on the same contract; its departments are [bench jobs](bench.md) and [production planning](production.md), which costs each piece and plans the bench from what bench jobs records.

## Turning departments on

Set `ENABLED_DEPARTMENTS` on the instance to a comma-separated list of ids. Leave it empty to run all of them. An unknown id stops the instance at startup with the list of valid ids.

```
ENABLED_DEPARTMENTS=sales,inventory,clienteling,repairs,bench
```

A department's events are only validated when it is enabled, and departments that read other departments' signals (compliance, finance) need those departments enabled to have anything to read.

## Retail departments

| Id | Department | Events it owns | What it raises |
| --- | --- | --- | --- |
| `sales` | Sales and POS | `sale.completed`, `sale.returned` | SKUs returned 25% of the time or more (once 4 or more have sold); online sales today well below a normal day by the same time (`SALES_PACE_ALERT_PERCENT`; see [sales pace](../sales-pace.md)) |
| `inventory` | Inventory and Merchandising | `inventory.received`, `inventory.adjusted`, `inventory.counted` | Pieces unsold for 270 days (`INVENTORY_AGED_DAYS`), with their gold melt value; reorders when 1 or fewer are left and 2 or more sold in 60 days; items whose stock counts disagree between systems (see [checking stock counts agree](#checking-stock-counts-agree)). On an instance, [open to buy](../open-to-buy.md) plans how much to buy by category and month from the same counts and sales, at cost, and [the memo desk](../memo-desk.md) reads receipts marked on memo (`onMemo`, with the optional `memoVendor`, `memoDate` and `memoDueAt`) to say which memo pieces to buy, extend or send back |
| `clienteling` | Clienteling and CRM | `customer.profile_updated`, `customer.occasion_recorded`, `wishlist.item_added` | Birthdays and anniversaries within 21 days (`OCCASION_LEAD_DAYS`; only for customers who consented to marketing), with their wish list; VIPs with $5,000+ lifetime spend and no purchase in a year (`VIP_LAPSED_DAYS`); missed calls in the last 7 days nobody has returned (`MISSED_CALL_DAYS`); customers whose message has had no answer on any channel for 4 of the store's open hours (`STORE_HOURS`, `AWAITING_REPLY_HOURS`), a past buyer on their own with what they have spent (see [customers waiting on a reply](#customers-waiting-on-a-reply)). On an instance, with the [appointment desk](../appointment-desk.md#the-rule): a kept bridal or custom consult with no quote, sale, answer or later booking after 2 days (`clienteling.consult-follow-up`), also run with custom orders alone [Audiences](../audiences.md) read the same profiles, occasions and wish lists, with sales, repairs and consent, into campaign segments to export; KaratOS sends nothing |
| `repairs` | Repairs and Service | `repair.received`, `repair.status_changed` | Repairs past their promised date; pickup reminders after 30 days ready (`REPAIR_PICKUP_REMINDER_DAYS`); a final-notice review after 180 days (`REPAIR_UNCLAIMED_DAYS`). The [repair desk](../repair-desk.md) follows the same tickets, with RepairShopr's, by stage, turnaround, pickups and revenue, and links to these recommendations rather than raising its own |
| `custom_orders` | Custom and Special Orders | `custom_order.created`, `custom_order.stage_changed`, `custom_order.payment_received`, `custom_quote.sent`, `custom_quote.status_changed` | Orders stuck 14 days in one stage (`CUSTOM_ORDER_STALLED_DAYS`); orders due within 7 days (or overdue) that haven't reached finishing; balances due when ready; quotes with no answer after 3 days (`CUSTOM_QUOTE_FOLLOWUP_DAYS`). Quotes feed the [custom deal funnel](../custom-funnel.md) |
| `appraisals` | Appraisals | `appraisal.completed` | Insurance appraisals more than 3 years old |
| `buying` | Buying, Vendors and Memo | `memo.received`, `memo.settled`, `purchase_order.created`, `purchase_order.received` | Memo goods due back within 14 days (`MEMO_WARNING_DAYS`; pay if sold, return if not); late purchase orders. The [vendor desk](../vendor-desk.md) reads the same orders, with the books' and the supplier invoices', for each vendor's lead time, fill rate, invoice accuracy and reliability |
| `metals` | Metals and Gold Buying | `metal.price_updated`, `gold_purchase.completed` | Spot moves of 5% or more, with the pieces affected (each piece is checked against its metal value, cost and target margin by [the price check](../price-check.md), which uses the same move); gold bought at more than 85% of melt. On an instance, [the gold buying desk](../gold-buying-desk.md) reads the same purchases (with an optional `lot`, the refiner lot the metal went into), refiner settlement lines and spot for the buy margin, metal on hand past `GOLD_HOLD_DAYS`, the realized margin and payable by refiner, and the compliance facts, with the same 85%, 90% and 5% lines |

| `marketing` | Marketing | `campaign.sent`, `campaign.sale_attributed` | After 14 days, campaigns returning 3x or more (repeat them) or less than 1x (rethink them). On an instance, with the [review desk](../review-desk.md#the-rules): a 1 or 2 star review unanswered 2 days (`reviews.low-rating-unanswered`) and an average rating 0.3 or more below the 30 days before (`reviews.rating-drop`) |
| `finance` | Finance | `bank.transaction_imported`, `bank.account_updated`, `accounting.invoice_updated`, `accounting.record_deleted` | Cash sales over 30 days, from 3 days old (`CASH_DEPOSIT_LAG_DAYS`), that are more than 5% (and $200) above cash deposits; $500 or more in US dollar invoices 30 days or more past due (`INVOICE_OVERDUE_DAYS`). Keeps each bank account's balance (`bank.balance`) and each invoice with what is still owed (`receivable.invoice`, or `receivable.removed` once deleted) as signals for the console. Matches payment processors' payouts to the sales they pay for and raises payouts that are short, missing or late (see [matching payouts to sales](#matching-payouts-to-sales)) |
| `compliance` | Compliance | none, it reads other departments | IRS Form 8300 for cash over $10,000 in 24 hours, with the 15-day deadline; possible structuring across 30 days; gold bought from the public without seller ID |

## Manufacturing departments

| Id | Department | Events it owns | What it raises |
| --- | --- | --- | --- |
| `bench` | Bench Jobs | `bench_job.opened`, `bench_job.stage_recorded` | Jobs in one stage past its limit (`BENCH_STAGE_LIMIT_DAYS`); jobs the store's own stage times say will miss their promised date; stages and jewelers whose work quality control sends back 20% of the time or more; jobs that lost more metal than the tolerance (`BENCH_METAL_LOSS_PERCENT`), valued at spot. Reads repair tickets' and custom orders' promised dates, and custom orders' own stages (see [bench jobs](bench.md)) |
| `production` | Production Planning | none, it reads bench jobs | Pieces whose labor (`BENCH_LABOR_RATE`) and metal come to more than 60% of their repair estimate or custom order quote; an alloy or jeweler whose metal loss rate over the last 30 days is a point or more above the 90 days before, valued at melt; jewelers, or the whole bench, with more work queued than their hours (`BENCH_DAILY_HOURS`) over the next 7 days, and the promises it pushes late (see [production planning](production.md)) |

Compliance recommendations are reminders for the owner, not legal advice. State rules for secondhand dealers and unclaimed property differ, so those recommendations say to follow the state's rules rather than naming a period.

## How departments feed each other

These links already exist, and each one makes both departments more useful than they'd be alone:

- **Sales → inventory:** sell-through drives aged-stock and reorder recommendations.
- **Sales → clienteling:** lifetime value finds lapsed VIPs. On an instance, [customer value](../customer-value.md) uses the same VIP line (`VIP_LIFETIME_CENTS`) and lapsed rule (`VIP_LAPSED_DAYS`) to count the store's customers by tier and to give each acquisition channel's VIP share, as counts and dollars.
- **Sales → compliance and finance:** cash payments drive Form 8300, structuring and deposit checks.
- **Metals → inventory:** spot prices value aged gold pieces at melt.
- **Store systems → inventory:** each system's stock count of an item is checked against the others'.
- **Metals → gold buying:** spot prices check what was paid for gold bought from the public.
- **Clienteling → sales:** wish lists appear in occasion reminders.
- **Every channel → clienteling:** texts, calls, DMs and email from the same customer are linked by their references, and to their orders, so an answer on any channel counts and a waiting buyer is raised first.
- **Payments → finance:** each processor's payouts are matched to the sales, refunds and fees they cover.
- **Repairs and custom orders → bench:** a bench job takes its promised date from the ticket or order it is for, and custom orders' stages teach the store's typical bench times.
- **Metals → bench:** spot prices value metal lost at the bench.
- **Bench, repairs and custom orders → production:** bench minutes and weighings cost each piece against its repair estimate or custom order quote, show the shop's loss trends, and plan open work against the bench's hours on the store's working days.

See [compounding value](../vision/compounding-value.md) for why these links matter more as departments are added.

## Adding a department

1. Create `packages/retail/src/departments/<name>.ts` exporting a `DepartmentModule` (or, for a manufacturing department, a file in `packages/manufacturing/src`).
2. Give every event a zod schema. Event types must be unique across departments; `combineDepartments` refuses duplicates.
3. Use the helpers in `department.ts` (`entityFrom`, `signalFrom`, `latestBySubject`, `recommend`) so recommendation ids are stable per day and confidence stays explicit.
   Give each recommendation a dollar `impact` with `estimate` when its number can be worked out from the store's data and `ASSUMPTIONS`; leave it out when it can't.
4. Add it to `RETAIL_DEPARTMENTS` in `src/index.ts` (`MANUFACTURING_DEPARTMENTS` in manufacturing's).
5. Write tests in `packages/retail/test/departments.test.ts` for each rule: the case that fires, the case that doesn't, and its edges. Coverage must stay above the thresholds in `vitest.config.ts`.
6. Add a row to the table above.

## What each recommendation is worth

A recommendation can carry an `impact`: what acting on it is worth, in cents. Its `kind` says how the money comes back:

- `makes`: profit on new sales, after the cost of the goods. A sale price is never counted as if it were profit.
- `saves`: a cost cut, such as a year of carrying cost on stock that finally sells.
- `protects`: money owed or at risk that the action keeps, such as a balance collected at pickup.

Each has a likely amount and a low to high range, and a `basis` that says how it was worked out with the figures used, so an owner can check it. `estimate` works the figure out three times, with every planning figure in `ASSUMPTIONS` at its low, likely and high value. The store's own numbers win where it has them: an occasion reminder uses that customer's own average order once they have bought before.

The likely values in `ASSUMPTIONS` are the same as the defaults of the payback estimate on the website. They are starting points; as KaratOS learns how each business works, its own figures replace them.

A recommendation with no honest number carries no `impact`: compliance reminders, late purchase orders, stalled custom work, late or unclaimed repairs, metal price falls, stuck, late or reworked bench jobs, and an overloaded bench (whose summary says what the hours over cost, which is what acting costs, not what it brings back). The pipeline drops an `impact` that doesn't add up (amounts out of order, not whole cents, or no basis) and keeps the recommendation. Postgres keeps it in `recommendations.impact`.

| Reasoner | Kind | Worked out as |
| --- | --- | --- |
| `inventory.aged-stock` | saves | Cost on hand times a year's carrying rate |
| `inventory.reorder` | makes | A month of sales at the last 60 days' pace, times margin |
| `inventory.selling-out` (one piece) | makes | A month of sales at the last 28 days' pace, times 50%: a strong seller with under `PRODUCT_COVER_DAYS` of cover, from [product performance](../product-performance.md#the-selling-out-rule). A piece the reorder rule raises is left to it |
| `inventory.catalog-gap` (one piece) | makes | Its stock at retail times the chance of an online sale within 30 days (5%, or the store's own online sell-through once it has 20 online sales in 28 days): a piece worth `CATALOG_GAP_MIN_CENTS` or more in stock but not on the website for 7 days, from [catalog gaps](../catalog-gaps.md#the-catalog-gap-rule) |
| `inventory.stock-agreement` (one item) | protects | The pieces the counts disagree by, at the cost of the latest receipt, when one is known |
| `clienteling.upcoming-occasions` | makes | Occasion sale rate times average order times margin |
| `clienteling.lapsed-vip` | makes | Win-back rate times their average order times margin |
| `clienteling.missed-calls` | makes | Callers times close rate times average order times margin |
| `clienteling.awaiting-reply` (a past buyer) | makes | Close rate times their average order times margin |
| `clienteling.awaiting-reply` (everyone else) | makes | Customers waiting times close rate times average order times margin |
| `sales.high-return-rate` | saves | Returns so far times the cost of handling one |
| `finance.cash-deposits` | protects | Cash taken with no matching deposit |
| `finance.overdue-receivables` | protects | Past-due balance times the share follow-up collects |
| `finance.payout-match` (short, failed, unrecorded, missing) | protects | The shortfall, or the sales never paid out, in US dollars only |
| `appraisals.insurance-update` | makes | Update fee times the share who take one |
| `repairs.follow-up` (pickup) | protects | The repair estimate |
| `custom-orders.progress` (balance) | protects | The balance still due |
| `buying.memo-due` (unsold) | protects | The memo cost owed if it runs past due |
| `buying.watch-wanted` | makes | Dealer margin on the lowest US dollar ask |
| `metals.price-move` (rise) | makes | Added metal value of pieces with a weight. [The price check](../price-check.md) lists each piece behind it with its corrected price; its value (margin recovered on forecast units) is a different measure and is never added to this one |
| `metals.buy-margin` | saves | Paid above 85% of melt |
| `bench.metal-loss` | protects | Metal lost above the tolerance, at its melt value at the latest spot |
| `production.labor-cost` | saves | Labor and metal above 60% of the repair estimate or custom order quote |
| `production.loss-trend` | protects | The rise in loss rate times the last 30 days' metal issued, at melt value at the latest spot |
| `metals.refiner-assay` | protects | Short fine metal at the settlement's own rate |
| `metals.refiner-payable` | makes | The lot at a fair share of spot, less what it paid |
| `marketing.campaign-return` | makes or saves | One more run of a winner, or the loss of a loser not repeated |

## Matching payouts to sales

Finance reads the payment connectors' records without owning them, so a connector's record is never dead-lettered by these rules. The connectors write every processor in the same types:

| Event | What it is | Kept as |
| --- | --- | --- |
| `payout.updated` | A payout or settlement batch: what was paid, when, its status, and any sales, refunds and fees reported with it | `payout.record`, one per payout |
| `balance.transaction_recorded` | A line of a payout: a sale, refund, fee or adjustment (Stripe, Klarna, Aurora Payments, Amazon settlements) | `payout.line`, with what it adds to its payout |
| `payment.charge_updated`, `payment.refund_updated` | A charge or refund; Authorize.net's say which settlement batch paid them | `payout.line`, for a processor whose charges name their batch |

Each payout is matched to the lines that name it. Stripe's lines don't name a payout, so each goes to the first payout in its currency made on or after the day it came available. A payout with no lines is checked against the sales, refunds and fees it reports itself (Affirm, Aurora Payments, Authorize.net). `finance.payout-match` then raises:

- **Short:** a paid payout more than the larger of $1 and 0.5% under its sales less refunds and fees. A payout paid over is the processor's loss, not the store's.
- **Missing:** a payout that failed or was canceled; lines that name a payout with no record, once that payout is due (the connector may have dead-lettered it); and sales in no payout more than 30 days past their processor's schedule.
- **Late:** sales in no payout past their processor's schedule, and a payout still pending or open past when it normally lands. Money paid out late isn't lost, so these carry no dollar figure.

A processor's schedule is the days after a sale is captured (for Stripe, after it comes available) by which it normally pays: Stripe, Authorize.net and Aurora Payments 4, Affirm 7, Klarna 10, and 7 for any other. These are in `PAYOUT_SCHEDULE_DAYS`. Payouts and sales more than 90 days old are left alone. Each recommendation's id carries the payout, or the processor and currency, so a run on the same day raises the same one, and a record read twice, or a newer version of it, counts once.

What the records allow, and what they don't:

- Square, Afterpay, Clover and Sola Payments write charges but no payouts, so their sales aren't matched. A sale is only called late or missing for a processor and currency whose payouts KaratOS reads.
- Stripe lines carry no payout id, so Stripe matching assumes automatic payouts that sweep the whole available balance. Manual payouts, reserves or a negative balance can make a Stripe payout look short; its recommendations carry lower confidence. The first Stripe payout seen has no known start, so it isn't judged.
- Authorize.net reports no fees on a batch (they are billed monthly), so its batches are matched to charges less refunds. Klarna's totals carry holdbacks and debt, so a Klarna payout is only checked against its lines.
- An Amazon settlement comes from its settlement report, with every amount in it as a line (sales, refunds, fees, reserves), so its lines add up to its total and it is checked against them. Amazon settles every week or two, on its own schedule, and its report appears once the settlement closes.
- Lines are matched to the processor's own charge and capture ids, with Klarna's order reference and the store's own reference kept on each line. A POS sale (`sale.completed`) carries no processor id, so a payout isn't tied to it directly.
- A payout isn't judged against lines in another currency, since there is no rate to convert them; a short payout in another currency is raised in its own money with no dollar figure.
- Like every rule, matching sees the most recent signals in the reasoning window. A payout whose record fell out of the window can make its lines look unrecorded until the next sync reads it again.

## Checking stock counts agree

Inventory reads every system's stock counts and checks that systems counting the same item agree. The connectors write them in two types:

| Event | Systems | Kept as |
| --- | --- | --- |
| `inventory.counted` | Katana, Acumatica JewelShop, Cin7 Core, NetSuite, Business Central and Dynamics NAV (a whole count per item), Square, Clover, Lightspeed (X-Series and R-Series), BigCommerce, WooCommerce, Wix, Etsy, eBay, Squarespace, Whatnot, WatchTraderHub, and the POS export's stock file | `inventory.stock_level`, one per system, item and place counted (a location, or for Cin7 Core a location's bin and batch) |
| `product.updated` | Shopify, whose variants carry the quantity Shopify has across its locations | `inventory.stock_level`, one per variant, for a system that writes no counts of the item |

Items are matched by SKU, read without case, spaces, dashes (any kind) or underscores, so `rg-1001`, `RG 1001` and `RG_1001` are one item. A SKU a connector makes up for a record that has none (such as `shopify-variant-…` or `katana-variant-…`) is left out, since no other system knows it.

Each system's places are added up, so a total is compared with a total: Katana's two locations against Shopify's quantity, or Cin7 Core's bins against Acumatica's warehouses. Each system names its places in its own terms, so places aren't matched across systems. `inventory.stock-agreement` then raises an item when the systems' totals differ by more than 5% of the larger, rounded down, so any difference counts under 20 on hand. One recommendation names every system with its count and when it held. With three or more, when all but one agree, it names the one that is out. When five or more items, and half or more of those the same systems all count, disagree at once, they are raised once, for the systems, as that usually means they count different locations or one has stopped syncing. These figures are `STOCK_TOLERANCE_SHARE`, `STOCK_SYSTEMIC_MIN_ITEMS` and `STOCK_SYSTEMIC_SHARE`.

Counts are compared only when they held within 24 hours of each other (`STOCK_COMPARABLE_HOURS`), and are left alone once last known more than 7 days ago (`STOCK_LOOKBACK_DAYS`). When a count held depends on where it came from:

- A store system's count (any `inventory.counted` but the POS export's) holds from the time the system gives it until that system was last read, since these connectors read every count each pass and store one again when it changes.
- A row of the POS export holds on its own date only, since a later export may simply leave an item out.
- A Shopify quantity holds when it was read. Shopify doesn't change a product's update time when only its stock moves, so a product read again unchanged is a duplicate and its quantity grows older until the product changes.

A system whose places were counted more than 24 hours apart has no total for that item, and the systems compared are the latest ones that all held within 24 hours of each other. Each recommendation's id carries the item's SKU as matched, or the systems, so a run on the same day raises the same one, and a count read twice, or a newer count of the same place, counts once.

What the records allow, and what they don't:

- Gem Logic's products carry no quantity, and Amazon's warehouse counts are of stock in Amazon's own warehouses, which no other system counts, so neither is compared. The quantity a seller-shipped Amazon listing offers is counted at `amazon:location:merchant` and is compared, like an eBay or Etsy listing's: a piece sold in the store and still offered on Amazon shows as the two disagreeing. An item only one system counts isn't raised.
- A system that counts only some of the store's locations, such as a website that sells only what is in the shop, will disagree with one that counts every location. That shows up as many items at once and is raised once for the two systems, not item by item.
- A system's last read is the latest count it stored. A system whose sync has stopped keeps its last counts, and when nothing changed in it for a day, its counts are no longer compared with a system read since.
- Places are added up from their latest count, so a location that stops reporting an item keeps its last count in that system's total.
- Like every rule, the check sees the most recent signals in the reasoning window, so in a large catalog the items compared are those counted most recently.

[Catalog gaps](../catalog-gaps.md) compares the same counts the other way round: the store's own systems against what the website lists, with the same SKU matching, the same 24-hour window and the same 5% share (at most 2 units), to find pieces in stock but not online, sold out online but in the case, and online but not in stock anywhere. Its rule, `inventory.catalog-gap`, raises a piece worth `CATALOG_GAP_MIN_CENTS` ($500 by default) or more that has been in stock but not online for 7 days.

## Retail day limits

Retail rules raise something once enough days have passed. Each limit is an instance setting, so a store can set its own; left unset, each keeps the default below. See [retail day limits](../deployment/instances.md#retail-day-limits) for setting them.

| Rule | What it counts | Raised at | Setting |
| --- | --- | --- | --- |
| `inventory.aged-stock` | Whole days since a SKU was first received, and since it last sold. Both must reach the limit, so a piece that sold lately isn't aged. SKUs with nothing on hand, and SKUs whose first receipt was on memo, are left alone | 270 days or more | `INVENTORY_AGED_DAYS`, 1 to 1095 |
| `repairs.follow-up` | Whole days since the ticket's latest status, while that status is ready. A ticket marked ready again starts again | A pickup reminder from 30 days, and a final-notice review instead from 180 days | `REPAIR_PICKUP_REMINDER_DAYS`, 1 to 365, and `REPAIR_UNCLAIMED_DAYS`, 2 to 1825, which must be more than the reminder |
| `custom-orders.progress` | Whole days since the order's latest stage record, while that stage isn't ready, delivered or cancelled | 14 days or more | `CUSTOM_ORDER_STALLED_DAYS`, 1 to 365 |
| `clienteling.missed-calls` | Whole days since a missed call nobody has called or texted back since. Every such call in the window is raised at once, in one recommendation | Under 7 days; older ones drop off | `MISSED_CALL_DAYS`, 1 to 60 |
| `clienteling.lapsed-vip` | Whole days since the last purchase of a customer who consented to marketing and has spent $5,000 or more | 365 days or more | `VIP_LAPSED_DAYS`, 30 to 1825 |
| `clienteling.upcoming-occasions` | Calendar days until a consenting customer's birthday or anniversary comes round | 21 days or fewer | `OCCASION_LEAD_DAYS`, 1 to 90 |
| `buying.memo-due` | Calendar days until an open memo is due back, or since it was | 14 days or fewer before, and every day after | `MEMO_WARNING_DAYS`, 1 to 90 |
| `finance.overdue-receivables` | Calendar days since an owed US dollar invoice's due date. Raised once they come to $500 together | 30 days or more | `INVOICE_OVERDUE_DAYS`, 1 to 365 |
| `finance.cash-deposits` | Whole days since a cash sale. Cash sales from the lag to the window are compared with the window's cash deposits | Cash sales from 3 days old, over the last 30 days | `CASH_DEPOSIT_LAG_DAYS`, 1 to 14, and `CASH_DEPOSIT_WINDOW_DAYS`, 7 to 90, which must be more than the lag |
| `custom-orders.quote-follow-up` | Whole days since a quote was last sent, while the customer hasn't accepted or declined it, it hasn't run out and no custom order has followed. Quotes over 60 days old are taken as lost | 3 days or more | `CUSTOM_QUOTE_FOLLOWUP_DAYS`, 1 to 30 |
| `custom-orders.progress` (at risk) | Calendar days until the order's due date, or since it, while it is still before finishing, ready, delivered or cancelled | 7 days or fewer before, and every day after | `CUSTOM_ORDER_AT_RISK_DAYS`, 1 to 90 |
| `appraisals.insurance-update` | Whole days since an insurance appraisal, counted as 365 a year | 3 years (1,095 days) or more | `APPRAISAL_UPDATE_YEARS`, 1 to 10 years |
| `marketing.campaign-return` | Whole days since a campaign with a cost was sent. It is measured once that many days have passed, against the sales attributed to it so far | 14 days or more | `CAMPAIGN_MEASURE_DAYS`, 1 to 90 |
| `compliance.structuring-watch` | Whole days since each of one customer's cash payments. Those in the window are added up | Payments up to 30 days old | `STRUCTURING_REVIEW_DAYS`, 7 to 365 |
| `compliance.diamond-warranty` | Calendar days since a supplier invoice's or memo's date | Documents up to 90 days old | `WARRANTY_REVIEW_DAYS`, 7 to 365 |
| `inventory.reorder` | Whole days since each sale of a SKU. Two or more sold in the window, with one or none left, raise it, and a month's sales at the window's pace price it | Sales up to 60 days old | `REORDER_SALES_DAYS`, 14 to 365 |

The recommendation says how many days it counted, so a changed limit needs no other change. The custom orders row is the same rule as the stalled limit above: `CUSTOM_ORDER_STALLED_DAYS` moves only when an order is stalled, and `CUSTOM_ORDER_AT_RISK_DAYS` only when one is at risk. [Threshold calibration](../thresholds.md) suggests `INVENTORY_AGED_DAYS`, `REPAIR_PICKUP_REMINDER_DAYS`, `CUSTOM_ORDER_STALLED_DAYS`, `CUSTOM_ORDER_AT_RISK_DAYS`, `VIP_LAPSED_DAYS`, `INVOICE_OVERDUE_DAYS`, `CASH_DEPOSIT_LAG_DAYS` and `CUSTOM_QUOTE_FOLLOWUP_DAYS` from the store's own history. The others aren't suggested; [threshold calibration](../thresholds.md#what-it-calibrates) says why for each. In code, `agedStockReasoner(days)`, `repairFollowUpReasoner({ reminderDays, unclaimedDays })`, `customOrderProgressReasoner(stalledDays, atRiskDays)`, `customQuoteFollowUpReasoner(days)`, `missedCallsReasoner(days)`, `lapsedVipReasoner(days)`, `upcomingOccasionsReasoner(days)`, `memoDueReasoner(days)`, `overdueReceivablesReasoner(days)`, `cashDepositsReasoner(lagDays, windowDays)`, `appraisalUpdateReasoner(years)`, `campaignReturnReasoner(days)`, `structuringWatchReasoner(days)`, `diamondWarrantyReasoner(days)` and `reorderReasoner(days)` build the rules, and `selectDepartments(ids, { inventoryAgedDays, repairPickupReminderDays, repairUnclaimedDays, customOrderStalledDays, customOrderAtRiskDays, missedCallDays, vipLapsedDays, occasionLeadDays, memoWarningDays, invoiceOverdueDays, cashDepositLagDays, cashDepositWindowDays, appraisalUpdateYears, campaignMeasureDays, structuringReviewDays, warrantyReviewDays, reorderSalesDays, customQuoteFollowUpDays })` puts them in place of the defaults.

### What stays fixed

Compliance's two windows are the store's own choices, not the law's, so they are settings. No law sets how far back a dealer's AML program adds up one customer's cash: the program has to be risk-based (31 CFR 1027.210), and the 30 days are a review habit that a store's written program can widen or narrow. The System of Warranties asks for the statement on every invoice and memo, whatever its age; the 90 days are only how far back the rule chases a supplier for a missing one.

The numbers the law sets stay fixed in code, and aren't settings: Form 8300's $10,000 line, its 24 hours for related transactions, its 15 days to file and its 5 years to keep a copy, and January 31 for the written statement to the customer. Changing any of them would make the reminder wrong.

Other fixed numbers were looked at and left as they are:

- **The deadlines a record carries.** A memo's due-back date, a repair's promised date and an invoice's due date come from the record itself, so the rules already follow each one.
- **`REPLY_LOOKBACK_DAYS` (14).** How far back the awaiting-reply rule reads messages. It is a horizon, not the wait the rule raises at, which `AWAITING_REPLY_HOURS` sets and caps at 72 open hours, well inside it. Threshold calibration measures waits up to it too.
- **Buying's watch market: 14 days and 3 dealers.** How long a dealer's "looking for" in the trade's WhatsApp groups still counts, and how many make it worth acting on. They describe how fast that trade moves, the same for every store, and the two only mean something together.
- **Payroll's 30 days and three runs.** How recent a payroll must be to be compared, and how many before it make the average. A payroll older than a month has already been paid, and the comparison needs a few runs to mean anything.
- **Metals' 7 days.** How old a spot price can be before the metal rules stop using it. That is the data going stale, not a store's preference.
- **Payouts and stock agreement.** The payout schedules follow each processor's own terms (`PAYOUT_SCHEDULE_DAYS`), and the stock-agreement windows (`STOCK_LOOKBACK_DAYS`, `STOCK_COMPARABLE_HOURS`) are about when two systems' counts can be compared, not about how a store works.
- **Results windows.** The 30 and 90 days over which a recommendation's result is measured are part of how results are read, not when a rule raises something.


## Customers waiting on a reply

Clienteling recognizes the same customer across channels without knowing who they are. No connector keeps a name, email address or phone number: each turns them into a keyed reference, an HMAC-SHA256 under the instance's `CUSTOMER_REF_KEY`, and the same detail gives the same reference everywhere. The shared form is `form_customer:` and the digest of `email:<address>` (trimmed and lowercased) or `phone:<digits>`:

| What it links on | Systems |
| --- | --- |
| Email address | Custom forms, Klaviyo, Mailchimp, Attentive, Gorgias, Zendesk, Yotpo, Judge.me, Smile.io, AvaTax, Sola, Calendly, Acuity, Zoom, DocuSign; Gmail, Outlook, IMAP mail and Shopify when set up as below |
| Phone number | Custom forms, Klaviyo, Attentive, Quo, RingCentral, WhatsApp, Zendesk, Yotpo, Judge.me, Sola, Calendly, Acuity; Twilio and Shopify when set up as below |
| A record that names one person's references together | Profiles (`customer.profile_updated` from Klaviyo, Shopify, Zendesk and the others), form submissions, loyalty members, reviews, card payments and bookings |

Each message and call (`communication.message_logged`, `communication.call_logged`) is kept as a `customer.touch` signal with the references of who it was with, and each record about one person as a `customer.identity` signal with the references it names together. Nothing else is kept: a value that doesn't read as a reference (anything with an `@`, a `+` or a space, or without a `prefix:`) is dropped, and a record naming more than 8 (`MAX_REFS_PER_RECORD`) is left out. The rule then links references that any one record names together, so a Shopify customer's orders, the email address and number on their profile, their texts from that number and their email all become one customer. Records about several people at once (a group text, a meeting, a help desk ticket) never link the people in them; a Twilio record, which is always with one number, links its `contactRef` with that number's references, and an Attentive message links its subscriber's reference with that subscriber's email and phone references.

`clienteling.awaiting-reply` follows each customer's last 14 days (`REPLY_LOOKBACK_DAYS`) of messages on every channel. A message the customer sent counts as answered once anyone at the store writes to them, calls them or picks up their call, on any of their channels, at or after it. A send that failed or wasn't delivered, a help desk rule's automatic reply, a missed call and a deleted message aren't answers, and a later status of a record replaces an earlier one, so a text queued and then undelivered is no answer. A customer whose first unanswered message has waited 4 or more of the store's open hours (`REPLY_BUSINESS_HOURS`) is raised. Open hours are the instance's own: `STORE_HOURS` on the clock of `STORE_TIME_ZONE`, skipping `STORE_CLOSED_DATES`, and Monday to Saturday, 10:00 to 18:00, New York time when they are unset (see [store hours](../deployment/instances.md#store-hours)). The wait is counted in quarter hours on the store's clock, so it follows a lunch break, a holiday and a clock change. `AWAITING_REPLY_HOURS` changes the 4 hours; the recommendation then says how many it waited for. In code, `awaitingReplyReasoner(hours, threshold)` builds the rule and `selectDepartments(ids, { storeHours, awaitingReplyHours })` puts it in place of the default. Email alone also brings newsletters, receipts and vendors, so a correspondent known only from email is raised only once another record says they are a customer, or they have bought.

A customer with linked orders is raised on their own, those who spent the most first, saying what they have spent over how many orders, how long they have waited, which channels they wrote on, and where they wrote last. From $5,000 of lifetime spend (`REPLY_HIGH_VALUE_CENTS`, the lapsed-VIP threshold) they are called high-value. Everyone else waiting is raised together, counted by the channel they wrote on last. Each recommendation cites the messages and orders it is based on, so the console opens the conversations themselves. A buyer's recommendation is keyed by their first unanswered message, so the same wait raises the same one each day.

Why this rule: an unanswered message is the one thing every channel's records show, it costs a sale the longer it goes on, and a jeweler can act on it in minutes. Linking matters most for it: without links an email answer to a WhatsApp message, or a call back from another line, looks like no answer, and a buyer's message looks like a stranger's. Missed calls stay with `clienteling.missed-calls`.

Turning linking on for the systems that don't link by default:

- **Twilio** adds `customerRefs` beside its own `contactRef` when the instance has a `CUSTOMER_REF_KEY`. Texts read before then keep only `contactRef`, which links through later records of the same number that carry both.
- **Gmail, Outlook and IMAP mail** add `customerRefs` for the other side of each message (who wrote a received one; who a sent one went to) when the instance has a `CUSTOMER_REF_KEY`, all from the same helper, so one address gives one reference from every mailbox. Their correspondent references stay as they were. Outlook and IMAP also leave out the mailbox's own address (`MICROSOFT_OUTLOOK_MAILBOX`, or `IMAP_USERNAME` when it is an address), so the store writing to itself is nobody waiting. Mail read before the key was set has no references; Outlook stores a message Graph lists again as a new version with them, while Gmail and IMAP keep the version they have.
- **Shopify** reads a customer's email address and phone number only with `SHOPIFY_LINK_CUSTOMERS=on` and a `CUSTOMER_REF_KEY`, and only to hash them into `contactRefs`. The app needs Shopify's protected customer data access to those two fields. The first sync after it is turned on reads every customer again, so those read before get their references.

Phone numbers are matched in their E.164 form. A number written the North American way without its country code, such as `(212) 555-0123` on a form or in Zendesk, also gets the reference of `+1 212 555 0123`, the form Quo, Twilio, WhatsApp and Klaviyo give. The digits-only reference it had before comes first and is unchanged, so customers already linked stay linked. An extension (`x12`, `ext. 12`, `#12`) and an international `00` are dropped.

What the records allow, and what they don't:

- Messenger and Instagram give no email address or number, so a DM links only to the same person's other DMs on that channel, until a record names both.
- Two people sharing an email address or a phone number are one customer to these rules.
- A ten-digit number from outside North America written without its `+` is read as North American.
- Outgoing messages sent by automation in the store's phone system, such as appointment reminders, count as answers.
- Gmail doesn't know its own address, so a sent message copied to the store's own address also gives the store a reference; it only ever answers. Outlook and IMAP know one address each, so mail from another of the store's addresses or an alias reads as a customer's, and is raised only if that address is also on a customer's record.
- A sent message counts as an answer to everyone it went to, so a reply that copies another customer answers them too. One to more than 8 people (`MAX_REFS_PER_RECORD`) links nobody.
- A plus-address (`ana+rings@...`) is its own reference, as on a form, so it links only to records with the same plus-address.
- Like every rule, it sees the most recent signals in the reasoning window. A profile or an order that fell out of the window no longer links until it is read again, so in a busy store a waiting buyer can show up among everyone else.

## The daily brief

Each morning the instance sums up the day before from the departments' own events and recommendations: sales and refunds from `sale.completed` and `sale.returned` against the same weekday last week, the open findings of the payout, stock-count, waiting-customer and return-rate rules, any connector that failed or went stale, and the other open recommendations with the highest impact first. Every figure cites the events it came from. See [the daily brief](../daily-brief.md).

The same figures and findings can be asked for at any time in plain words, such as "what sold this week?" or "who is waiting on a reply?". See [asking the instance](../ask.md).

## Sending department events

Every department event uses the standard envelope (see [architecture](../architecture/overview.md)) with the department's payload. For example, a completed sale:

```json
{
  "id": "evt_sale_1001",
  "source": "pos",
  "type": "sale.completed",
  "occurredAt": "2026-10-01T15:30:00Z",
  "receivedAt": "2026-10-01T15:30:02Z",
  "idempotencyKey": "sale-1001",
  "payload": {
    "saleId": "1001",
    "customerId": "cust-42",
    "channel": "store",
    "lines": [{ "sku": "RING-14K-001", "quantity": 1, "unitPriceCents": 120000 }],
    "totalCents": 120000,
    "payments": [{ "method": "card", "amountCents": 120000 }]
  }
}
```

Post it to `POST /v1/events` on the instance; the instance fills in its own `organizationId`. The exact payload of every event is the zod schema in its department file.
