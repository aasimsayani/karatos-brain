# Report readiness

When a store first connects its systems, each sales report needs certain data before its figures mean anything: the price check needs each piece's metal, karat and weight, a fresh metal price and costs; customer value needs ad spend and sales linked to customers; store goals need `STORE_GOALS`. Report readiness says, in one place, which reports are ready and what each is missing, so they work from day one.

```bash
curl -H "Authorization: Bearer $INSTANCE_API_KEY" https://<instance-host>/v1/readiness/reports
INSTANCE_API_KEY=... npm run readiness -- --url https://<instance-host>
```

It is worked out from each report exactly as its route serves it, with its [coverage](coverage.md), so a report with nothing connected shows its inputs as unknown, never as known zeros, and picks up any change to how coverage decides a system is connected. Coverage is read once for the whole view. It reads what the reports already read, calls no vendor and changes nothing. It takes the instance key only, the same as [`GET /v1/readiness`](deployment/instances.md#going-live): the support key gets 403, and the support status's `?readiness=1` summary shows only a fixed phrase for each report's check.

## The answer

`{ "reports": { generatedAt, summary, knownShare, nextSteps, reports } }`.

- `reports`: one entry per report, the one worth the most first (its `valueCents`), then those with no money value in the order below. Each has `id`, `name`, `route`, `doc`, `status`, `reason`, `nextStep` (the single most valuable step), `knownShare` (the mean of its inputs' shares, 0 to 1), `valueCents`, `invalidSettings` and `inputs`.
- Each input has `id`, `label`, `status` (`pass`, `warn` or `not_applicable`, never `fail`), `knownShare` (0 to 1, null when it doesn't apply), `reason` and `nextStep`.
- A report is `pass` when every input passes, `warn` when any is short, `not_applicable` when it isn't set up on the instance (or has nothing to count yet), and `fail` only when one of its own settings isn't in the form the [secrets manifest](secrets.md) expects. A report that can't be worked out warns with the error's class name.
- `nextSteps`: each report's step, failing reports first, then by money value.
- `summary` counts the reports by status; `knownShare` is the mean across the reports set up.

`GET /v1/readiness` carries the same as a `reports` section and checks in the `reports` area: a `reports` summary check and one `report.<id>` check per report set up, with `knownShare` and `valueCents`. They count in the verdict only as warnings, unless a report's own setting is malformed.

Marketing return, product performance, catalog gaps and sales pace need nothing but the store's own events, so they are checked where the instance reads coverage (every running instance does); the other reports are checked where they are set up.

## What each report checks

Each report's first input is its feed's coverage: not shown (nothing connected, or nothing synced yet) is unknown (share 0), with the coverage line as the reason and "connect …" or "wait for … to finish a sync" as the step; shown but stale or failed warns with its figures standing (share 1); synced passes. The rest reuse each report's own counts:

| Report | Inputs beyond its coverage |
| --- | --- |
| Money list | sources with their systems connected (a source shows null, not 0, when none is); the step names the kind of system missing from the most sources |
| Money list results | entries shown on the money list; sources that can be measured (not listed under `notConnected`) |
| Audiences | consent tracked: customers in a segment whose consent is on record (`consentKnown` over `customers`); campaign sends that say who they reached |
| Returns desk | returns in the last 90 days with a reason code |
| Repair desk | open jobs with a promised date (without one a job can't be late); open and waiting jobs with an estimate or invoice; open and waiting jobs with a known job type. Its value is the balance waiting on pickups |
| Gold buying desk | gold items bought in 365 days with a karat (without one there are no fine grams); purchases set against that day's spot; settled lots matched to their purchases by lot (the rest are costed at the average, an estimate). Its value is the expected payable on the metal on hand |
| Season plan | a year of history (`no_history` warns), stock on hand, website listings, ad spend |
| Gift cards | connected sales systems that say when a card is sold or spent, against those that don't (`coverage.blind`) |
| Pairings | partner stock; what each Shopify page already shows |
| Price check | metal, karat and weight known (one minus each `notKnown` count over the pieces for sale), a fresh metal price (every spot reading current; the metal feed's coverage when none is in), costs known |
| Website funnel | GA4 funnel rows present (sessions from Google Analytics); funnel steps counted |
| Shopify product details | mapped metafields found: Shopify products for sale read with their details that have at least one metafield `SHOPIFY_DETAIL_METAFIELDS` names (the price check's `counts.details`) |
| Store goals | `STORE_GOALS` set; goals with their systems connected |
| Open to buy | a year of history, stock on hand, stock at a known cost, on order read |
| Memo desk | memo pieces with their own due-back day, memo pieces at a known cost, product views read, open to buy read |
| Vendor desk | open purchase orders with their own expected date (without one, lateness is estimated from lead time); orders received in 365 days that give their lines (for fill rate); invoice lines matched to an order's cost. Its value is the late orders at cost plus the money over-billed |
| Customer value | ad spend; orders linked to a customer (`orders` over `orders` plus `salesWithoutCustomer`) |
| Year review | sections with their systems connected (not `not_connected` or `not_synced`) |
| Lead desk, custom funnel, review desk, appointment desk | kinds of system connected, where the feed reads more than one |
| Catalog gaps | gaps at a known cost |
| Product performance | GA4 product rows; website orders |
| Marketing return | ad spend; online orders traced to a channel (`attributionCoverage`) |
| Sales pace | enough earlier weeks for a normal day |

A report's money value is what it says it is worth now: the money list's total, the price check's margin to recover, the open returns' save value, the gift card nudge, the pairings' cross-sells, the website funnel's best fix, the season plan's steps, store goals' gaps, the custom funnel's follow-ups, the appointment desk's actions, catalog gaps' value, product performance's callouts, sales pace's recoverable sales and the money list results' collected in 90 days. A report withheld for coverage has none.

## Thresholds

Named in `packages/server/src/report-readiness.ts`. An input at or above its threshold passes; below it warns.

| Threshold | Value | For |
| --- | --- | --- |
| `REPORT_READY_SHARE` | 0.8 | the money list's sources and money list results' measurable sources |
| `REPORT_PRICE_DETAIL_SHARE` | 0.8 | the price check's metal, karat and weight |
| `REPORT_COST_SHARE` | 0.8 | costs in the price check, open to buy and catalog gaps |
| `REPORT_METAFIELD_SHARE` | 0.5 | Shopify products with a mapped metafield |
| `REPORT_CONSENT_SHARE` | 0.5 | audiences' consent on record |
| `REPORT_LINK_SHARE` | 0.6 | customer value's orders linked to a customer |
| `REPORT_ATTRIBUTION_SHARE` | 0.5 | marketing return's orders traced to a channel |
| `REPORT_REASON_SHARE` | 0.6 | returns with a reason |

Yes-or-no inputs (a year of history, ad spend, on order, `STORE_GOALS`) pass only when known. A fresh metal price, gift card systems, funnel steps, year review sections, goals fed and kinds of system connected pass only at 1.

## Durable history

Everything report readiness reads is a report's own output, so it survives [retention](deployment/instances.md) exactly as the reports do. The price check's `counts.details` and audiences' `consentKnown` are worked out from fields already kept (`product.updated`'s details and `detailsRead`, the consent records); the durable-history test's `report readiness` group checks the shares are the same after raw payloads are cleared.

## Code

- `packages/server/src/report-readiness.ts`: the reports, the thresholds, each report's probe, `readReportReadiness`, `reportChecks` and the readiness section.
- `packages/server/src/report-probes.ts`: which reports are probed on an instance, each through the operation its route serves.
- `packages/server/src/app.ts`: `GET /v1/readiness/reports` and the `reports` section of `GET /v1/readiness`.
- `scripts/readiness.ts`: the CLI's Reports section.
