# The daily brief

Each morning an instance builds a short summary of the store's previous day from the data it has synced. The brief covers four things:

1. **Yesterday's sales.** It gives the number of sales, gross, refunds and net, by channel and by system, next to the same weekday a week earlier.
2. **Sales pace.** How the day's online and other sales compared with a normal day of that weekday, with abandoned checkouts and unpaid orders worth a follow-up (see [sales pace](sales-pace.md)).
3. **Anything unusual.** These are open findings of the payout, stock-count, waiting-customer and return-rate rules, plus any connector that failed, went stale, hasn't run or isn't syncing.
4. **Recommendations waiting on you.** These are the other open recommendations, with the highest dollar impact first.

On the first day the store is open in January (from `STORE_HOURS` and `STORE_CLOSED_DATES`), a **Your review** section opens the brief (`brief.yearReview`): "Your 2026 review is ready (GET /v1/review?period=2026)." with the [year review](year-review.md)'s top three lines (sales against the year before, what KaratOS brought in, the first focus point). On the first open day of April, July and October it is the quarter just ended ("Your Q3 2026 review is ready"). On other days there is no such section.

When `STORE_GOALS` sets goals, a **Goals** section opens the brief, before sales (`brief.goals`), every day: each [store goal](store-goals.md) with its figure on the brief's day and its period so far, and whether it is met, on pace or not on pace with how far short at the pace (and about how many dollars). It is judged at the end of the day the brief covers, or now while that day is under way. A goal nothing feeds says it is not connected, never 0. With no goals set there is no section.

On an instance with the [money list](money-list.md), a **Money list** section comes after sales pace (`brief.moneyList`): how many actions are on today's list and the expected value at stake on the whole of it, then the top 5, each with its customer, expected value, urgency, why, the next step and the events it rests on. It is worked out as of when the brief is built, less what people marked done or snoozed, and left out when there is nothing on the list or it can't be worked out (the instance logs why).

On the store's first open day of the week, an instance with [money list results](money-list-results.md) adds **What the money list brought in** after the Money list section (`brief.moneyResults`): the entries marked done over the last 7 days, how many settled and converted, the dollars collected and booked, and the biggest result credited that week. It is shown only when there is a result, left out when the money list's systems aren't connected, and left out and logged when the results can't be read.

On an instance with the [lead desk](lead-desk.md), a **Leads** section comes before "Waiting on you": new inquiries past their reply time, those still waiting, and those gone quiet with a suggested follow-up, as the desk stood when the brief was built (`brief.leads`). If the desk can't be read, the brief is built without the section and the instance logs why. After it comes the [lead scorecard](lead-desk.md#the-scorecard) (`brief.leadScorecard`): on the store's first open day of the week a **Lead scorecard, weekly** section with last week against the week before, the last 28 days and the slowest channel and best-converting source; on other days one line on the last 28 days. It is worked out as of when the brief is built, and left out when the store had no leads in the last 56 days or the scorecard can't be worked out.

On an instance with the [custom deal funnel](custom-funnel.md), a **Custom deals** section follows the lead scorecard (`brief.customFunnel`): the last 30 days in one line (inquiries, quoted, won and won value, and the follow-ups' count and value), then the top 5 follow-ups, each with why, the next step and its expected value. It is worked out as of when the brief is built, and left out when there were no custom deals in the last 180 days and nothing to follow up, or when the funnel can't be worked out (the instance logs why).

On an instance with the [review desk](review-desk.md), a **Reviews** section follows custom deals (`brief.reviewDesk`): the last 30 days in one line (reviews, the average rating and its trend against the 30 days before, the share at 1 or 2 stars, the median reply time, reviews unanswered and reviews per 100 orders, then how many reviews to reply to and customers to ask), then the top 3 reviews to reply to, oldest first, each with its draft, and the top 3 customers to ask. It is shown whenever a review source has sent a review in the last year, worked out as of when the brief is built, and left out otherwise or when the desk can't be worked out (the instance logs why). KaratOS posts no reply and sends no ask.

On an instance with a booking system connected (Acuity Scheduling or Calendly), a **Today's appointments** section follows reviews (`brief.appointments`), from the [appointment desk](appointment-desk.md): who is coming in on the morning the brief is read (the day after the brief's date), each with the time, the type, the booking system and what the store's own records say about them (past purchases, an open quote, an open lead, a past repair), then the desk's line on the last 30 days of consults and the top 5 consults to rebook or follow up, each with why, the next step and its expected value. A follow-up the custom deal funnel already lists is left to the Custom deals section. With no booking system connected the section is left out altogether, and one connected but not synced yet prints its coverage line, never 0 appointments. It is left out, too, when the desk can't be worked out (the instance logs why). KaratOS books, cancels and sends nothing.

On an instance with the [returns desk](returns-desk.md), a **Returns** section follows (`brief.returns`, before today's appointments in the text) when there is an open return to save or a piece coming back well above the store's own rate: one line with the open returns, the refund at risk and the value of saving them, the five most valuable to save, each with its save (a free resize, an exchange, store credit or a repair) and its value, and the worst hotspot with its likely cause. It is worked out as of now. With nothing open and no hotspot there is none; with no store or point of sale connected it is left out. KaratOS never refunds or exchanges anything.

On an instance with the [repair desk](repair-desk.md), a **Repairs** section follows Returns (`brief.repairs`) when a repair job is late (past its promised day by more than `REPAIR_LATE_GRACE_DAYS`) or a finished job is waiting to be picked up: one line with the late jobs and their value and the pickups waiting with the balance due, then up to five late jobs, most days late first, and up to five pickups, largest balance first, each with the follow-up rule's step when one is due. `brief.repairs` carries `late`, `lateValueCents`, `pickups` and `valueWaitingCents`, and no customer. It is worked out as of now. With nothing late and nothing waiting there is none; with no repair system connected it is left out. KaratOS changes no ticket and sends nothing.

On an instance with the [gold buying desk](gold-buying-desk.md), a **Gold buying** section follows Repairs (`brief.goldBuying`) when the desk has an action: metal past `GOLD_HOLD_DAYS` to send while spot is up, a refiner paying under 90% of spot, purchases over 85% of melt in the last 30 days, or a purchase with no verified seller ID. One line gives the actions, the metal on hand at spot and the purchases past the hold, then each action with its rule, evidence and value. `brief.goldBuying` carries `actions`, `pastHold` and `valueAtSpotCents`, and no seller. It is worked out as of now. With no action there is none; with nothing that feeds the desk connected it is left out. KaratOS sells, sends and pays nothing.

On an instance with the [gift card desk](gift-cards.md), a **Gift cards** section follows Gold buying (`brief.giftCards`) when gift cards sold in a holiday window (November 15 to December 31) are still unredeemed past `GIFT_CARD_NUDGE_DAYS`: one line with those cards and their balance, every card past the age and what nudging them is worth with its formula, then up to three of the holiday cards, each with its next step, and how many have a holder the store knows (the "gift card holders yet to visit" audience lists those who agreed to hear from the store). Otherwise there is none; with nothing that reports gift cards connected it is left out. KaratOS never issues or adjusts a card, and sends nothing.

On a Monday morning (the brief for Sunday), an **Audiences this week** section (`brief.audiences`), after the Money list section and What the money list brought in, names the two biggest [audiences](audiences.md) by value, with their sizes and values, and says to export one and send it from the store's own email or text tool. It is worked out as of now, so other days, and briefs read more than a week from now, have none; with nothing that feeds audiences connected it prints its coverage line. KaratOS sends nothing.

From `SEASON_LEAD_DAYS` (45) before the next peak through the peak itself, a **Season plan** section follows audiences (`brief.season`), from the [season plan](season-plan.md): the days to go, the plan (last season times the year-over-year pace, with its formula), the top three gaps among last season's top movers with what each is worth, and the checklist steps overdue, due today or due within the week, each with its stable id. It is worked out as of now, so only the briefs for today and yesterday have it; with no sales system connected it prints its coverage line. KaratOS orders, lists and sends nothing.

On the first day of a month the store is open (from `STORE_HOURS` and `STORE_CLOSED_DATES`), an **Open to buy for YYYY-MM** section follows the season plan (`brief.openToBuy`, `kind: "monthly"`), from [open to buy](open-to-buy.md): the store's open to buy for each planned month, each category's figure this month (positive for room to buy, negative for overbought) with its weeks of supply and sell-through, the top reorders that fit the budget, and the category with the most cash tied up in aged stock. On any other morning a category that went overbought this month since the morning before gets an **Open to buy alert** in its place (`kind: "alert"`). Other days have none. It is worked out as of now, so only the briefs for today and yesterday have it; with no sales system connected it prints its coverage line. KaratOS orders, prices and sends nothing.

When a memo piece is overdue or due back within 7 days, a **Memo due back** section follows open to buy (`brief.memo`), from [the memo desk](memo-desk.md): how many are overdue and due this week at cost, and each piece with its vendor, due-back day (marked when estimated) and whether to buy it, ask to extend it or send it back. No section otherwise; with nothing that marks memo stock connected, the not-connected line.

On an instance with the [vendor desk](vendor-desk.md), a **Vendors** section follows Memo due back (`brief.vendors`) when a purchase order is late (past its due day by more than `PO_LATE_GRACE_DAYS`), an invoice line is billed above its order's cost or an invoice with a natural diamond has no warranty statement: one line with the late orders and their value at cost, the over-billed lines and their money and the documents missing a statement, then up to five of the actions, each with its rule, evidence and formula. `brief.vendors` carries `lateOrders`, `lateValueCents`, `overBilledLines`, `overBilledCents` and `warrantyGaps`. It is worked out as of now. With none of these there is none; with nothing that reads purchase orders or supplier invoices connected it prints its coverage line. KaratOS contacts no vendor.

On the first day of a month the store is open, a **Customer value for YYYY-MM** section follows open to buy (`brief.customerValue`), from [customer value](customer-value.md), for the month just ended: its new customers by acquisition channel, their projected 365-day value (each channel's new customers × its measured 365-day value per customer, labelled as a projection), the channel whose customers pay back best within a year against its first orders alone, the money list's `channel_value` suggestion with its id when there is one, and the tiers' counts and revenue shares. Other days have none. It is worked out as of now, so only the briefs for today and yesterday have it; with no sales system connected it prints its coverage line. Counts and dollars only; KaratOS sends nothing and changes no budget.

On a Monday morning (the brief for Sunday), a **Pairings this week** section follows the season plan (`brief.pairings`), from [pairings](pairings.md): the top pair with its visits together and lift, the top cross-sell to show on a piece's page with what it is worth and its formula, the top follow-on (what customers buy next and how many days later), and the customers ready for the next piece, with their count, value and export path. It is worked out as of now, so other days, and briefs read more than a week from now, have none; with no sales system connected it prints its coverage line. KaratOS lists, links and sends nothing.

On a Monday morning, a **Website funnel this week** section follows pairings (`brief.siteFunnel`, `kind: "weekly"`), from the [website funnel](website-funnel.md): the last 28 days' steps and their conversions, web orders a day against the goal of 1 to 5, and the top fix with what it is worth and its formula. On any other morning a step's 7-day conversion fell `FUNNEL_DROP_ALERT_PERCENT` or more against the 7 days before, a **Website funnel alert** takes its place (`kind: "alert"`) with the step, its rate then and now, and the top fix. Other days have none. It is worked out as of now; with neither Google Analytics nor a website store connected it prints its coverage line. KaratOS changes nothing on the website.
A **Price check** section follows (`brief.priceCheck`), from [the price check](price-check.md), on a day when a metal moved 5% or more on its latest reading in the day before the brief (the move the metals department's `metals.price-move` rule raises, named once, not as a second recommendation) or a piece is flagged that wasn't a day earlier: each newly flagged piece with what it is flagged for, today's and the corrected price and what it is worth, and how many pieces are to reprice in all with their value. On other days there is no section. With no website store or stock system connected it says so in place of the section, never 0. KaratOS changes no price.

On an instance with an ad connector (Google Ads, Meta Ads, TikTok Ads) or an email tool (Klaviyo, Mailchimp) synced, [marketing return](marketing-return.md) follows (`brief.marketing`): on the store's first open day of the week a **Marketing return, weekly** section with the last 7 days against the 7 before, the last 28 days by channel with the store's own figures beside each platform's claim, and the callouts (best and lowest return, spend with no sales, return fallen sharply); on other days one line on the last 7 days. It is left out when nothing has synced for it or it can't be worked out, and the instance logs why.

On an instance with Google Analytics product rows or online sales, an **Online products** section follows ([product performance](product-performance.md), `brief.products`): the last 28 days in one line (product views, add-to-cart and purchase rates, units and revenue beside what Google Analytics reports, and how many pieces there are to push, fix, restock and clear), then the five callouts with the most at stake, each with why, the next step and its estimate. It is worked out as of when the brief is built, and left out when neither Google Analytics nor an online storefront has data, so a store without them isn't told so every day. A strong seller the selling-out rule raised (`inventory.selling-out`) is listed under what is waiting on you.

On an instance with both a website store and a point of sale or inventory system connected, a **Catalog gaps** section follows ([catalog gaps](catalog-gaps.md), `brief.catalog`): how many pieces are in stock but not online, sold out online but in the case, listed with gaps and online but not in stock, then the five gaps with the most at stake, each with why, the next step and its value. With either side not connected it is left out, and the coverage lines say which isn't. A high-value piece the catalog gap rule raised (`inventory.catalog-gap`) is listed under what is waiting on you.

The brief only reports what was synced. It never estimates a missing figure. When the instance has no data, the brief says so in words and shows no zeros.

## Where it comes from

| Part | Read from | Cited by |
| --- | --- | --- |
| Sales | `sale.completed` events (each one's `totalCents` and `channel`) and `sale.returned` events (the sum of each line's `refundCents`), dated by when they happened (`occurredAt`) | Every figure carries the ids of the events it was counted from and the systems (event sources) that sent them. Sales and refunds are cited separately |
| Same day last week | The same events, for the store day 7 days earlier | The same citations |
| Unusual | Open recommendations from `finance.payout-match`, `inventory.stock-agreement`, `clienteling.awaiting-reply`, `sales.high-return-rate`, `sales.online-pace` and `marketing.spend-without-sales`, plus the sync runner's last result for each connector | Each finding carries its recommendation id, the rule that raised it, and the event and signal ids in its provenance. Each sync problem names its system and, for a failure, the scrubbed error |
| Waiting on you | Every other recommendation raised in the 14 days before the morning after the day that nobody has accepted, rejected or overridden | The recommendation id and its provenance |

Connector events don't carry a channel on returns, so in the channel breakdown refunds are listed under `returns`. The system breakdown shows which system each refund came from.

A finding that is raised again each day is listed once, by its latest raising. If someone has answered that latest raising, the finding is left out. The rules the brief treats as unusual are listed in `BRIEF_UNUSUAL_RULES` in [`packages/retail/src/brief.ts`](../packages/retail/src/brief.ts). A rule is known by the prefix of the recommendation ids it raises.

A connector is called stale when its last finished sync is more than 24 hours old. Sync results are kept in memory, so a connector that hasn't finished a sync since the instance last started is reported as not run yet.

## Saying what it doesn't know

- **No sales ever synced.** The sales section says no sales have synced and shows no figures. If nothing else has synced either (no recommendations and no successful sync), the whole brief says the instance has no synced data. It still lists any connector that failed or is missing its settings, because that is usually why.
- **A quiet day.** If sales have synced before, a day with none shows "no sales; no refunds". The brief also cites the latest earlier sale (its event id, system and time), so the zero is backed by the record that shows sales were syncing.
- **Data it couldn't read.** Retention keeps the fields the brief reads when it clears a sale or a return ([durable history](architecture/data-retention.md#durable-history)), so a brief for an old day is counted in full. An event whose payload was cleared with nothing kept (before durable history), or that can't be read, isn't counted. Its id is listed under `uncounted`, and that day's figures are marked `partial`. The same applies to a day with more than 10,000 sale events: only the first 10,000 are read.
- **Sync results unknown.** If the brief is built without sync results, it says so instead of reporting that no connector had a problem.
- **Nothing connected that would count it.** Each section is worked out from the systems that feed it ([Not connected, never 0](coverage.md)). When none is connected, the section is `null` and says so in words, for example "Leads: not connected: lead forms, Quo, booking, messages", never 0 leads. A system that is connected but hasn't finished a sync says "connected, not synced yet". One whose last sync failed or is stale has its figures shown with that said. The sales section is `not_connected` or `not_synced` the same way. The brief ends with a "What is connected" list and carries each feed's `coverage`.


## Days and time zones

A store day runs from local midnight to local midnight in `STORE_TIME_ZONE` (America/New_York by default). A sale at 11:30 pm Eastern on the 18th is counted on the 18th, even though in UTC it happened on the 19th. On the day the clocks go forward the store day is 23 hours long, and on the day they go back it is 25. The comparison day is the same weekday a week earlier, counted on the store's calendar, so a comparison across a clock change still covers whole store days.

## When it is built

The instance builds yesterday's brief once a day at `BRIEF_HOUR` on the store's clock (7 by default).

- **On a schedule.** When the instance starts, it checks right away. After that it sleeps until the next `BRIEF_HOUR`, worked out on the store's clock, so the hour is still 7:00 after a clock change. If the hour falls in the skipped hour on the day the clocks go forward, the brief is built when the clocks jump.
- **Saved once.** Each brief is saved in the `daily_briefs` table, one row per organization and day. If a brief is already saved for that day, nothing is built or sent. So when the instance restarts after the hour, the day's brief is not built or delivered again, and when it restarts before the hour, it waits for the hour. If two instances race, the database keeps only one brief for the day, and only the one that saved it delivers it.
- **Fresh findings first.** Just before it builds a due brief, the instance runs the department rules, unless a run finished in the last 10 minutes or one is in progress, which it waits for. A failed run doesn't stop the brief; the brief says when its findings were last refreshed instead. See [scheduled reasoning](deployment/instances.md#scheduled-reasoning). With `REASON_SCHEDULE=off` the brief is built from the findings as they are.
- **Retried on failure.** If a build fails, nothing is saved and it is tried again 15 minutes later.
- **Not built late.** A morning missed while the instance was down is not built afterwards. `GET /v1/brief?date=` can still read that day.
- **Logged as counts.** The log line lists counts only, such as `brief 2026-11-18 built: 12 sales, 1 refunds, 2 unusual, 0 sync problems, 5 waiting`. The brief's text, which names customers' spending and recommendation details, goes only into the database and to the webhook.

## Reading it

`GET /v1/brief?date=YYYY-MM-DD` needs the instance API key. The support key gets 403, because the brief contains business data. With no `date`, it returns yesterday on the store's calendar. It works out the brief from current data each time. Today is allowed and covers the day so far. A day after today in the store's time zone is refused with 400. The route only reads: it doesn't run reasoning, save a brief or send one.

The response is `{ "brief": { ... } }`. The brief has these fields:

- `date`, `timeZone`, `generatedAt` and `hasData`.
- `sales`. Either `{ status: "no_data", note }`, or `{ status: "ok" | "partial", day, lastWeek, change, lastSaleBefore?, notes }`. Each day has `from` and `to` (the UTC instants it covers), `totals`, `byChannel`, `bySystem`, `uncounted` and `truncated`. Each figure set has `sales`, `grossCents`, `refunds`, `refundCents` and `netCents`, with `saleEvents` and `refundEvents` as `{ eventIds, systems }`.
- `unusual` and `waiting`. Each is a list of `{ recommendationId, rule?, summary, confidence, impact?, createdAt, eventIds, signalIds, degraded }`, highest impact first. The order is by `impact.cents`, then confidence, then newest. `waiting` lists at most 10, and `moreWaiting` counts the rest.
- `sync`. Either `{ known: false, note }`, or `{ known: true, checkedAt, problems, healthy, reasoning? }`. Each problem is `{ system, problem: "failed" | "stale" | "not_run" | "not_syncing", detail, at? }`. `reasoning` says when reasoning last refreshed the findings: `{ status, detail, refreshedAt }`, where `status` is `fresh`, `stale` (more than 24 hours ago), `failed` (the last run failed), `not_run` (none on record) or `off` (`REASON_SCHEDULE=off`). Scheduled runs and `POST /v1/reason` calls both count, and after a restart the last run in the database does (see [scheduled reasoning](deployment/instances.md#scheduled-reasoning)). The plain text ends with its `detail`, such as "Findings were last refreshed at 2026-11-19T11:58:02.000Z."
- `pace`, when the day has sales and a sales history: `{ summary, report }`, where `report` is the [sales pace](sales-pace.md#reading-it) report for that day, worked out as of the end of it. A day with no sales synced leaves it out.
- `text`. The same brief as plain text. Each figure is followed by its citation in brackets, with the first three event ids and a count of the rest; the JSON always has every id.

To ask for these figures for another period, or for one part of the brief, in plain words, see [asking the instance](ask.md).

## Sending it on

The brief can be posted to one address an operator sets up. Delivery is off by default. Set `BRIEF_WEBHOOK_URL` to an https address, such as a chat tool's incoming webhook, and each newly built brief is posted there once:

```
POST <BRIEF_WEBHOOK_URL>
content-type: application/json

{ "type": "karatos.daily_brief", "brief": { ... } }
```

Delivery is not retried. It times out after 10 seconds and doesn't follow redirects. A failure is logged with the HTTP status only, never the address. `BRIEF_WEBHOOK_URL` is a **secret**, because such addresses usually carry a token: keep it in the host's secret store (see [secrets](secrets.md)). Remove it to stop sending. The brief is never emailed or texted.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `STORE_TIME_ZONE` | `America/New_York` | The store's IANA time zone. Store days and `BRIEF_HOUR` follow its clock |
| `BRIEF_HOUR` | `7` | The local hour, 0 to 23, from which yesterday's brief is built |
| `BRIEF_WEBHOOK_URL` | unset | Optional https address the brief is posted to. Secret |

## Code

- [`packages/retail/src/brief.ts`](../packages/retail/src/brief.ts) holds `buildDailyBrief`, a pure function from events, recommendations, feedback and sync results to the brief. It also holds the store-day and time-zone helpers.
- [`packages/server/src/brief.ts`](../packages/server/src/brief.ts) holds `readDailyBrief`, which reads those inputs from the store; the morning scheduler, `createBriefRunner`; and `webhookDelivery`.
- The store reads events through `MemoryStore.eventsBetween` and `latestEventBefore`. Both use the existing `(organization_id, type, occurred_at)` index. Briefs are saved through `BriefStore` in the `daily_briefs` table.
