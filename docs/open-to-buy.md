# Open to buy

Open to buy is how much stock a store can buy in each category for each of the next few months, so it has enough of what sells for each season without tying cash up in pieces that sit. Retail buyers plan it as

```
open to buy = planned sales + planned end-of-month inventory − beginning inventory − on order
```

with every figure at cost. KaratOS works each part out from the store's own history, by category and month, with the formula in words for each one. A positive figure is room to buy; a negative one is overbought.

**KaratOS orders, prices and sends nothing.** The plan is a read: no connector is asked for anything new and none asks for a write scope. Cin7 Core's and NetSuite's `create_purchase_order` write actions stay behind the [write gate](architecture/write-back.md), turned down. It is worked out from what the instance already ingests: completed sales from every sales system, the catalog and stock readings [catalog gaps](catalog-gaps.md) reads (with Cin7 Core's and NetSuite's on-order counts), supplier invoice lines, purchase orders, and the [season plan](season-plan.md)'s calendar.

## The plan

`OTB_MONTHS` months are planned (3 unless set), this month first. The first month is the rest of this month, from today: on January 20 it is January 20 to 31, against last year's January 20 to 31. Every figure below is per category (`ring`, `earrings`, `pendant` and so on, the categories the store's own stock system or receipts give, or worked out from the piece's title) and month.

- **Planned sales**: last year's same days, from the store's own completed sales, × the store's [year-over-year pace](sales-pace.md#year-over-year-pace) (the last 28 days, ending yesterday, against the same weekdays 52 weeks back). Each season peak on the calendar is moved to where its window falls this year: Mother's Day and Black Friday move each year, so last year's window sales are lined up with this year's days by their distance from the peak (a fixed-date peak such as Valentine's Day moves nothing). At cost, planned sales are × the category's **cost ratio**: the known cost of the category's units sold in the last 365 days over their sales, once 10 or more had a known cost; else the store's own across every category; else keystone, 0.5, labelled. **KaratOS never makes up a forecast**: with no history a year back or no pace, planned sales are null and the formula says why.
- **Planned end inventory**: next month's planned sales at cost × `OTB_STOCK_TO_SALES` (3.0 unless set). The plan reads one month past the last one for it.
- **Beginning inventory**: for the first month, the stock on hand now, at its known cost where there is one (the [price check](price-check.md)'s precedence: the product record's cost, else the latest supplier invoice line or Stuller invoice line) and at retail × the category's cost ratio where there isn't, labelled as estimated (`stock.knownCostCents` and `stock.estimatedCents`). On hand is the store's own stock system's count (less sales since), else the website store's. Each later month begins with the month before's planned end.
- **On order**: what a stock system says is on order of each piece now (Cin7 Core's and NetSuite's on-order counts, the latest at each location, bin and batch, at the piece's cost), counted in the first month since the count doesn't say when it arrives; and open purchase orders not split by piece, in the month they are expected (the buying desk's `purchase_order.created` not yet `purchase_order.received`, and `accounting.purchase_order_updated` records that aren't closed, billed, received or cancelled; a system that sends on-order counts isn't counted twice from its own headers). Those come off the store's total for the month, since they aren't split by category. With none of these read, on order says **"on order not read"**, never $0. With Cin7 Core or NetSuite connected and synced and nothing on order, it is a real $0.

Each month has `lastYearCents`, its `peaks` (each with its `adjustmentCents`), `plannedSalesRetailCents`, `plannedSalesCents`, `plannedEndCents`, `beginningCents`, `onOrderCents`, `otbCents`, a `status` (`room`, `overbought` or `even`) and the `formula`, such as:

```
planned sales ($1,000.00 last year 2026-01-01 to 2026-01-31) × 1.25 pace = $1,250.00 retail × 0.4 cost ratio = $500.00
+ planned end (2027-02's $1,500.00 × 3) $4,500.00 − stock on hand now $800.00 − on order $400.00 = $3,800.00
```

`totals` adds the categories up for each month, less the purchase orders not split by piece.

## Per category

- **`weeksOfSupply`**: units on hand over the average week's units sold in the last 90 days. Null with none sold, or stock not known.
- **`sellThrough90`**: units sold in the last 90 days over units sold plus on hand. Null when the history doesn't reach 90 days or stock isn't known.
- **`aged`**: pieces with stock and no sale in 180 days (or none since they were first seen 180 or more days ago), their units and their cost: cash tied up. Null when the history doesn't reach 180 days back. (The inventory department's own aged-stock rule, `INVENTORY_AGED_DAYS`, is separate.)
- **`costRatio`**, **`stock`** and **`onOrderUnits`** (null when no on-order count is read).

## Suggestions

- **`reorders`**: the pieces to reorder, worth the most at retail first: product performance's restock callouts (strong sellers with low cover, brought up to 30 days of cover at their 28-day pace), the season plan's top movers out or short for a peak inside the plan, and pairings' top pairs whose partner is out of stock (brought up to 30 days of cover at its 90-day pace, at least one). What is already on hand and on order comes off. Each has its units, its cost (known, or estimated at retail × the cost ratio), its retail value and `withinBudget`: whether it fits, with the reorders before it, in the category's open to buy for this month (null when that isn't known). Its `id` is `otbr_` and a digest of the month and the piece, the same all month.
- **`aged`**: the aged pieces, the most cash tied up first, each with its evidence (units on hand, the last sale or first seen date, the cost and the price) and an action: **`markdown`** to 20% off the price, **never under its cost** (rounded up to the dollar), when that is below the price; else **`move`**: feature it, show it at an event, return it to the vendor or have it remade. A piece with no known cost and no price gets no price suggested. KaratOS changes no price.

## The report

`GET /v1/open-to-buy` needs the instance API key. The support key gets 403, before anything is read; no key gets 401; any other method gets 405. An instance without it answers 503. `?month=2027-05` plans far enough to reach that month (this month to 5 months after it); anything else is a 400.

The response is `{ "openToBuy": { ... }, "coverage": { ... } }`, with `status` (`ok`, `partial` when a read hit its cap, `no_history` when the history doesn't reach last year's first planned day, `no_data` with no sale at all), `settings`, `pace`, `months`, `categories`, `totals`, `stockKnown`, `onOrderRead`, `onOrderSystems`, `headerOrders`, `overbought`, `reorders`, `reorderBudgetCents`, `aged`, `agedCostCents`, `focusMonth`, `citation`, `missing`, `notes` and `text`. A note says when the pace compares fewer than 10 orders a year back, since it can swing far.

## No history, not connected

- **No history.** When the store's first sale comes after last year's first planned day, the status is `no_history` and every plan figure is null, with "KaratOS doesn't make up a forecast". With no sale at all, it is `no_data`.
- **Not connected.** The plan reads the `open_to_buy` [coverage](coverage.md) feed (the store and point of sale): with none connected, every figure is null with the not-connected line, never $0. With no stock system or website store connected, `stockCoverage` says so and beginning inventory, weeks of supply, sell-through and aged stock are null, not 0. With no stock system that reads purchase orders connected (Cin7 Core or NetSuite) and none sent in, `onOrderCoverage` says "On order: not connected: …. On order is not read, not $0.00."

## Where it shows up

- **The [daily brief](daily-brief.md)** has an "Open to buy for YYYY-MM" section on the first day of the month the store is open (`STORE_HOURS`, `STORE_CLOSED_DATES`): the store's figure for each month, each category's figure this month with its weeks of supply and sell-through, the top reorders inside the budget and the biggest aged piece. On any other morning it has an "Open to buy alert" only when a category went overbought this month that wasn't the morning before.
- **[Ask](ask.md)**: "How much should we buy for February?", "Are we overstocked?", "What's our open to buy?", "How many weeks of supply do we have?" and "How much cash is tied up in aged stock?" answer from the plan, with the month the question names first and its figures cited. "For February" names the month to plan, not last February.
- **The [money list](money-list.md)** has `otb_reorder`, the top 10 reorders inside the budget, each worth half its retail value (`otbReorder`, 50%), keyed by its id so one marked done stays done that month; and `aged_stock`, the category with the most cash tied up in aged stock, naming up to 10 of its pieces, worth a quarter of that cost (`agedStock`, 25%), one a month. A reorder product performance or the season plan already lists is left to theirs. [Money list results](money-list-results.md) follow them: stock received of the piece (a receipt, or a stock count going up) for a reorder, and a sale of any piece named for aged stock, credited with those pieces' lines.
- **[The memo desk](memo-desk.md)** draws its conversions on each category's room this month, the most valuable first, and says when one is past it. It reads the plan; nothing is worked out twice.
- **Slack agents** get the plan's text as context when a request asks how much to buy or whether the store is overstocked, or the not-connected line. Categories, months and pieces only, never a customer.
- **[Threshold calibration](thresholds.md)** suggests `OTB_STOCK_TO_SALES` from the store's own stock-to-sales in its best-selling months (each week's stock at retail at its start over that week's sales a month long, in the top quarter of whole months by sales; the 90th percentile), and `OTB_MONTHS` from how long its purchase orders take to arrive (the 90th percentile in 30-day months, rounded up, plus the current month).

## Settings

| Setting | Default | |
| --- | --- | --- |
| `OTB_MONTHS` | `3` | Months, 1 to 6, planned, this month first |
| `OTB_STOCK_TO_SALES` | `3.0` | Stock to carry at a month's end as a multiple of the next month's planned sales, 0.5 to 12 |

`GET /v1/support/status` lists both under `limits`.

## History

Everything the plan reads lasts through [raw data retention](architecture/data-retention.md): sales lines, catalog and stock readings (with on-order counts and the bin and batch they are at), supplier invoice lines and purchase orders (ids, dates, totals and states, never a vendor's name or a note) are kept in `DURABLE_FIELDS`, and a test works the plan out before and after retention clears payloads and checks it is the same.

## Limits

- On-order counts don't say when stock arrives, so all of it is counted in the first month.
- A purchase order not split by piece comes off the store's total, not a category's.
- The catalog, stock readings and supplier invoices are read three years back, so a piece whose only record of its category, price and cost is older than that falls into `other` with an estimated cost.
- Costs are the ones [the price check](price-check.md) knows: a receipt's or product record's own cost, then a supplier or Stuller invoice line. Cin7 Core's average cost on its product list isn't one of them yet, so a piece known only to Cin7 Core is costed at retail × the cost ratio, labelled estimated.
- Reorders come from product performance (online sales), the season plan and pairings. A store that sells only in person gets the season plan's reorders, plus pairings' once two pieces have sold together often enough.
- The pace is the last 28 whole days against the same weekdays a year back. With few orders either side it can swing a long way, and a note says so.
