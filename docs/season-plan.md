# Season plan

A jewelry store makes a large share of its year in a few short windows: the weeks before Valentine's Day and Mother's Day, graduation, Black Friday weekend, the holidays and the proposal season around them. Being ready means having last season's best sellers in the case and online before the window opens, ads running and a campaign out in time, and customers knowing the last day to order for delivery. The season plan works all of that out from the store's own history: last year's same window, its top movers against the stock and listings now, and a dated checklist with what each step is worth.

**KaratOS orders, lists, advertises and sends nothing.** The plan is a read: no connector is asked for anything new, and no connector asks for a write scope. It is worked out from what the instance already ingests: completed sales from every sales system, the catalog and stock readings [catalog gaps](catalog-gaps.md) reads, the ad rows and email campaigns [marketing return](marketing-return.md) reads, and the store's hours.

## The calendar

The built-in calendar has six peaks. Mother's Day and Black Friday move every year and are computed, never hardcoded.

| Peak (`id`) | Date | Window | Delivery date |
| --- | --- | --- | --- |
| Valentine's Day (`valentines`) | February 14 | 27 days before to the day | Yes |
| Mother's Day (`mothers_day`) | The second Sunday of May | 20 days before to the day | Yes |
| Graduation (`graduation`) | June 1 | 20 days before to 14 days after | Yes |
| Black Friday to Cyber Monday (`thanksgiving_weekend`) | The day after the fourth Thursday of November | The day before to 3 days after | No: it is a sale weekend, not a day a gift must arrive |
| The holidays (`holidays`) | December 24 | 27 days before to the day | Yes |
| Engagement season (`engagement_season`) | December 25 | 41 days before to the day, counting only `engagement_ring` lines | Yes |

A store adds, moves or leaves out peaks with `SEASON_EVENTS`, a list separated by `;` (see [settings](#settings)):

- `-graduation` leaves a built-in peak out.
- `anniversary_sale=03-15` adds a peak every year on March 15; its window is the 21 days before to the day.
- `trunk_show=2027-04-10` adds a one-time peak. It has no last season, so its plan says so plainly.
- `mothers_day=05-03` moves a built-in peak to a fixed day; it keeps its name, its window and what it counts.
- `/14` after the date sets the days before the peak its window opens, 1 to 60: `trunk_show=2027-04-10/14`.

An id is 2 to 40 lower case letters, digits and `_`, starting with a letter, and names itself ("Anniversary sale"). At most 20 changes. A part that can't be read stops the instance from starting, with the part named, rather than planning a calendar the store didn't mean.

## The report

`GET /v1/season` needs the instance API key. The support key gets 403, before anything is read; no key gets 401; any other method gets 405. An instance without the plan answers 503. `?event=mothers_day` plans that peak's next date instead of the soonest; an id that isn't on the calendar is a 400 that lists the ones that are.

The response is `{ "season": { ... }, "calendar": [ ... ], "coverage": { ... } }`. The plan covers the next peak, whether or not it is inside the lead window (`event.inLeadWindow` says), and has:

- **`event`**: `id`, `name`, `peak`, `windowFrom`, `windowTo`, `windowDays`, `daysToGo`, `inLeadWindow` and `leadWindowFrom` (`SEASON_LEAD_DAYS` before the peak), `lastShipBy` (null for a peak with no delivery date), `deliverBy` and `categories`.
- **`lastSeason`**: last year's same window around last year's peak: revenue, orders, units, online revenue and orders; the **baseline**, the 56 days before the window, as a normal level to compare with; **`lift`**, the window's revenue per day over the baseline's (null when the baseline sold nothing); **`byCategory`**, each with its own lift; and a citation of the sales it counted. When the history starts inside the baseline, the baseline is shortened to it, `complete` is false and a note says so.
- **`pace`**: the store's [year-over-year pace](sales-pace.md#year-over-year-pace): the last 28 days, ending yesterday, against the same 28 weekdays 52 weeks back. Null, with the reason, when the history doesn't reach a year back, last year's days sold nothing, or the last 28 days sold nothing (that is not read as a pace of 0).
- **`plan`**: `revenueCents` and `onlineRevenueCents`, last season's actual times the pace, and the **`formula`** in words, such as `$4,400.00 last season (2026-01-18 to 2026-02-14) × 1.25 year-over-year pace ($1,500.00 from 2026-12-28 to 2027-01-24 against $1,200.00 from 2025-12-29 to 2026-01-25) = $5,500.00`. **KaratOS never makes up a forecast**: with no last season or no pace, the plan is null and the formula says why.
- **`topMovers`**: last season's 10 best sellers by units, then revenue. Each has its units (and online units), revenue, lift, last season's average price, the units **needed** this season (last season's times the pace, rounded up; last season's as they were without a pace), what is **on hand** now, **`daysOfCover`** (on hand over last season's units per day in the window), `stock` (`enough`, `short`, `out`, or `unknown` when no stock system has synced), whether it is **live** on the website (null when no website catalog has synced; the same reading catalog gaps uses) and its listing status.
- **`gaps`**, worth the most first: a top mover **`out_of_stock`** or **`short_cover`** (on hand below what is needed), valued at the units short times last season's price, due by the reorder date; and one in stock but **`unlisted`** (not live on the website), valued at its season sales times the pace times the share of last season's sales that came online, due by the listing date. Each has a stable `id`, the words why, the next step and the formula.
- **`marketing`**: paid ad spend, the orders and revenue traced to ads and the return on spend in last season's window and in the last 28 days, read the way [marketing return](marketing-return.md) reads them, with `paidShare` and `emailShare`, the share of last season's online revenue traced to paid ads and to email and text.
- **`actions`**: the dated checklist (below).
- **`upcoming`**: the next peaks after it, with their dates and days to go.
- **`missing`**, **`notes`** and **`text`**.

`calendar` lists the store's calendar, with each peak's date in words, its window and whether it is built in.

## The checklist

Each step has a stable id, `season_<event>_<peak year>_<kind>`, its due date, days left, a status (`overdue`, `today` or `upcoming`), a value from the plan's formula and the formula in words.

| Step (`kind`) | Due | Value |
| --- | --- | --- |
| Reorder (`reorder_by`) | 14 days before the window opens, time for a supplier to deliver | The stock gaps' values; null when stock isn't known |
| List online (`list_by`) | 7 days before the window opens | The unlisted gaps' values; null when listings aren't known |
| Start ads (`ads_by`) | The day the window opens | The planned online revenue times `paidShare` |
| Send the audience campaign (`campaign_by`) | 7 days before the last day to ship, or the day the window opens for a peak with no delivery date | The planned online revenue times `emailShare`, with the peak's own [audiences](audiences.md) and each one's export path: for Valentine's Day and Mother's Day, occasions in the next 30 days, lapsed best customers, first-time buyers and viewed but not bought; for graduation, occasions, first-time buyers and viewed but not bought; for Black Friday and the holidays, lapsed best customers, viewed but not bought and back-in-stock wish lists (with occasions for the holidays); for engagement season, bridal follow-on, viewed but not bought and lapsed best customers. A store's own peak gets lapsed best customers, occasions and first-time buyers |
| Last day to ship (`last_ship_by`) | `SEASON_SHIP_DAYS` before the peak, for a peak with a delivery date | The planned online revenue: what arrives late misses the day |

A date that falls on a day the store is closed (`STORE_HOURS`, `STORE_CLOSED_DATES`) moves to the open day before. A step worth nothing (no gap to close) isn't shown in the brief.

## No history, not connected

- **No history.** When the store's first sale comes after last season's window opened, or the peak is a one-time event, the status is `no_history`, `lastSeason` and the plan are null, every value is null and `missing` says so plainly: "the store's sales history starts on 2027-01-10, after last Valentine's Day's window (2026-01-18 to 2026-02-14), so there is no plan. KaratOS doesn't make up a forecast." With no sale at all, the status is `no_data`.
- **Not connected.** The plan reads the `sales` [coverage](coverage.md) feed: when no sales system is connected, every figure is null with the not-connected line, never $0. When no ad platform is connected, `marketing` is null, the ads step's value is null and `adsCoverage` says "Ads: not connected: …. No spend is shown, not $0.00." When no stock system or website catalog has synced, the top movers' stock or live state is unknown (never 0 on hand), no gap of that kind is drawn and `missing` says which.

## Where it shows up

- **The [daily brief](daily-brief.md)** has a Season plan section every day from `SEASON_LEAD_DAYS` before the next peak through the peak itself: the days to go, the plan, the top three gaps and the steps overdue, due today or due within the week.
- **[Ask](ask.md)**: "Are we ready for Valentine's?", "What should we stock for Mother's Day?", "When's the last day to ship for Christmas?" and "What's the season plan?" answer from the plan for the peak they name, or the next one. A question about how a peak went ("What sold on Valentine's Day?", "How did the holiday campaign do?") stays with sales or marketing return.
- **The [money list](money-list.md)** has a `season_prep` source while the next peak is in its lead window: the plan's top 10 gaps, each a product entry worth half the season sales the gap puts at risk (`seasonPrep`, 50%). [Money list results](money-list-results.md) follow one marked done: a restock of the piece or its listing going live counts as the outcome.
- **Slack agents** get the plan's text as context when a request asks whether the store is ready for a peak, or the not-connected line when sales aren't connected. Pieces and dates only, never a customer.
- **[Threshold calibration](thresholds.md)** suggests `SEASON_LEAD_DAYS` from how far ahead of each peak the store's own season orders come in.
- **[Open to buy](open-to-buy.md)** plans each month from last year's same month, so a peak's lift is in its month's plan; the season plan's calendar moves a peak whose date shifts (Mother's Day, Black Friday) so last year's peak month lines up with this year's, and its gaps are reorders inside the budget.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `SEASON_LEAD_DAYS` | `45` | Days, 14 to 120, before a peak the plan starts showing in the brief and the money list |
| `SEASON_SHIP_DAYS` | `5` | Days, 1 to 21, before a peak that are the last day to ship an online order so it arrives in time |
| `SEASON_EVENTS` | empty | Peaks to add, move or leave out (see [the calendar](#the-calendar)) |

`GET /v1/support/status` lists `SEASON_LEAD_DAYS` and `SEASON_SHIP_DAYS` under `limits`.

## History

Everything the plan reads lasts through [raw data retention](architecture/data-retention.md): sales lines, catalog and stock readings, ad rows and email campaigns are kept in `DURABLE_FIELDS` (non-personal fields only), and a test works the plan out before and after retention clears payloads and checks it is the same.
