# The vendor desk

A jewelry store buys from a handful of vendors: a diamond house, a chain maker, a findings supplier, a memo partner.
Which of them ships on time, fills what was ordered and bills what was agreed decides how much stock is on the floor
for the season and how much margin the store keeps. The vendor desk puts each vendor's record in one place. It shows
the purchase orders still open and which are late, how long each vendor takes, how much of each order came in, whether
the invoices match the order's cost, which invoices are missing a warranty statement, how the vendor's pieces sell and
what the store spends with them. Then it ranks the vendors by reliability, and lists what to do about it.

It is worked out from what the instance already ingests:

- the buying department's purchase orders and receipts (`purchase_order.created`, `purchase_order.received`; see
  [departments](departments/README.md)), posted to `POST /v1/events` or by a system that sends them;
- the books' purchase orders (`accounting.purchase_order_updated`, from [NetSuite](integrations/netsuite.md) or
  [Cin7 Core](integrations/cin7.md));
- supplier invoice and memo lines (`supplier_invoice.line_imported`, from the
  [supplier invoices](integrations/supplier_invoices.md) connector);
- the stock system's receipts (`inventory.received`), to know which vendor supplied a piece;
- the store's sales (`sale.completed`), [product performance](product-performance.md)'s stock on hand, the
  [memo desk](memo-desk.md)'s memo vendors and [open to buy](open-to-buy.md)'s reorders.

No connector asks for a new scope for it. KaratOS **orders nothing, disputes nothing and contacts no vendor**. Every
action is a suggestion for a person to act on, and no write is declared for it. A test checks that the desk's code
sends no request.

## Vendors

A vendor is the name on the order or the invoice: a purchase order's `vendorName`, else its `vendorId`; the supplier an
invoice line names (the supplier invoices connector uses the folder's name). Names are matched by letters and digits
only, lowercased, so "Example Gem House" and `example_gem_house` are one vendor. A purchase order with no vendor at all
isn't counted, and `notes` says how many. Only names are shown, never a vendor's contact details.

## The figures

For each vendor (`vendors[]`):

- **Open orders** (`orders`): the purchase orders not yet received, their value at cost (the order's total), how many
  have no total (`openValueUnknown`, never counted as $0), and how many are **late**. An order is late when today is more
  than `PO_LATE_GRACE_DAYS` days past its due day. The due day is the order's expected date (`expectedBy`, or the books'
  required-by date). Without one it is the order day plus the vendor's median lead time, rounded up, and `dueFrom` says
  `lead_time`. With neither, whether it is late is not known (`lateUnknown`), and `notes` says so.
- **Lead time** (`leadTime`): the median and 90th percentile (nearest rank) of the days from order to receipt, over the
  orders received in the last 365 days. The buying department's orders use open to buy's own measure. A books order
  counts only when it gives its order date.
- **On time** (`onTime`): of the orders received in the last 365 days that had an expected date, the share received by
  that date plus the grace.
- **Fill rate** (`fill`): over the orders received in the last 365 days that give their lines and the receipt's lines,
  units received ÷ units ordered, each line capped at what was ordered. `closedShort` counts the orders received with
  less than ordered, or marked closed short.
- **Invoice accuracy** (`invoices`): each invoice line in the last 365 days with a SKU, a quantity and an amount is
  matched to its purchase order: the one it names (`poId`), else the vendor's latest order for that SKU with a unit
  cost, placed on or before the invoice date. `accuracy` is the share billed at the order's unit cost. An over-billed
  line's money is quantity × (invoiced unit cost − the order's unit cost), in `invoiceChecks[].formula`. A line billed
  under the order's cost isn't over-billed. A line with no order to match is `unmatched`, and a credit line isn't judged.
- **Warranty gaps** (`warrantyGaps`): invoices and memos in the last `WARRANTY_REVIEW_DAYS` days that list a natural
  diamond and carry no System of Warranties statement on any line. This is the same check as the compliance
  department's `compliance.diamond-warranty` rule, not a second one.
- **Sell-through** (`sellThrough.d90`, `sellThrough.d365`): units sold of the pieces the vendor last supplied ÷ (units
  sold + units on hand). A piece's vendor is the latest order, invoice or stock receipt that names it. Units on hand come
  from product performance. When stock on hand isn't read, or the store's sales don't reach back that far, it is not
  known (`null`), never 0. For a memo vendor, `memoSellThrough` gives the memo desk's own memo sell-through.
- **Spend** (`spend.d90`, `spend.d365`): the vendor's invoice lines dated in the window, with credits taken off. For a
  vendor with no invoice line on record, it is the totals of its orders received in the window (`from:
  "purchase_orders"`). For a vendor with neither, it is not known. Each window gives its `formula`.
- **Reliability** (`reliability`): `(0.4 × on time + 0.3 × fill rate + 0.3 × invoice accuracy) ÷ the weights of the
  parts known × 100`, rounded to one decimal. A part that isn't known is left out, and the formula shows the parts used.
  A vendor with none of the three isn't ranked. `ranking` lists the ranked vendors, highest score first, then the
  shorter median lead time.

`totals` adds these up over all vendors: vendors, open orders and their value, late orders and their value, over-billed
lines and money, warranty gaps and the spend over 365 days of the vendors whose spend is known (null when none is).

## Actions

Each action (`actions[]`) has an `id` (stable while its record stands), its `kind`, the named `rule`, the `vendor`, its
`evidence`, its value and `formula`, and a `nextStep`:

| Kind | Rule | When | Value |
| --- | --- | --- | --- |
| `chase` | `vendor.chase_late_po` | An open order is late, past its due day and the grace | The order at cost |
| `dispute` | `vendor.dispute_overbilled` | An invoice line is billed above its purchase order's unit cost | The money over-billed |
| `reorder` | `vendor.reorder_from_best` | Open to buy says to reorder pieces of a category inside this month's budget, and two or more ranked vendors have supplied that category | Open to buy's reorder at cost; placed with the most reliable of them |
| `warranty` | `vendor.ask_warranty_statement` | An invoice or memo with a natural diamond has no warranty statement | None (it is compliance, not money) |

## The report

`GET /v1/vendors` needs the instance API key. The support key gets 403, because the desk is worked out from the store's
own buying. No key gets 401, and any other method gets 405. An instance with no vendor desk answers 503.

The response is `{ "vendors": { ... }, "coverage"? }` with `status` (`ok`; `partial` when a read reached its cap;
`no_data` when no purchase order or supplier line has come in), `settings`, `totals`, `vendors`, `ranking`,
`openOrders` (most days late first, each with its due day, `dueFrom`, `daysLate`, `late`, value and formula),
`invoiceChecks`, `warrantyGaps`, `actions`, `known` (which inputs were read), `citation`, `missing`, `notes`, `text` and
`generatedAt`.

## Where else it shows

- **The daily brief** gets a **Vendors** section (`brief.vendors`) when an order is late, a line is over-billed or a
  statement is missing. It gives the counts and dollars and the top chases, disputes and statements to ask for. See the
  [daily brief](daily-brief.md).
- **The money list** gets a `vendor_action` source: the 10 most valuable late orders to chase and the 10 largest
  over-billed lines to dispute. Reorders and warranty statements aren't listed there: a reorder is open to buy's, and a
  statement isn't money. See the [money list](money-list.md).
- **Money list results** credit a chase when the order is received, and a dispute when the vendor sends a credit line
  for the piece. See [money list results](money-list-results.md).
- **`POST /v1/ask`**: "which purchase orders are late?", "which vendor is most reliable?", "what's our lead time from
  our suppliers?" and "which vendors over-billed us?" get the `vendors` intent. A question that names memo stays with the
  memo desk, open to buy with open to buy, and one about supplier invoices or warranties stays where it went. See
  [ask](ask.md).
- **Slack**: a request about vendors, suppliers or purchase orders gives the agent the desk's text.
- **[Report readiness](report-readiness.md)** has a `vendor_desk` check.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `PO_LATE_GRACE_DAYS` | `3` | Days, 0 to 30, past its due day before an open purchase order counts as late, and that a received order may run and still be on time. [Threshold calibration](thresholds.md) suggests it one day under the 10th percentile of how late the store's late orders came in |
| `WARRANTY_REVIEW_DAYS` | `90` | The compliance check's own window, read as it is |

An out-of-range value stops the instance at start and names the setting.

## Not connected

With nothing that reads purchase orders or supplier invoices connected (Cin7 Core, NetSuite or supplier invoices), the
desk's figures are null with the not-connected wording, never 0 (see [Not connected, never 0](coverage.md)). With one
connected and synced and nothing in it, the desk says it is a real 0: "Vendor desk: 0 purchase orders and 0 supplier
invoice lines have come in, so there is no vendor to judge yet."

## Retention

Everything the desk reads survives raw-data retention through `DURABLE_FIELDS`:

- a purchase order keeps its id, vendor, expected date, total and lines (SKU, quantity, unit cost and category);
- a receipt keeps its order, whether it closed short and its lines (SKU and quantity);
- a books purchase order keeps its id, status, dates, total and vendor;
- a supplier line keeps its id, supplier, document, date, SKU, quantity, amount, order, diamond and warranty statement.

None of this is personal. See [data retention](architecture/data-retention.md).

## Limits

- Supplier invoice files don't carry a purchase order number, so a line is matched to the vendor's latest order for
  the SKU unless the line gives `poId`. An order with no lines can't be matched, and its invoice lines are `unmatched`.
- The books' purchase orders give no lines, so fill rate and invoice accuracy come from the buying department's orders
  only. A books order counts as received the first time its status reads received, closed or billed.
- A books order's vendor is its vendor reference (`netsuite:vendor:…`, `cin7:supplier:…`), not the vendor's name, so the
  same vendor in the books and on invoices shows twice.
- At most 50,000 events of each kind are read over two years. Past that, `status` is `partial`.

## Code

`packages/retail/src/vendor-desk.ts` (the desk), `packages/server/src/vendor-desk.ts` (reading it, and the Slack
context). The tests are `packages/retail/test/vendor-desk.test.ts` (with the hand-worked fixture in
`vendor-desk-fixture.ts`) and `packages/server/test/vendor-desk.test.ts`.
