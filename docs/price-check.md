# The price check

Gold and platinum move every day. A jeweler's listed prices don't, so a piece priced in the spring can be selling in the autumn for less than its metal, its stones and the store's margin cost. Other pieces sit for months priced well above what anything like them sells for. The price check reads both from the store's own records:

- **Each piece for sale** against its **metal value today** (weight × purity × spot), its **known cost** and the **price at the target margin**, with the current price and the margin it leaves.
- **Flags** for pieces priced under their metal value × 1.25, under the target margin (`PRICE_TARGET_MARGIN_PERCENT`), or whose metal value has risen 5% or more since their price last changed.
- **What fixing them is worth**: the margin recovered on the units forecast at the corrected price, with the formula.
- **Two more lists**: pieces that sell well with margin room, and pieces priced well above what similar pieces sell for that haven't sold in 90 days, with a price to review (never under cost).

**KaratOS changes no price and sends nothing.** The price check is a read. Repricing is a step for a person to take in the website's or the point of sale's own admin. The price writes the connectors declare (Shopify's `set_variant_price`, which is `productVariantsBulkUpdate`; Square's `update_catalog_item`; WooCommerce's `update_product`; Wix, BigCommerce, Lightspeed R-Series, eBay, Amazon and Business Central's price writes) all sit behind the [write gate](architecture/write-back.md), turned down, and a test (`packages/connectors/test/price-writes.test.ts`) holds that. No connector asks a vendor for a write scope, and the Shopify client sends only queries: it turns down any document with a mutation or subscription anywhere in it (after a comment or another operation too), before anything reaches Shopify.

`GET /v1/prices`, instance key only. The support key gets 403, no key 401, and any other method 405.

## What is read

| What | Where it comes from | Used for |
| --- | --- | --- |
| Pieces for sale and their prices | The website store's listings (`product.updated`: Shopify, WooCommerce, BigCommerce, Wix, Squarespace) and the point of sale's receipts (`inventory.received`, its `retailPriceCents`), over the last year and a day | The current price and its history |
| Metal, karat and weight | The point of sale's receipt of the piece (`inventory.received`: `metal`, `karat`, `weightGrams`), the latest receipt with each; else the latest Shopify listing read with its [product details](integrations/shopify.md#product-details) (`product.updated` with `detailsRead`: the variant's metafields); else, only with `PRICE_USE_SHIPPING_WEIGHT=on`, the variant's shipping weight. Each is taken from the first of these that has it, so a receipt's karat and a metafield's weight can make one metal value | Metal value |
| Cost | The product's own cost field (`costCents` on the receipt or the product record), else the latest supplier invoice line for the SKU: a [supplier invoice](integrations/supplier_invoices.md) line's unit cost (else its amount ÷ its units; a memo line is no cost), or a [Stuller](integrations/stuller.md) invoice line whose item number is the SKU (its line total ÷ the units shipped). A cost of 0 is not a cost | Margin and the target price |
| Spot prices | The metal price feed (`metal.price_updated`): [Metals-API](integrations/metals_api.md) or [nFusion](integrations/nfusion.md), a year and a week | Metal value today and on the day a price last changed |
| Sales | Completed sales (`sale.completed`) over the last 365 days, each order once | The pace, the last sale and what similar pieces sell for |
| Stock | What [catalog gaps](catalog-gaps.md) reads: counts, receipts and website stock, less sales not yet counted | On hand, and whether a piece is for sale |

A piece is **for sale** when it is live on a website, or on hand in the store's own stock. Each piece's **price** is its live website listing's latest price, else its latest price on any listing or at the point of sale, and the report says which system (`priceSystem`).

Everything read survives raw-data retention: each piece's metal, karat, weight, cost and prices, its website details (metal, karat, weight, shipping weight, stone, carat, size, finish and taxonomy category), the supplier lines' SKU, units and amounts, and the spot prices are kept fields ([durable history](architecture/data-retention.md#durable-history)), and a test holds that the report reads the same after retention.

## For each piece

| Field | How |
| --- | --- |
| `metalValueCents` | weight × purity ÷ 31.1035 g an ounce × the latest spot price no older than 7 days. Purity comes from the tables in `@karatos/core` (`jewelry.ts`): gold karat ÷ 24, silver 0.925, platinum and palladium 0.95. `metalValueFormula` writes it out |
| `costCents`, `costSource` | As above: `product`, `supplier_invoice` or `stuller` |
| `priceCents`, `marginPercent` | (price − cost) ÷ price |
| `targetPriceCents` | cost ÷ (1 − the target margin), rounded up to the dollar |
| `priceHistory` | The day the current price was first seen after a different one on the same system, the price before, the metal value on that day and its rise since. `known: false` when no change in the price is on record |
| `detailSources` | Where its `metal`, `karat` and `weight` came from: `pos_receipt`, `shopify_metafield` or `shipping_weight`, null where not known. The formula says when the weight is a Shopify metafield's or the shipping weight |
| `shippingWeightGrams`, `shippingWeightUsed` | The variant's Shopify shipping weight, and whether the metal value used it. When it's there and not used, the text says so and why |
| `stone`, `stoneCarat`, `size`, `finish` | From the Shopify metafields, as read; shown, not valued |
| `notKnown` | What isn't known: `metal`, `weight`, `karat` (gold only), `spot`, `cost`, `price_history`. Each is written "not known" in the text, and `counts.notKnown` counts them. **A weight is never guessed**: not from a title, a category or a similar piece |

For example, a 10 g 14k gold ring at $900 with a $400 cost, with gold at $2,226.00:

> 10 g × 14k gold (0.5833) ÷ 31.1035 g an ounce × $2,226.00 an ounce = $417.48; margin (900 − 400) ÷ 900 = 55.6%; at 50%, $800.00

## Flags

| Flag | When | Clears at |
| --- | --- | --- |
| `below_metal` | The price is under the metal value × 1.25 (`PRICE_METAL_FACTOR`): too little is left for labor, stones and margin once the metal is paid for | The metal value × 1.25, rounded up to the dollar |
| `below_target_margin` | The margin over the known cost is under `PRICE_TARGET_MARGIN_PERCENT` (50 by default: keystone) | The target price |
| `metal_rose` | Its metal value has risen 5% or more (`METAL_PRICE_MOVE`) since its price last changed, where a change in its price is on record | Today's price plus the rise in metal value, rounded up to the dollar |

`correctedPriceCents` is the highest of the prices that clear its flags. A piece missing what a flag needs is never flagged by it: no metal value, no `below_metal` or `metal_rose`; no cost, no `below_target_margin`.

### What fixing it is worth

> value = forecast units × (corrected price − today's price)

The **forecast units** are the units sold in the last 28 days ÷ 28 × 90 days: [product performance](product-performance.md)'s pace over the next 90 days (`PRICE_FORECAST_DAYS`), no more than on hand when stock is known. Each piece's `formula` writes it out, and `value` sums them:

> 2 sold in the last 28 days ÷ 28 × 90 days = 6.4 units, no more than the 3 on hand: 3 × ($943.00 − $900.00) = $129.00

A flagged piece that hasn't sold in 28 days is worth $0.00 at this pace: it is still flagged and listed, but it isn't on the money list.

## Selling well with margin room

Pieces not flagged that sold 3 or more (`PRICE_STRONG_UNITS`) in the last 90 days at a margin 10 points (`PRICE_ROOM_POINTS`) or more over the target: room to feature or promote them without going under target, or to test a higher price. Each says its units and margin. No value is put on them.

## Priced well above similar pieces

Pieces for sale for 90 days or more (`PRICE_STALE_DAYS`, from their first receipt or listing) that sold none in those 90 days, still on hand, priced at 1.5 times (`PRICE_HIGH_FACTOR`) or more the median of what similar pieces sold for over the last 365 days. Similar is the same category, metal and gold karat ("14k gold rings"), from at least 3 sales (`PRICE_SIMILAR_MIN`) of other pieces. Each cites the sell-through: units in 90 days, the last sale, on hand, when it was first for sale, and the similar sales.

The suggestion is to **review** the price toward the similar median, **never under its floor**: the target price on its cost (so never under cost) and, when its metal value is known, its metal value × 1.25. When its cost isn't known, no price is suggested. When the floor is no lower than its price, the entry says so and suggests featuring or moving it instead.

## The report

```json
{
  "prices": {
    "status": "ok",
    "settings": { "targetMarginPercent": 50, "useShippingWeight": false, "metalFactor": 1.25, "metalRisePercent": 5, "paceDays": 28, "forecastDays": 90, "staleDays": 90, "highFactor": 1.5, "similarMin": 3, "strongUnits": 3, "roomPoints": 10 },
    "spot": [{ "metal": "gold", "spotPerTroyOunceCents": 222600, "day": "2027-02-01", "current": true, "previousPerTroyOunceCents": 205000, "movePercent": 8.6 }],
    "metalsKnown": true,
    "counts": { "pieces": 7, "checked": 7, "flagged": 4, "belowMetal": 1, "belowTargetMargin": 2, "metalRose": 1, "notKnown": { "metal": 1, "weight": 2, "karat": 1, "spot": 0, "cost": 1, "price_history": 6 }, "madeKnown": { "metal": 1, "karat": 1, "weight": 2, "metalValue": 1 }, "details": { "read": 2, "found": 2 } },
    "value": { "valueCents": 297100, "formula": "For each flagged piece, … = $2,971.00" },
    "pieces": [ … ], "sellingWell": [ … ], "review": [ … ],
    "missing": [], "notes": [ … ], "text": "Price check: 4 pieces of 7 to reprice …"
  },
  "coverage": { … }
}
```

`counts.madeKnown` counts the pieces whose metal, karat, weight and metal value are known only because of the website's details: not known from the receipts alone, known with them. The text says how many metal values they made known. `counts.details` (`{ read, found }`) counts the pieces for sale whose latest Shopify record was read with its details, and of those the pieces with at least one mapped metafield found, so [report readiness](report-readiness.md) can say how well `SHOPIFY_DETAIL_METAFIELDS` fits the store; null, like `madeKnown`, when no Shopify store is connected and synced.

Each piece has a stable `id` (`prc_…`, from its SKU), the fields above, its flags with `why`, `correctedPriceCents`, `forecastUnits`, `valueCents`, `formula` and a `citation` of the events behind it. Flagged pieces come first, worth the most first; at most 100 are listed, and the counts cover them all.

### Coverage

The report reads two [coverage](coverage.md) feeds:

- **Price check** (`prices`): the website store or the store's stock system. With neither connected, every figure is null with the not-connected line, never 0, and `status` is `not_connected`. Connected and synced with no piece for sale, it says 0 pieces, a real 0.
- **Website product details** (`product_details`): Shopify, whose sync reads the [product details](integrations/shopify.md#product-details). Not connected, `counts.madeKnown` is null, never 0, and `detailsCoverage` says metal, karat and weight come from the point of sale's receipts only.
- **Metal prices** (`metal_prices`): Metals-API or nFusion. With neither connected and no spot price in, every metal value is null, the report's `metalCoverage` and `missing` say "not connected: a metal price feed (Metals-API or nFusion)", and no piece is checked against its metal. The cost and margin flags still stand.

## The metals department's price-move rule

The metals department's `metals.price-move` rule raises a spot move of 5% or more between a metal's two latest readings, with the pieces in stock of that metal and, on a rise, the added metal value of the pieces received with a weight. The price check is the per-piece list behind that recommendation, and the two agree by construction:

- The same move: both use `METAL_PRICE_MOVE` (5%) and `metalPriceMove`, on the same readings, so the move the brief names is the one the rule raised.
- The same melt value: both use `meltValueCents` and the purity tables.
- The rule's summary points to `GET /v1/prices`. The price check never raises a recommendation of its own, and the rule isn't on the money list, so a move is recommended once (by the rule) and each piece is listed once (by the price check). The rule's impact is the added metal value in stock; the price check's value is the margin recovered on the forecast units. They measure different things and are never added together.

`metal_rose` is the per-piece version of the rule, measured since each piece's own last price change rather than between two readings.

## The money list

The 10 flagged pieces worth the most are `price_fix` entries on the [money list](money-list.md), each valued at its own margin recovered (its base, kept whole), with a next step to raise the price on the system it was read from to at least the corrected price. An entry is keyed by its SKU and the price it is at, so one marked done stays done until the price changes; its record (`price_fix`, `SKU|price|suggested price`) carries the price suggested.

[Money list results](money-list-results.md) follow an entry marked done: the listing's price changing to at least the price suggested counts (`price_changed`, no money of its own). After that, the later sales of the piece at the new price or more measure the margin kept: `priceFixes` in the results, each unit's price less the price before the fix, with its formula.

## The brief, ask and Slack

- **The daily brief** has a **Price check** section on a day when a metal moved (its latest reading, within the day before the brief, 5% or more from the one before), or when a piece is flagged that wasn't a day earlier (the report worked out as of 24 hours before). It names the move once, as the metals rule's finding, then the newly flagged pieces with their corrected prices and values, and the total. Not connected, it says so in place of the section, never 0. See [the daily brief](daily-brief.md).
- **Ask**: "Are any pieces underpriced?", "Do we need to reprice for gold?", "Which pieces are priced below cost?", "Run a price check". A question about buying gold, scrap or a refiner's settlement stays with the metals department's own rules. See [ask](ask.md).
- **Slack agents** get the report's text when a request asks whether pieces are priced right: pieces, prices and values, never a customer.

## The settings

| Setting | Default | Range | What it does |
| --- | --- | --- | --- |
| `PRICE_TARGET_MARGIN_PERCENT` | 50 | 10 to 80 | The margin over its known cost a piece's price should leave. A value outside the range stops the instance at startup, naming the setting |
| `PRICE_USE_SHIPPING_WEIGHT` | `off` | `on` or `off` | Whether a piece with no other weight uses its Shopify shipping weight. Off by default, since a shipping weight usually includes the box. Not a threshold: calibration doesn't suggest it |

[Threshold calibration](thresholds.md) suggests it from the store's own sold margins: the margin of each unit sold in the period whose cost is known; the suggestion is the 10th percentile, so only pieces priced thinner than nine in ten of the store's own sales are flagged. The [support status](deployment/instances.md) lists its value and default, and `PRICE_USE_SHIPPING_WEIGHT` under product details. The other figures (1.25, 5%, 28 and 90 days, 1.5 times, 3 sales, 3 units, 10 points) are named constants in `packages/retail/src/price-check.ts`.

## Limits

- Weight, karat and metal are read from the point of sale's receipt of a piece and from Shopify's metafields. No other website's details are read, so a piece only on WooCommerce, BigCommerce, Wix or Squarespace has its metal value "not known". A metafield is read only under the keys `SHOPIFY_DETAIL_METAFIELDS` names (or the default conventions).
- A Stuller cost is matched only when the SKU is Stuller's item number.
- Stones are in the cost, not valued on their own.
- A price change is known only from two readings of the price on the same system: a piece read once has no price history, so it can't be flagged `metal_rose`.
- Money list results follow a fix by a listing's new price (`product.updated`: a website store, or a point of sale that sends its catalog, such as Square or Clover). A piece priced only on the point of sale's receipts has no listing to change, so its fix is never credited, though the price check itself moves with a new receipt price.
