# Self-serve dashboards

A business owner describes a view in plain words, such as "gross sales by channel this month" or "open repairs by status", and the instance builds it from their own synced data. Views can be saved on dashboards, whose results are worked out again after every sync round that brings new events.

This is the instance side. The Brain Console draws the charts; it calls the routes below with the instance key.

Everything here is read-only. A view reads events the instance has already synced. Nothing writes to a vendor's system, and nothing sent to these routes is run as SQL or code.

## How a view is described

A view is a small JSON **spec**. It names measures from a fixed catalog, not columns or queries:

```json
{
  "version": 1,
  "title": "Gross sales by channel, this month",
  "measures": ["gross_sales"],
  "dimension": "channel",
  "filters": [{ "dimension": "system", "values": ["shopify", "square"] }],
  "period": { "kind": "relative", "name": "this_month" },
  "grain": "total",
  "chart": "bar",
  "limit": 10
}
```

| Field | What it takes |
| --- | --- |
| `measures` | One to four measure ids from the catalog below |
| `dimension` | Optional: what to split by. Every measure must allow it |
| `filters` | Optional, up to three: keep only some values of a dimension, up to 20 values each, one filter per dimension |
| `period` | `{ "kind": "relative", "name": … }` with `today`, `yesterday`, `this_week`, `last_week`, `this_month`, `last_month`, `this_year`, or `last_n_days` with `days` (1 to 366); or `{ "kind": "fixed", "from": day, "to": day }`. Days are on the store's calendar (`STORE_TIME_ZONE`), read exactly as [ask](ask.md) reads them, and a period is at most 366 days. A relative period moves with the calendar, so a saved view stays current |
| `grain` | `total`, `day`, `week` (from Monday) or `month` |
| `chart` | `number`, `line`, `bar`, `stacked_bar`, `pie` or `table` |
| `limit` | Optional, with a dimension: how many values to show (10 by default, at most 50). The rest are added up as `other` |

A spec is checked for shape and then for sense, and every problem is named:

- each measure must allow the dimension and each filter;
- a snapshot measure (stock on hand, open repairs) takes grain `total`;
- `number` takes grain `total` and no dimension; `line` needs a grain over time; `bar` needs a dimension or a grain over time; `stacked_bar` needs both; `pie` needs one measure, a dimension and grain `total`, and not an average;
- `line`, `bar` and `stacked_bar` draw one axis, so their measures must share a unit.

### The catalog

| Measure | Unit | Department | Counted from | Split by |
| --- | --- | --- | --- | --- |
| `gross_sales` | cents | sales | `sale.completed` totals | system, channel |
| `sales_count` | count | sales | `sale.completed` | system, channel |
| `average_sale` | cents | sales | gross over count | system, channel |
| `units_sold` | units | sales | each sale's lines | system, channel, sku |
| `refunds`, `refund_count` | cents, count | sales | `sale.returned` | system |
| `net_sales` | cents | sales | gross less refunds; returns are their own channel | system, channel |
| `abandoned_checkouts`, `abandoned_checkout_value` | count, cents | sales | `checkout.abandoned`, each checkout once at its latest version, left out once completed (Shopify and Wix; see [sales pace](sales-pace.md)) | system |
| `stock_on_hand` | units (snapshot) | inventory | each system's latest `inventory.counted` for each item | system, sku |
| `listings` | count (snapshot) | inventory | the website's products (Shopify, WooCommerce, BigCommerce, Wix, Squarespace) in `product.updated`, each at its latest status (`active`, `draft`, `archived`, `hidden` for a Squarespace product not visible, `unknown` with none); a point of sale's catalog and marketplaces aren't listings (see [catalog gaps](catalog-gaps.md)) | system, status |
| `units_received` | units | inventory | `inventory.received` | system, sku, category |
| `stock_adjusted` | units | inventory | `inventory.adjusted` (negative for removals) | system, sku, reason |
| `repairs_received`, `repair_estimates` | count, cents | repairs | `repair.received` | system |
| `repairs_ready` | count | repairs | `repair.status_changed` to ready | system |
| `open_repairs` | count (snapshot) | repairs | each ticket's latest status: received, at the bench or sent out | system, status |
| `bench_jobs_opened` | count | bench | `bench_job.opened` | system, metal |
| `bench_labor_minutes` | minutes | bench | stage records' labor | system, stage, jeweler |
| `qc_failures` | count | bench | failed quality checks; stage is where the work went back to | system, stage, jeweler |
| `payouts`, `payout_count` | cents, count | finance | `payout.updated`, each payout once at its latest status | system, status |
| `custom_orders`, `custom_order_quotes` | count, cents | custom orders | `custom_order.created` | system |
| `messages` | count | clienteling | `communication.message_logged` | system, direction |
| `calls`, `missed_calls` | count | clienteling | `communication.call_logged` | system, direction |
| `ad_spend` | cents | marketing | `ads.campaign_reported` spend from Google Ads, Meta Ads and TikTok Ads, each campaign's day once at its latest version, on the ad account's own day (see [marketing return](marketing-return.md)) | system |
| `ad_reported_sales` | cents | marketing | the conversion value each ad platform claims in `ads.campaign_reported`, counted the same way. Platforms' claims overlap, so split it by system rather than adding it up | system |
| `product_views` | count | sales | item views Google Analytics reports in `analytics.product_views_reported`, each item's day once at its latest version, on the property's own day; `sku` is GA4's item id (see [product performance](product-performance.md)) | system, sku |
| `product_adds_to_cart` | count | sales | adds to cart Google Analytics reports for each item, counted the same way | system, sku |

`system` is the integration an event came from, such as `shopify`. A snapshot is the state at the end of the period, worked out from the last 366 days of records, so a ticket opened before that isn't counted.

## Checked against what the data can answer

Before a view is worked out, each measure is checked against the organization:

- its department must be turned on (`ENABLED_DEPARTMENTS`), or the view says the department is off;
- something must have synced for it, or the view says "nothing has synced for gross sales yet" and names built connectors that send those events.

A view that fails either check is **unanswerable**, never shown as zeros. Once data exists, a quiet period is a real zero, and the result says that nothing was counted. An event whose raw data was cleared, or that isn't the shape its type promises, is counted as unreadable and the figures are marked a floor. Retention keeps the fields every measure reads when it clears an event ([durable history](architecture/data-retention.md#durable-history)), so only an event cleared before durable history counts as unreadable for that reason. More than 20,000 events for one measure marks the figures partial, never guessed.

Each row of a result says how many events it was counted from and which systems sent them.

## From a question

`POST /v1/views` takes `{ "question": "…" }` (up to 500 characters). The question is read by its words first, with no model: the measures it names ("net sales", "how many refunds", "open repairs", "bench labor", "missed calls"), a split ("by channel", "per sku"), a grain ("by week", "daily", "over time"), a chart ("as a pie", "as a table"), filters ("online", "in-store", "from Shopify") and the period, read by ask's own period reader. With no period named, a view covers the last 30 days, or today for stock on hand and open repairs, and says so.

When the words don't match and the instance has the [Claude reasoner](claude-reasoner.md) on (`CLAUDE_REASONER=on` and `ANTHROPIC_API_KEY`), Claude is asked. It sees the question, with emails and long numbers taken out, and the catalog; it never sees the store's data. Its only output is a spec in a fixed JSON schema (measure ids, a dimension, one filter, a period, a grain, a chart and a title), which is then checked exactly as a hand-written spec is. A time-out, error, refusal, or output that doesn't fit is answered "couldn't build a view", with why. The view records that Claude built it, the model and the tokens it spent. With Claude off, a question the words don't match gets 422 with example questions.

## Routes

Every route needs the instance API key. The support key gets 403 on all of them (see [support access](security.md#support-access-without-seeing-data)). An app built without a dashboard store answers 503.

| Route | What it does |
| --- | --- |
| `GET /v1/views/catalog` | The measures, each with whether this organization's data can answer it now, the latest event behind it, and what to connect when nothing has synced; example questions; whether Claude is on |
| `POST /v1/views` | `{ "question" }`: builds a view and works it out, saving nothing. 200 with `view` and `result`; 422 when the question can't be read, or the data can't answer it (with `problems`) |
| `POST /v1/views/evaluate` | `{ "spec" }`: checks a spec (400 with each problem) and works it out, as above |
| `GET /v1/dashboards?limit=` | Saved dashboards, most recently changed first: name, version, view count, when last refreshed and how many views didn't work out |
| `POST /v1/dashboards` | `{ "name", "views": [{ "question" } or { "spec" }] }`, up to 12 views. Each view is built and checked before anything is saved, then all are worked out. 201. An organization keeps at most 50 dashboards (409 past that) |
| `GET /v1/dashboards/:id` | The dashboard, each view beside its last result: `ok` with the figures, `unanswerable` with why, or `failed` with an error's name only |
| `PATCH /v1/dashboards/:id` | `{ "name"?, "views"?, "version"? }`. `views` is the whole new list: `{ "id" }` keeps a view, `{ "question" }` or `{ "spec" }` adds one. With `version`, a dashboard changed since answers 409. Worked out again at once |
| `DELETE /v1/dashboards/:id` | Deletes it |
| `POST /v1/dashboards/:id/refresh` | Works it out again now |

A result carries the period (label and days), the time zone, when it was worked out, its columns (with units: `cents`, `count`, `units` or `minutes`), its rows (each with its bucket, its dimension value, each measure's figure, its event count and systems), each measure's total over the period, and notes.

## Refreshing on every sync

Dashboards and their last results are kept in Postgres (`dashboards`, added by `20261130000001_dashboards.sql`, with row-level security on the organization), so they are there after a restart. After each sync round that brings new events, every saved dashboard is worked out again, one at a time. Refreshes never overlap: a round that ends while one is running queues one more, and further rounds join it. A view that fails is recorded on its own; the others are kept. A dashboard edited while a refresh was running keeps the edit's results: results are saved only for the version they were worked out for, and `stale` is true while a dashboard's results are from an earlier version.

## Limits

- One dimension per view, up to four measures, three filters.
- A period is at most 366 days; a snapshot looks back 366 days.
- Up to 20,000 events per measure per view, then the figures are marked partial.
- Payouts are counted at their latest status within the period; a payout with no id can't be matched to its other statuses.
- Fixed periods named in a question ("in October", "2026-11-01 to 2026-11-15") stay fixed when saved; "since" a day is saved as a fixed period ending the day it was asked.
