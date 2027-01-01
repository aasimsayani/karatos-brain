# Memo desk

Memo (consignment) stock is a vendor's until the store buys it: it sits in the case, costs the store nothing until it sells, and goes back by its due-back day. Used well, memo lets a store carry more than it could buy, buy the pieces that sell and return the rest on time. The memo desk lists what is on memo and, for each piece, whether to **buy it**, **ask to extend it** or **send it back before it is due**, with a named rule, its evidence and what it is worth.

**KaratOS buys, returns and sends nothing.** The desk is a read: no connector is asked for anything new and none asks for a write scope. No memo return or conversion write action is declared on any connector; were one ever attempted, the [write gate](architecture/write-back.md) turns it down. It is worked out from what the instance already ingests.

## What it reads

- **Memo stock**: `inventory.received` with `onMemo: true`, and its optional `memoVendor` (the vendor's name, a business), `memoDate` (the day it came in on memo, when it isn't the day received) and `memoDueAt` (the day or time it is due back). Memo lines (`memo.received`: `memoId`, `vendorId`, `sku`, `costCents`, `dueBack`) and their settlements (`memo.settled`: `returned` or `purchased`). Returns to vendors (`inventory.adjusted` with `reason: returned_to_vendor`).
- **Sales** (`sale.completed`) over two years: a piece sold while on memo is the vendor's to invoice; the rest is owned stock's.
- **Interest**: [product performance](product-performance.md)'s views over its 56 days (Google Analytics), bookings over 400 days that name the piece (`appointment.booked` with `skus`, or the SKU in its title), and quotes that name it (`custom_quote.sent` with `skus`, or the SKU in its description).
- **Pace**: product performance's units over the last 28 days for the piece and its category; without product performance, the store's own sales.
- **Budget**: [open to buy](open-to-buy.md)'s room for each category this month. The desk reads open to buy's output and draws on it; it doesn't work any of it out again.

A piece leaves memo when its memo is settled, when it is received again as the store's own (`inventory.received` without `onMemo`: bought), when it is sent back, or when its last unit on memo sells. A piece sent back is neither on memo nor the store's stock, whatever an older count said.

### Sending memo in

No vendor API KaratOS connects to documents memo fields, so the desk doesn't read memo from any vendor's API (see [the runbook note](#vendor-documentation) below). Memo comes in two ways:

- **A point-of-sale or inventory export** ([inventory_pos](integrations/inventory_pos.md), and SFTP exports that use it): the item export's `On Memo` column, with the vendor in `Vendor`, and the optional `Memo Date` and `Memo Due` (also `Due Back` or `Return By`) columns. Memo days are read as written, the profile's day order, and kept as the day. A due-back day that can't be read is dead-lettered with the row.
- **`POST /v1/events`**: an `inventory.received` event with `onMemo: true` and the optional `memoVendor`, `memoDate` (YYYY-MM-DD) and `memoDueAt` (YYYY-MM-DD or an ISO 8601 time with its offset); or `memo.received` and `memo.settled` events. A piece received on memo again after it went back starts a new stint.

## The desk

`GET /v1/memo` needs the instance API key. The support key gets 403, before anything is read; no key gets 401; any other method gets 405. An instance without it answers 503.

The response is `{ "memo": { ... }, "coverage": { ... } }`:

- **`pieces`**: each piece on memo, the soonest due first: its `sku`, `title`, `category`, `vendor`, `memoId`, `units` on memo, `unitCostCents`, **`costCents`** (its value at cost: units × unit cost; null when the cost isn't known), `priceCents`, `memoDate`, **`daysOnMemo`**, **`dueDay`**, `dueFrom` and `dueLabel`, `daysLeft` (negative once overdue) and `state` (`overdue`, `due_soon` within 14 days, or `open`).
- **The due-back day** is the system's own where it gives one (`memoDueAt`, or the memo line's `dueBack`; `dueFrom: "system"`). Otherwise it is the memo date + **`MEMO_TERM_DAYS`** (60 unless set, 7 to 365), `dueFrom: "term"`, labelled "(estimated: memo date + 60 days)".
- **`overdue`** and **`dueSoon`**: the pieces past their due-back day, and those due within 14 days (today included).
- **`vendors`**: by vendor, its pieces, units, value at cost, overdue and due soon, and its memo sell-through.
- **`sellThrough`**: memo sell-through (units sold on memo over those and the units on memo now) over 90 and 365 days, against owned stock's (owned units sold over those and owned on hand), and by category. A window the sales history doesn't reach is null, never 0.
- **`left`**: pieces that left memo in the last 90 days: sold, bought or returned.
- **`value`**, **`openToBuy`**, **`known`**, `totals`, `citation`, `missing`, `notes` and `text`.

## Buy, extend or send back

Each piece gets one decision, its rule's name and the evidence behind it:

| Decision | Rule | When |
| --- | --- | --- |
| Buy | `memo.buy_sells_well` | It sold while on memo, or in the last 28 days; or its category sold 3 or more units in the last 28 days with a 90-day sell-through of 50% or more (memo's or owned stock's). |
| Ask to extend | `memo.extend_interest` | It hasn't sold, but it has product views, a booking naming it or a quote naming it since it came in. |
| Send back before it is due | `memo.return_no_interest` | No views, sales, bookings or quotes since it came in. |

Interest that isn't read is never taken as none: without Google Analytics a piece's views are null, and without a booking system or quotes those are null too, each said in `missing` and in the evidence ("views aren't read").

### Value

- **Margin gained**, for a piece to buy: units × (price − memo cost), with the [price check](price-check.md)'s margin, (price − cost) ÷ price, shown: `1 × ($2,500.00 − $1,000.00) = $1,500.00, a 60% margin`.
- **Cash avoided**, for a piece to send back: units × memo cost, the cash a return on time doesn't spend: `1 × $400.00 at cost = $400.00`.
- **Open to buy**: conversions draw on their category's room this month, the most valuable first. Each has its `budget` (`month`, `roomCents`, `drawCents`, `leftCents`) and `withinBudget`. One past the room says so in its next step ("only if the ring budget allows … otherwise ask to extend it") and isn't counted in the margin gained. A category with no plan this month reads no budget (`budget: null`).

`value.marginGainedCents` and `value.cashAvoidedCents` add them up, with the formula in words.

## Not connected

The desk reads the `memo` [coverage](coverage.md) feed (inventory_pos, sftp_exports and supplier_invoices, or memo events sent in): with none connected, every figure is null with the not-connected line, never 0. With one connected and synced and nothing on memo, it is a real 0, said as "Memo desk: 0 pieces have come in on memo, so there is nothing to buy or send back." With Google Analytics not connected, `viewsCoverage` says "Product views: not connected: Google Analytics. A memo piece's views are not known, not 0."

## Where it shows up

- **The [daily brief](daily-brief.md)** has a "Memo due back" section when a piece is overdue or due back within 7 days, each with what to do. No section otherwise.
- **[Ask](ask.md)**: "What memo is due back?" and "Which memo pieces should we buy?" (also "consignment") answer from the desk, with its figures cited.
- **The [money list](money-list.md)** has `memo_action`: each overdue return (up to 10) at its memo cost (`memoReturn`, 100%), and the 5 conversions worth the most inside open to buy's room at half their margin (`memoConvert`, 50%). Each is keyed by its piece's memo stint, so one marked done stays done while the piece is on memo. [Money list results](money-list-results.md) follow them by the piece leaving memo, by its SKU or its memo number: bought or sent back.
- **Slack agents** get the desk's text as context when a request asks about memo or consignment, or the not-connected line. SKUs, vendors, days and dollars only, never a customer.
- **[Report readiness](report-readiness.md)** checks the memo feed, the share of pieces with their own due-back day, the share with a known cost, whether views are read, and whether open to buy is.
- **[Threshold calibration](thresholds.md)** suggests `MEMO_TERM_DAYS` from the memos whose system gives its own due-back day: the 10th percentile of their terms, rounded down, so an estimate is due no later than nine in ten of the store's vendors ask.

Everything the desk reads survives [retention](architecture/data-retention.md): a receipt's memo flag, vendor and memo days, memo lines and settlements, returns to vendors and the SKUs a booking names are kept in `DURABLE_FIELDS`, and never a person.

## Vendor documentation

No memo field is read from a vendor API, and none is cited. For the runbook: the inventory systems KaratOS connects to don't document memo in the APIs it uses (Acumatica JewelShop's memo screens aren't on the Default endpoint; Gem Logic's product resource has no memo field; e-Jewelry and The Edge have no public API), and Stuller's API documentation couldn't be reached from the build environment, so nothing is assumed of it. Stores send memo through their own exports or `POST /v1/events`.
