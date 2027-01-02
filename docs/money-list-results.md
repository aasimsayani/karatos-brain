# Money list results

Money list results show, in dollars, whether acting on the [money list](money-list.md) brings in sales, and which kinds of action work. For each entry a person marks done, KaratOS looks for the outcome that entry's source stands for: the sale, the order paid, the payment, the invoice paid, the quote accepted, the repair picked up. It looks only within `MONEY_RESULT_DAYS` after the mark. Entries the list showed and nobody marked done are followed the same way. They are the baseline that the lift is read against.

Everything is worked out from what the instance already ingests. There is **no new vendor scope and no new connector permission**, and **nothing is sent** to anyone.

## What counts as an outcome

Each source has one kind of outcome, matched by customer identity, or by the record the entry is about where the source has one.

| Source | Outcome | Matched by | Money |
| --- | --- | --- | --- |
| `lead_reply`, `lead_follow_up`, `custom_lead_no_quote`, `consult_follow_up` | A sale, or a custom quote accepted | The customer | Collected (sale) or booked (quote) |
| `abandoned_checkout`, `lapsed_customer`, `occasion`, `purchase_anniversary` | A sale | The customer | Collected |
| `unpaid_order` | The order paid (it leaves waiting on payment), or a sale for that order | The order, else the customer | Collected |
| `repair_ready` | The repair picked up | The repair ticket | Collected: the repair estimate |
| `repair_pickup` | The repair picked up: a POS status of picked up, or a finished RepairShopr ticket whose invoice is paid | The repair ticket | Collected: the job's value (its estimate, or its invoice before tax) |
| `repair_late` | The repair finished: its ticket first ready or picked up | The repair ticket | None: the job finishing keeps the customer, and its money counts when it is picked up |
| `gold_send` | A refiner settlement line of that metal (`refining.settlement_line_imported`) | The metal | Collected: the line's net, else its credit |

| `vendor_action` | A chase: the order received (`purchase_order.received`, or the books' status reading received, closed or billed). A dispute: a credit line (a negative amount) from the same vendor for the same SKU | The purchase order, or the vendor and SKU | None: getting the order in or the credit back is recorded, not counted as money collected |

| `custom_order_ready`, `deposit_due` | A payment on the custom order (or on the quote it was made from) | The custom order or quote | Collected |
| `invoice_due` | A payment on the invoice: each drop in its balance | The invoice | Collected: the amount paid |
| `quote_follow_up`, `quote_expiring` | The quote accepted, at its latest amount | The quote | Booked |
| `deal_closing` | The CRM deal won (a stage that says closed won or won) | The deal | Booked: its amount |
| `back_in_stock` | A sale of the piece to the customer who wished for it | The SKU and the customer | Collected: the piece's own line |
| `product_push` | A sale of the piece | The SKU | Collected: the piece's own line |
| `product_restock` | Stock received for the piece, or its storefront count going up | The SKU | None |
| `catalog_unlisted` | The piece live on the website | The SKU | None |
| `catalog_sold_out_online` | The piece live online with stock | The SKU | None |
| `appraisal_update` | An appraisal done for the customer | The customer | None |
| `review_ask` | A review posted by the customer | The customer | None |
| `review_reply` | A reply to the review | The review | None |
| `consult_rebook` | A new booking by the customer. The booking that was missed never counts | The customer | None |
| `return_save` | The same customer's exchange order (any purchase but the returned sale), store credit spent on a sale, or a piece brought in for a resize or repair. A refund is never an outcome, so a return that stays refunded doesn't count | The customer | Collected: an exchange's or a credit's amount up to the refund at risk, and the whole refund for a resize or repair, since the customer keeps the piece |
| `return_hotspot` | The piece's listing live on the website again (a new live version) | The SKU | None |
| `gift_card_nudge` | A visit paid in part with a gift card (`sale.credit_redeemed`): by that card when the system names it, or by the card's holder | The card, or the customer: either is enough | Collected: the whole sale, the card and the spend over it, once per sale |
| `audience_campaign` | Not followed here: the entry is a whole segment, not one customer or record, so it isn't kept as shown and never counts as an action that didn't work. [Audiences](audiences.md) measure what a campaign to the segment brought in, from the sends | None | None |
| `season_prep` | Stock received for the piece (or its storefront count going up), or the piece live on the website: whichever closes the gap | The SKU | None |
| `pairing` | A sale. For a cross-sell, one order (or visit's sale) with both pieces, or a piece of both categories; for a customer ready for the next piece, their own purchase of it | Both pieces' SKUs (or categories) for a cross-sell; the customer and the next piece's category for a follow-on | The partner's line: Y's line revenue in that sale |
| `funnel_fix` | Not a sale: the step the fix is about converting better. Its segment's conversion into the step over the `MONEY_RESULT_DAYS` whole store days after the day it was marked done, against the same number of days before that day, each with 20 or more entries ([following a fix](website-funnel.md#following-a-fix)). Settled once the window after has passed and has synced through its last day (waited for up to 7 days), converted (`funnel_step_improved`) when the rate after is higher, otherwise no outcome | The fix's measure: its step and segment, such as `purchase\|device:mobile` | None: the orders a better step brings aren't this entry's alone |
| `price_fix` | The listing's price changing to at least the price suggested (`price_changed`, a new version of the listing with a new price) | The SKU, from the entry's record (`SKU|price|suggested price`) | None at the change. The later sales of the piece at the new price or more measure the margin kept: `priceFixes` (below) |
| `otb_reorder` | Stock received for the piece: an `inventory.received` line, or a stock count (`inventory.counted`) going up at the same system, location, bin and batch | The SKU | None |
| `aged_stock` | A sale of any of the aged pieces the entry names | Each piece's SKU: any one is enough | Collected: the lines of the named pieces in that sale |
| `memo_action` | The piece leaving memo: its memo settled (`memo.settled`), the piece received as the store's own (`inventory.received` without `onMemo`), or sent back to its vendor (`inventory.adjusted`, `returned_to_vendor`) | The SKU, or the memo number where the entry has one: either is enough | None: a return's cash is what isn't spent, and a conversion's margin comes from its later sales |
| `channel_value` | Not a sale: the channel's new customers rising. Its new customers (first purchases credited to it, as [customer value](customer-value.md#the-money-list) credits them) over the `MONEY_RESULT_DAYS` whole store days after the day it was marked done, against the same number of days before that day. Settled once the window after has passed and sales have come in through its last day (waited for up to 7 days), converted (`channel_customers_rose`) when there were more after, otherwise no outcome | The channel, such as `meta_ads` | None |

A sale and an order paid for the same order are one outcome, so neither is counted twice. An outcome with no money still counts as converted, but adds no dollars.

## Honest by construction

- **After the mark, within the window.** An outcome counts only when it came after the entry was marked done and no more than `MONEY_RESULT_DAYS` after it. A sale that came before the mark isn't credited, even when it lands in the same week. An outcome at exactly the end of the window counts.
- **One sale, one entry. The earliest done gets it.** Outcomes are handed out in a fixed order. First the entries marked done, earliest mark first. Then the baseline, earliest shown first. Ties go by opportunity id. An outcome claimed by one entry can't be claimed by another. So when two entries for the same customer are both marked done, the one marked first gets the sale. An entry already settled keeps its result when the results are worked out again, and the outcome it holds stays claimed.
- **Settled or open.** An entry is `converted` once its outcome came, or `no_outcome` once its window passed with nothing. Until then it is `open`. Open entries aren't counted as lost. A conversion rate is converted over settled.
- **The baseline.** Entries shown on the list and never marked done are followed from when they were first shown, with the same window and the same matching. A baseline entry marked done later is reopened and followed from its mark. With fewer than 5 settled baseline entries, the baseline's rate is `null`: too few to judge. No lift is claimed against it.
- **Only what the list showed.** Every opportunity is kept as it was first shown when the list is built: `GET /v1/money-list`, the brief, and marking an entry. An entry the list never showed has no result.

## Feedback into ranking

Once a source has **10 settled entries marked done**, the money list values that source with the store's own measured conversion in place of its planning rate. The measured rate is bounded to between 1% and 95%, so a run of luck neither drops a source off the list nor promises a sure thing. It replaces only planning rates (`rateFrom: "default"`). A rate the store has already measured another way, such as the lead win rate or the custom funnel's, is kept.

The formula says so. For example: `$4,000.00 the checkout total × 40% (this store's measured conversion: 4 of 10 abandoned_checkout entries marked done brought a sale within 14 days, in place of the 15% planning rate) = $1,600.00`. Its `rateFrom` is `store`, and the list's notes name each source measured. With 9 settled, the planning rate stays.

The list reads only entries already settled, so it adds no cost to building the list.

## The report

`GET /v1/money-list/results` needs the instance API key. With no key it gets 401. The support key gets 403, because the results are worked out from the store's own customers and sales. Any method other than GET gets 405. An instance without the results store answers 503.

The response is `{ "results": { ... }, "coverage": { ... } }`:

- `status`: `ok`, or `no_data` when the money list has shown nothing yet.
- `settings`: `resultDays` (the window), `minimumBaseline` (5), `minimumSettled` (10) and `rateRange` (0.01 to 0.95).
- `last30` and `last90`: each a `current` period and the `previous` one of the same length before it. A period counts entries marked done in it, and baseline entries first shown in it. Each period has:
  - `done`, `settled`, `pending` and `converted`, and `conversionRate` (converted over settled);
  - `collectedCents` (sales, payments, invoices paid, orders paid, repairs picked up) and `bookedCents` (quotes accepted and deals won);
  - `medianDaysToOutcome`, to the tenth of a day;
  - `baseline`: `{ shown, settled, converted, rate, enough }`;
  - `liftPoints`: the conversion rate less the baseline's, in percentage points, or `null` when either can't be judged;
  - `bySource`: one row per source with anything marked done or shown, with the same figures and its `outcome` in words, the most collected first.
- `measuredRates`: the sources the money list now values with their measured conversion.
- `credited`: the latest 25 results credited, each with its entry, source, record, mark, outcome and days to it.
- `notConnected`: sources whose systems aren't connected and that had no activity, so they aren't mistaken for actions that didn't work.
- `notes` and `text`.

## Where else it appears

- **The value report.** `GET /v1/value` adds a `moneyList` line for the period: entries marked done, settled, converted, and the dollars collected and booked. It sits beside the recommendations' results and is kept apart from them, because one sale can count in both. The ledger keeps no record of what the store pays for KaratOS, so no times-back figure is given. The text says to divide by the cost.
- **The weekly brief.** On the store's first open day of the week, the [daily brief](daily-brief.md) has a **What the money list brought in** section for the entries marked done over the last 7 days: settled, converted and dollars, with the best result. It is shown only when there is a result.
- **Ask.** "What did the money list bring in?", "Is KaratOS working?", "Is the money list working?" and the like get the last 30 days: marked done, converted and collected. See [ask](ask.md).
- **Slack.** A request that asks the same gets the results beside it, through the [agent runtime](agent-runtime.md).
- **The year review.** [`GET /v1/review`](year-review.md) has the money list over the year, a quarter or a month: actions first shown, marked done, settled and converted, collected and booked, the median days to an outcome and the lift against the baseline of entries shown in the period and never marked done, by source. It sits beside the recommendations' results and is never added to them. Ask's "what did KaratOS bring in this year?" goes there; with no year or quarter named it stays here.
- **Threshold calibration.** [Threshold suggestions](thresholds.md) suggest `MONEY_RESULT_DAYS` from the store's own days from mark to outcome.

## Not connected

The results go through the shared [coverage helpers](coverage.md) for the `money_list` feed. When nothing the money list reads is connected, the figures are `null` and the text says what is not connected, never 0. The settings are kept.

## Settings

| Setting | Default | Used for |
| --- | --- | --- |
| `MONEY_RESULT_DAYS` | 14 | Days, 1 to 60, after an entry is marked done (or first shown, for the baseline) within which its outcome counts. Calibrated by the [threshold suggestions](thresholds.md) from the 90th percentile of the store's own days to an outcome |

## Storage

Each opportunity shown is one row in `money_list_results` (row-level security by tenant). A row holds its source, its record (kind, id and system), its customer reference, the base and value as first shown, when it was first and last shown, when it was marked done, its status, its outcome (kind, reference, time, cents and whether money was collected or booked) and when it settled. Rows survive restarts. The outcomes are read again from the instance's events and signals, which keep what is read past retention (see [durable history](architecture/data-retention.md)).

## Limits

- **One window for every source.** A repair pickup and a bridal sale get the same `MONEY_RESULT_DAYS`. The outcome differs by source, but the window doesn't.
- **Pieces are matched by SKU alone.** For `product_push`, `product_restock`, `season_prep`, `pairing`, `otb_reorder`, `aged_stock`, `memo_action` and the catalog sources, any sale, stock received or listing for that SKU counts. KaratOS can't tell whether the person's action caused it. The baseline is what tells.
- **A funnel fix is judged by its step, not credited with a sale.** A website funnel often recovers on its own after a bad stretch, and other changes land in the same weeks. A `funnel_fix` entry never marked done is followed the same way from when it was first shown, so the lift of marked entries over that baseline, not the converted count alone, is what says a fix worked.
- **A budget shift is judged by its channel's new customers, not credited with a sale.** A channel's new customers can rise with the season, a new campaign or the ads the store would have run anyway, and the moved money's customers haven't spent their year yet. So a `channel_value` entry credits no dollars; one never marked done is followed the same way from when it was first shown, so the baseline shows how often a channel's new customers rise on their own.
- **Categories are only as good as the catalog.** A `pairing` entry for two categories matches a sale by each piece's category, from the POS's receipt or the listing's words. A piece no catalog reading places is in no category, and a listing is read only as far back as the results' earliest window.
- **Matching is only as good as identity matching.** A sale under a customer record that identity matching hasn't linked isn't credited.
- **No times-back fee.** The ledger doesn't know what the store pays, so the value report gives the dollars and leaves the division to the reader.
- **Worked out when it is read.** Entries settle when the results are read: the report, the brief, ask, Slack, the value report or threshold calibration. Reads are capped at 100,000 sale signals and the events read per type. A note says so when a read was cut.
- **Correlation, not proof.** A converted entry means the outcome followed the mark, not that the mark caused it. The baseline is the comparison: lift against entries nobody acted on.

## Code

- [`packages/core/src/money-results.ts`](../packages/core/src/money-results.ts): the result rows, `MoneyResultStore` and `InMemoryMoneyResultStore`.
- [`packages/store-postgres/src/money-results.ts`](../packages/store-postgres/src/money-results.ts): `PostgresMoneyResultStore`.
- [`supabase/migrations/20261224000006_money_list_results.sql`](../supabase/migrations/20261224000006_money_list_results.sql): the table and its policy.
- [`packages/retail/src/money-results.ts`](../packages/retail/src/money-results.ts): outcomes, matching, settling, the measured rates and the report.
- [`packages/server/src/money-results.ts`](../packages/server/src/money-results.ts): the service, the value line and the Slack context.

## Price fixes

For [the price check](price-check.md)'s `price_fix` entries, the report also has `priceFixes` once one is marked done: how many were marked done (`done`), how many of their listings went to at least the price suggested (`raised`), the units of those pieces sold after the change at the new price or more (`unitsSold`), and the margin they kept (`marginKeptCents`): each unit's price less the price before the fix, with its `formula`. The text says it in a line. A unit sold under the price suggested isn't counted.
