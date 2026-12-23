# The custom deal funnel

Custom work is where a jewelry store makes its biggest single sales, and where the most money is lost quietly: a quote sent and never chased, a customer who said yes but never paid the deposit, an inquiry answered but never quoted. The custom deal funnel follows each custom deal from the first inquiry to delivery, says how the store converts at each step, and lists the deals that need a follow-up today, each with what it is probably worth and what to do next.

It is worked out from what the instance already ingests: the [lead desk](lead-desk.md)'s custom design inquiries, the quotes the store sends from QuickBooks Online, Xero or HubSpot or records by hand, and the custom orders and payments of the custom orders department. QuickBooks and Xero quotes come with the accounting access those connectors already have; HubSpot's need one more read scope, `crm.objects.quotes.read`, which is optional. No connector asks for a write scope. KaratOS **sends nothing**: every next step is a suggestion for a person to act on, and the funnel has no route that changes anything. Anything KaratOS could ever do for the store on its own stays behind the [write gate](architecture/write-back.md) and a named person's approval, as every outbound action does.

## Quotes from the store's systems

Jewelers already send quotes from their books or their CRM, so the connectors read them there and post them as the same events a hand-posted quote uses (below), with no work for the store:

| System | Read as | Sent when | Accepted | Declined | Deposit |
| --- | --- | --- | --- | --- | --- |
| [QuickBooks Online](integrations.md#quickbooks-online) estimates | `quickbooks:estimate:<Id>` for `quickbooks:customer:<Id>`, at `TotalAmt` | Emailed (`DeliveryInfo.DeliveryTime`), or made, unless still waiting to be emailed or printed | `Accepted`, or an invoice was made from it | `Rejected`, `Closed` with no invoice, or deleted | The invoice made from it is the custom order, and payments on that invoice its deposit |
| [Xero](integrations.md#xero) quotes | `xero:quote:<QuoteID>` for `xero:contact:<ContactID>`, at `Total` | `SENT` (dated noon UTC on its `Date`); `DRAFT` isn't | `ACCEPTED` or `INVOICED` | `DECLINED` or `DELETED` | The custom order the store records |
| [HubSpot](integrations.md#hubspot) quotes | `hubspot:quote:<id>` for its first contact, `hubspot:contact:<id>`, on its deal, at `hs_quote_amount` | Published or sent (`hs_first_sent_date`, else `hs_last_published_date`) | `ACCEPTED` | Archived | The custom order the store records |

Each connector's page has a **Quotes** section with the details. For every one of them:

- **Only sent quotes count.** A draft gives nothing. A quote deleted or voided after it was sent is kept as **declined**, not dropped, so the funnel doesn't go on chasing a quote the store took back; one deleted before it was ever sent was never counted.
- **A new amount or a new last day is a revision**, `revised` with the new terms. Expiry needs no event from the system: an open quote past its last day is read as expired on the store's calendar, as for a hand-posted one.
- **The customer** is the system's own reference, the one its customer profiles carry, so [identity matching](departments/README.md#customers-waiting-on-a-reply) links it to the customer's other records wherever a record names them together.
- **Syncs are idempotent.** Events are keyed by what they record rather than by when the quote changed: the quote as first sent, its terms, each answer at each amount, a removal. Re-reading an unchanged quote stores nothing, and a status change stores exactly one status event. A quote restating terms it already has is no revision, so reading it again never moves its follow-up.
- **The lead.** The lead desk doesn't map HubSpot deals to its leads, so a synced quote joins a lead the way a hand-posted one naming only its customer does, through the customer. A HubSpot quote keeps its deal (`dealRef`), and a HubSpot deal the funnel follows up through its quote isn't listed again on the money list as `deal_closing`.

## A quote posted by hand and synced too

A store moving to synced quotes may still post some by hand, so the same quote can arrive twice. A hand-posted quote is folded into a synced one when both name the same customer (through identity matching), were sent no more than 14 days apart, and their amounts are within 10% of the larger (tax, rounding or a deposit line). The nearest synced quote in time wins. The synced quote stays the record, at its own amount and status; it takes the hand-posted quote's lead and description when it has none, and its answer while the system still shows it open. The deal lists the folded quote under the synced one's `mirrors`, a custom order naming either id joins that deal, and the quote is counted, valued, followed up and raised by the cold-quote rule once. Two hand-posted quotes, or two synced ones, are never folded, and a hand-posted quote naming only a lead has no customer to match on.

## Recording quotes by hand

Quotes can also be posted to `/v1/events` by the store's own tools, as part of the [custom orders department](departments/README.md):

| Event | Payload | Keeps |
| --- | --- | --- |
| `custom_quote.sent` | `quoteId`, `leadId` and/or `customerId` (at least one), `amountCents` (whole cents, more than 0), optional `sentAt` (ISO 8601 with an offset; the event's time when left out), `expiresOn` (`YYYY-MM-DD`), `description` (up to 200 characters), `dealRef` (a CRM deal it is on, such as `hubspot:deal:9`) | A `custom.quote` signal on `custom_quote:<quoteId>`, dated when it was sent |
| `custom_quote.status_changed` | `quoteId`, `status` (`accepted`, `declined`, `revised` or `expired`), optional `amountCents` and `expiresOn` (a revision's new amount and last day) | A `custom.quote_status` signal on the same quote |

A quote sent again under the same `quoteId` takes the latest amount and last day, and counts as a revision; `revised` reopens a quote that was declined or ran out. An open quote whose `expiresOn` has passed on the store's calendar is read as expired. `custom_order.created` also takes an optional `quoteId` and `leadId`, naming the quote or inquiry the order came from.

```json
{
  "id": "evt_quote_q_1042",
  "source": "manual",
  "type": "custom_quote.sent",
  "occurredAt": "2026-12-09T15:00:00Z",
  "receivedAt": "2026-12-09T15:00:00Z",
  "idempotencyKey": "manual:quote:Q-1042",
  "payload": { "quoteId": "Q-1042", "customerId": "form_customer:ana", "amountCents": 400000, "expiresOn": "2026-12-30", "description": "Oval halo" }
}
```

Like every custom order event, a quote keeps ids, amounts, dates and a short description; never a name, an address, a number or message text.

## Linking a deal

Each deal is one chain: **inquiry → quoted → accepted → deposited → delivered**. A deal starts from a lead the lead desk calls a custom design inquiry, or, when nothing links back to one, from a quote or a custom order on its own (its source is then `no inquiry on record`).

- **A quote** joins the deal of the lead it names (`leadId`). Otherwise it joins the latest lead of the same customer, through [identity matching](departments/README.md#customers-waiting-on-a-reply), first seen in the 90 days before the quote; then the same customer's deal from another quote in the 90 days before; otherwise it starts a deal.
- **A custom order** joins the deal of the quote it names (`quoteId`), then the lead it names (`leadId`). Otherwise, when its customer is known, it joins that customer's open deal from the 90 days before (one with an accepted quote first, then the latest), then the customer's latest lead of any kind with no deal yet; otherwise it starts a deal. A deal already holding an order is never given a second one.
- **The steps.** Quoted is the first quote's time. Accepted is the first accepted quote, or the order when no quote says accepted. Deposited is the order's first payment. Delivered is the order's `delivered` stage. A later step counts as reaching every step before it, so a walk-in order with a deposit counts as quoted and accepted too.
- **Where it stands** (`stage`): `cancelled` (the order's last stage), `delivered`, `deposited`, `accepted`, `declined` or `expired` (every quote answered, the last one's answer), `quoted` or `inquiry`, each with its `stageReason` in words.
- **Won value** is the order's amount, else the accepted quote's, else the latest quote's, once the deal has a deposit.

Deals are saved in the `custom_deals` table (row-level security; ids, stages, times, amounts and event ids only) so a quote is signaled once and a deal outlasts the signals read for it. Each deal's id is `deal_` and a digest of what started it, the same every time.

## The report

`GET /v1/custom/funnel` needs the instance API key. The support key gets 403, because the funnel is worked out from the store's own customers and sales; no key gets 401. An instance with no funnel answers 503.

The response is `{ "funnel": { ... } }` with:

- **`last30`** and **`last90`**: each `{ days, current, previous, trend }`, the deals that came in during the last 30 (or 90) store days against the period before. Each period has:
  - `steps`: for inquiry, quoted, accepted, deposited and delivered, the `count`, `fromPrevious` (the share of the step before) and `fromInquiry` (the share of inquiries);
  - `medians`: the median whole days for inquiry to quoted, quoted to accepted, accepted to deposited, deposited to delivered and inquiry to deposited, each with its `sample`;
  - `averageQuoteCents` (the deals' latest quotes), `depositShare` (the first deposit over the order's amount), `won`, `wonCents`, `deposits` and `depositCents`;
  - `bySource`: each lead source's inquiries, quoted, deposited, `conversion` (deposited over inquiries) and `wonCents`;
  - `citation`: the events and systems it rests on.
- **`followUps`**, below, with **`followUpValueCents`**, their total.
- **`open`**: quotes waiting on an answer and accepted deals waiting on a deposit, right now.
- **`rates`**, **`settings`**, **`minimumSample`** (5), **`notes`** and **`text`**, the funnel in words.

**Too few to judge.** A share, an average or a median from fewer than 5 deals is `null` and says "too few to judge" in the text, and a trend needs 5 inquiries on each side. A store with no custom inquiries, quotes or orders yet says `status: "no_data"`.

## Follow-ups

At most one per deal, the most pressing:

| Kind | When | Value | Money list source |
| --- | --- | --- | --- |
| `quote_expiring` | An open quote runs out within 7 days (on its last day or before), and was sent a day or more ago | The quote × the quote close rate | `quote_expiring` |
| `quote_no_answer` | An open quote with no answer `CUSTOM_QUOTE_FOLLOWUP_DAYS` (3) or more days after it was last sent | The quote × the quote close rate | `quote_follow_up` |
| `accepted_no_deposit` | A quote accepted, or a custom order taken, with no payment yet | The order's amount, else the accepted quote × the deposit collection rate | `deposit_due` |
| `lead_no_quote` | A custom design inquiry the store answered (`replied` or `gone_quiet`) 3 to 60 days ago with no quote | The store's average custom quote over the last year (else its average custom order, else $3,000) × the quote close rate | `custom_lead_no_quote` |

A quote last sent more than 60 days ago with no answer is taken as lost and isn't chased. **Rates** are planning figures until the store's own deals say: 35% of followed-up quotes accepted, and 80% of accepted quotes paying a deposit. Once 10 quoted deals have settled (quoted 30 or more days ago, or answered), the store's own share replaces the quote close rate, and likewise for the deposit rate from 10 accepted deals (`rateFrom: "store"`).

Each follow-up has a stable `id` (`cfu_` and a digest of its kind and its quote, order or lead; for a quote, also when it was last sent or its last day, so a revised quote is a new follow-up and a mark on the old one on the money list doesn't hide it), the deal, lead, quote and order it is about, the customer reference, `why` and `nextStep` in words, `baseCents`, `rate`, `valueCents` and its `formula`, `daysWaiting`, `dueAt` and its `eventIds`.

## The quote gone cold

The custom orders department's rule **`custom-orders.quote-follow-up`** raises a recommendation for each quote with no answer `CUSTOM_QUOTE_FOLLOWUP_DAYS` days after it was last sent, that hasn't run out, is no more than 60 days old and that no custom order has followed (one naming the quote, or for the same customer after the quote was sent). Its expected value is the quote at the 35% close rate. The funnel also appends a **`custom.quote_cold`** signal the first time a deal's quote goes cold, once per deal, dated the day it went cold.

## Where else it shows

- **The [money list](money-list.md)**: each follow-up is an opportunity under its source, with its value and next step. A lead that has a quote, or that the funnel lists, isn't listed again as the lead desk's `lead_follow_up`.
- **The [daily brief](daily-brief.md)** (`brief.customFunnel`): a **Custom deals** section with the last 30 days in a line and the top 5 follow-ups, when there are custom deals in the last 180 days or a follow-up to do.
- **[Ask](ask.md)**: "How are custom deals converting?", "Which quotes need a follow-up?", "Any quotes expiring soon?". A question asking what to follow up starts with the follow-ups.
- **The [agent runtime](agent-runtime.md)**: a Slack request about custom deals or quotes gets the funnel beside it.
- **The `custom_funnel` [task kind](sessions-and-tasks.md#allowed-kinds)**.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `CUSTOM_QUOTE_FOLLOWUP_DAYS` | 3 | Days a quote waits with no answer before it is followed up and the rule raises it. A whole number from 1 to 30. Calibrated by the [threshold suggestions](thresholds.md) from how long the store's answered quotes took |

## Limits

- **Three systems send quotes.** QuickBooks Online estimates, Xero quotes and HubSpot quotes (with `crm.objects.quotes.read`) are read by their connectors; any other system's are counted when the store's tools post them to `/v1/events`.
- **Deposits follow a quote only from QuickBooks.** Its invoice made from an estimate is the custom order and the payments on it the deposit. Xero's API doesn't name the quote an invoice came from, and HubSpot keeps no payments, so for those the deposit comes from a custom order the store records, linked by customer. A QuickBooks payment changed or deleted after it was read isn't taken back, and an invoice made from an estimate is one order even when the store also posts its own.
- **Synced quote times are the systems' own.** Xero keeps no time a quote was sent, so it counts as sent at noon UTC on its date. An answer is dated when the connector first reads the quote answered, at the system's last change.
- **Revisions are keyed by their terms.** A synced quote revised back to an amount and last day it had before, or answered again at an amount it was answered at, isn't counted again; one reopened in its system without new terms stays as last answered. HubSpot has no state for a buyer declining, so a HubSpot quote is only declined when it is archived.
- **Folding a hand-posted quote into a synced one is by customer, time and amount.** Two different quotes for the same customer, sent within 14 days at amounts within 10%, are taken as one.
- **Linking is by id and by customer.** A quote or order that names neither its lead nor a customer identity matching links to the lead stands as its own deal.
- **Expected values are estimates**: a base times a rate, both named.
- **Past raw-data retention.** The funnel reads quotes, orders, payments and stages from their signals, never from raw payloads, so clearing payloads after `RAW_RETENTION_DAYS` changes nothing it reports.
- **Reads are capped** at 50,000 funnel signals; a deal saved before the oldest signal read stays as saved.
- **One cold signal per deal.** A second quote on the same deal going cold is followed up and raised by the rule, but no second signal is kept.

## Not connected

**Consults.** The [appointment desk](appointment-desk.md) lists kept custom and bridal consults with no quote or sale since. When the funnel already follows up the same customer (a quote with no answer, a custom inquiry with no quote), the desk names the funnel's follow-up and leaves it to the funnel on the money list and in the brief, so one piece isn't chased twice. The desk's `prepare` list values an upcoming consult with an open quote at the quote × the funnel's `quoteClose`.

When nothing that feeds the funnel is connected (lead forms, a phone system, booking, messages, or a system with quotes and custom orders: custom forms, DocuSign, QuickBooks, Xero or HubSpot), and no quote or custom order was recorded by hand, `GET /v1/custom/funnel` shows every figure as `null` and says "Custom deals: not connected" with what would feed it, not 0 quotes ([Not connected, never 0](coverage.md)). A connected one that hasn't finished a sync says "connected, not synced yet". The route returns the feed's `coverage`.

## Code

- [`packages/retail/src/departments/custom-orders.ts`](../packages/retail/src/departments/custom-orders.ts): the quote events, `readQuotes`, `foldMirroredQuotes` and the quote follow-up rule.
- [`packages/core/src/system-quotes.ts`](../packages/core/src/system-quotes.ts): `systemQuoteEvents` and `systemQuoteRemoved`, the quote events every connector writes, and `isSystemQuoteId`.
- The connectors' own reads: [`quickbooks/normalize.ts`](../packages/connectors/src/quickbooks/normalize.ts) (estimates, invoices made from them and the payments on those), [`xero/normalize.ts`](../packages/connectors/src/xero/normalize.ts) and [`hubspot/normalize.ts`](../packages/connectors/src/hubspot/normalize.ts).
- [`packages/retail/src/custom-funnel.ts`](../packages/retail/src/custom-funnel.ts): `detectCustomDeals`, `customFollowUps`, `buildCustomFunnel`, `briefCustomFunnel` and `asksCustomFunnel`, pure functions from what was read.
- [`packages/server/src/custom-funnel.ts`](../packages/server/src/custom-funnel.ts): `createCustomFunnel`, which reads and saves the deals and keeps the cold signal, and `customFunnelContext`.
- [`packages/core/src/custom-funnel.ts`](../packages/core/src/custom-funnel.ts), [`packages/store-postgres/src/custom-funnel.ts`](../packages/store-postgres/src/custom-funnel.ts) and [`supabase/migrations/20261220000001_custom_deals.sql`](../supabase/migrations/20261220000001_custom_deals.sql): the deals and their stores.
