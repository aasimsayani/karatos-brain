# The review desk

For a jewelry store, reviews on Google and on its own website decide whether a stranger calls. They also go stale: a one-star review left unanswered for a week reads worse than the review, and a customer who just picked up a repair they love is never more willing to write one than that week. The review desk shows how the store's reviews stand against the period before, lists the reviews that need a reply, oldest first, each with a short draft to start from, and lists the happy customers to ask for a review while it's fresh.

It is worked out from what the instance already ingests: the `review.updated` events the review connectors give ([Google Business Profile](integrations.md#google-business-profile), [Judge.me](integrations.md#judgeme), [Yotpo](integrations.md#yotpo), [Trustpilot](integrations.md#trustpilot), [Birdeye](integrations.md#birdeye) and [Yext](integrations.md#yext)), the storefronts' orders, the custom orders and repairs departments' pickups, and the help desk tickets, refunds and returns that say a customer isn't happy. It asks no connector for anything new, and no connector asks for a write scope. KaratOS **posts no reply and sends no ask**: every next step is a suggestion for a person to act on, every draft comes from a fixed template with no model call, and the one route that changes anything only records, in the instance's own database, that someone asked a customer. Replying to a review stays declared behind the [write gate](architecture/write-back.md), turned off, on each connector that could.

**No reviewer's name or photo, ever.** The connectors never keep them, and the desk shows none: a review is its platform, rating, dates and whether the store replied. A review's text isn't shown either. A customer on the ask list is named by the keyed references [identity matching](departments/README.md#customers-waiting-on-a-reply) already uses.

## The report

`GET /v1/reviews` needs the instance API key. The support key gets 403, because the desk is worked out from the store's own customers; no key gets 401; any other method gets 405. An instance with no review desk answers 503.

The response is `{ "reviews": { ... } }` with:

- **`overall`**: `last30` and `last90`, each `{ days, current, previous, ratingChange, trend }`, the reviews written in the last 30 (or 90) store days against the same number of days before. Each period has:
  - `reviews` (up on their platform: not unpublished, hidden or removed) and `rated` (with a rating from 1 to 5);
  - `averageRating` (to two places), `low` (1 and 2 stars) and `lowShare` (of rated reviews, to three places);
  - `replyTracked`, `replied` and `unanswered`, from the platforms that say whether the store replied, and `medianReplyHours`, the median hours from a review to the store's reply;
  - `orders` (sales completed in the period, every channel) and `reviewsPer100Orders`;
  - `tooFew` and a `citation` of the events and systems it rests on.
  - `ratingChange` is the current average less the previous; `trend` is `up` or `down` by 0.1 or more, `steady`, or `too_few`.
- **`platforms`**: the same for each platform with a review in the last 180 days (Google, Judge.me, Yotpo, Trustpilot, Facebook, Yelp and so on, as the connectors name them), most reviews over the last 90 days first, with the connectors its reviews came through (`systems`).
- **`unanswered`**: reviews from the last year still without a reply, of those whose platform says, and how many of them are 1 or 2 stars.
- **`replyNeeded`** and **`asks`**, below, and **`excluded`**: how many customers handed something in the window were left off the ask list, by the first reason that applied.
- **`value`** (below), **`settings`**, **`minimumSample`** (5), **`truncated`**, **`notes`** and **`text`**, the desk in words.

**Too few to judge.** An average, a share or a median from fewer than 5 reviews (reviews per 100 orders, from fewer than 5 orders) is `null` and says "too few to judge" in the text, and a period with fewer than 5 reviews says `tooFew`. A trend needs 5 rated reviews on each side. A store with no review over the last year says `status: "no_data"`.

A review counts in the period it was written, as its latest version stands. One the platform later took down drops out; one that got a reply counts as replied.

## Reply needed

Every review from the last 90 days that needs something from the store, **oldest first**:

- a **1 or 2 star review** the store hasn't answered (or whose platform doesn't say), even one Judge.me holds back from the site;
- **any other review still unanswered** on a platform that says, while it is up.

Each entry has a stable `id` (`rrv_` and a digest of the connector and review), the review's id, platform, connector, rating, when it was written and `daysWaiting`, `low`, `replyTracked`, `awaitingReply`, `published`, the customer's keyed reference when the platform links one (Judge.me, Yotpo), `why` and `nextStep` in words, the `draft`, and its `eventIds`. Judge.me and Yotpo don't tell KaratOS whether the store replied, so their low reviews are listed to check there.

**Drafts** come from three fixed templates chosen by the rating alone (1 or 2 stars; 3; 4, 5 or none), so the same rating always gives the same draft. A draft names no one: not the customer, not a staff member. It is a starting point to read and adapt; KaratOS never posts it.

## Ask for a review

The customers to ask, **the one about to fall off the list first**. A customer is on the list for `REVIEW_ASK_DAYS` (7) days after:

- an **online order delivered**: the storefront's fulfillment state says `delivered`, or it says `fulfilled`, `completed` or `shipped` and 3 days have passed for it to arrive (Shopify gives no delivered state through its order API, so a fulfilled Shopify order counts 3 days after). A marketplace's order (Amazon, eBay, Etsy and the others sales pace names) isn't the store's to ask about, an in-store sale is handed over at the counter, and a cancelled order isn't one;
- a **custom order picked up**: its stage is `delivered`;
- a **repair collected**: its status is `picked_up`.

A customer is left off when, by identity matching, any of these applies (the first one counted in `excluded`):

| Reason | When |
| --- | --- |
| `complaint` | A help desk ticket of theirs is open (Gorgias, Zendesk), or one from the last 90 days was rated poorly (a satisfaction score of 2 or less, or `bad`). Spam and trashed tickets aren't counted |
| `return_or_refund` | A return or a refund on one of their sales or orders in the last 90 days, or an order whose financial state says refunded. A failed or cancelled refund isn't counted |
| `low_review` | A 1 or 2 star review from them in the last year |
| `already_asked` | Someone marked them asked in the last year |
| `already_reviewed` | Any other review from them in the last year |
| `no_consent` | Their latest customer profile says no to marketing |

Only Judge.me and Yotpo link a review to its customer, so a Google review can't keep its writer off the list. Consent is only checked where a profile says: a customer with no consent on record is listed, with a next step to ask in person or in a personal reply, not in a marketing message.

Each ask has a stable `id` (`rask_` and a digest of the customer), the customer (`id`, their keyed `refs` and `marketingConsent`), the `reason` (`online_order`, `custom_order` or `repair`), `why` and `nextStep`, `handedOverAt`, `askBy`, `daysSince`, the `records` (every handover in the window), and its `eventIds` and `signalIds`.

### Marking a customer asked

`POST /v1/reviews/asks/:id/done` with `{"actor": "who asked them", "note": "optional, up to 500 characters"}` (instance key only; at most 2 KB) records that someone asked them. Nothing is sent to anyone. The customer drops off the list and stays off for a year (`already_asked`). The answer is `{ mark, ask, alreadyAsked }`; asking again for someone already marked keeps the first mark and answers `alreadyAsked: true`. An id no one on the list or marked has answers 404, a bad body 400.

Marks are saved in the `review_asks` table (row-level security on the organization): the ask's id, the customer's keyed references (at most 20), who marked it, the note and when. No name, address or number.

## What a review is worth

A review has no price, so the desk values it with a named **planning figure**: **$50 per review** (`REVIEW_VALUE_CENTS`), what one more review on Google is taken to be worth to a store in inquiries over the following year. The [money list](money-list.md) uses it with two planning rates:

| Rate | Value | Used for |
| --- | --- | --- |
| `reviewAsk` | 25% of happy customers asked in person leave a review | Each customer to ask: $50 × 25% = $12.50 |
| `reviewReply` | 50% of the worth of a review a prompt, plain reply to a low one keeps | Each 1 or 2 star review to answer: $50 × 50% = $25.00 |

They are small on purpose: a review is worth having, but never more than a sale waiting on payment. Both are in `value` and the money list's `rates`, and each opportunity shows its formula.

## The rules

The marketing department runs two rules, each reading the desk at every reasoning run (see [departments](departments/README.md)):

- **`reviews.low-rating-unanswered`**: a 1 or 2 star review whose platform says it has had no reply for 2 days or more. It records a **`review.low_unanswered`** signal once per review, dated when it went past two days, and raises a finding to answer it each day while it stays unanswered (`rec_marketing_review_unanswered_<review>_<day>`), with the draft and an estimate of what a reply protects ($25).
- **`reviews.rating-drop`**: the last 30 days' average rating 0.3 or more below the 30 days before, overall or on one platform, with at least 5 rated reviews on each side. It records a **`review.rating_drop`** signal and raises a finding once a day (`rec_marketing_review_rating_drop_<platform or all>_<day>`).

Both are off on an instance without the marketing department.

## Where else it shows

- **The [money list](money-list.md)**: each customer to ask (`review_ask`, due by their `askBy`) and each 1 or 2 star review to answer (`review_reply`, due 2 days after it was written).
- **The [daily brief](daily-brief.md)** (`brief.reviewDesk`): a **Reviews** section with the last 30 days in a line and the top 3 of each list, whenever a review source has sent a review in the last year.
- **[Ask](ask.md)**: "How are our reviews?", "Which reviews need a reply?", "Who should we ask for a review?". A question about replies starts with the reply list, one about who to ask with the ask list.
- **The [agent runtime](agent-runtime.md)**: a Slack request about reviews gets the desk beside it.
- **The `review_desk` [task kind](sessions-and-tasks.md#allowed-kinds)**.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `REVIEW_ASK_DAYS` | 7 | Days after a delivery or pickup a customer stays on the ask list. A whole number from 1 to 30. Calibrated by the [threshold suggestions](thresholds.md) from how many days the store's own reviewers took to write unasked |

## Limits

- **Reply tracking is the platforms'.** Google Business Profile, Trustpilot, Birdeye and Yext say whether and when the store replied; Judge.me and Yotpo don't, so they have no reply times and their low reviews are listed to check.
- **A review seen through two connectors counts twice.** A Google review read from Google Business Profile and again through Birdeye or Yext has no shared id, so it is counted once for each.
- **Ratings are on a 1 to 5 scale.** A rating outside it (a recommendation, a 10-point score) counts as a review but not in the average. Yext gives ratings from 0 to 10 and most of its publishers 1 to 5; a 10-point score of 5 or less would be read as stars.
- **Delivered is the storefront's.** A storefront that says only fulfilled or shipped is taken as delivered 3 days later. Squarespace's and WooCommerce's states are read the same way.
- **Linking is by keyed reference.** A Judge.me or Yotpo review keeps a customer off the list only when identity matching ties its references to the customer's order or pickup.
- **Past raw-data retention.** The desk reads reviews, orders, refunds, returns and tickets from their events. [Durable history](architecture/data-retention.md#durable-history) keeps the fields it reads when `RAW_RETENTION_DAYS` clears a payload (a review's rating, platform, dates, reply state, visibility and keyed customer references, never its text, title, reviewer or photos; a ticket's status and keyed references, never its subject or messages), so clearing changes nothing it reports.
- **Reads are capped** at 50,000 events of each kind (`truncated` says when more were found).
- **Planning figures.** The review's worth and both rates are named estimates, not the store's own.

## Not connected

With no review site connected (Google Business Profile, Judge.me, Yotpo, Trustpilot, Birdeye or Yext), `GET /v1/reviews` shows every figure as `null`, `status` is `not_connected` and the text says "Reviews: not connected: review sites", not 0 reviews ([Not connected, never 0](coverage.md)). The brief's Reviews section and "how are our reviews?" say the same. A connected one that hasn't finished a sync says "connected, not synced yet". Once one has synced, "0 reviews in the last year" is a real 0. The route returns the feed's `coverage`.

## Code

- [`packages/retail/src/review-desk.ts`](../packages/retail/src/review-desk.ts): `readReviews`, `readHandovers`, `buildReviewDesk`, `lowUnanswered`, `ratingDrops`, `briefReviewDesk`, `asksReviewDesk` and `reviewAskGaps`, pure functions from what was read.
- [`packages/server/src/review-desk.ts`](../packages/server/src/review-desk.ts): `createReviewDesk`, which reads the store and the marks, the two rules and `reviewDeskContext`.
- [`packages/core/src/review-desk.ts`](../packages/core/src/review-desk.ts), [`packages/store-postgres/src/review-desk.ts`](../packages/store-postgres/src/review-desk.ts) and [`supabase/migrations/20261222000007_review_asks.sql`](../supabase/migrations/20261222000007_review_asks.sql): the marks and their stores.
