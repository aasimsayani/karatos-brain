# Customer value

Customer value shows what the store's customers are worth over time, and which marketing channels bring the ones worth the most, so marketing money goes where those customers come from. A channel whose first orders look cheap can bring customers who never come back, and one whose first orders look dear can bring customers who buy again and again. KaratOS follows every customer from their first purchase, by the month it came in and the channel that brought them, with each figure's formula.

**KaratOS sends nothing and changes no budget.** The report is a read: no connector is asked for anything new and none asks for a write scope. It is worked out from what the instance already ingests: completed sales from every storefront and point of sale (each sale's customer, channel, total and attribution), the ad spend the ad connectors report (`ads.campaign_reported`), the identity signals that link one customer's records across systems, and the [lead desk](lead-desk.md)'s leads. Counts and dollars only: the report names no customer.

## Who is a customer

A customer is a customer reference on a completed sale, linked across systems by identity matching (the same customer in Shopify and the point of sale is one customer). Each sale counts once, at its latest version. A sale that names no customer can't be followed over time, so it is left out and counted under `totals.salesWithoutCustomer`. Revenue is the completed sales' totals, before returns. Sales are read four years back.

Days are the store's days (`TIME_ZONE`). A customer's **first purchase** is their earliest sale; their **acquisition channel** is that first sale's:

1. **A recorded visit.** An online order whose visit [marketing return](marketing-return.md#where-an-orders-visit-came-from) recorded (UTMs, a click id, a referrer) is credited to that channel: Google Ads, Meta Ads, TikTok Ads, Pinterest Ads, Microsoft Ads, email, organic search, social and so on.
2. **A lead.** Otherwise, a customer who came in as a lead (seen by the lead desk on or before the first purchase, no more than 90 days before it, with no earlier spend) is credited to the lead's source, as `lead:<source>` ("Lead via Instagram"). A lead channel has no ad spend of its own: a lead from an Instagram message isn't counted as Meta Ads spend.
3. **In store or unattributed.** Otherwise a first purchase in person is `in_store`, and one online with no visit recorded is `unattributed`.

A recorded visit comes before a lead because it is the order's own record.

## Cohorts

Customers are grouped by the month of their first purchase, the newest first (36 months shown). Each cohort has:

- **`customers`**, **`firstOrderCents`** and **`firstOrderAverageCents`**: its first orders.
- **`values`**: cumulative revenue per customer at 30, 90, 180, 365 and 730 days: the revenue from the cohort's customers' orders placed within N store days of each one's first purchase (the first order included) ÷ the cohort's customers. A horizon is shown only once every customer in the cohort has had N whole days, so a young cohort is never compared with an old one; until then its value is `null` with `held: "not_yet"`.
- **`repeatRate`**: customers with an order on a later day than their first ÷ the cohort's customers, so far. Two orders on the same day are one visit, not a repeat.
- **`medianDaysToSecond`**: the middle of the days from each repeat customer's first purchase to their next one on a later day.
- **`judged`**: with fewer than `CUSTOMER_VALUE_MIN_COHORT` customers (10 unless set), a cohort's per-customer values are `null` with `held: "too_few"`, its repeat rate and median days are `null`, and the text says **too few to judge**. Its counts (customers, first orders, repeat customers) still show.

## By channel

For each acquisition channel, `channels` gives its `customers`, `firstOrderAverageCents`, `maturedCustomers` (those whose first purchase is a year old), `value365PerCustomerCents` (their revenue within 365 days of their first purchase ÷ them), `repeatRate365` (of them, those with an order on a later day within the year), and `vips` and `vipShare`: customers whose lifetime spend so far is $5,000 or more (`VIP_LIFETIME_CENTS`, clienteling's VIP line) ÷ the channel's customers. A channel with fewer than `CUSTOMER_VALUE_MIN_COHORT` year-old customers is **too few to judge**: its 365-day value and repeat rate are `null`.

### Ad spend

Where an ad connector reports spend for a channel (Google Ads, Meta Ads, TikTok Ads, Pinterest Ads, Microsoft Ads), `spend` gives it by month: each month's spend, its new customers from the channel, the **cost per new customer** (the month's spend ÷ them), the first orders' revenue ÷ the spend and, once the month is a year old, the 365-day revenue ÷ the spend. `spend.matured` adds up the months whose customers have all had 365 days, like against like:

```
365-day value-to-cost = the revenue those customers brought within 365 days of their first purchase ÷ the spend
first-order-only = their first orders' revenue ÷ the same spend
```

The gap between the two is what a first-order report such as [marketing return](marketing-return.md)'s ROAS misses. A channel with spend but too few year-old customers has its ratios `null`: too few to judge. Spend reported by no connector is **not known**, never $0: with no ad connector, `spend` is `null` and `adSpendCoverage` says "Cost per new customer and value-to-cost are not known, not $0.00."

`bestPayback` names the judged paid channel with the highest 365-day value-to-cost.

## Tiers

Every customer is in one tier, in this order:

- **lapsed**: no purchase in `VIP_LAPSED_DAYS` (365) or more: clienteling's lapsed rule.
- **VIP**: lifetime spend of $5,000 or more (`VIP_LIFETIME_CENTS`).
- **repeat**: an order on a later day than the first.
- **new**: one visit so far.

`tiers.rows` gives each tier's customers, lifetime revenue and share of all customers' revenue; `tiers.lapsedVips` counts the lapsed customers who were VIPs; `tiers.top` gives the top 10% of customers by lifetime revenue (rounded up to a whole customer) and their share. Counts and dollars only, no names: [audiences](audiences.md) and the [money list](money-list.md) name the customers to reach.

## Projection

`projection` is this month's new customers so far and `previousProjection` last month's, each with what they are expected to bring in within a year, **labelled as a projection, not a forecast**:

```
expected 365-day value = Σ over channels (the month's new customers from the channel × the channel's measured 365-day value per customer)
```

A channel with too few year-old customers is left out and counted as not projected, **never guessed**: KaratOS doesn't extrapolate beyond the store's own history. With no channel measured, `expectedCents` is `null` and the formula says why.

## The money list

When one paid channel's customers clearly pay back best and it gets a small share of the budget, the [money list](money-list.md) gets one `channel_value` entry. All of these must hold:

- two or more paid channels are judged (enough year-old customers, and $100 or more of year-old spend);
- the best one's 365-day value-to-cost is at least 1.25 × the next best's;
- it had no more than 25% of the paid spend over the last 90 days, and the others had some.

The entry suggests moving 10% of the others' last 90 days' spend to it, and is worth

```
value = the amount moved × (the channel's 365-day value-to-cost − the others' weighted 365-day value-to-cost)
```

the extra revenue within a year if the moved money brings customers like its past ones. Its id is `channel_value:<channel>:<YYYY-MM>`, the same all month, so one marked done stays done that month. It is counted at 100% (`channelValue`): the value is already the measured difference.

[Money list results](money-list-results.md) follow it by the channel's new customers: the new customers it brought in the `MONEY_RESULT_DAYS` whole store days after the day the entry was marked done (or first shown), against the same number of days before. Settled once the window after has passed and sales have come in through its last day (waited for up to 7 days); converted (`channel_customers_rose`) when there were more after, otherwise no outcome. No dollars are credited: more new customers don't say what they will spend, and the ads might have brought them anyway. Entries never marked done are followed the same way, so the baseline shows whether a channel's new customers rise on their own.

## The report

`GET /v1/customers/value` needs the instance API key. The support key gets 403, before anything is read; no key gets 401; any other method gets 405. An instance without it answers 503.

The response is `{ "customerValue": { ... }, "coverage": { ... } }`, with `status` (`ok`, `no_customers` when sales came in but none names a customer, `no_data` with no sale at all), `settings`, `totals` (customers, orders, revenue, sales without a customer, ad spend or `null`), `cohorts`, `channels`, `tiers`, `projection`, `previousProjection`, `bestPayback`, `shift` (the money list's suggestion, or `null`), `sources`, `formulas` (each figure's formula in words), `missing`, `notes`, `citation` and `text`.

## Not connected

The report reads the `customer_value` [coverage](coverage.md) feed (the store and point of sale): with none connected, every figure is `null` with the not-connected line, never 0. Ad spend reads the `ad_spend` feed (the ad platforms): with none connected, cost per new customer and value-to-cost are `null` and `adSpendCoverage` says so. Without the lead desk, lead channels aren't read and `missing` says so. Connected and synced with no sale, it says so as a real 0.

## Where it shows up

- **The [daily brief](daily-brief.md)** has a "Customer value for YYYY-MM" section on the first day of the month the store is open (`STORE_HOURS`, `STORE_CLOSED_DATES`), for the month just ended: its new customers by channel, their projected 365-day value with its formula, the channel that pays back best, the money list's suggestion when there is one, and the tiers. It is worked out as of now, so only the briefs for today and yesterday have it.
- **[Ask](ask.md)**: "Which channel brings the best customers?", "What's a customer worth?", "What's our repeat rate?" and "What's our customer acquisition cost?" answer from the report, with the customers, their revenue, each judged channel's 365-day value and the projection as cited facts.
- **The [year review](year-review.md)**'s customers section counts new, returning and repeat customers for its period and links this report (`customers.customerValue.route`, `GET /v1/customers/value`) for each customer's value by channel and segment, which it doesn't repeat.
- **Slack agents** get the report's text as context when a request asks what customers are worth or which channel brings the best ones, or the not-connected line. Counts and dollars only.
- **[Threshold calibration](thresholds.md)** suggests `CUSTOMER_VALUE_MIN_COHORT` from the spread of the store's own customers' 365-day value.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `CUSTOMER_VALUE_MIN_COHORT` | `10` | Customers, 3 to 200, a cohort or channel needs (a year old, for 365-day figures) before its per-customer values are judged; under it, "too few to judge" |

`VIP_LAPSED_DAYS` sets the lapsed tier, as it does for clienteling. `GET /v1/support/status` lists `CUSTOMER_VALUE_MIN_COHORT` under `limits`.

## History

Everything the report reads lasts through [raw data retention](architecture/data-retention.md): each sale's id, customer reference, channel, total and attribution, and the ad spend reports, are kept in `DURABLE_FIELDS` (no name, email or phone), and a test works the report, the brief, the money list and calibration out before and after retention clears payloads and checks they are the same.

## Limits

- **Attribution is the first order's.** A customer is credited to the channel of their first purchase only. One who first bought in store after seeing an ad is `in_store`; marketing return's limits apply to online visits.
- **Revenue before returns.** A customer who returned a piece still has its sale in their value.
- **Correlation, not proof.** A channel whose customers were worth more brought those customers; it doesn't say the next dollar there will do the same, and a channel's audience changes. The money list entry is a suggestion to try, followed by its new customers.
- **Spend by month.** Cost per new customer pairs a month's spend with the customers whose first purchase came that month; a click late in a month that becomes a customer early the next is counted in the next.
- **Identity matching.** A customer whose records identity matching hasn't linked counts as two, each with fewer orders.
- **Caps.** Up to 200,000 sales and 200,000 ad spend rows are read; past that `missing` says the figures are partial. Identity matching reads up to 100,000 identity signals.
- **Four years back.** A customer who first bought before the four years read counts from their first purchase since, and a note says so.
