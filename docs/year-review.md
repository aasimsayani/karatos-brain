# Year review

Once a year (and once a quarter, or for any month) the store gets a look back: what it sold, to whom, how its leads and custom work went, what its marketing returned, how service went, whether it met its goals, what KaratOS itself brought in, and three to five things to focus on next, each backed by a figure and the report it came from. It is worked out from the store's own data each time it is read. Read-only: nothing is sent, kept or changed anywhere.

Source: [`packages/retail/src/year-review.ts`](../packages/retail/src/year-review.ts) (the review), [`packages/server/src/year-review.ts`](../packages/server/src/year-review.ts) (the reads).

## Reading it

`GET /v1/review` (instance key only; the support key gets 403 before anything is read, no key 401, any method but GET 405):

| Query | Means |
| --- | --- |
| `period=2026` | The year. |
| `period=2026-Q4` | A quarter (`q4` works too). |
| `period=2026-12` | A month. |
| none | The last whole year, or in December this year to date. |
| `format=md` | Printable Markdown (`text/markdown`) with the same figures. `format=json` (the default) gives `{ "review": … }`. |

A period that isn't one of those, before 2000, or that hasn't started yet in the store's time zone (`TIMEZONE`) is a 400 that says why. A period under way is read to today and set beside the same number of days of the period before (2026 to date against 2025 to the same date); a whole period is set beside the whole period before (2026 against 2025, Q4 against Q3, December against November). Without the review (an instance built without it) the route is 503.

## What it shows

Every section has a `status` (`ok`, `no_data`, `not_set_up`, or, through [coverage](coverage.md), `not_connected` or `not_synced`), its `text`, a `coverage` line when something that feeds it isn't connected or synced, and `since` when its records start more than 7 days into the period (it then says it covers only from that day). When the records start partway into the period before, `previousSince` says so and the comparison says it reads high. A section nothing feeds is withheld: every figure in it is null with the not-connected words, never 0.

- **Sales**: revenue, orders and the average order, total, online, in the store and other channels, each against the period before (a percent is null when the period before had nothing). Every month, with the best and worst whole month (from two whole months on record). Each season peak from the [season plan](season-plan.md)'s calendar (`SEASON_EVENTS` applied) whose whole window is inside the period and over, against the same peak's window a year before when the sales on record reach it; a peak about some categories (the engagement season, engagement rings) counts only those lines. The top 10 pieces and categories by revenue (categories and titles from the catalog, as in [product performance](product-performance.md)), and the 5 that grew and fell most in dollars. A sale sent twice counts once; a gift card line is revenue but no piece.
- **Customers**: customers named on a sale in the period (identity links join one customer's references), new (their first purchase on record is in the period, looked for three years before the period before), returning, and the repeat rate (bought more than once up to the period's end). Walk-ins and guest checkouts name no customer and aren't counted either way. The section links [customer value](customer-value.md) at `GET /v1/customers/value` (`customerValue`: its `route` and a line saying where each customer's value is, also in the text and the Markdown) and doesn't repeat its cohorts, channels or tiers; the link stays when sales aren't connected, since the report says so itself.
- **Leads and custom work**: the [lead desk](lead-desk.md)'s leads first seen in the period by kind and by source, the median and 90th percentile open hours to a first reply (from 3 and 5 answered leads, as the [lead scorecard](lead-desk.md) reads them), and the win rate (from 5 leads) and dollars. The slowest source, when two or more have 3 or more answered leads. The [custom deal funnel](custom-funnel.md)'s inquiries, each step reached, deals won and their value, deposits, the average quote, and the step with the biggest leak (a step whose step before had 5 or more).
- **Marketing**: ad spend and the store's own online orders traced to each channel, by channel, with the return (ROAS) and cost per order, as [marketing return](marketing-return.md) works them out over any span, and each platform's own claim listed apart (they overlap, so they are never added up). The best paid channel needs $100 of spend and 5 traced orders.
- **Service**: [reviews](review-desk.md) gained, the average rating and the share of 1 and 2 stars (from 5 rated), by platform; [returns](returns-desk.md), units, refunds, the ones saved (exchanged, resized, credited or repaired within 30 days) and the revenue they kept, the ones still in their save window, and units returned over units sold; [gift cards](gift-cards.md) sold, sales paid in part with a card, the card spend and what was spent above it, and how much of the period's cards' value is redeemed so far.
- **Goals**: with `STORE_GOALS` set, each [goal](store-goals.md) over the period: the whole days, weeks or months of its kind inside the period and over, how many met, and the longest run met. A sales goal isn't judged on periods before the sales on record start. A goal nothing feeds is not connected, with no figure.
- **What KaratOS brought in**: see [below](#what-karatos-brought-in).
- **Next year**: see [below](#next-year).

`highlights` are the three top lines (the sales line, the KaratOS line and the first focus point). `notes` say when more records were found than were read (200,000 of each kind at most), and when the period is still under way.

The review names pieces, categories, channels, lead sources, rules and goals, never a customer.

## What KaratOS brought in

Two figures, kept apart and never added together, because one sale can count in both:

- **The money list** ([money list results](money-list-results.md)): actions first shown in the period, those marked done in it, how many settled and converted within `MONEY_RESULT_DAYS`, the money collected and booked, the median days to an outcome, and the conversion against the baseline of entries shown in the period and never marked done, with the lift in points, by source. All measured from the store's own records. Null when money list results aren't set up.
- **Recommendations** ([value ledger](value-ledger.md)): raised in the period, approved, dismissed and overridden; results split into **measured** (worked out from the store's own data at 30, 60 or 90 days) and **reported** (entered by a person), by the latest result on each; and **estimates**, the likely dollars when raised and those on approved ones still to come back, labelled as estimates and never counted as results. By the rule that raised them.

`labels` say what each kind of figure is. Divide either by what KaratOS costs for the times back; the review doesn't, as the cost isn't in the data.

## Next year

Three to five focus points, each from a named rule, in this order, the first five that apply. Each is a fixed sentence filled with the figure and cites the report it came from (`source.report`, `source.route`, `source.path`). `considered` lists every rule and why one didn't apply.

| Rule | Applies when | From |
| --- | --- | --- |
| `custom_funnel_leak` | The custom funnel has a biggest leak | custom deal funnel, `GET /v1/custom/funnel` |
| `best_channel` | A paid channel has $100 of spend, 5 traced orders and the best return | marketing return, `GET /v1/marketing/return` |
| `otb_overbought` | Open to buy's plan has an overbought category: the most overbought | open to buy, `GET /v1/open-to-buy` |
| `otb_understocked` | The plan has room to buy: the category and month with the most, the one likeliest to run short at the next peak | open to buy |
| `slowest_lead_source` | Two or more lead sources have 3 or more answered leads: the slowest | lead scorecard, `GET /v1/leads/scorecard` |
| `falling_category` | A category with $500 or more the period before fell: the one that fell most | the review's sales by category |
| `weakest_peak` | A season peak fell against the year before: the one that fell most | season plan, `GET /v1/season` |
| `goal_missed` | A goal was missed in some period: the one met least often | store goals, `GET /v1/goals` |

With fewer than three that apply, it says only those could be backed by the figures.

## In the brief, ask and the agents

- **The [daily brief](daily-brief.md)** has a "Your review" section, first, on the first day the store is open (`STORE_HOURS`) in January ("Your 2026 review is ready", with the top three lines) and in April, July and October (the quarter just ended).
- **[Ask](ask.md)** answers "how was our year?", "how was 2025?", "how was last quarter?", "year in review" and "what did KaratOS bring in this year?" (`year_review`). "What did KaratOS bring in?" with no year or quarter, and "what did the money list bring in?", stay with money list results; "how were sales in 2025?" stays with sales.
- **Slack agents** get the review's highlights, the KaratOS lines and the focus points as context when a request asks about the year.

## Durable history

Everything the review reads lasts past raw-data retention: its event types are in `DURABLE_REPORT_TYPES`, each with the non-personal fields it reads in `DURABLE_FIELDS`, and the [durable history test](../packages/server/test/durable-history.test.ts) works the review out (the default, a year, a quarter, a month, the Markdown, the brief and ask) before and after retention clears payloads and checks they are the same.

## Limits

- A quiet start looks like a late one: a section's records start on its first record, so a store with no sale in the first week of January reads as starting on its first sale.
- New against returning customers looks back three years before the period before; a customer whose last purchase was before that counts as new.
- Season peaks are whole windows only: a peak whose window crosses the period's start or end isn't shown.
- The value ledger's recommendations are those raised in the period; a result recorded after the period ends isn't read in it.
- It reads what the desks kept as the instance ran: the lead desk works leads out over its 60-day lookback, the money list settles an entry within `MONEY_RESULT_DAYS` of its mark, and a recommendation is measured by a reasoning run within 91 days of being raised. Records sent in long after the fact (a backfill of last spring's form leads) aren't worked out again, so they don't show here either.
- Coverage counts a feed's systems as the instance's connectors (`ENABLED_INTEGRATIONS`) and every system whose records of the feed's kinds came in within `COVERAGE_LOOKBACK_DAYS` (90 days by default), not only the one that sent the latest, as everywhere else ([coverage](coverage.md#records-sent-another-way)). A store selling on both Shopify and Square has its sales section with no coverage line, whichever sold last. A system silent for longer counts as not connected, and the section's coverage line names it. A review of a period long past whose systems have since gone silent therefore reads not connected.
