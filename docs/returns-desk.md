# The returns desk

A jewelry return is often a sale that can still be kept. A ring that doesn't fit can be resized, a gift that wasn't
quite right can become store credit, a scratched piece can be repaired, and a piece someone didn't like can be
exchanged. Each of those keeps revenue a refund gives away. The returns desk lists the open returns with the best save
for each and what it is worth. It also shows which pieces come back more than the store's own average, and why. And it
shows what came of the returns: how many were refunded and how many were exchanged, resized, credited or repaired, and
the revenue kept.

It is worked out from what the instance already ingests:

- the `sale.returned` and `payment.refund_updated` events the store and point of sale connectors give;
- the sales departments' purchases (`sale.completed`);
- the catalog (`product.updated`), for each piece's category and title;
- the repair tickets (`repair.ticket`);
- store credit spent on a sale (`sale.credit_redeemed`, a gift card payment);
- each return's and refund's reason code (`sale.return_reason`, `payment.refund_reason`);
- the identity links that match a customer across systems.

No connector asks for a new scope for it. KaratOS **never refunds, exchanges or messages anyone**. Every next step is a
suggestion for a person to act on. The refund, return and exchange writes the store and payment connectors declare stay
behind the write gate, turned down, and a test checks that.

## Reasons

A platform says why something came back in its own words. The desk reads them as one of seven codes
(`returnReasonCode` in `@karatos/core`): `size`, `damaged`, `gift`, `didnt_like`, `changed_mind`, `wrong_item` and
`other`. With nothing said, the reason is null and the desk says **reason not given**. Damage is looked for first,
because a broken clasp on a ring that fit is a repair. After damage come size, a gift, not liking it, a change of mind
and a wrong item. Text that names none of these is `other`. The scan is a plain loop over the words, and text longer
than 500 characters is cut off.

The reason's text is never kept. A connector passes only the code, and the sales department records that code as a
signal. Signals outlast [raw-data retention](architecture/data-retention.md), so a return's reason reads the same a
year later. Where each platform's reason comes from:

| Platform | Where the reason comes from |
| --- | --- |
| [Shopify](integrations/shopify.md) | The refund's `note` (read with `read_orders`), in the sync and the `refunds/create` webhook. Shopify's structured return reason lives on its Returns API, which needs `read_returns`; that scope isn't asked for, so the note is what is read |
| [WooCommerce](integrations/woocommerce.md) | The order refund's `reason`, on the return and the refund |
| [BigCommerce](integrations/bigcommerce.md) | The order refund's `reason`, on the return |
| [Square](integrations/square.md) | The payment refund's `reason`. A Square return names its own order, and the refund on that order says why, so the return carries `orderId` and the desk joins them |
| Every other store, point of sale and marketplace | None is carried, so the reason is not given |

## The report

`GET /v1/returns` needs the instance API key. The support key gets 403, because the desk is worked out from the store's
own customers. No key gets 401, and any other method gets 405. An instance with no returns desk answers 503.

The response is `{ "returns": { ... }, "coverage"? }` with:

- **`open`**: `{ days, count, valueAtRiskCents, valueCents, byReason, items }`, the returns from the last 30 days that
  nothing has saved yet, most valuable save first. Each item has `id` (`ret_` plus a digest of the system and return,
  so it is stable), `returnId`, `system`, `returnedAt`, `daysAgo`, `customerRef`, `skus`, `units`, `reason`,
  `reasonWords`, `reasonFrom` (`return` or `refund`), `save`, `saveWords`, `valueAtRiskCents` (the refund),
  `rate`, `rateName`, `rateLabel`, `valueCents`, `formula`, `dueAt` (when the save window closes), `why`,
  `nextStep` and `eventIds`.
- **`patterns`**: `{ last30, last90 }`. Each has the period (`fromDay`, `toDay`), the one before it
  (`previousFromDay`, `previousToDay`), `citation`, the store's own rate (`store`:
  units `sold` and `returned`, and the `rate`), and rows `byProduct`, `byCategory`, `byChannel` and `byReason`. Each row has
  its rate in the period and the one before, and the refunds. The return rate is units returned over units sold in the
  same period. A reason row is measured against the store's units sold, so the reason rows add up to the store's rate.
  At most 10 rows of each are listed, the most returned first.
- **`hotspots`**: the SKUs well above the store's own rate over 90 days. A SKU is a hotspot when it sold 5 or more
  (`RETURN_MIN_VOLUME`), came back at least twice, and its rate is `RETURN_RATE_ALERT_PERCENT` or more above the
  store's: `(SKU rate / store rate − 1) × 100`. Each has `sku`, `title`, `category`, `sold`, `returned`, `rate`,
  `storeRate`, `abovePercent`, `reasons`, the likely `cause` (from its most common reason, for example "size: add a
  ring sizer or size guide to the listing"), `refundCents`, `valueCents` (refunds × `returnListingFix`), `formula`,
  `why`, `nextStep` and `eventIds`. The most refunded comes first.
- **`outcomes`**: `{ last30, last90 }`, what came of the returns in each period. Each has `counts` (`open`,
  `refunded`, `exchanged`, `resized`, `credited`, `repaired`), `atRiskCents`, `refundedCents`, `keptCents` and
  `savedShare`.
- `status` (`ok`, or `no_data` when no sale or return has come in), `settings`, `rates`, `missing`, `notes`, `text`
  and `generatedAt`.

### What counts as a save

A return is saved when the same customer, matched by identity, does one of these:

- buys again: **exchanged**;
- pays with store credit: **credited**;
- brings in a repair ticket: **resized** when its work or item mentions sizing, **repaired** otherwise.

It has to happen between 120 minutes before the return (a counter rings up the new piece and the return together) and
30 days after it (`RETURN_SAVE_DAYS`). The return's own sale never counts. Each sale, credit or ticket saves one return
only, the oldest first. A return with no save is open until the 30 days pass, then refunded.

Revenue kept is an exchange's or a credit's amount, up to the refund. For a resize or a repair it is the refund's whole
value, since the customer keeps the piece.

### Bases and rates

Each open return's save value is the refund at risk × the named rate for its reason. For example: "$300.00 refund at
risk × 50% (of size returns offered a free resize keep the piece) = $150.00". The rates are planning figures, from
`default`. [Money list results](money-list-results.md) measure what the saves actually brought in.

| Reason | Save | Rate | Default |
| --- | --- | --- | --- |
| `size` | A free resize | `returnResize` | 50% |
| `didnt_like`, `changed_mind`, `wrong_item`, `other` | An exchange | `returnExchange` | 30% |
| `gift` | Store credit | `returnCredit` | 40% |
| `damaged` | A repair | `returnRepair` | 60% |
| Reason not given | An exchange | `returnUnknown` | 20% |
| A hotspot | A listing fix | `returnListingFix` | 25% of its 90 days' refunds |

## Where else it shows

- **The daily brief** gets a **Returns** section (`brief.returns`) when there is an open return or a hotspot. It gives
  the open count, the refund at risk, the value of saving them and the top five, and the worst hotspot. With nothing
  that feeds the desk connected, it is left out. See the [daily brief](daily-brief.md).
- **The money list** gets one `return_save` entry for each open return, keyed by the return, and one `return_hotspot`
  entry for the worst hotspot, keyed by the SKU and the week. See the [money list](money-list.md).
- **Money list results** count a `return_save` marked done as having worked when the same customer's exchange order,
  store credit spent, or resize or repair ticket follows. A full refund never counts. A `return_hotspot` counts when the
  piece's listing goes live again. What saved returns kept is measured there, so it shows in the [value ledger](value-ledger.md)'s `moneyList` line too. See [money list results](money-list-results.md).
- **`POST /v1/ask`**: "how are returns?", "why is this ring coming back?", "which returns can we save?" and "what's our
  return rate?" get the `returns` intent. A question about why something comes back leads with the hotspots. The answer
  carries the desk without customer references. See [ask](ask.md).
- **Slack**: a request about returns, refunds or exchanges gives the agent the desk in counts and dollars: open returns
  by reason, hotspots, and outcomes. Never a customer, a reference or a contact detail.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `RETURN_RATE_ALERT_PERCENT` | `100` | Percent, 25 to 400, above the store's own return rate at which a SKU with 5 or more sold in 90 days is a hotspot. [Threshold calibration](thresholds.md) suggests it from the store's own pieces |

## Not connected

With no store or point of sale connected, the desk's figures are null with the not-connected wording, never 0 (see
[Not connected, never 0](coverage.md)). With one connected and synced and nothing in it, the desk says it is a real 0:
"Returns desk: 0 returns and 0 units sold in the last 90 days."

## Retention

Everything the desk reads survives raw-data retention. That covers the repair, store credit, reason and identity signals,
and the fields `DURABLE_FIELDS` keeps. A return keeps its sale, its id, the order a refund names, and each line's SKU,
units and refund. A refund keeps the order, sale or customer it was on and its status. A sale keeps its customer,
channel and lines. A product keeps its title, type and variants. A reason is never kept as text. See
[data retention](architecture/data-retention.md).

## Limits

- A return from a sale that names no customer, or whose sale wasn't read, can't be matched to a save. It counts as
  refunded once its window passes, and `missing` says how many there are.
- Platforms that don't say why something came back show "reason not given". Those are Lightspeed, Clover, Wix, Amazon,
  eBay and Etsy as connected today.
- An exchange the platform records as an even swap, with no new order and no refund, isn't a return. The desk doesn't
  see it.
- At most 50,000 events of each kind are read. Past that, `missing` says the oldest figures may be short.

## Code

`packages/core/src/returns.ts` (reason codes), `packages/retail/src/returns-desk.ts` (the desk) and
`packages/server/src/returns-desk.ts` (reading it, and the Slack context). The tests are
`packages/retail/test/returns-desk.test.ts`, `packages/server/test/returns-desk.test.ts` and
`packages/connectors/test/returns-writes.test.ts`.
