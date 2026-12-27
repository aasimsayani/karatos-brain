# The website funnel

A store like this one aims at one to five web sales a day. Most of the visitors it needs are already coming: they just leave before they buy. The website funnel shows where they leave, and what fixing each leak is worth:

**sessions → product views → add to cart → checkout started → purchase**

Each step is shown with its count and its **step conversion** (its count over the step before's) over the last 7, 28 and 90 whole store days, against the same number of days before. A short list of named rules reads the last 28 days and says which fix to make first, with its evidence and its value.

`GET /v1/funnel` serves it. It is for the instance key only: the support key gets 403, no key (or a wrong one) 401, and any method but GET 405. Without the service set up it answers 503.

**KaratOS changes nothing.** The funnel is a read. It needs no new vendor scope: Google Analytics stays on `analytics.readonly`, and Shopify's abandoned checkouts and orders come with `read_orders`, which the connector already holds. Every fix is a step for a person to take in the website's own admin. Neither connector declares a write: Google Analytics has nothing to write, and any Shopify write stays behind the [write gate](architecture/write-back.md), turned off, like every outbound action.

## What is read

| Step | From | Read as |
| --- | --- | --- |
| Sessions | [Google Analytics 4](integrations/google_analytics.md) | Sessions with a `session_start` event (GA4's automatically collected event for a session's start) |
| Product views | Google Analytics 4 | Sessions with a `view_item` event |
| Add to cart | Google Analytics 4 | Sessions with an `add_to_cart` event |
| Checkout started | The website store, where it reports abandoned checkouts ([Shopify](integrations/shopify.md) and Wix); otherwise Google Analytics 4 | Abandoned checkouts started that day and never completed, plus that day's online orders (a completed checkout is an order). Otherwise sessions with a `begin_checkout` event |
| Purchase | The website store's online orders (Shopify, WooCommerce, BigCommerce, Wix or Squarespace); otherwise Google Analytics 4 | Online orders (`sale.completed` with channel `online`), each once by its sale id. Otherwise sessions with a `purchase` event |

The GA4 rows come from the connector's **funnel report**: for each day, `deviceCategory`, `sessionDefaultChannelGroup`, `sessionSourceMedium`, `landingPage` and `eventName`, the `sessions`, `engagedSessions` and `eventCount`, filtered to the five events above. GA4 counts each step's sessions, so a session that viewed three pieces is one product-view session, and every step's rate stays at or under 100% within GA4. Where checkouts and orders come from the website store and the earlier steps from GA4, the two systems count differently (GA4 misses shoppers who block its tag), so add-to-cart-to-checkout can read above 100%; each step says which `source` it is from.

The product split is GA4's item rows (`itemsViewed`, `itemsAddedToCart`, `itemsPurchased`), matched to the catalog's SKUs the way [product performance](product-performance.md) matches them, and to [catalog gaps](catalog-gaps.md)' listing flags. Days are the store's (`STORE_TIME_ZONE`) for the website store's records and the property's own for GA4's.

## The report

- **`periods`**: for 7, 28 and 90 days, each step's `count` and `previousCount`, its `rate` and `previousRate`, the rate's `change` as a share of the earlier rate (`-0.25` is a quarter lower), and `judged`: whether both periods had 30 or more entries into the step (`FUNNEL_MIN_ENTRIES`). Also `conversion` (purchases per session) and `ordersPerDay`.
- **`splits`**, over the last 28 days against the 28 before: by `device`, `channel`, `source` (source / medium) and `landingPage` from GA4, every step from GA4 so a split's rates read alike, with each segment's `exitRate`; and by `product`, views → carts → purchases with its `listingFlags`. The top 20 of each by sessions, the top 25 pieces by views.
- **`averageOrder`**: the website store's online orders over the last 90 days, total ÷ orders; without them, GA4's item revenue ÷ its items purchased (an average piece, which is close to an average order where most orders are one piece).
- **`goal`**: web orders a day over 28 days against the goal of 1 to 5 a day.
- **`rules`**: every rule, whether it fired and why.
- **`fixes`**: each fix found, worth the most first, with its `evidence`, `formula`, `nextStep`, a stable `id` (`ff_…`) and a citation.
- **`alerts`**: steps whose 7-day conversion fell `FUNNEL_DROP_ALERT_PERCENT` or more against the 7 days before.
- **`benchmark`**: the planning benchmark, labelled as one (below).
- **`missing`**: what isn't connected, step by step, and a note on any day of the last 28 where GA4 withheld rows to protect small groups (thresholding), so its counts for that day may be low.

### Nothing reads 0 when it isn't connected

The funnel uses the shared [coverage](coverage.md) helpers, feed `funnel` (Google Analytics and a website store):

- **Neither connected**: the whole report is withheld, every figure null, with the not-connected line.
- **Google Analytics not connected** (or connected and never synced): sessions, product views and adds to cart are null, each with `missing` saying "Google Analytics: not connected: Google Analytics", and so are the rates that need them and the splits (`splitsCoverage` says why). Checkouts started and purchases stand from the website store.
- **No website store**: checkouts started and purchases are GA4's, and `missing` says so.
- **Connected and synced with nothing in it**: a real 0, said as one.

## The diagnosis

Each rule reads the last 28 days against the 28 before. Every one is listed under `rules`, fired or not, with why.

| Rule | Fires when | The better rate |
| --- | --- | --- |
| `biggest_drop` | The step whose conversion fell the most against the 28 days before (30 or more entries in each) fell by `FUNNEL_DROP_ALERT_PERCENT` or more | The step at its own rate the 28 days before |
| `below_benchmark` | The step furthest below the planning benchmark's low end (30 or more entries), unless it is the biggest drop already | The step at the benchmark's low end, labelled as such |
| `views_no_carts` | A piece with 50 or more views turns views into carts at under half the store's rate. Its evidence carries catalog gaps' listing flags: no photos, no price, no description. With all three there, look at the price and the photos' quality | The store's views-to-carts rate × its carts-to-purchases rate, per view (top 5 pieces) |
| `mobile_checkout_gap` | Mobile's add-to-cart-to-checkout or checkout-to-purchase rate is under 60% of desktop's (30 or more entries on each) | Mobile with that step at desktop's rate |
| `channel_no_carts` | A channel with 100 or more sessions reaches a cart at no more than 25% of the store's rate | The channel's sessions reaching a cart at the store's rate, its later steps as it has them (the store's where it has too few); top 3 |
| `landing_page_exits` | A landing page with 100 or more sessions has an exit rate 20 points or more above the store's | Its sessions engaging at the store's rate, each engaged one buying as the page's own do (the store's where none has); top 3 |

**Exit rate.** GA4's Data API documents no exits metric for a landing page, so the funnel's exit rate is GA4's bounce rate: the share of sessions that were not engaged (an engaged session lasts longer than 10 seconds, has a key event, or has 2 or more page views). Sessions that landed on the page and left without engaging.

**The planning benchmark** is the "KaratOS planning range for a small online jewelry store": landing to a product view 35% to 55%, a product view to a cart 5% to 12%, a cart to a checkout 35% to 60%, a checkout to a purchase 35% to 60%. These are planning figures KaratOS set, not a measured industry statistic, and cite no study. Jewelry is bought rarely and thought over, so its rates run below general retail's. The store's own past is the better measure, and the report leads with it.

### What a fix is worth

Every fix is valued the same way, over the 28 days:

**value = sessions × (the better rate − the current rate) × the average order**

Both rates are purchases per session, so the difference is extra orders per session. The better rate is the segment's own step rates multiplied together with the one step at its better rate (a step the segment has no entries for takes the store's rate). A piece's value is per view, its views in place of sessions. The formula is written out on each fix. For example:

> 2,240 sessions × (3.75% − 2.50%) purchases per session × $400.00 average order = $11,200.00 over 28 days (28 more orders)

Here purchase had fallen from 50% to 33.3%: 38.75% × 25.81% × 75% × 50% = 3.75% purchases per session, against 2.5% now. Without an average order (no online orders in 90 days and no GA4 item revenue), the fix is counted in orders and its `valueCents` is null.

## Where it shows up

- **The [daily brief](daily-brief.md)**: a "Website funnel this week" section every Monday (the 28-day steps, the goal and the top fix), and a "Website funnel alert" on any other morning a step's 7-day conversion fell `FUNNEL_DROP_ALERT_PERCENT` or more against the 7 days before.
- **[Ask](ask.md)**: "Where are we losing online shoppers?", "Why aren't website visitors buying?", "What's our checkout drop-off?" and "Which landing pages have a high bounce rate?" answer from the report. A question that names quotes or custom work stays with the [custom deal funnel](custom-funnel.md); "How are online sales today?" and "abandoned checkouts" stay with sales pace; "Which products should we push?" with product performance.
- **The [money list](money-list.md)** has a `funnel_fix` source: each fix with a dollar value, its value taken in full (its rate is 100% of its own estimate, from the store), keyed by its rule, its segment and the month, so its id is stable all month and one marked done comes back only if the funnel still shows it the month after. The record is `funnel_step` with the fix's measure, such as `purchase|all:all`, `checkout|device:mobile`, `add_to_cart|item:RING-1`, `add_to_cart|channel:Paid Social` or `engaged|landing:/sale`.
- **[Money list results](money-list-results.md)** follow a `funnel_fix` entry by its step's conversion, below.
- **Slack agents** get the report's text when a request asks where website shoppers drop off. Steps, rates and fixes only, never a shopper. When nothing feeds it, they get the not-connected line.
- **[Threshold calibration](thresholds.md)** suggests `FUNNEL_DROP_ALERT_PERCENT` (below).

### Following a fix

A fix marked done is followed by its measure: the segment's entries into the step and how many reached it, over the `MONEY_RESULT_DAYS` whole store days after the day it was marked done, against the same number of days before that day. The day of the mark is in neither. It is settled once the window after has passed and what feeds the step (GA4, or the website store's orders and checkouts) has synced through its last day; a sync that lags is waited for up to 7 days past the window (`FUNNEL_RESULT_GRACE_DAYS`), then the entry is judged on what came in:

- **converted** (outcome `funnel_step_improved`) when both windows had 20 or more entries (`FUNNEL_RESULT_MIN_ENTRIES`) and the rate after is higher than the rate before;
- **no outcome** otherwise, including when too few entered to judge.

Nothing is credited in dollars (`money: none`, 0 cents): the orders a better step brings are the store's, not this one entry's. And a funnel often recovers on its own after a bad stretch. That is why entries never marked done are followed the same way from when they were first shown: the lift of marked entries over that baseline is the honest measure, not the converted count alone.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `FUNNEL_DROP_ALERT_PERCENT` | `25` | Percent, 5 to 90: how far a step's conversion must fall against the period before to be the biggest drop (28 days) or the brief's alert (7 days) |

`GET /v1/support/status` lists it under `limits`.

### Calibration

For each whole week in the period and each step with 30 or more entries that week and the week before, how far its conversion fell against the week before, in percent (a rise counts as a negative drop). The suggestion is the 90th percentile, within 5 to 90, so only the worst tenth of the store's own weeks raise an alert. It needs 20 such step-weeks to go on.

## History

Everything the funnel reads lasts through [raw data retention](architecture/data-retention.md), non-personal fields only (`DURABLE_FIELDS`): a GA4 funnel row's property, day, step, device, channel, source, medium, landing page path, sessions, engaged sessions and whether GA4 thresholded it; a GA4 item row's day, item and counts; an abandoned checkout's id, when it was started and completed, and its total; an online order's sale id, channel and total; and the listing flags (photos, price, description, never the description itself). Landing pages are paths only (the connector never asks for the query string) and one holding an @ is dropped. A test works the report, the brief section, the money list entries and the ask answer out before and after retention clears payloads, and checks they are the same.
