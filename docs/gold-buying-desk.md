# The gold buying desk

Many jewelers buy gold and silver from the public: old chains, class rings, coins and scrap. The metal is paid for at
the counter, held, then sent to a refiner, which melts and assays it and pays for the fine metal. The gold buying desk
follows that work. It shows what was bought and what it cost against its melt value, what metal is still waiting to go
to a refiner, what each refiner paid, and the compliance facts on the purchases. It names each thing worth doing, with
the rule that raised it and its evidence.

It is worked out from what the instance already ingests, the [metals department](departments/README.md)'s own records:

- each purchase from the public (`gold_purchase.completed`, sent to `POST /v1/events`): its items with their metal,
  karat and weight, what was paid, how, whether the seller's ID was verified, and, optionally, the refiner `lot` the
  metal went into;
- each refiner settlement line (`refining.settlement_line_imported`), from the
  [refiner statements](integrations/refiner_statements.md) connector or `POST /v1/events`;
- spot prices (`metal.price_updated`), from a metal price feed (Metals-API or nFusion).

It reuses the metals department's own figures: `meltValueCents`'s purities, `THIN_MARGIN` (85% of melt),
`LOW_PAYABLE` (90% of spot), its 7-day limit on how old a spot reading may be, and `METAL_PRICE_MOVE` (5%). The
compliance facts use the same $10,000 line the [Form 8300 rules](departments/README.md#what-stays-fixed) use.

No connector asks for a new scope for it, and no write action is declared. KaratOS **sells, sends and pays nothing**.
Every next step is a suggestion for a person to act on. **No seller is named or referenced**: the desk gives counts and
purchase references only, and retention keeps no seller id.

## The report

`GET /v1/gold-buying` (instance key only; the support key gets 403, no key 401, other methods 405) returns
`{ "goldBuying": { ... }, "coverage": { ... } }`. Every money figure carries its formula, and anything not on record is
`null` ("not known"), never 0.

- **`spot`**: each metal's latest reading, how old it is, whether it is recent enough (7 days) to value metal with, the
  reading before and the move between them when it is 5% or more.
- **`purchases`**: `last30`, `last90` and `last365` (store days, ending today). Each has the purchases and what was
  paid; `byMetal` and `byKarat`, the grams bought with their fine grams (weight × purity: gold's karat ÷ 24, silver
  92.5%, platinum and palladium 95%); `melt`, what was paid against the melt value at each purchase's own day's spot
  (the latest reading at or before it, no more than 7 days older), with the **buy margin** as (melt − paid) ÷ melt and
  its formula; `thin`, the purchases that paid more than 85% of melt, each with how much over; and `paymentMix`, by
  cash, check, transfer and store credit. A gold item with no karat has no fine grams, and a purchase with no spot
  reading near it isn't valued; both are counted in `missing`.
- **`onHand`**: metal bought and not yet settled by a refiner, by metal (`byMetal`): its fine grams and ounces, its value
  at today's spot, and the **expected payable**: fine ounces × today's spot × the payable share the store's own
  refiners paid for that metal over 365 days, else 97% (a planning rate, labelled). `oldest` is the purchase that has
  waited longest. `pastHold` is what has been held `GOLD_HOLD_DAYS` or more and can be sent. `items` lists each
  purchase's metal still waiting with its age, cost and `sendableOn` day.
- **`settlements`**: the last 365 days. Each lot (`lots`) has its fine grams, credit, fees and net (the line's net,
  else credit less fees when both are on record), what was paid for the metal in it, the **realized margin** (net −
  cost, and as a share of cost), the **payable share of spot** (credit ÷ fine ounces × spot on the settlement day) with
  the low-payable flag under 90%, and whether its fine weight matched its assay, with the grams short. `byRefiner`
  adds them up by refiner.
- **`compliance`**: for 30, 90 and 365 days, the purchases without a verified seller ID (by purchase reference), and
  the cash purchases with how many were $10,000 or more. These are **facts from the records, not legal advice**. The
  $10,000 line is the one Form 8300 uses for cash a business receives; whether any report or record applies to cash
  paid out for metal is a question for the store's compliance advisor.
- **`actions`**: each with its `rule`, `evidence`, `nextStep` and, where it has one, its value and formula.
- **`missing`**, **`notes`** and **`text`**.

### What is still on hand

A purchase that names its refiner lot is settled when a settlement line has that lot. A purchase that names none is
settled oldest first, by metal, from the fine grams of settlement lines whose lot matches no purchase. What those lines
don't cover is still on hand. That second way is an estimate, and the report says so (`allocation: "oldest_first"`,
`estimated: true`). Record the lot on each purchase to match it exactly.

### What a lot cost

A lot's cost is what was paid for the purchases that name it. When none does, it is the lot's fine grams × the
fine-gram-weighted average paid per fine gram of that metal (`settlements.averageCost`: everything paid for that metal
÷ its fine grams, over two years of purchases). That figure is labelled an estimate (`costFrom: "average_estimate"`).

### The hold

`GOLD_HOLD_DAYS` is how long metal bought from the public is held before it may be melted or sent. Follow your state's
hold period for secondhand goods: the setting should never be shorter than that. A purchase is past the hold once
`GOLD_HOLD_DAYS` days have passed since the store day it was bought.

## The rules

| Rule | When | Value |
| --- | --- | --- |
| `gold_buying.send_past_hold` | Metal of a kind is past the hold and its spot is up 5% or more (`METAL_PRICE_MOVE`) between its two latest readings, the latest within 7 days | The expected payable on it, with the spot rise it locks in: fine ounces × (the latest spot − the one before) × payable |
| `gold_buying.second_refiner_quote` | A refiner paid under 90% of spot (`LOW_PAYABLE`) over its lines in 365 days | (97% − its payable) × fine ounces × spot over those lines |
| `gold_buying.review_buy_price` | A purchase in the last 30 days paid more than 85% of melt (`THIN_MARGIN`) | What those purchases paid over 85% of melt |
| `gold_buying.record_seller_id` | A purchase in 365 days has no verified seller ID | None: a compliance step. Record government ID before reselling or melting, and follow your state's hold period for secondhand goods |

## Where else it shows

- **The daily brief** gets a **Gold buying** section (`brief.goldBuying`, after Repairs) when there is an action, with
  the metal on hand at spot and how many purchases are past the hold. See the [daily brief](daily-brief.md).
- **The money list** gets `gold_send`: one entry a metal when metal past the hold can be sent while its spot is up,
  keyed by the metal and the latest reading's day, valued at the spot rise at its payable × `goldSend` (50%). See the
  [money list](money-list.md).
- **Money list results** credit a `gold_send` marked done when a refiner settlement line of that metal comes in
  (money collected, at its net, else its credit). See [money list results](money-list-results.md).
- **`POST /v1/ask`**: "what's our margin on gold buying?", "are we paying too much for scrap gold?" and "how did the
  refiner settlement go?" get the `gold_buying` intent. A question that names pieces, stock, memo or a reprice is not
  the desk's, and the metals department's other questions route as before. See [ask](ask.md).
- **Slack**: a request about buying gold, scrap or refiners gives the agent the desk's text: grams, counts and dollars.
- **[Report readiness](report-readiness.md)** has a `gold_buying_desk` check.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `GOLD_HOLD_DAYS` | `10` | Days, 0 to 60, metal bought from the public is held before the desk lists it as past the hold and ready to send. [Threshold calibration](thresholds.md) shows how long the store's own lots were held before settlement |

An out-of-range value stops the instance at start and names the setting.

## Not connected

With nothing feeding it (no refiner statements connected and no purchase or settlement sent to `POST /v1/events`
within `COVERAGE_LOOKBACK_DAYS`), the desk's figures are null with the not-connected wording, never 0 (see
[Not connected, never 0](coverage.md)). Purchases sent to `POST /v1/events` count as connected by themselves. With
refiner statements connected and synced and nothing in them, the desk says it is a real 0.

## Retention

Everything the desk reads survives raw-data retention through `DURABLE_FIELDS`:

- a purchase keeps its reference, its items' metal, karat and weight, what was paid, how, whether the seller's ID was
  verified, and its lot. **Never the seller's id or an item's description**;
- a settlement line keeps its id, refiner, lot, settlement day, metal, fine grams, credit, fees, net and fine-weight
  check;
- a spot reading keeps its metal and price.

None of this is personal. See [data retention](architecture/data-retention.md).

## Limits

- Purchases have no connector; they come in through `POST /v1/events` in the metals department's shape.
- Without a lot on the purchase, what is on hand and what a lot cost are estimates, labelled.
- A spot reading more than 7 days old values nothing; the figure is "not known".
- The expected payable is a planning figure, not a quote.
- At most 50,000 events of each kind are read over two years. Past that, `missing` says figures may be short.

## Code

`packages/retail/src/gold-buying-desk.ts` (the desk), `packages/server/src/gold-buying-desk.ts` (reading it, and the
Slack context). The tests are `packages/retail/test/gold-buying-desk.test.ts` (with the hand-worked fixture in
`gold-buying-fixture.ts`) and `packages/server/test/gold-buying-desk.test.ts`.
