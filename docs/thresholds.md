# Threshold calibration

Some department rules raise a recommendation once a number crosses a threshold: a customer has waited a set number of open hours for a reply, a bench job has sat in a stage too many days, a job has lost too much metal, a piece has sat in the case too long, a finished repair hasn't been collected, a custom order has stalled or is running late for its due date, a VIP hasn't been back, an invoice is overdue, or cash hasn't reached the bank. The defaults are sensible for a typical jewelry store. The right value for one store depends on how that store actually works, though. A shop that casts in house moves faster than one that sends casting out, and a busy counter answers slower than a quiet one.

Threshold calibration reads the store's own history and suggests a value for each of these settings, with the evidence behind it. It only suggests. Nothing it does changes a setting. An operator reads the suggestions, decides, and changes the instance's settings in the usual way if they want to.

## What it calibrates

| Setting | What is measured | Suggestion |
| --- | --- | --- |
| `AWAITING_REPLY_HOURS` | For each customer, the open hours from their first unanswered message to the store's answer on any channel. It is counted the way clienteling's [awaiting-reply rule](departments/README.md#customers-waiting-on-a-reply) counts it: on the store's clock, in `STORE_HOURS`, skipping `STORE_CLOSED_DATES`, with references linked into customers across channels | The 90th percentile, rounded up to a whole hour, within the setting's 1 to 72 |
| `BENCH_STAGE_LIMIT_DAYS`, one per stage | For each spell a bench job spent in design, casting, setting, finishing, quality control or on hold, the whole days from entering the stage to moving to another one. It is counted the way the [stuck rule](departments/bench.md) counts it | The 90th percentile, at least 1 day, written per stage (`casting=5`) |
| `BENCH_METAL_LOSS_PERCENT` | For each finished job weighed in and out, the metal lost across its stages as a percent of the most issued to it. It is worked out the way the [metal-loss rule](departments/bench.md) works it out, to the milligram | The 90th percentile, rounded up to a tenth of a percent, within the setting's 0.1 to 50 |
| `INVENTORY_AGED_DAYS` | For each sale, the whole days the piece had sat in stock at the moment it sold: since the SKU last sold, or since it was first received when it hadn't sold before. It is counted the way the [aged-stock rule](departments/README.md#retail-day-limits) counts it, leaving out memo goods and sales of a SKU before any receipt of it. A sale with several lines of one SKU counts once | The 90th percentile, at least 1 day, within the setting's 1 to 1095 |
| `REPAIR_PICKUP_REMINDER_DAYS` | For each time a repair was marked ready, the whole days until the customer picked it up. It is counted the way the [follow-up rule](departments/README.md#retail-day-limits) counts it, from the ticket's ready record to its next status | The 90th percentile, at least 1 day, and below `REPAIR_UNCLAIMED_DAYS` so the instance accepts it |
| `CUSTOM_ORDER_STALLED_DAYS` | For each stage a custom order entered that isn't ready, delivered or cancelled, the whole days until its next stage was recorded. It is counted the way the [progress rule](departments/README.md#retail-day-limits) counts it, so a stage recorded again starts again | The 90th percentile, at least 1 day, within the setting's 1 to 365 |
| `CUSTOM_ORDER_AT_RISK_DAYS` | For each custom order taken in the period, the calendar days before its due date (negative after it) on the day it first reached finishing, ready or delivered: the point from which the [progress rule](departments/README.md#retail-day-limits) no longer calls it at risk. Days are counted the way the rule counts days left, against the latest due date the order's records give. An order later cancelled is left out | The 10th percentile, within the setting's 1 to 90 |
| `VIP_LAPSED_DAYS` | For each customer the [lapsed-VIP rule](departments/README.md#retail-day-limits) would judge (consented to marketing, by their latest profile, and $5,000 or more across the purchases read), the whole days between one purchase and the next. Purchases at the same moment count once. A gap belongs to the period its later purchase was made in | The 90th percentile, within the setting's 30 to 1825 |
| `INVOICE_OVERDUE_DAYS` | For each US dollar invoice due in the period that the books showed owed and then paid, by a nil balance or a paid status, the whole calendar days from its due date to the first record that showed it paid; 0 when it was paid by then. It is counted on the calendar, the way the [overdue rule](departments/README.md#retail-day-limits) counts it, and leaves out what the rule leaves out: voided, deleted and draft invoices and other currencies. An invoice first seen already paid is left out too, since when it was paid isn't known. A paid date is when the books first showed it paid, so a slow sync adds days | The 90th percentile, at least 1 day, within the setting's 1 to 365 |
| `LEAD_REPLY_TARGET_HOURS` | For each lead the [lead desk](lead-desk.md) first saw in the period that needed a first reply (a form, a message or a missed call; not a booking the customer made themselves), the open hours to the store's first answer, worked out the way the desk works its leads out: on the store's clock, in `STORE_HOURS`, skipping `STORE_CLOSED_DATES`. An unanswered lead counts toward `wouldRaise` up to its win, its close or now | The 90th percentile, rounded up to a whole hour, within the setting's 1 to 72. It is what the store manages now; a shorter target can be the better goal |
| `SALES_PACE_ALERT_PERCENT` | For each whole store day in the period, its online sales as a percent of the same weekday's average over the 8 weeks before it, counted the way [sales pace](sales-pace.md) counts a normal. A day is left out when fewer than 3 of those weeks are in the history, or when the normal has fewer than 3 orders, since the alert never fires then | The 10th percentile, rounded down to a whole percent, within the setting's 10 to 90, so the alert would have been raised on the worst tenth of the store's days |
| `MARKETING_NO_SALES_DAYS` | For each paid ad channel, each run of consecutive days it spent with no online order traced to it that ended with a traced order, counted the way [marketing return](marketing-return.md#spend-running-with-no-sales) counts it, on the ad account's days. A run cut off by a day without spend, or still going at the end of the period, isn't counted, since it says nothing about how long the spend took to bring a sale. Every run, ended or not, counts toward `wouldRaise` | One day past the 90th percentile, within the setting's 2 to 56, so the rule speaks up only after a longer dry spell than nine in ten of those that ended in a sale |
| `PRODUCT_COVER_DAYS` | For each piece that sold out in the period, the whole days from a stock reading at or under zero (a count, or a storefront variant's quantity) to the next reading above it, read the way [product performance](product-performance.md#product_cover_days) reads stock. A piece still sold out at the end of the period counts toward `wouldRaise` up to then, as does every spell longer than the limit | The 90th percentile, rounded up to a whole day, within the setting's 3 to 90, so a strong seller is raised to restock with as many days of cover as nine in ten of the store's restocks took |
| `CATALOG_GAP_MIN_CENTS` | Each online sale line's unit price in the period, from completed sales on the online channel, each order once (see [catalog gaps](catalog-gaps.md#catalog_gap_min_cents)); `wouldRaise` counts the lines at or over each value | The 10th percentile, rounded to $10, within the setting's $50 to $10,000, so the rule raises pieces worth as much as nine in ten of what the store sells online |
| `CUSTOM_QUOTE_FOLLOWUP_DAYS` | For each custom quote sent in the period that the customer accepted or declined, the whole days from it being sent to the answer, read the way the [custom deal funnel](custom-funnel.md) reads quotes. A quote still open counts toward `wouldRaise` up to now | The 90th percentile, rounded up to a whole day, within the setting's 1 to 30, so a quote is followed up once it has waited longer than nine in ten of the store's answered quotes took |
| `REVIEW_ASK_DAYS` | For each review written in the period that names its customer (Judge.me and Yotpo do), the whole days from that customer's latest online order delivered (or shipped, plus 3 days to arrive), custom order picked up or repair collected, up to 60 days before, to the review, read the way the [review desk](review-desk.md#ask-for-a-review) reads handovers. A review written within the current window counts toward `wouldRaise` | The 90th percentile, rounded up to a whole day, within the setting's 1 to 30, so the ask list keeps a customer about as long as nine in ten of the store's own reviewers took to write unasked |
| `APPOINTMENT_CONVERSION_DAYS` | For each consult kept in the period (an Acuity Scheduling or Calendly booking neither cancelled nor a no-show), the whole days to the customer's first sale or custom quote within 90 days, matched by identity, read the way the [appointment desk](appointment-desk.md#the-report) reads conversion. A consult that converted after the current window counts toward `wouldRaise` | The 90th percentile, rounded up to a whole day, within the setting's 1 to 60, so the conversion window takes in nine in ten of the store's own consults that converted |
| `AUDIENCE_COOLDOWN_DAYS` | For each campaign in the period that reached a customer a campaign had already reached (a Mailchimp campaign to an audience they were seen in, an Attentive one-time message), matched by identity, the days since the one before, to a tenth of a day, read the way [audiences](audiences.md#who-is-kept-out) read sends. Klaviyo's campaigns don't say who they reached and don't count. A repeat closer than the current cooldown counts toward `wouldRaise` | The 10th percentile, rounded down to a whole day, within the setting's 1 to 90, so the cooldown holds back only the closest tenth of the store's own repeat sends |
| `SEASON_LEAD_DAYS` | For each peak of the store's [season plan](season-plan.md#the-calendar) calendar that falls in the period, each completed sale in its window up to the peak, and the days before the peak it came in. One that came in more than `SEASON_LEAD_DAYS` less 14 days before its peak, before a reorder placed when the plan first shows up could arrive, counts toward `wouldRaise` | The 90th percentile, rounded up, plus the 14 days a reorder needs, within the setting's 14 to 120, so the plan shows up in time to restock for nine in ten of the season's orders |
| `OTB_STOCK_TO_SALES` | For each week in the period that starts a month among the store's top quarter of whole months by sales, the stock on hand at retail at the week's start over the next 30 days' sales, as [open to buy](open-to-buy.md#settings) reads them. A week above the current ratio counts toward `wouldRaise` | The 90th percentile, rounded to 0.1, within the setting's 0.5 to 12 |
| `OTB_MONTHS` | Days from each purchase order's creation to its expected date (`expectedBy` or `requiredBy`), for orders in the period. One taking longer than `OTB_MONTHS` × 30 days counts toward `wouldRaise` | The 90th percentile in 30-day months, rounded up, plus the current month, within the setting's 1 to 6, so the plan reaches past the time nine in ten orders take to arrive |
| `MEMO_TERM_DAYS` | Days from each memo's date to its own due-back day, for memos in the period whose system gives one (a memo line's `dueBack` or a receipt's `memoDueAt`), as [the memo desk](memo-desk.md) reads them. One shorter than `MEMO_TERM_DAYS` counts toward `wouldRaise`: the estimate would put it due later than its vendor asked | The 10th percentile, rounded down, within the setting's 7 to 365, so an estimate is due no later than nine in ten of the store's vendors ask |
| `CUSTOMER_VALUE_MIN_COHORT` | Each acquisition channel's monthly cohort of new customers whose first purchase came in the period, counted the way [customer value](customer-value.md#by-channel) counts them. One smaller than `CUSTOMER_VALUE_MIN_COHORT` counts toward `wouldRaise`: it would read too few to judge | The spread of the store's own customers' 365-day value (standard deviation ÷ mean, over every customer whose first purchase is a year old) gives the cohort size whose average is within 25% of the truth at one standard error: (spread ÷ 0.25)², rounded up, from 3 to 200. Unit: customers |
| `PAIRING_MIN_ORDERS` | The period split in two halves: each pair of pieces or categories bought together twice or more in the first half with a lift of 1.5 or more, and whether it still had one in the second. The visits together of those that didn't are coincidences | One more than the 90th percentile of the coincidences' visits together, within the setting's 2 to 100, so nine in ten coincidences never show as a [pair](pairings.md) |
| `PAIRING_WINDOW_DAYS` | The days from each known customer's first purchase in the period to their next | Twice the 90th percentile, rounded up to 30 days, within the setting's 30 to 1096, so a [follow-on](pairings.md#follow-on-pairs) that starts in the window is seen through for nine in ten customers. A period shorter than the store's return time can only show the shorter returns |
| `QUALITY_LEAD_MIN_CENTS` | The won value (the order's amount, else the accepted quote's) of each [custom deal](custom-funnel.md) whose deposit came in during the period | The 10th percentile, rounded down to $100, within the setting's $100 to $100,000, so a custom lead budgeting or quoted at what nine in ten of the store's own wins came to counts as a [quality lead](store-goals.md#quality-custom-leads). Each won deal is one observation |
| `FUNNEL_DROP_ALERT_PERCENT` | For each whole week in the period and each [website funnel](website-funnel.md) step with 30 or more entries that week and the week before, how far its conversion fell against the week before, in percent (a rise is a negative drop) | The 90th percentile, rounded up, within the setting's 5 to 90, so only the worst tenth of the store's own weeks raise an alert. Each step-week is one observation |
| `PRICE_TARGET_MARGIN_PERCENT` | The margin of each unit sold in the period whose cost is known: (its price after discount − its cost, from the product's cost field or a supplier's invoice line) ÷ its price | The 10th percentile, rounded down, within the setting's 10 to 80, so [the price check](price-check.md) flags only pieces priced thinner than nine in ten of the store's own sales. What the store sells at, not what it should: a higher target can be the right call |
| `MONEY_RESULT_DAYS` | For each [money list](money-list-results.md) entry marked done in the period, the days, to the tenth, from the mark to its outcome (the sale, payment, order paid, quote accepted, repair picked up and so on) within 90 days, matched as money list results match. An outcome after the current window counts toward `wouldRaise` | The 90th percentile, rounded up to a whole day, within the setting's 1 to 60, so the window takes in nine in ten of the outcomes that came |
| `RETURN_RATE_ALERT_PERCENT` | For each SKU with 5 or more units sold in the period, how far its return rate (units returned over units sold) runs above the store's own over the same period, in percent, counted the way the [returns desk](returns-desk.md#the-report) finds hotspots; only SKUs above the store's rate count. A SKU at or above the current line counts toward `wouldRaise` | The 90th percentile, rounded up to a whole percent, within the setting's 25 to 400, so only the tenth of pieces furthest above the store's rate are hotspots |
| `GIFT_CARD_NUDGE_DAYS` | Days from each gift card's sale in the period to its first redemption, for cards matched to it by the card, its recipient or its buyer (the [gift card desk](gift-cards.md#matching-a-redemption-to-its-card)'s matching; never by allocation, which doesn't say when that card was spent). A card first spent at or after the current age counts toward `wouldRaise`: it would have been listed to nudge first | The 90th percentile, rounded up to a whole day, within the setting's 7 to 180, so a card is listed to nudge only once it is slower than nine in ten of the store's cards |
| `CASH_DEPOSIT_LAG_DAYS` | For each cash sale, the whole days until the first cash deposit the bank recorded at or after it, so one deposit can cover several days of sales. Only bank records categorized as cash deposits, for a positive amount, count. Amounts aren't compared: whether the cash all arrived is the [cash-deposits rule's](departments/README.md#retail-day-limits) own check, and a short deposit shouldn't make the lag look longer | The 90th percentile, at least 1 day, within the setting's 1 to 14 |

A suggestion at the 90th percentile means the rule would raise roughly the slowest or worst tenth of what the store usually does. `CUSTOM_ORDER_AT_RISK_DAYS` and `SALES_PACE_ALERT_PERCENT` run the other way. The pace alert is raised below its percent, so its suggestion is the 10th percentile of days, and the alert compares part of a day against the same part of a normal one, which swings more than a whole day does; a store that wants fewer alerts can keep a lower percent. For custom orders: the rule raises an order with that many days left or fewer, so the worst tenth is the orders that reached finishing with the least time to spare, and the suggestion is the 10th percentile. An order still before finishing at that point is running later than nine in ten of the store's orders did. A store whose orders usually reach finishing with plenty of time gets a long lead; one that usually finishes close to the date gets a short one, which may be later than it wants to warn a customer, so it can keep a longer lead.

These day limits are settings but aren't calibrated, because the store's history can't honestly say what they should be:

- **`REPAIR_UNCLAIMED_DAYS`**, when a ready repair gets a final notice instead of a reminder. When a piece counts as unclaimed comes from the store's repair terms and its state's unclaimed property rules, so how long customers usually take says nothing about it.
- **`OCCASION_LEAD_DAYS`**, how far ahead a customer's birthday or anniversary is raised. It is how much notice the store wants to give itself, a choice rather than something customers do. Nothing in the history records when a reminder would have been early enough.
- **`MEMO_WARNING_DAYS`**, how long before a memo is due back it is raised. That depends on each supplier's memo terms and how long a return takes to ship, which the store's records don't hold. When memos were settled shows how the store kept to its terms, not how much warning it needed.
- **`MISSED_CALL_DAYS`**, how long an unreturned missed call stays on the list. Every unreturned call in it is raised at once, from the day it is missed, so the setting isn't a wait the rule raises at. How long the store takes to call back would only stretch the list for a store that is slow to return calls; how long a missed call is still worth returning is the store's call.
- **`CASH_DEPOSIT_WINDOW_DAYS`**, how many days of cash and deposits finance compares. It is a reconciliation period, not a wait: the deposit lag, which is calibrated, already measures the store's rhythm of banking cash. A longer window only smooths the comparison over more days, and how often to reconcile is the store's choice.
- **`APPRAISAL_UPDATE_YEARS`**, when an insurance appraisal is old enough to update. Whether a customer is underinsured depends on what metal and stone prices did since, and on what their insurer asks for. When customers happened to come back for a new appraisal says how often they think of it, not how often they should.
- **`CAMPAIGN_MEASURE_DAYS`**, how long after a campaign its return is measured. Measuring it from history would need the time of each attributed sale, and no connector records attributed sales yet: they come only from the store's own `campaign.sale_attributed` events, whose time is when the attribution was recorded, not when the customer bought. Klaviyo and Mailchimp record their campaigns with no cost, which the rule leaves alone. Set it from the attribution window of whatever attributes the sales.
- **`STRUCTURING_REVIEW_DAYS`**, how many days of one customer's cash the structuring watch adds up. It belongs to the store's AML program. Calibrating it from how often customers pay in cash would tune the watch around the very pattern it is meant to catch.
- **`WARRANTY_REVIEW_DAYS`**, how far back supplier documents are checked for the System of Warranties statement. Every invoice and memo should carry it, whatever its age; the window is only how far back the store wants to chase a supplier.
- **`LEAD_QUIET_DAYS`**, how long after the store's answer a lead counts as gone quiet. It is when the store wants to follow up, a choice rather than something the history measures: how long customers took to write back only says how patient the store has been, and a lead that went quiet for good never writes back at all.
- **`REORDER_SALES_DAYS`**, how many days of sales the reorder rule counts. It sets what "selling" means for the store's stock, together with the rule's two sales; the history could say how fast pieces sell, but not over how long the store wants a pace to count. It is the store's call.

Other numbers the rules use, such as compliance's Form 8300 figures, which the law sets, are fixed in code. They aren't settings, so there is nothing to calibrate for them; [what stays fixed](departments/README.md#what-stays-fixed) lists them and why.

## The evidence

Each suggestion comes with:

- **`current`**: what the rule runs with now. This is the instance's own setting, or the default when the setting isn't set.
- **`suggested`** and **`change`**: the suggested value, and whether it would `raise`, `lower` or `keep` the current one.
- **`sample`**: how many finished observations the suggestion is drawn from. These are answered waits, spells that ended, jobs that closed, pieces that sold, repairs picked up, custom orders that reached finishing, gaps a VIP's next purchase ended, invoices paid, or cash sales deposited. A wait still open, a spell still going, a job still at the bench, a piece still in the case, a repair still waiting, a custom order still before finishing, a VIP not back yet, an invoice still owed or cash not yet in the bank can't be measured to its end, so it isn't in the sample. Neither is a ready repair that went back to the bench rather than to its customer.
- **`distribution`**: the median, the 90th percentile and the largest observation, in the setting's unit. `CUSTOM_ORDER_AT_RISK_DAYS` adds `p10`, the 10th percentile its suggestion is drawn from.
- **`wouldRaise`**: how many of the period's observations the rule would have raised at the current value and at the suggested one, out of how many it judged. Open waits and spells count here, measured up to now, because the rule judges them too. These counts are per wait, spell, job, sale, piece on hand, custom order, gap, invoice or cash sale. The awaiting-reply rule groups customers who haven't bought into one recommendation, and the overdue and cash-deposit rules raise one recommendation for all they find, once the money comes to a set amount, so the number of recommendations a rule raises can be smaller than the count.
- **`confidence`**: `low` under 50 observations, `medium` under 200, and `high` from 200 on.
- **`basis`**: what was measured, in one sentence.

**No suggestion is made from fewer than 20 observations.** With fewer, `suggested`, `change` and `confidence` are `null`, and `reason` says how many there were and that 20 are needed. With none at all, it says there is nothing to suggest from. The counts at the current value are still given.

The report also carries the period, the percentile used, the minimum sample, and a note that nothing in it changes a setting. A suggestion describes what is usual for this store, not what is good. A store that answers slowly gets a slow suggestion, so keeping a stricter value can be the right call.

## The rules

- **The period is store days.** By default it is the last 180 days on the store's calendar, in `STORE_TIME_ZONE`, up to now. `?days=` picks anywhere from 7 to 730. An observation belongs to the period when it started in it: the customer's first unanswered message, the job's entry into the stage, the job's last weighing, the repair being marked ready, the custom order entering the stage, or the cash sale.
- **A VIP's gap is measured at the purchase that ends it.** Like aged stock below, a gap can be longer than the period, so it belongs to the period its later purchase was made in. Every VIP is judged in `wouldRaise` too, by their days since their last purchase, because the rule judges every one of them. Purchases are read from the store's history, up to the limit below, so a VIP's earliest purchases can be left out of a long history.
- **A custom order belongs to the period it was taken in.** One not at finishing yet counts in `wouldRaise` by its days left now, or past due, as the rule judges it.
- **Invoices belong to the period they fell due in.** One still owed counts in `wouldRaise` by its days past due now.
- **Aged stock is measured at the sale.** A piece can sit longer than any period, so a sale belongs to the period it was made in, however long ago the piece came in. Every SKU on hand now is judged in `wouldRaise` too, whenever it came in, because the rule judges every one of them. A long period gives the slow sellers a chance to show up in the sample.
- **Only the organization's own history is read.** The instance reads its own organization's signals and drops any other organization's that a store hands back.
- **The result is deterministic.** The same history, settings and time give the same report, whatever order the history is read in.
- **A wait is measured for at most 14 days.** After that the awaiting-reply rule leaves a message alone (`REPLY_LOOKBACK_DAYS`). A wait answered later than that isn't in the sample, but it still counts as one the rule would have raised.
- **History is read up to 100,000 signals for each of replies, bench work, stock, customers' purchases and finance.** Repairs' and custom orders' history is read with bench work's, since bench jobs read it too. If a store has more, the oldest are left out and `truncated` is `true`. Ask for a shorter period then.
- **It is read-only.** No event, signal, recommendation or setting is written.

## Asking for it

`GET /v1/thresholds/suggestions` with the instance key. The support key gets 403, because the suggestions are worked out from the store's own customers, sales, repairs, bench jobs, invoices and bank records. An instance not given its settings answers 503.

```sh
curl -H "Authorization: Bearer $INSTANCE_API_KEY" "https://<instance-host>/v1/thresholds/suggestions?days=90"
```

```json
{
  "thresholds": {
    "period": { "startDay": "2026-09-03", "endDay": "2026-12-01", "timeZone": "America/Chicago", "days": 90, "from": "…", "to": "…" },
    "percentile": 0.9,
    "minimumSample": 20,
    "truncated": false,
    "suggestions": [
      {
        "setting": "AWAITING_REPLY_HOURS",
        "unit": "business hours",
        "current": 6,
        "suggested": 3,
        "change": "lower",
        "sample": 30,
        "minimumSample": 20,
        "confidence": "low",
        "distribution": { "median": 1, "p90": 3, "max": 7 },
        "wouldRaise": { "current": 4, "suggested": 11, "of": 31, "what": "customer waits for a reply" },
        "basis": "Open hours, on the store's clock, …"
      },
      {
        "setting": "BENCH_STAGE_LIMIT_DAYS",
        "stage": "finishing",
        "unit": "days",
        "current": 3,
        "suggested": null,
        "change": null,
        "sample": 5,
        "confidence": null,
        "reason": "only 5 finished spells in finishing and polish in the period; at least 20 are needed before a suggestion means anything",
        "…": "…"
      }
    ],
    "note": "Suggestions only: nothing here changes a setting. …"
  }
}
```

`npm run thresholds` calls one instance and prints the same report as text, or as JSON with `--json`. It reads the instance key from `INSTANCE_API_KEY`, never from a flag, sends it only to this route on the instance's own host, and follows no redirect.

```sh
INSTANCE_API_KEY=... npm run thresholds -- --url https://<instance-host>
INSTANCE_API_KEY=... npm run thresholds -- --url https://<instance-host> --days 90 --json
```

To take a suggestion, change the setting as in [store hours](deployment/instances.md#store-hours), [bench limits](deployment/instances.md#bench-limits) or [retail day limits](deployment/instances.md#retail-day-limits), and restart the instance.

In code, `suggestThresholds` works out the report from signals already read, and `readThresholdSuggestions` reads them from the store first. Both are in `packages/server/src/thresholds.ts`.
