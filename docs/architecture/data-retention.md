# Data retention: the slim copy

Brain A keeps a slim copy of a client's data. It keeps the cleaned-up facts and the signals built on them, each with a link back to the record it came from, and it clears raw vendor data after 30 days, keeping only the few fields of each event that reports looking further back read (see [durable history](#durable-history)).

The client's own systems (their store, POS, payments, bank and books) stay the source of truth. Holding a second full copy of every vendor record would make each instance a store of the client's data, with the cost and responsibility that come with it. Brain A doesn't need the raw copy to do its job: once a record has been turned into entities and signals, the raw version is only useful for checking a detail, and the vendor can give us that again.

## What is kept

Kept for as long as the instance runs:

| What | Where | Why |
| --- | --- | --- |
| Cleaned-up facts: customers, products, orders, payments and every department's own kinds | `entities` | What reasoning works from |
| How facts relate (an order's customer, a repair's product) | `entity_links` | Same |
| Signals, recommendations, reasoning runs | `signals`, `recommendations`, `reasoning_runs` | Every recommendation stays explainable |
| Decisions, outcomes, feedback, memories | `decisions`, `outcomes`, `feedback`, `memories` | What the owner chose and what happened, for learning |
| Which record in the source system is which entity | `identities` | One customer or product is one entity across systems |
| Connections, sync runs, checkpoints, webhook deliveries | `integration_connections`, `sync_runs`, `sync_checkpoints`, `webhook_deliveries` | What ran and when. Webhook deliveries already hold only a SHA-256 of what was sent. |
| Audit trails | `audit_log`, `write_audit` | Who changed what |
| Every event row, minus its raw payload once cleared | `events` | See below |
| The few payload fields the long-window reports read, for events of the types they read | `events.kept` | So sales pace, the money list, marketing return, the review desk, the appointment desk, audiences, the season plan, pairings, the website funnel, the price check, views, ask and the brief give the same answer for an old event as for a new one. See [durable history](#durable-history) |
| Every retention run | `retention_runs` | So the owner can see the purge ran and what it cleared |
| Business file search's passages, and the text read from files where `FILE_CONTENT_FETCH` is on | `doc_chunks`, `documentation_registry`, `file_contents` | What file search finds. Kept while the file is indexed, and deleted when it is removed in its system, excluded, or its connector's content is turned off. See [file search](../file-search.md#reading-what-is-inside-files) |

## What is cleared

Raw vendor data older than the window (30 days by default) is cleared:

| What | Where | What stays on the row |
| --- | --- | --- |
| Event payloads: the record as a connector received it | `events.payload` | The event id, type, times, source, idempotency key, the source reference (`source`, `source_record_id`, `source_url`), the payload's SHA-256 and `payload_cleared_at` |
| Input that failed validation | `dead_letter_events.raw` | The id, source, reason, validation issues, the record id the input named, the input's SHA-256 and `raw_cleared_at` |
| Uploaded file contents (statements, POS exports) | `file_imports` | The file's SHA-256, size, name, period, row count, status and `contents_cleared_at` |

Clearing replaces the payload with a small marker:

```json
{ "cleared": true, "at": "2026-11-21T03:00:00.000Z", "reason": "retention" }
```

Rows are never deleted. Signals, entities and recommendations cite event ids, and those ids keep resolving to a row with its source reference after the payload is gone. The database enforces this: events are append-only, and the only change it allows is replacing a payload with that marker, once, with every other column left as it was, except `kept` (below), which may be set in that same update and never after.

## Durable history

Some reports look back further than the window: sales pace reads three years of sales and a year of stock, the money list a year of pieces and deals, money list results eight months of sales, orders, payments, deals, reviews, bookings and listings, marketing return eight weeks of ad rows, orders and analytics, product performance eight weeks of GA4 product rows and a year of sales and the catalog, catalog gaps a year of the website's catalog and the store's stock, threshold calibration a baseline eight weeks before its period, and views, ask and the brief whatever period is asked for. Reading those from cleared payloads made them quietly shrink once their events were older than the window: fewer baseline weeks, lapsed best customers gone, a bridal piece's title gone.

So when the purge clears an event whose type one of those reports reads, it keeps the fields that report reads, in `events.kept`, in the same update that clears the payload. The list is `DURABLE_FIELDS` in [`packages/retail/src/durable-history.ts`](../../packages/retail/src/durable-history.ts), and the instance passes it to every purge. Everything else in the payload is cleared as before.

| Event type | Kept |
| --- | --- |
| `sale.completed` | `saleId`, `customerId`, `channel`, `totalCents`, each line's `sku`, `quantity`, `unitPriceCents` and `discountCents` (and, for the [gift card desk](../gift-cards.md), whether the line is a gift card, its card's keyed reference and its recipient's keyed reference, never a card number), and where the visit came from (`attribution`: UTM source, medium and campaign, referring host, landing path, the click parameter's name and the storefront's source name, already stripped of anything personal by the storefront connector) |
| `sale.returned` | `saleId`, `returnId`, `orderId` (the order a Square refund names), and each line's `sku`, `quantity` and `refundCents`. Never its reason's text: the reason's code is a signal (`sale.return_reason`, and `payment.refund_reason` for a refund that says why), and signals are kept |
| `product.updated` | `productId`, `title`, `name`, `status`, `visible`, `published`, `imageCount`, `described`, `costCents`, `productType`, `tags`, `detailsRead`, `taxonomyCategory`, `relatedProductIds`, each variant's `sku`, `variantId`, `priceCents`, `inventoryQuantity`, `stock`, `metal`, `karat`, `weightGrams`, `shippingWeightGrams`, `stone`, `stoneCarat`, `size` and `finish` (catalog gaps reads whether a listing is live, published, photographed and described, the price check what a piece is made of, pairings which products its page shows; never the listing's URL or text) |
| `inventory.counted` | `sku`, `title`, `onHand`, `locationId`, `location` (a store place, so catalog gaps adds a SKU's places up) |
| `inventory.received` | `sku`, `title`, `quantity`, `retailPriceCents`, `costCents`, `category`, `metal` |
| `inventory.adjusted` | `sku`, `delta`, `reason` (a fixed category) |
| `order.updated` | `orderId`, `name` (the order number), `createdAt`, `customerId`, `channel`, `totalCents`, `amountDueCents` and the payment state fields sales pace reads (`financialStatus`, `status`, `statusId`, `state`, `payment`, `paymentStatus`, `paid`, `fulfillment`, `testMode`, `cancelled`, `cancelledAt`), and each line's `type`, `quantity` and `unitPriceCents`, for Squarespace's gift card lines |
| `checkout.abandoned` | `checkoutId`, `createdAt`, `completedAt`, `customerId`, `totalCents`, each line's `sku` and `quantity` |
| `analytics.product_views_reported` | `propertyId`, `day`, `itemId`, `itemName`, `views`, `addedToCart`, `purchased`, `revenueCents`, `thresholded` |
| `crm.deal_updated` | `dealId`, `amountCents`, `currency`, `stage`, `closeDate`, `contactIds` |
| `ads.campaign_reported` | `accountId`, `customerId` (the ad account), `campaignId`, `campaignName`, `day`, `costCents`, `clicks`, `impressions`, `conversions`, `conversionValueCents`, `currency` |
| `analytics.traffic_reported` | `propertyId`, `day`, `channel`, `source`, `medium`, `sessions`, `purchases`, `revenueCents`, `thresholded` |
| `campaign.sent` | `campaignId`, `name` (the campaign's) |
| `marketing.campaign_metrics_reported` | `campaignId`, `messageId`, `channel`, `year`, `from`, `conversions`, `revenueCents` |
| `repair.received`, `repair.status_changed` | `ticketId`, and `estimateCents` or `status` |
| `bench_job.opened`, `bench_job.stage_recorded` | `jobId` and `metal`; `stage`, `laborMinutes`, `jeweler`, `qcResult`, `failedStage` |
| `payout.updated` | `payoutId`, `amountCents`, `status` |
| `custom_order.created` | `orderId`, `quotedCents` |
| `communication.message_logged`, `communication.call_logged` | `messageId` or `callId`, `direction`, and `missed` for a call; a message also its `system`, `status`, `messageType`, `campaignMessageId` and keyed `contactRef` and `customerRefs` (audiences' Attentive sends) |
| `marketing.campaign_updated` | `campaignId`, `status`, `listId`, `sentAt` |
| `marketing.group_membership_seen` | `groupId`, `profileRef` |
| `marketing.consent_changed` | `profileRef`, `contactRefs`, `channel`, `consent`, `changedAt`, `subscriptionType` |

Only amounts, quantities, SKUs, channels, states, dates, record ids, catalog and campaign names, and the customer and contact references signals already hold are kept. Never a person's name, an email address, a phone number, an address, a note, a message's text, a sale's payments or its salesperson. A CRM deal keeps no name, since people write customers' names into it: a deal last updated before the window is named by its id on the money list. That is the one difference retention makes to any report. Every other answer is the same before and after; [`packages/server/test/durable-history.test.ts`](../../packages/server/test/durable-history.test.ts) builds a store's history through the real pipeline, runs the real retention runner on Postgres and in memory with windows of 30 days and 1 day, and checks every report, and that each field kept changes some report when it is left out. The [custom deal funnel](../custom-funnel.md) reads quotes, custom orders, payments and stages only from their signals, which are kept, so it keeps no payload fields of its own; the same test checks the funnel and its money list sources give the same answer after retention. The [review desk](../review-desk.md) reads a year of reviews and half a year of orders, refunds, returns and help desk tickets: a review keeps its id, platform, rating, when it was written, whether and when the store replied, whether it is published or hidden and the keyed customer references it links, never its text, title, reviewer or photos; a ticket keeps its id, status, spam and trash flags, satisfaction and keyed customer references, never its subject or messages; a refund keeps the order, sale or customer it was on and its status; an order also keeps its fulfillment state, and a return the sale it was on. The same test checks the desk and its money list sources. The [appointment desk](../appointment-desk.md) reads 400 days of bookings: a booking keeps its system, id, kind, title (with the booker's name already taken out by the connector), start, and the keyed customer references it names; a booked one also its end, length, kind of place and the booking it replaced; a cancelled one whether it was cancelled as rescheduled, the bookings it replaced or became and when it was cancelled; a no-show when it was marked. Never a name, email, phone number, host, answer, note or payment. The same test checks the desk and its money list sources. [Audiences](../audiences.md) read three years of consent changes and audience members and 104 days of campaign sends: a consent change keeps its keyed references, channel, outcome, subscription type and when it changed; a Mailchimp campaign its id, status, audience and sent time; an audience member the audience and its keyed reference; an Attentive message its system, direction, status, type, campaign and keyed references. A customer profile (`customer.profile_updated`) keeps nothing, on purpose: its email, phone and name are what the audience export reads, and retention clears them, so an export never has contact details older than `RAW_RETENTION_DAYS`. The same test checks the report, its brief line, its money list entry and ask, and that the contact details are gone after retention. The [returns desk](../returns-desk.md) reads half a year of returns, refunds and sales and 400 days of the catalog: a return keeps its sale, its id, the order a refund names and each line's SKU, units and refund; a refund the order, sale or customer it was on and its status. A return's or refund's reason is kept only as its code, in a signal the sales department records at ingest, never as text; store credit spent on a sale is a signal too, since a sale's payments aren't kept. The same test checks the desk, its brief section, its money list entries, money list results and ask, and that no reason is left on a kept payload. The [gift card desk](../gift-cards.md) reads three years of sales and Squarespace orders: their gift card lines keep that a line is a gift card, the card's and the recipient's keyed references, and a Squarespace line's type, quantity and price; a card spent is a `sale.credit_redeemed` signal, with the card's keyed reference when the system names it, and signals are kept. Never a card number. The [season plan](../season-plan.md) reads last year's window around each peak and its 56-day baseline, the last 28 days and the same days a year back: the sales fields sales pace already keeps (lines, channel, total, attribution), the catalog and stock readings catalog gaps keeps, and the ad rows and email campaigns marketing return keeps; it keeps no payload fields of its own. The same test also checks the plan for the next peak and two others, its brief section, its money list entries and ask. [The price check](../price-check.md) reads a year of the catalog, supplier invoice lines and sales and a year and a week of spot prices: a receipt also keeps its karat and weight; a spot price its metal and price; a supplier invoice line its document type (a memo line is no cost), SKU, units, unit cost and amount; a Stuller invoice its vendor and each line's item number, units shipped and total, never a description, a note, a ship-to address or a tracking number. Each is dated by its event. The same test checks the report, its brief section, its money list entries and ask.

### Nothing kept that no report reads

The same test also checks the other way: every field `DURABLE_FIELDS` keeps must change some report's answer when it is left out, so the list never grows fields nothing reads. Purging the history once per field and working out every report each time took fourteen minutes under coverage, so the check is cut down in three ways, none of which can let an unneeded field through:

- The history is ingested once. Each purge, and each report group's run, works on a deep copy of the store as it stood after ingest, which is what a fresh ingest of the same fixture would build. Each group gets its own copy, so the signals some reports write never reach another.
- Each field reruns only the report groups that looked at it. With every field kept, each group runs once through a recorder that notes each kept field it reads, tests or lists, by event type, and its answers must match the answers before retention. Leaving one field out changes nothing else in the store, so a group that never looked at that field (or listed the fields of the record or line holding it) gives the same answer as with every field kept: it can't be the report that changes. A group that reads the store in a way the recorder can't follow (a store field, or a store method it doesn't know) counts as looking at every field.
- A field stops at the first group that changes.

Nothing in the check is listed by hand. A field or event type added to `DURABLE_FIELDS` is checked with no other change. A new report goes in `REPORT_GROUPS` in the test file, as a group or as a key in one, built from the store it is given (the desks come from `desks(memory)`); the recorder learns what it reads by watching it. A field counts as needed only once the fixture ([`packages/retail/test/durable-history-fixture.ts`](../../packages/retail/test/durable-history-fixture.ts)) has events that make a report use it. `DURABLE_HISTORY_TIMING=1` prints where the check spends its time.

The database checks what is kept: `kept` must be a record, set once in the update that clears the payload, with only keys the payload had and, at its top level, the payload's own values. Each purge records how many of the events it cleared kept fields (`retention_runs.events_kept`).

Events cleared before durable history (migration `20261220000003_durable_history.sql`) kept nothing, and nothing can bring their fields back but a re-import from the vendor. Events still inside the window when an instance upgrades keep their fields when they are cleared.

A report reads an event through `durableEvent`: a cleared event with kept fields reads as those fields, still marked cleared. One with nothing kept is still left out and counted as unreadable, as before. Raw-data readers (file search, verify sync) don't use kept fields.

The window counts from when Brain A received the data (`received_at`, or `uploaded_at` for files), not from when it happened at the vendor. A five-year history import is kept for 30 days from the import.

Dead letters that named no organization belong to the instance, so its purge clears them too.

For files, Brain A's database never holds file contents, only a pointer (`storage_path`) to where the file was put. The purge marks the import as cleared; the folder or bucket that holds the uploaded file should delete files on the same window (for example a storage lifecycle rule), and anything still pointing at a cleared import should treat the file as gone.

## The source reference

Every event row carries a source reference: the source system (`source`), the vendor's id for the record (`source_record_id`) and, when the connector knows one, a link to the record in the vendor's app (`source_url`, https only). A connector declares it with the envelope's optional `sourceRecord: { id, url? }`. When it doesn't, Brain A uses the first id in the payload in the source's own form (for example `shopify:order:1001`), and failing that the event's idempotency key.

Entities, links and signals list the events they came from (`sourceEventIds`, `derivedFromEventIds`), and recommendations list them in their provenance, so every kept record resolves to the record in the client's system. `MemoryStore.getEvent(organizationId, id)` returns the event with its `sourceRef`, whether or not its payload has been cleared.

## Reading the raw detail after 30 days

When a reasoner, the console or a person needs a detail that only the raw record had, it uses the source reference to read that record again from the vendor, through that integration's read-only connector, or opens `source_url` in the vendor's app. Brain A doesn't keep its own copy for this. Re-reading from the vendor also means the detail is current, not a month-old copy.

Building those re-reads for each connector is separate work; this change only keeps what they need.

## Re-imports and replays

Clearing a payload keeps the event's idempotency key, so a vendor retry, a webhook replay or a re-run of a historical import within or after the window is still recognized as a duplicate and stored once. A record that changed at the vendor has a new key and arrives as a new event, as it always did.

To bring raw detail back for a period, re-read it from the vendor with a new import. Because keys of unchanged records are already stored, that import counts them as duplicates and doesn't store them again; it only adds what is new or changed. The facts and signals built from the original import are still there.

A file uploaded again after its contents were cleared is still matched by its SHA-256, so it's recognized as the same import.

## How the purge runs

`purgeRawData(organizationId, now, retentionDays, keep?)` is on both stores (`PostgresMemoryStore`, and `InMemoryStore` for tests). It clears what is older than the window, keeping each event's fields by the `keep` policy when one is given (the instance always gives `DURABLE_FIELDS`), returns counts of events (and of those, how many kept fields), dead letters and file imports cleared, and records the run in `retention_runs` (row-level security on, append-only). On Postgres, events of the policy's types are cleared 500 at a time, each with its kept fields in the same update. Running it twice changes nothing the second time. Data exactly `retentionDays` old is kept; anything older is cleared.

An instance runs the purge when it starts and then once a day, and logs the counts.

## Changing the window

Set `RAW_RETENTION_DAYS` in the instance's settings: a whole number of days from 1 to 365. Empty means 30. The instance will not start with any other value. A shorter window clears more at the next daily purge. A longer window keeps raw data longer from then on, but it can't bring back anything already cleared; re-read that from the vendor.
