# The money list

The money list is one ranked list of the specific things to do today that are most likely to bring in revenue: reply to the custom design inquiry that is past due, call the customer whose ring has been ready for a month, follow up on the checkout someone left, chase the invoice that is past due. It is built from everything the instance already connects, and every entry says who it is about, why it is there, what it is probably worth and how that figure was worked out, how urgent it is, what to do next, and the events it rests on.

It is worked out from what the instance already ingests. There is **no new vendor scope and no new connector permission**. KaratOS **drafts nothing and sends nothing** from the list: every next step is a suggestion for a person to act on. Anything KaratOS could ever do for the store on its own stays behind the [write gate](architecture/write-back.md) and a named person's approval, as every outbound action does. The only thing a person can change is the instance's own record, by marking an entry done or snoozing it.

## Where opportunities come from

Only sources backed by data the instance already reads are listed. A source with nothing synced for it says `available: false`, so it isn't mistaken for zero.

| Source | What it is | Read from | Connectors that send it today |
| --- | --- | --- | --- |
| `lead_reply` | A new inquiry waiting on a first reply, or a customer who wrote again after the store's answer | The [lead desk](lead-desk.md): leads `waiting`, and `replied` ones with `awaitingAnswerSince` | Forms, Meta, Gmail, IMAP, Outlook, Quo, RingCentral, Twilio, Gorgias, Attentive, Acuity, Calendly (see the lead desk) |
| `lead_follow_up` | An inquiry that went quiet after the store answered | The lead desk: leads `gone_quiet`, with their suggested follow-up | The same |
| `abandoned_checkout` | A checkout left in the last 7 days by a customer the store has a record of, who hasn't bought since | [Sales pace](sales-pace.md): `checkout.abandoned` | Shopify, Wix |
| `unpaid_order` | An order placed in the last 14 days still waiting on payment. Marketplace orders are left out: the marketplace collects the payment, so there is no one to chase | Sales pace: `order.updated`, read in each system's own payment words | Shopify, Wix, WooCommerce, BigCommerce, Square, Clover, Squarespace |
| `lapsed_customer` | A best customer (clienteling's `VIP_LIFETIME_CENTS`, $5,000 or more spent in the sales read) who hasn't bought in `VIP_LAPSED_DAYS` | The sale signals of `sale.completed` (each sale's total and lines), linked across systems | Every storefront and point of sale |
| `repair_ready` | A repair ready and not yet picked up | `repair.received` and `repair.status_changed` | Point-of-sale exports (`inventory_pos`) |
| `custom_order_ready` | A custom or special order ready, with a balance still to pay (a deposit taken, the rest due at pickup) | `custom_order.created`, `custom_order.stage_changed`, `custom_order.payment_received` | None yet: posted to `/v1/events` by the store's own tools |
| `invoice_due` | An invoice in the books with a balance, past due or due within 7 days (30 days after it was issued when it names no due date), in US dollars | `accounting.invoice_updated` (and `accounting.record_deleted` to drop one) | QuickBooks, Xero, and the books that write the same shape |
| `occasion` | A birthday, anniversary or other occasion within `OCCASION_LEAD_DAYS`, for a customer whose profile says they agreed to hear from the store | `customer.occasion_recorded`, with `customer.profile_updated` for consent | None yet: posted to `/v1/events`. Connectors deliberately don't keep birthdays |
| `purchase_anniversary` | One year or more since a customer bought a bridal piece: a piece whose title, product type or tags say engagement, bridal, wedding or solitaire, within `OCCASION_LEAD_DAYS` of the day | `sale.completed` and `product.updated` | Shopify and the storefronts that send products |
| `back_in_stock` | A piece on a customer's wish list that came back in stock (on hand went from none to some) in the last 14 days, still in stock, with a price | `wishlist.item_added`, and stock from `product.updated` and `inventory.counted` | Wish lists: none yet, posted to `/v1/events`. Stock: Shopify, Square, Lightspeed and the others that send products |
| `appraisal_update` | An insurance appraisal `APPRAISAL_UPDATE_YEARS` or more old | `appraisal.completed` | None yet: posted to `/v1/events` |
| `deal_closing` | An open CRM deal with an amount, closing within 14 days or up to 30 days past its close date. A stage that names won, lost or closed is left out | `crm.deal_updated` | HubSpot |
| `quote_follow_up` | A custom quote with no answer `CUSTOM_QUOTE_FOLLOWUP_DAYS` (3) or more days after it was last sent | The [custom deal funnel](custom-funnel.md#follow-ups): `custom_quote.sent` and `custom_quote.status_changed` | None yet: posted to `/v1/events` by the store's own tools |
| `quote_expiring` | A custom quote with no answer that runs out within 7 days | The same | The same |
| `deposit_due` | A custom quote accepted, or a custom order taken, with no deposit yet | The funnel: quotes, `custom_order.created` and `custom_order.payment_received` | The same |
| `custom_lead_no_quote` | A custom design inquiry the store answered 3 to 60 days ago that has had no quote | The funnel, from the lead desk's custom design leads and the quotes | Forms, Meta and the lead desk's other sources, with quotes posted to `/v1/events` |
| `review_ask` | A happy customer to ask for a review: an online order delivered, a custom order picked up or a repair collected in the last `REVIEW_ASK_DAYS` (7), with no complaint, return, refund or low review, not asked or reviewed in the last year, and not opted out | The [review desk](review-desk.md#ask-for-a-review): `order.updated`, the custom order and repair signals, `review.updated`, `communication.ticket_updated`, `sale.returned` and `payment.refund_updated` | Shopify and the storefronts that say an order shipped or was delivered; Gorgias and Zendesk for complaints; Judge.me and Yotpo for reviews tied to a customer |
| `review_reply` | A 1 or 2 star review from the last 90 days with no reply (or none its platform reports) | The [review desk](review-desk.md#reply-needed): `review.updated` | Google Business Profile, Trustpilot, Birdeye, Yext, Judge.me, Yotpo |
| `consult_rebook` | A consult that was a no-show or cancelled (not rescheduled) 3 to 30 days ago, whose customer has booked nothing later and bought or been quoted nothing since | The [appointment desk](appointment-desk.md#rebook-follow-up-prepare): `appointment.booked`, `appointment.canceled` and `appointment.no_show`, with the sales and quote signals | Acuity Scheduling, Calendly |
| `consult_follow_up` | A kept consult 2 to 30 days ago (not a repair drop-off or a pickup) with no sale, quote, answer from the store or later booking since. One whose customer the custom deal funnel already follows up is left to the funnel, so it isn't listed twice | The same, with the store's answers identity matching keeps | The same |
| `audience_campaign` | The biggest [audience](audiences.md) by value this week, one entry: "Send the X campaign", with its theme, send window and export link. Keyed by the segment and the week, so its id is stable all week and marking it done hides it until the next | [Audiences](audiences.md): the sales, catalog, checkout, wish list, occasion, repair, consent and campaign send records | Shopify or another storefront, point of sale, repair tickets; Mailchimp or Attentive for the cooldown |
| `season_prep` | While the next peak is inside its `SEASON_LEAD_DAYS` lead window, the [season plan](season-plan.md)'s top 10 gaps: a top mover from last season out of stock or short of what the season needs (due by the reorder date), or in stock but not live on the website (due by the listing date). Keyed by the peak, the piece and the kind of gap, so its id is stable until the peak | [Season plan](season-plan.md): last year's sales around the peak, the stock and listings now | Shopify or another storefront, point of sale |
| `pairing` | From [pairings](pairings.md): the top 5 cross-sells (show Y on X's page, a product or a category), keyed by the pair, and up to 10 customers ready for the next piece (from the `ready_for_next_piece` audience, after its consent and cooldown rules), keyed by the pair, the customer and the day of their last X, due by the end of their window | [Pairings](pairings.md): a year of completed sales, the catalog and stock | Shopify or another storefront, point of sale |
| `funnel_fix` | From the [website funnel](website-funnel.md): each fix with a dollar value (the biggest drop, a step below the planning benchmark, a piece with many views and few carts, mobile behind desktop at checkout, a channel with sessions and no carts, a landing page with a high exit rate), keyed by its rule, its segment and the month | [The website funnel](website-funnel.md): half a year of GA4 funnel and item rows, the website store's abandoned checkouts and online orders, and the catalog's listing flags | Google Analytics, Shopify or another storefront |
| `price_fix` | From [the price check](price-check.md): the 10 flagged pieces worth the most (priced under their metal value × 1.25, under `PRICE_TARGET_MARGIN_PERCENT`, or with their metal up 5% or more since their price last changed), keyed by the SKU and the price it is at, so one marked done stays done until the price changes. The next step: raise the price on the system it was read from to at least the corrected price. KaratOS changes no price | [The price check](price-check.md) |
| `otb_reorder` | From [open to buy](open-to-buy.md#suggestions): the top 10 reorders that fit this month's open to buy (top movers with low cover, the season plan's gaps, and a top pair's partner out of stock), cheapest to the budget first. Keyed by the piece and the month, so one marked done stays done that month. A piece `product_restock` or `season_prep` already lists is left to theirs | [Open to buy](open-to-buy.md): a year and more of completed sales, the catalog and stock, supplier invoice lines and purchase orders | Shopify or another storefront, point of sale; Cin7 Core or NetSuite for on order |
| `aged_stock` | From [open to buy](open-to-buy.md#per-category): the category with the most cash tied up in pieces with no sale in 180 days, at cost, naming up to 10 of its pieces with a markdown price never below cost, or a move. One entry, keyed by the category and the month. KaratOS changes no price | The same | The same |
| `memo_action` | From [the memo desk](memo-desk.md#where-it-shows-up): each memo piece overdue to go back with no views, sales, appointments or quotes (up to 10), at its memo cost, the cash not spent | `memoReturn`, 100% |
| `memo_action` | From the memo desk: the 5 memo pieces that sell worth the most to buy inside their category's open to buy this month, at units × (price − memo cost) | `memoConvert`, 50% |
| `channel_value` | From [customer value](customer-value.md#the-money-list): one entry when a paid channel's customers bring in 1.25 × or more of the next best channel's 365-day value-to-cost while it had no more than 25% of the paid spend over the last 90 days, suggesting 10% of the other paid channels' last 90 days' spend be moved to it. Keyed by the channel and the month (`channel_value:<channel>:<YYYY-MM>`), so one marked done stays done that month. KaratOS changes no budget | Completed sales (each customer's first order and the visit marketing return credits it to) and ad spend (`ads.campaign_reported`) | Google Ads, Meta Ads, TikTok Ads, Pinterest Ads and Microsoft Advertising for spend, with any storefront |
| `return_save` | A return from the last 30 days nothing has saved yet: a call to offer a free resize, an exchange, store credit or a repair in place of the refund, by its reason. Keyed by the return, so its id is stable and marking it done hides it. Due when its 30-day save window closes | The [returns desk](returns-desk.md): `sale.returned`, `payment.refund_updated`, `sale.completed`, repair tickets and store credit spent | Shopify or another storefront, point of sale |
| `return_hotspot` | The piece most refunded among those coming back `RETURN_RATE_ALERT_PERCENT` (100%) or more above the store's own return rate, with 5 or more sold in 90 days: fix its listing for its likely cause (a ring sizer or size guide for size returns, better photos for "didn't like"). One entry, keyed by the SKU and the week | The same, with the catalog | The same |
| `repair_pickup` | From the [repair desk](repair-desk.md#the-report): the 5 largest balances on finished repairs waiting to be picked up that the follow-up rule (`repairs.follow-up`) hasn't already raised a reminder or final notice for, and that `repair_ready` doesn't already list (so, today, RepairShopr's). Keyed by the ticket, so its id is stable and marking it done hides it. Due when the follow-up rule's reminder would be, `REPAIR_PICKUP_REMINDER_DAYS` after it was finished | The repair desk: `repair.ticket_updated` and `repair.invoice_updated` (and the POS's tickets), with the follow-up rule's recent recommendations | RepairShopr, or the point of sale |
| `repair_late` | The 10 most valuable repair jobs still open more than `REPAIR_LATE_GRACE_DAYS` (0) after their promised day: call the customer with a new date before they ask, then get it finished. Keyed by the ticket and its promised day, so a new promised date is a new entry. Due the day after the promise and the grace | The same | The same |
| `gold_send` | From the [gold buying desk](gold-buying-desk.md#the-rules): metal bought from the public `GOLD_HOLD_DAYS` (10) or more ago that no refiner settlement has, when its spot is up 5% or more between its two latest readings: check the state's hold period has passed and send it to the refiner while spot is up. One entry a metal, keyed by the metal and the latest reading's day, so one marked done stays done until the next reading. No due date. Names no seller | `gold_purchase.completed`, `refining.settlement_line_imported` and `metal.price_updated` | Purchases sent to `POST /v1/events`, refiner statements, a metal price feed |

| `vendor_action` | From the [vendor desk](vendor-desk.md#actions): the 10 most valuable late purchase orders to chase (`vendor.chase_late_po`), keyed by the vendor and the order, due on the order's due day; and the 10 largest invoice lines billed above their order's cost to dispute (`vendor.dispute_overbilled`), keyed by the vendor, the SKU and the line. Reorders and warranty statements aren't listed | Purchase orders (`purchase_order.created`, `accounting.purchase_order_updated`) and supplier invoice lines (`supplier_invoice.line_imported`) | The same |

| `gift_card_nudge` | A gift card never redeemed and `GIFT_CARD_NUDGE_DAYS` (30) or more old: remind its holder (the recipient, else the buyer) of the balance, or put a reminder at the counter when the sale names no one. The 10 biggest balances, each keyed by the card, so its id is stable and marking it done hides it. No due date | The [gift card desk](gift-cards.md): gift card lines of `sale.completed` and Squarespace's `GIFT_CARD` order lines, never redeemed by a `sale.credit_redeemed` | A store or point of sale that reports gift cards |
| `product_push` | A piece that converts well online but few shoppers see: a purchase rate 1.5 times the store's or more, on enough views and purchases to judge, with fewer views than the median piece. Keyed by the piece and the month, so marking it done hides it for that month | [Product performance](product-performance.md#callouts): `analytics.product_views_reported`, `sale.completed` and the catalog | Google Analytics, with Shopify or another storefront |
| `product_restock` | A strong seller (5 or more sold in 28 days) with under `PRODUCT_COVER_DAYS` (14) days of cover at that pace. Due when its cover runs out, so one already sold out is overdue. Keyed by the piece and the week | The same | The same |
| `catalog_unlisted` | A piece in stock in the store with no live listing on the website (none, draft, archived, hidden or unpublished), from [catalog gaps](catalog-gaps.md). The ten worth the most. Keyed by the SKU and the week | `product.updated` from the website, `inventory.counted` and `inventory.received` from the point of sale | The website store and the point of sale, both |
| `catalog_sold_out_online` | A piece live online but showing none while the store has it, the counts read within 24 hours of each other. The ten worth the most. Keyed by the SKU and the week | The same | The same |

**Consent.** An occasion is listed only for a customer whose latest profile says they agreed to hear from the store, as clienteling's occasion rule requires. A purchase anniversary is left out for a customer whose profile says they didn't; when no profile says either way, its next step says to reach out only if they agreed. A lapsed best customer's next step says the same. HubSpot profiles never say a contact may be contacted, so a HubSpot customer's occasions aren't listed.

**Not listed, and why.** Layaways and deposits kept only in a point of sale aren't read by any connector, so they appear only when they are a custom order with payments or an invoice in the books. Bench jobs are listed through the repair ticket or custom order they belong to, so a job isn't counted twice. A lead the custom deal funnel has quoted or lists isn't listed again as a `lead_follow_up`: its quote's follow-up stands in for it. Abandoned checkouts with no customer record and pieces added to carts (sales pace's `highIntent`) have no one to contact, so they stay in sales pace.

## What each entry says

Each opportunity has:

- **`customerRef`**, the reference it came with, resolved through [identity matching](departments/README.md#customers-waiting-on-a-reply) to one **customer**: `{ id, refs, name, marketingConsent }`, where `id` is the reference identity matching keeps for everyone linked, `name` comes from a customer profile when one gives it, and `marketingConsent` is what the latest profile says (null when none says).
- **`why`**, in words, and **`nextStep`**, a suggestion in plain words.
- **`evidence`**: the `eventIds` and `signalIds` it rests on.
- **`valueCents`**, an expected value: **`baseCents`** (named in `baseLabel`) times **`rate`** (named in `rateName`, with where it came from in `rateFrom`), shown whole in **`formula`**, such as `$4,000.00 the checkout total × 15% (of abandoned checkouts followed up in person are recovered) = $600.00`.
- **`urgency`**: `{ level, factor, dueAt, reason }`, from when it is due or runs out.
- **`score`**: `valueCents × urgency.factor`.
- **`id`**: `mop_` and a digest of its source and record, the same every time it is worked out.

### Values

| Source | Base | Rate |
| --- | --- | --- |
| `lead_reply`, `lead_follow_up` | The customer's average order when they have bought; otherwise the store's average order over the last year; otherwise $1,500. A repair inquiry is the store's average repair estimate ($150 with no tickets), an appraisal inquiry the $100 update fee | 20%, or the store's own: leads won over leads first seen 14 or more days ago, once there are 10 of them |
| `abandoned_checkout` | The checkout total | 15% |
| `unpaid_order` | The order total | 50% |
| `lapsed_customer` | Their average order | 10% |
| `repair_ready` | The repair estimate | 90% |
| `custom_order_ready` | The balance: quoted less paid | 90% |
| `invoice_due` | The balance due | 80% |
| `occasion`, `purchase_anniversary` | The customer's average order, as for leads | 10% |
| `back_in_stock` | The piece's price | 25% |
| `appraisal_update` | A $100 update fee | 30% |
| `deal_closing` | The deal amount | 30% |
| `quote_follow_up`, `quote_expiring` | The quote | 35% (`quoteClose`), or the store's own once 10 quoted deals have settled |
| `deposit_due` | The custom order's amount, else the accepted quote | 80% (`depositCollect`), or the store's own once 10 accepted deals have settled |
| `custom_lead_no_quote` | The store's average custom quote over the last year, else its average custom order, else $3,000 | 35% (`quoteClose`) |
| `review_ask` | The planning value of one more review, $50 ([`REVIEW_VALUE_CENTS`](review-desk.md#what-a-review-is-worth)) | 25% (`reviewAsk`) |
| `review_reply` | The same $50 | 50% (`reviewReply`) |
| `consult_rebook` | The [appointment desk's base](appointment-desk.md#bases-and-rates) for the consult's type: the store's average sale after a kept consult of that type once it has 5, else of any type, else $5,000 bridal, $3,000 custom, $150 repair, $100 appraisal, $1,000 other | 30% (`consultRebook`) |
| `consult_follow_up` | The same | 35% (`consultClose`), or the store's own conversion once 10 kept consults have settled |
| `audience_campaign` | The segment's base: the sum of its members' bases ([audiences](audiences.md#the-report)) | The segment's own rate (`audienceCampaign`, 3% when none is given) |
| `season_prep` | The season sales the gap puts at risk: the units short times last season's price, or the piece's planned season sales times the share sold online ([season plan](season-plan.md#the-report)) | 50% (`seasonPrep`, the season sales a gap puts at risk kept by closing it before the window opens) |
| `pairing` | A cross-sell: X's online orders × Y's average price. A follow-on: the next piece's average price | The entry's own measured rate, from the store: the pair's attach rate (confidence X → Y) for a cross-sell, the pair's follow-on rate for a customer ready for the next piece. `pairingAttach` and `pairingFollowOn` (10%) are the defaults, used only if a rate is missing, and measured [results](money-list-results.md) replace only a default rate |
| `funnel_fix` | The fix's value: sessions × (the better rate − the current rate) × the average order, over 28 days ([the formula](website-funnel.md#what-a-fix-is-worth)) | 100% of its own estimate (`funnelFix`, from the store): the value is already the expected extra orders, so it isn't discounted again |
| `price_fix` | The margin recovered: the units forecast over the next 90 days at the last 28 days' pace (no more than on hand) × (the corrected price − today's price), with its formula | `priceFix`, 100%: the base is already the margin recovered, so it is kept whole |
| `otb_reorder` | The reorder's retail value: the units to order × the piece's price, with its formula | 50% (`otbReorder`, of a reorder's retail value sold once it is back in stock) |
| `aged_stock` | The cash tied up at cost in the category's aged pieces | 25% (`agedStock`, of the cash brought back by a markdown or a move) |
| `channel_value` | The measured difference: the amount moved × (the channel's 365-day value-to-cost − the other paid channels' weighted 365-day value-to-cost), with its formula | 100% (`channelValue`, from the store): the value is already the difference its own customers measured, so it isn't discounted |
| `return_save` | The refund at risk | By its reason ([the returns desk's rates](returns-desk.md#bases-and-rates)): 50% for a resize (`returnResize`), 30% for an exchange (`returnExchange`), 40% for store credit (`returnCredit`), 60% for a repair (`returnRepair`), 20% with no reason given (`returnUnknown`) |
| `return_hotspot` | Its refunds over 90 days | 25% (`returnListingFix`) |
| `repair_pickup` | The balance due at pickup: the POS estimate, or the unpaid RepairShopr invoice's total | 90% (`pickup`, as `repair_ready`) |
| `repair_late` | The job's value (its estimate, or its invoice before tax), else the store's average repair over the last 90 days' pickups, else $150 | 30% (`repairLate`, of a late repair's value kept by calling the customer with a new date before they ask) |
| `gold_send` | The spot rise it locks in: the fine ounces past the hold × (the latest spot − the reading before) × the payable the store's refiners pay (else 97%), with its formula | 50% (`goldSend`, of the rise kept by sending while spot is up: it can fall back before the lot settles) |

| `vendor_action` (chase) | The late order at cost | 10% (`vendorChase`, of a late order's value at cost kept selling by getting it in sooner) |
| `vendor_action` (dispute) | The money over-billed: quantity × (invoiced unit cost − the order's unit cost) | 80% (`vendorDispute`, of an over-billed amount credited once it is disputed with the order beside it) |

| `gift_card_nudge` | The balance × (1 + the spend over the card): the store's own from 10 redemption visits, else 40% | The store's own late redemption rate (of cards unredeemed at the nudge age and followed 90 days more, the share redeemed then), from 10 such cards, else 25% (`giftCardNudge`) |
| `product_push` | Its online sales over the last 28 days, else Google Analytics' item revenue | 25% (`productPush`) |
| `product_restock` | A month of sales at the last 28 days' pace: units times its price | 50% (`productRestock`) |
| `catalog_unlisted`, `catalog_sold_out_online` | The store's stock of the piece at its retail price | 5% (`catalogOnlineSale`, the chance a piece listed and in stock sells online within 30 days), or the store's own online sell-through once it has 20 online sales in 28 days; see [catalog gaps](catalog-gaps.md#value) |

Once a source has 10 settled entries marked done, its planning rate gives way to the store's own measured conversion from [money list results](money-list-results.md#feedback-into-ranking), bounded to 1% to 95%, with `rateFrom: "store"` and the formula saying so ("this store's measured conversion: 4 of 10 … in place of the 15% planning rate").

The rates other than the lead win rate and the custom funnel's are planning figures (the review desk's too, with the review's worth itself) (`rateFrom: "default"`), the same ones the department rules use where they overlap, until the store's own results can replace them. Every rate is in the response's `rates`, with its words. An opportunity worth nothing (a repair with no estimate, a custom order paid in full) isn't listed.

### Urgency

| Level | Factor | When |
| --- | --- | --- |
| `overdue` | 3 | Its due time has passed |
| `today` | 2 | Due within a day |
| `this_week` | 1.5 | Due within 7 days |
| `open` | 1 | Due later, or nothing makes it due |

What makes each due: a lead's reply due time (or a day after a customer wrote again); a quiet lead's follow-up time plus a week; a checkout's 7-day window; an order waiting on payment 7 days after it was placed, when card authorizations usually lapse, or at once when its authorization has expired; a ready repair or custom order `REPAIR_PICKUP_REMINDER_DAYS` (30) after it was ready; an invoice's due date; an occasion or anniversary its day; a piece back in stock 14 days after it came back; a deal its close date; a quote's follow-up a week after it fell due, a quote about to run out the end of its last day, a deposit 3 days after the quote was accepted, and a custom inquiry's quote a week after it fell due; a customer to ask for a review the end of their ask window, and a low review 2 days after it was written; a consult to rebook 8 days after it was missed or cancelled, and one to follow up 7 days after it was kept. Lapsed customers and appraisals have no due date.

### Ranking, once per customer

All of one customer's opportunities make one **entry**, so a person isn't listed five times. An entry's `valueCents` and `score` are the sums of its opportunities', its `urgency` the most urgent one's, its `why` and `nextStep` the best one's with the others after it ("While you're in touch: …"), and its `opportunities` are best first. An opportunity with no customer (an order with no customer record, a deal with no contact) is an entry of its own. Entries are ranked by `score`, then value, then id. An entry's `id` is `ml_` and a digest of the customer (or of its one opportunity), so it stays the same as its opportunities change.

## Done and snoozed

Marks are kept per opportunity, in the `money_list_actions` table (row-level security, one row per opportunity, across restarts). Marking an entry marks every opportunity on it; a new opportunity for the same customer later shows the entry again with only the new one.

- `POST /v1/money-list/:id/done` with `{"actor": "Sam", "note": "Paid by phone"}` marks it done for good.
- `POST /v1/money-list/:id/snooze` with `{"actor": "Sam", "until": "2026-12-24"}` hides it until the start of that store day, or until an ISO 8601 time. Without `until`, until the start of tomorrow on the store's clock. A snooze is at most 90 days and must end in the future.

`:id` is an entry's `ml_` id (every opportunity on it) or one opportunity's `mop_` id. An entry already snoozed can still be marked done. The answer is `{ item, actions }`; an id nothing on the list has answers 404. Nothing is sent to anyone.

## Reading it

`GET /v1/money-list?limit=25` needs the instance API key. The support key gets 403, because the list is worked out from the store's own customers and sales. `limit` is 1 to 100, 25 by default.

The response is `{ "moneyList": { ... } }` with `date` (today on the store's clock), `generatedAt`, `timeZone`, `status` (`ok`, or `no_data` when nothing the list reads has synced), `items` (the ranked entries, at most `limit`), `count` and `totalValueCents` (the whole list, shown or not), `hidden` (`{ done, snoozed }` right now), `sources` (each source's `available`, `opportunities`, `valueCents` and `readFrom`), `rates`, `notes` and `text`, the list in words.

The list also appears:

- in the [daily brief](daily-brief.md) (`brief.moneyList`), as a **Money list** section after sales pace with the top 5 and the value at stake on the whole list, as of when the brief was built. A list with nothing on it is left out, and one that can't be worked out is left out and logged;
- in [ask](ask.md): "What should we do today to make money?", "Money list", "Who should we call today?", "Any quick wins?";
- to the [agent runtime](agent-runtime.md): a Slack request that asks how to bring in money gets the top 10 beside it;
- as the `money_list` [task kind](sessions-and-tasks.md#allowed-kinds).

## Settings

The list reads the settings its sources already have; it adds none of its own.

| Setting | Used for |
| --- | --- |
| `OCCASION_LEAD_DAYS` | Days ahead an occasion or a purchase anniversary is listed (21) |
| `APPRAISAL_UPDATE_YEARS` | Years before an insurance appraisal is due an update (3) |
| `REPAIR_PICKUP_REMINDER_DAYS` | Days a ready repair or custom order waits before it is overdue for pickup (30) |
| `VIP_LAPSED_DAYS`, `SALES_PACE_ALERT_PERCENT`, `INVENTORY_AGED_DAYS` | Sales pace's, for lapsed best customers and the recoverable sales |
| `LEAD_REPLY_TARGET_HOURS`, `LEAD_QUIET_DAYS` | The lead desk's, for when a reply or a follow-up is due |
| `CUSTOM_QUOTE_FOLLOWUP_DAYS` | The custom deal funnel's, for when a quote with no answer is followed up (3) |
| `MONEY_RESULT_DAYS` | [Money list results](money-list-results.md)': days after a mark within which an entry's outcome counts (14). Its measured conversion values the list once a source has 10 settled |

## Limits

- **Expected values are estimates.** A base times a rate, both named. The lead win rate and the custom funnel's are learned from the store; the others are planning figures until [money list results](money-list-results.md) have 10 settled entries of the source.
- **Customers are matched by reference.** Two records are one customer only when identity matching links them. A repair ticket's POS customer and a Shopify customer with no record naming both are listed apart.
- **Occasions, wish lists, custom orders, quotes and appraisals have no connector yet.** They are listed when the store's tools post them to `/v1/events`.
- **Back in stock needs a stock reading at zero.** A piece that was never seen out of stock (or whose readings are older than 60 days) isn't listed as back.
- **Dates are store days.** Occasions and anniversaries fall on the store's calendar; invoice and deal dates are read as written.
- **Sales come from signals; products, stock and deals from what retention keeps.** Sales history (averages, lapsed best customers, what was bought) is read from the `sale.customer_purchase` and `sale.line` signals, which are kept. Product titles, types, tags, prices and stock come from `product.updated`, `inventory.counted` and `inventory.received`, and deals from `crm.deal_updated`. Their payloads are cleared after `RAW_RETENTION_DAYS` (30), but retention keeps the fields the list reads ([durable history](architecture/data-retention.md#durable-history)), so a bridal piece last synced a year ago still makes its anniversary, and stock readings of any age still count. A deal keeps no name, as people write customers' names into it: a deal last updated before the window is named by its id. Events cleared before durable history kept nothing and are left out.
- **Reads are capped** at 50,000 events of each kind and 100,000 sale signals; a note says so when a read was cut.
- **Worked out each time it is read.** A list with many sources reads the kept sale signals and three years of products each time; it isn't cached.

## Results

Every opportunity the list shows is kept, and what came of each one marked done is measured against those never marked: see [money list results](money-list-results.md) and `GET /v1/money-list/results`.

## Not connected

The list is worked out from the systems its sources read ([Not connected, never 0](coverage.md)). When none of them is connected, or none has synced, the list's figures are `null` and its text says what is not connected, not "no opportunities". Otherwise each source whose kinds of system are all not connected shows `opportunities: null` and `valueCents: null` and lists them under `notConnected`, so, for example, no review site connected doesn't read as no reviews to reply to. `GET /v1/money-list` returns the feed's `coverage`.

## Code

- [`packages/core/src/money-list.ts`](../packages/core/src/money-list.ts): the marks, `MoneyListStore` and `InMemoryMoneyListStore`.
- [`packages/retail/src/money-list.ts`](../packages/retail/src/money-list.ts): `buildMoneyList`, a pure function from what was read to the ranked list, the rates, `briefMoneyList` and `asksMoneyList`.
- [`packages/retail/src/money-results.ts`](../packages/retail/src/money-results.ts) and [`packages/server/src/money-results.ts`](../packages/server/src/money-results.ts): [money list results](money-list-results.md) and the measured rates fed back into the list.
- [`packages/server/src/money-list.ts`](../packages/server/src/money-list.ts): `createMoneyList`, which reads what the list needs and keeps the marks, and `moneyListContext` for the agent runtime.
- [`packages/store-postgres/src/money-list.ts`](../packages/store-postgres/src/money-list.ts) and [`supabase/migrations/20261219000014_money_list.sql`](../supabase/migrations/20261219000014_money_list.sql): the marks in Postgres.
