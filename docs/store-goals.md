# Store goals

The store sets its own goals in one setting, `STORE_GOALS`, and KaratOS shows each one's progress: today, this week and this month so far, the pace to the period's end with its formula, the last four periods and how many in a row were met, a status, the gap in units and dollars, and what on its existing lists would close the gap. It reads the store's own sales, the [lead desk](lead-desk.md) and the [custom deal funnel](custom-funnel.md). Read-only: nothing is sent and nothing is changed anywhere.

Source: [`packages/retail/src/store-goals.ts`](../packages/retail/src/store-goals.ts) (the report), [`packages/server/src/store-goals.ts`](../packages/server/src/store-goals.ts) (the reads).

The [year review](year-review.md) reads every goal over a year, a quarter or a month: the whole periods of its kind in it that are over, how many were met, and the longest run met.

## Setting goals

`STORE_GOALS` holds one goal per metric, separated by semicolons. Each is `metric=target` or `metric=low..high`:

```
STORE_GOALS=web_sales_per_day=1..5; quality_custom_leads_per_week=10; online_revenue_per_month=25000
```

- A count (orders, leads, deals) is a number, up to 100000.
- Dollars (revenue, average order value) are whole dollars or dollars and cents, up to $100,000,000: `25000` is $25,000.
- A share (`repeat_customer_share`) is a percent from above 0 to 100: `35` is 35%.
- A number has at most two decimals and must be above 0. A range must end above where it starts.
- Each metric may be set once; up to one goal per metric. The whole value is at most 1000 characters.

A value it can't read (an unknown metric, a target that isn't a number, a range that runs backwards, a metric set twice) stops the instance at start-up with an error that names `STORE_GOALS` and the goal. Empty (the default) sets no goals: `GET /v1/goals` says so and the brief has no Goals section.

`QUALITY_LEAD_MIN_CENTS` (default `300000`, $3,000; from 10000 to 10000000) is the line a quality custom lead's budget, quote, order or the customer's past spend must reach. See [threshold calibration](thresholds.md) for a suggestion from the store's own won deals.

Both are listed by [support status](deployment/instances.md) under `limits`: `STORE_GOALS` as each metric's target in its unit (cents, a share from 0 to 1, or a count), and a range's top as `<metric>.high`.

## The metrics

Periods are the store's own clock (`TIMEZONE`): a store day, a week from Monday to Sunday, a calendar month.

| Metric | Counts | Period |
| --- | --- | --- |
| `web_sales_per_day`, `web_sales_per_week`, `web_sales_per_month` | Completed sales (`sale.completed`) on the `online` channel (website orders), counted once each by when they completed. Refunds are counted on their own and don't take a sale away. | day, week, month |
| `store_sales_per_day`, `store_sales_per_week`, `store_sales_per_month` | Completed sales on the `store` channel (sales at the counter), counted the same way. | day, week, month |
| `revenue_per_week`, `revenue_per_month` | The total of completed sales (`totalCents`) on every channel (online, store, phone, event), before refunds. | week, month |
| `online_revenue_per_week`, `online_revenue_per_month` | The total of completed sales on the `online` channel, before refunds. | week, month |
| `custom_leads_per_week` | The lead desk's leads of kind `custom_design`, by when each was first seen. | week |
| `quality_custom_leads_per_week` | Custom leads first seen that week that meet a [quality rule](#quality-custom-leads). | week |
| `custom_deals_won_per_month` | The custom deal funnel's deals whose deposit came in (won) in the month, by the deposit's day. | month |
| `average_order_value` | The total of completed sales on every channel over their count, in the month. | month |
| `repeat_customer_share` | Of the month's completed sales that name a customer, the share whose customer (matched across systems by the customer's identity links) had a completed sale before it, in the three years read. Guest sales are left out of both sides. | month |

## Quality custom leads

A custom lead (the lead desk's kind `custom_design`) is a quality lead when any of these holds:

1. **Stated budget or linked value** at or above `QUALITY_LEAD_MIN_CENTS`: the budget on its form (the form's amount, else the lowest figure in its range: "$3,000 - $5,000" is $3,000, "10k+" is $10,000, and a range that only sets a ceiling such as "under $2,000" states none), or the value of a quote, custom order or won deal the [custom deal funnel](custom-funnel.md) links to it.
2. **A known customer** whose spend before the lead, as the lead desk counted it, is at or above `QUALITY_LEAD_MIN_CENTS`.
3. **A high-end piece**: the form's item type, or the booking's name, names an engagement, bridal or custom design piece, or the booking was a bridal appointment.

Each lead counted lists why (`reasons`, such as "its form stated a budget of $5,000.00, at or above $3,000.00" or "its quote Q-7 is $3,500.00, at or above $3,000.00"), and each not counted lists what it missed (`notMet`, such as "its form's budget, $500.00, is under $3,000.00"). Leads are listed by id with their source, status and first-seen time: no name, email or phone.

## Each goal

- **today, thisWeek, thisMonth**: the metric so far in each, whatever the goal's own period.
- **pace**: for a count or a total, what it reaches by the period's end at the rate so far: so far ÷ the share of the period gone, such as "2 orders so far ÷ 50% of the day gone = 4 orders by the end of the day". In the period's first instant there is no pace yet. An average or a share isn't projected: the period so far stands as its pace.
- **trailing**: the four whole periods before this one, each with its figure and whether it met the target.
- **streak**: how many whole periods in a row before this one met the target, back to at most 90 days, 52 weeks or 12 months, and no further back than the history read; "at least" when it reached either.
- **status**: `met` (the period so far reached the target's low end; for an average or a share, only once the period is over), `on_pace` (the pace reaches it), `behind`, or `not_connected`. `aboveRange` is true when a range's top was passed.
- **gap**: `units` short at the pace, `stillNeeded` by the period's end, and `cents` with its formula. Revenue is its own dollars. An order is valued at the average website or store sale over the last 90 days; a deal at the average won custom deal over 365 days; a (quality) custom lead at what the store's (quality) custom leads of the last 365 days brought in through their won deals, over their count. With nothing to value one by, `cents` is null, not $0. An average order's gap is the shortfall an order × the orders the period is on pace for; a repeat share's is the shortfall × the named orders × the average order. Met: no gap. On pace: no gap at the pace.
- **closeTheGap**: for a goal not met, what already sits on the store's lists that feeds this metric, by value, at most three of each kind and eight in all. It is a selection, not new advice:
  - `money_list`: [money list](money-list.md) entries with the opportunities whose source feeds the metric, by id and those opportunities' value: abandoned checkouts, unpaid orders, product pushes and restocks, catalog and price fixes for website sales and online revenue; lapsed customers, ready repairs and custom orders, occasions, consult follow-ups, audiences, season prep, pairings, gift card nudges, return saves and review asks for store sales; lead replies, lead follow-ups and custom leads with no quote for lead goals; quote follow-ups, expiring quotes, deposits due, custom leads with no quote and consult follow-ups for deals won; pairings, product pushes, price fixes and season prep for average order; lapsed customers, occasions, purchase anniversaries, audiences, pairings, back in stock and gift card nudges for repeat share; every source but funnel fixes (listed from the funnel itself) for total revenue (`GOAL_MONEY_SOURCES`).
  - `site_funnel`: the [website funnel](website-funnel.md)'s fixes, for website sales and online or total revenue.
  - `lead_desk`: open custom leads first seen in the last 60 days with no quote yet, for lead and deal goals, valued at their money list opportunity when they have one ("not on the money list, so not valued" otherwise).
  - `marketing_return`: [marketing return](marketing-return.md)'s best channel, spend without sales, and lead sources with won deals.

## Where it shows

- `GET /v1/goals` returns `{ goals }`, the report: `status` (`ok`, or `no_goals`), `settings`, `goals`, `partial` and `notes`, and `text`. Instance key only: the support key is turned down with 403 before anything is read, no key is 401, and anything but GET is 405. 503 when store goals aren't set up.
- The [daily brief](daily-brief.md) opens with a **Goals** section, every day there are goals: each goal's figure on the brief's day and its period so far, and whether it is met, on pace or not on pace with how far short. It is judged at the end of the day the brief covers (or now, while that day is under way).
- [Ask](ask.md): "are we on track?", "are we hitting our goals?", "how many quality leads this week?" answer from the report (intent `store_goals`). A pace question that names a period ("are we on track this week?") stays with the sales pace.
- The Slack agents get each goal's figures and status, counts and dollars only, when a request asks about goals.

## Coverage

Each goal stands on a feed ([coverage](coverage.md)): website goals and online revenue on a website store; store sales, total revenue, average order and repeat share on a website store or a point of sale; lead goals on the lead sources; deal goals on the custom deal sources. When nothing that feeds a goal is connected, its status is `not_connected`, every figure is `null` and `notConnected` carries the coverage words, never 0. Records sent with `POST /v1/events` from a system no source group names (`manual`, say) could be of any kind, so a feed they reach counts as connected for every goal on it. Every system whose records came in within `COVERAGE_LOOKBACK_DAYS` (90 days by default) counts, not only the one that sent the latest ([coverage](coverage.md#records-sent-another-way)): a store selling on Shopify and Square keeps its website goals when the last sale was Square's. A system that has sent nothing for longer counts as not connected, and the goal's `notConnected` names it ("Shopify's newest records are from 2026-08-19, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.").

## History

The report reads completed sales (channel, total, customer, by `DURABLE_FIELDS`), customer identity signals, the lead desk's leads and its `lead.inquiry` signals (budget, item type, booking kind), and the custom deal funnel's deals, all of which outlast [retention](architecture/data-retention.md). The durable-history regression test (`packages/server/test/durable-history.test.ts`, group "store goals") checks every figure reads the same after retention clears raw payloads.
