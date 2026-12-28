# Pairings

Jewelry sells in sets. A pendant goes home with matching earrings. A bride comes back for a wedding band a few weeks after the engagement ring. A bracelet buyer comes back for a second stacking bracelet. Pairings find those patterns in the store's own sales and turn them into three kinds of action, each with what it is worth:

- **Basket pairs**: the pieces and categories bought together in one visit, with support, confidence and lift. Minimum counts keep coincidences out.
- **Follow-on pairs**: what the same customer buys next, and how many days later.
- **Actions**: a cross-sell to show on a piece's page, the customers ready for the next piece (an [audiences](audiences.md) segment), and a flag when a top pair's partner is out of stock.

**KaratOS lists, links and sends nothing.** Pairings are a read. No connector is asked for anything new, and no connector asks for a write scope. Showing a piece on another's page is a step for a person to take in the website's own admin. No connector declares a listing write. If one ever did, it would sit behind the [write gate](architecture/write-back.md), turned off, like every other write.

## What is read

- **Completed sales** (`sale.completed`) over the last `PAIRING_WINDOW_DAYS` (365 by default), from every sales system: the point of sale and the website. Each sale's lines (SKU, quantity, unit price), its customer and its channel. The same sale sent twice (by source and sale id) is counted once.
- **The catalog and stock** that [catalog gaps](catalog-gaps.md) reads: each piece's category (the POS's category for a piece received, else its listing's words), its title, what is on hand and whether it is live on the website.
- **Identity links**, the ones that match a customer across systems, so one customer known by two systems is one customer.

### Visits

Pairs are counted by **visit**, not by order. A known customer's orders on one local day (in `STORE_TIME_ZONE`) are one visit: a pendant rung up in store and earrings ordered online that evening were bought together. An order with no customer is its own visit. A visit counts at most 25 different pieces (`PAIRING_VISIT_ITEMS_MAX`, the first 25 by SKU), so a wholesale or estate order doesn't flood the counts. A gift card sold (a line the system marks as one, see the [gift card desk](gift-cards.md)) isn't a piece: it pairs with nothing, and an order of only gift cards isn't a visit.

## Basket pairs

For every two pieces (by SKU) and every two categories bought in one visit:

| Figure | Formula |
| --- | --- |
| Support | visits with both ÷ all visits in the window |
| Confidence X → Y | visits with both ÷ visits with X |
| Lift | confidence X → Y ÷ (visits with Y ÷ all visits) = visits with both × all visits ÷ (visits with X × visits with Y) |

A lift of 1 means the two are bought together no more often than chance would give. A pair is shown only when:

- it was bought together in at least `PAIRING_MIN_ORDERS` visits (5 by default), and
- its lift is at least 1.5 (`PAIRING_MIN_LIFT`).

Pairs that miss either rule are counted under `basket.hidden` (`belowMinimum` and `belowLift`) and not shown. Each shown pair has a stable `id` (`pp_…`), its counts, `support`, `confidence` both ways, `lift`, its `formula` in words and a citation of the sales it counted. For example:

> support 6 visits with both / 44 visits = 13.6%; confidence EAR-1 → PEND-1 6 / 8 = 75%, PEND-1 → EAR-1 6 / 10 = 60%; lift 6 × 44 / (8 × 10) = 3.3

The top 20 of each level (`PAIRING_SHOWN`) are shown, the most visits together first, then the highest lift.

## Follow-on pairs

By category, for known customers only. For each customer, the first visit in the window with a piece of category X, then the first later day with each category Y. X and Y may be the same: a second ring. A same-day purchase is a basket, not a follow-on.

- **Days later**: the median, and the middle half (the 25th to 75th percentile, nearest rank) of the days from X to Y.
- **Rate**: of the X buyers whose X is at least the 75th percentile's days old (old enough to have come back), the share who bought Y within that many days.
- **Base rate**: the same share among every customer whose first visit is that old. **Lift** is rate ÷ base rate.

A follow-on pair is shown when at least `PAIRING_MIN_ORDERS` customers made it and its lift is at least 1.5. Each has a stable `id` (`pf_…`), the counts, the timing, the rate, base rate and lift, Y's average price, the formula in words and a citation. For example:

> 5 of the 7 engagement ring buyers whose first engagement ring was 70 or more days ago bought wedding band within 70 days = 71.4%; a median 50 days later (middle half 40 to 70); 2.71× the 26.3% of all customers who did

## Actions

### Cross-sells: show Y on X's page

For both directions of every shown basket pair, product and category:

- **Value** = X's online orders in the window × the attach rate (confidence X → Y) × Y's average price.
- **`pageShowsPartner`** and **`listing`** say whether X's page already shows Y, from Shopify's standard complementary and related products metafields, which the Shopify sync reads with its [product details](integrations/shopify.md#product-details). Where X is a Shopify piece read with them and they don't name Y, `pageShowsPartner` is `false`, `listing` is `"not_shown"` and the text says "Its page doesn't show it yet." Where they weren't read (a category, a piece on another website or not on Shopify, or a product not synced since the connector began reading them), both are `"not_read"`, with the reason in `listingWhy`, and it is never presented as "not linked". Another website's cross-sells aren't read.
- A cross-sell whose page already shows its partner is left out, and `crossSellsAlreadyShown` counts them; the text says how many.
- A product-level cross-sell is skipped when the website catalog is known and X isn't live on it.

The top 10 (`PAIRING_CROSS_SELLS_SHOWN`) are shown, worth the most first. Each has a stable `id` (`pc_…`), the next step ("Show EAR-1 on PEND-1's page") and the formula.

### Ready for the next piece

A new [audiences](audiences.md) segment, `ready_for_next_piece`. Its members are customers whose latest X is inside a shown follow-on pair's middle half (the 25th to 75th percentile of days) and who haven't bought Y since. It follows every audiences rule: marketing consent, the send cooldown, the CSV export with only the contact fields as stored, and the export log. A customer who declined marketing is counted under `excluded.no_consent` and never exported.

- **Value** = for each member, their pair's follow-on rate × Y's average price, summed: members × rate × price. The segment's formula shows it: `1 × 71.4% × $1,500.00 (engagement ring → wedding band) = $1,071.00`. Its `rate` comes from the store, not the default `nextPiece` rate.
- The pairings report carries the segment's size, value, formula and export path (`/v1/audiences/ready_for_next_piece/export.csv`). It never lists the members. Those are in `GET /v1/audiences`, behind its rules.

### A partner out of stock

When a top pair's partner (Y) has 0 on hand, and the stock system has sent counts, the report flags it under `stock`. A category's on hand is the sum over its pieces. **Value** = visits with X in the window × the attach rate × Y's average price: the attach sales a restock would make possible. Each has a stable `id` (`po_…`).

## The report

`GET /v1/pairings` needs the instance API key. The support key gets 403, before anything is read. No key gets 401, and any other method gets 405. An instance without pairings answers 503.

The response is `{ "pairings": { ... }, "coverage": { ... } }` with:

- `status`: `ok`, `partial` (a read reached its cap of 50,000 events) or `no_data` (no sale has synced).
- `settings` (`minOrders`, `windowDays`, `minLift`, `fromDay`, `toDay`), `orders`, `visits` and `formula` (every formula above, in one sentence).
- `basket` (`products`, `categories`, `hidden`), `followOn` (`pairs`, `customers`, `hidden`), `crossSells`, `stock` and `segment`.
- `crossSellsAlreadyShown`, `stockKnown`, `listingKnown`, `focus` (below), `missing`, `notes` and `text`.

### No data, not connected

- With no sale, the status is `no_data` and the text says so plainly: "Pairings: no sales have synced, so nothing is known to sell together yet."
- With sales but no pair over the minimum, the text says that no pair has `PAIRING_MIN_ORDERS` or more of the visits with a lift of 1.5 or more.
- Pairings read the `sales` [coverage](coverage.md) feed. When no sales system is connected, every figure is null and the text is the not-connected line, never 0. When sales are connected and synced but none came in, the text says so as a real 0.
- Pairings also read the `product_details` feed (Shopify). When it isn't connected, `crossSellsAlreadyShown` is null, never 0, and `pagesCoverage` says "Pages that already show a partner: not connected: …".
- When no point of sale or inventory system is connected, `stock` is null and `stockCoverage` says "Partner stock: not connected: …. No stock flag is shown, not "none out"." When stock counts or the website catalog haven't synced, or audiences aren't set up, `missing` says which.

## Where it shows up

- **The [daily brief](daily-brief.md)** has a "Pairings this week" section on Mondays. It names the top pair, the top cross-sell with its value, the top follow-on and the segment's size and value, with its export path.
- **[Ask](ask.md)**: "What sells with this pendant?", "What should we cross-sell?", "What goes with PEND-1?", "Which pieces are bought together?" and "What do engagement ring buyers buy next?" answer from the report. A question that names a SKU or a category is narrowed to it (`focus`). "What sold yesterday?" stays with sales, "Who should we email?" with audiences and a question about syncing or leads with those.
- **The [money list](money-list.md)** has a `pairing` source. It lists the top 5 cross-sells, valued at their own attach rate, and up to 10 customers ready for the next piece, each valued at their pair's follow-on rate and due by the end of their window. Ids are stable. [Money list results](money-list-results.md) count an order with both pieces (crediting the partner's line) as a cross-sell's outcome. For a follow-on, the customer's own purchase of the next piece (crediting that piece's line) is the outcome.
- **Slack agents** get the report's text as context when a request asks what sells together or what to cross-sell. Pieces and categories only, never a customer. When sales aren't connected, they get the not-connected line instead.
- **[Threshold calibration](thresholds.md)** suggests `PAIRING_MIN_ORDERS` and `PAIRING_WINDOW_DAYS` from the store's own sales (below).

## Settings

| Setting | Default | |
| --- | --- | --- |
| `PAIRING_MIN_ORDERS` | `5` | Visits, 2 to 100: the fewest visits together (or customers, for a follow-on) a pair needs to be shown |
| `PAIRING_WINDOW_DAYS` | `365` | Days, 30 to 1096, of sales the pairs are worked out over |

Audiences use the same two settings for `ready_for_next_piece`. `GET /v1/support/status` lists both under `limits`.

### Calibration

- **`PAIRING_MIN_ORDERS`**: the period is split in two halves. A pair over the lift in the first half that doesn't hold in the second was a coincidence. The suggestion is one more than the 90th percentile of the coincidences' counts, once there are 20 coincidences to go on.
- **`PAIRING_WINDOW_DAYS`**: the days from each known customer's first purchase to their next. The suggestion is twice the 90th percentile, rounded up to 30 days, within the range, once 20 customers have come back.

## History

Everything pairings read lasts through [raw data retention](architecture/data-retention.md). A completed sale's sale id, customer, channel, total and lines, and the catalog and stock readings, are kept in `DURABLE_FIELDS` (non-personal fields only). A test works the report, the brief, the money list entries and the ask answer out before and after retention clears payloads, and checks they are the same.
