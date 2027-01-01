# Audiences

A jewelry store's best campaigns go to the right few customers at the right time: the couple who bought an engagement ring last spring and no bands yet, the best customer who hasn't been in for a year, the person whose wish-listed pendant just came back. Audiences groups the store's own customers into ten ready-to-use segments, each with a plain description, a size, an estimated value, a campaign theme and the best send window, keeps out everyone who shouldn't get a campaign, and later reports how campaigns to each segment did.

**KaratOS never sends anything, and never pushes a list into Klaviyo, Mailchimp or Attentive.** Their write actions (adding profiles to a list, subscribing, sending) stay behind the [write gate](architecture/write-back.md), turned down, and a test checks that they are. The store exports a segment as a CSV and sends it from its own tool. **The store is responsible for what it sends**, to whom, and for honoring consent and the law where it sends.

It is worked out from what the instance already ingests: the sales departments' purchases, the catalog and stock readings, abandoned checkouts, wish lists, occasions and repair tickets, the store's own customer profiles, consent changes from [Klaviyo](integrations/klaviyo.md) and [Attentive](integrations/attentive.md), refunds and returns, help desk tickets, the campaign sends [Mailchimp](integrations/mailchimp.md) and Attentive report, and the references [identity matching](departments/README.md#customers-waiting-on-a-reply) links into one customer. It asks no connector for anything new, and no connector asks for a write scope.

## The report

`GET /v1/audiences` needs the instance API key. The support key gets 403, because the report is worked out from the store's own customers; no key gets 401; any other method gets 405. An instance with no audiences answers 503.

The response is `{ "audiences": { ... }, "exports": [ ... ] }`. `audiences` has:

- **`segments`**, biggest value first. Each has its `id`, `name`, `description`, `size`, `baseCents`, `rate`, `rateLabel`, `rateFrom`, `valueCents` and `formula`, the `campaign` (`{ theme }`, a short theme only: KaratOS writes no copy), the `sendWindow` (`{ when, why, from }`), `excluded` (how many met the rule but were kept out, by reason), `members` (at most 500 shown, each with the customer's keyed reference, a reason code, why in words, its base and value, and its consent), `results` (below), `readFrom`, a `citation` and `text`.
- **`customers`** (in at least one segment), **`consentKnown`** (of those, the customers whose consent to email or text marketing is on record, for [report readiness](report-readiness.md)), **`totalValueCents`** (a customer in two segments counts in both), **`sends`**, **`rates`**, **`settings`** (`cooldownDays`, `resultDays`), **`notes`** and **`text`**.

`exports` lists the latest 10 exports: segment, rows, rows left out for no contact on file, who and when.

| Segment (`id`) | Who | Base |
| --- | --- | --- |
| Lapsed best customers (`lapsed_best_customers`) | Spent $5,000 or more (clienteling's VIP mark) and no purchase in 365 days or more | Their average order |
| Bridal follow-on (`bridal_follow_on`) | Bought an engagement ring 30 to 548 days (1 to 18 months) ago and no wedding band since | The average price of the store's wedding bands, or $1,500 when none is priced |
| Anniversaries in the next 30 days (`anniversaries_next_30_days`) | A bridal purchase (engagement, bridal, wedding or solitaire in its title, type or tags) one year or more ago whose anniversary is in the next 30 days | Their average order |
| Occasions in the next 30 days (`occasions_next_30_days`) | A birthday, anniversary or other occasion the store recorded in the next 30 days, **only for customers who agreed** to email or text marketing | Their average order, or the store's |
| Back-in-stock wish lists (`back_in_stock_wish_lists`) | A wish-listed piece back in stock in the last 14 days that they haven't bought since | The piece's price |
| Viewed but not bought (`viewed_not_bought`) | Left a storefront checkout in the last 30 days, with a customer record, and no purchase since | The checkout's total |
| Repair customers who've never bought (`repair_never_bought`) | A repair ticket with a customer and no purchase ever | The store's average order over the last year |
| First-time buyers 30 to 90 days ago (`second_purchase`) | Exactly one purchase, 30 to 90 days ago: the second-purchase push | That purchase |
| Ready for the next piece (`ready_for_next_piece`) | Their latest piece of category X is inside a [pairings](pairings.md#follow-on-pairs) follow-on pair's window (the 25th to 75th percentile of the days the store's own customers took to buy Y after X), and they haven't bought Y since: a wedding band 40 to 70 days after the engagement ring | The next piece's average price over `PAIRING_WINDOW_DAYS` |
| Gift card holders yet to visit (`gift_card_holders_yet_to_visit`) | Was given a gift card (the sale names them as its recipient), hasn't spent it and hasn't bought since it was sold, **only for customers who agreed** to email or text marketing. A card known only by its buyer isn't listed: it isn't the buyer's to spend. From the [gift card desk](gift-cards.md) | The card × (1 + the spend over the card) |

The [repair desk](repair-desk.md#the-report) links to `repair_never_bought` from its repair to sale count (`repairToSale.neverBought`). That segment reads the point of sale's repair tickets; the desk also reads RepairShopr's, so with RepairShopr connected its count can be the larger.

**Engagement rings and bands.** A piece is an engagement ring when its catalog title, type or tags say engagement or solitaire, and a wedding band when they say wedding, band or bands and it isn't an engagement piece (so a bridal set is the ring, not the band).

**Viewed but not bought.** Google Analytics' product views name no customer, so only checkouts the storefront (Shopify, Wix) ties to a customer record count. A view that identity can't link to a customer is never in a segment.

**Value.** Each member's value is their base times the segment's named rate, the way the [money list](money-list.md) values its entries, and a segment's value is the sum. The rates are planning figures, marked `default`, until the store's own campaigns can say:

| Rate | Default | |
| --- | --- | --- |
| `winBackCampaign` | 3% | of lapsed best customers sent a win-back campaign buy again |
| `bridalFollowOn` | 8% | of recent engagement ring buyers sent a band campaign buy one |
| `anniversaryCampaign` | 6% | of bridal customers sent an anniversary campaign buy a gift |
| `occasionCampaign` | 8% | of customers sent a campaign before an occasion buy for it |
| `backInStockCampaign` | 15% | of customers told a wish-listed piece is back buy it |
| `browseRecovery` | 5% | of customers who left a checkout and get a reminder come back and buy |
| `repairToSale` | 2% | of repair-only customers sent a campaign make a first purchase |
| `secondPurchase` | 4% | of first-time buyers sent a second-purchase campaign buy again |
| `nextPiece` | 10% | of customers ready for the next piece buy it. Used only when no pair's rate is measured: a member is valued at their own pair's follow-on rate, from the store (`rateFrom: store`), and the segment's formula shows each pair: `1 × 71.4% × $1,500.00 (engagement ring → wedding band) = $1,071.00` |
| `giftCardReminder` | 25% | of gift card holders reminded of their balance come in to spend it |

**Send window.** For segments that aren't time-critical, the store's busiest weekday and two-hour block over its last year of sales, once it has 20 sales; before that, a Tuesday or Thursday, 10:00 to 12:00 store time, marked `default`. Back-in-stock, viewed-but-not-bought and occasion segments say when the reason is freshest instead.

## Who is kept out

A customer who meets a segment's rule is left out, and counted in `excluded`, for the first of these that applies:

1. **`no_consent`**: consent is on record for them and they agreed to neither email nor text marketing. Consent comes from the store's own profiles (`marketingConsent`, counted as email) and from Klaviyo and Attentive consent changes (subscribed, unsubscribed, suppressed, by channel, dated when they changed); the latest statement for each channel stands. A transactional subscription is not consent to marketing and changes nothing. A customer with no consent on record at all stays in, except for occasions, which need consent.
2. **`complaint`**: a help desk ticket naming them is still open (not closed, solved, spam or trashed).
3. **`refund`**: a refund (not a failed one) or a return on one of their sales, orders or their customer record in the last 90 days.
4. **`recently_sent`**: a campaign reached them in the last `AUDIENCE_COOLDOWN_DAYS` (14). Only sends that say who they reached count: a Mailchimp campaign sent to an audience reached the members seen in that audience, and an Attentive one-time (campaign) message reached its subscriber. **Klaviyo's campaign data doesn't say who a campaign reached** (its reports are per message, not per person), so a Klaviyo campaign keeps nobody out; `sends.withoutRecipients` counts them and a note says so.

## The export

`GET /v1/audiences/:id/export.csv` gives one segment as a CSV a campaign tool can import. **It is personal data**: it holds customers' email addresses and phone numbers. Keep it only as long as the send needs and send it only from a tool the store trusts.

- **Instance key only.** The support key gets 403 and can never export; no key gets 401; any other method gets 405; an unknown segment gets 404; an instance without audiences gets 503.
- **One row per customer, with only the columns a campaign tool needs to match**: `email`, `phone`, `first_name`, `segment_id`, `reason_code`. Nothing else: no purchase history, no amounts, no notes, no references.
- **Only customers who agreed, where consent is tracked.** Members are already only those (above). Within a row, an email address goes in unless the customer opted out of email marketing, and a phone number only when they agreed to text marketing (text consent must be express). A member with neither is left out, and counted in the `x-audience-without-contact` header.
- **Contact details only as the store's own systems sent them.** The connectors never keep a customer's email, phone or name: they keep keyed references. Contact details come only from `customer.profile_updated` events the store's own systems post (`email`, `phone`, `firstName`), latest first, cleaned with a plain scan so nothing a spreadsheet would read as a formula gets through. Raw-data retention clears those payloads, so a customer whose profile is older than `RAW_RETENTION_DAYS` has no contact details and is left out until the store sends the profile again; nothing about contact details is in `DURABLE_FIELDS`.
- **Every export is audited**: who (the instance key, and the plain name passed as `?by=`), when, which segment and how many rows, in the instance's existing `audit_log` table (`table_name` `audience_exports`, `action` `export`), never a contact detail. `GET /v1/audiences` lists the latest. Each export also writes one log line with the same fields.
- **Rate-limited** to 20 exports an hour per instance; past that the route answers 429 with `retry-after`.
- Headers: `content-type: text/csv; charset=utf-8`, a `content-disposition` naming the segment, `cache-control: no-store` (as on every route), `x-audience-rows` and `x-audience-without-contact`.

## Results

When a later campaign from a connected email or text tool reaches people who were in a segment at the moment it went out, and they buy within 14 days, the segment's `results` say so: `campaigns`, `reached` (customer and campaign pairs), `converted`, `revenueCents`, `stillOpen` (reached less than 14 days ago and not yet bought), `windowDays`, `systems` and a `citation`. Each purchase counts once, for the latest campaign before it. It reads only what the connectors already read: Mailchimp's campaigns and audience members, and Attentive's one-time messages, over the last 90 days. With neither connected, `results` is null and `resultsCoverage` says what to connect, through the [coverage helpers](coverage.md); with nothing connected at all, results are null, never 0.

## Coverage

When nothing that feeds audiences is connected (the store, point of sale or repair tickets), every figure is null and the text says what to connect. When a segment's own systems aren't connected (a website store for viewed but not bought, repair tickets for repair customers) and it has no one in it, its `size` and `valueCents` are null and `notConnected` names them, so no segment says 0 when nothing could count it.

## Around the instance

- **Brief**: on Mondays, "Audiences this week" names the two biggest segments by value, with their sizes and values. Other days, and briefs read more than a week from now, have none. See [the daily brief](daily-brief.md).
- **Ask**: "Who should we email?", "Which customers should we win back?", "who should we text?" and "show our segments" answer with the segments' sizes, values, themes and send windows, never a member. See [ask](ask.md).
- **Slack agents**: when a request asks who to email, text or win back, the agents get the segments' names, sizes, values, themes and send windows only, never a customer, a reference or a contact detail.
- **Money list**: one entry for the biggest segment, "Send the X campaign", valued at the segment's value, with a stable id for the week (source `audience_campaign`). See [the money list](money-list.md). [Money list results](money-list-results.md) don't follow it, since it names no one customer; the segment's own [results](#results) measure what its campaigns brought in.
- **Customer value**: [customer value](customer-value.md) gives the store's customers by tier (new, repeat, VIP, lapsed, with the same lapsed rule) and what each channel's customers are worth over a year, as counts and dollars; the segments here are who to reach.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `AUDIENCE_COOLDOWN_DAYS` | `14` | Days, 1 to 90, after a campaign reached a customer during which they are left out of every segment |

[Threshold calibration](thresholds.md) suggests `AUDIENCE_COOLDOWN_DAYS` from how far apart the store's own campaigns reached the same customer.

## Retention

Everything the report reads survives raw-data retention: the purchase, wish list, occasion, profile and repair signals, and the fields `DURABLE_FIELDS` keeps for the catalog, checkouts, refunds, orders, tickets, consent changes (keyed references, channel, outcome and when), Mailchimp campaigns (id, status, audience and sent time) and audience members (audience and keyed reference), and Attentive messages (system, direction, status, type, campaign and keyed references). Only the export's contact details are cleared, on purpose. See [data retention](architecture/data-retention.md).
