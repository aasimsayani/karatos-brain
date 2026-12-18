# The lead desk

A jewelry store loses sales when a new inquiry sits unanswered: a custom design request from the website, an Instagram message about a ring in the window, a missed call. The lead desk keeps every new inquiry as a **lead**, starts a reply clock on the store's own hours, and says which leads are waiting, which are past due, which have gone quiet and which turned into a sale.

It is worked out from what the instance already ingests. There is **no new vendor scope and no new connector permission**. KaratOS **drafts nothing and sends nothing** to a customer here: it reads and reports. The only thing a person can change is the instance's own record, by closing a lead.

## Where leads come from

| Inquiry | Read from | Connectors that send it today |
| --- | --- | --- |
| A message from a customer | `communication.message_logged` with direction inbound or received, through the `customer.touch` signal [customer matching](departments/README.md#customers-waiting-on-a-reply) keeps | Meta (Messenger, Instagram, WhatsApp), Gmail, IMAP email, Microsoft Outlook, Quo (OpenPhone), RingCentral, Twilio, Gorgias, Attentive |
| A website form | `forms.submission_received` | Custom forms (signed website forms and Typeform) |
| A missed call | `communication.call_logged`, inbound, with `missed: true` | Twilio and the phone systems that mark missed calls |
| An appointment the customer booked | `appointment.booked` (not cancelled) | Acuity, Calendly |

Each one resolves to a customer through the keyed references the connectors already write, linked the way the awaiting-reply rule links them: a form, an Instagram message and a text from the same person are one customer when any record (a Shopify or Klaviyo profile, a form, a booking, a payment) names those references together. A lead stores that customer only as a reference, such as `form_customer:3f…`. No name, email address, phone number or message text is ever kept; connectors never keep message text in the first place.

Email from an address nothing else says is a customer (no profile, form, booking or purchase) is left out, as the awaiting-reply rule does, since email alone also brings newsletters, receipts and vendors.

### When an inquiry is a new lead

A customer's inquiry starts a new lead when their conversation with the store has been quiet for `LEAD_NEW_AFTER_DAYS` (30 days, either way), or when their last lead was won. Otherwise it is part of the lead already open, which counts it in `inquiries` and adds its system to `sources`. A customer answering a conversation the store started (a pickup reminder, say) isn't a new inquiry. Leads first seen more than 60 days ago are no longer worked out; saved ones stay, and an open one that old is closed as aged out.

### What a lead is about

Message text is never kept, so the kind comes from what forms, bookings and orders do keep. The rules, tried in this order, the first that any of the lead's inquiries meets wins, and the lead says which one in `kindReason`:

1. A form's stated kind: `custom_order_request` is **custom design**, `repair_intake` is **repair**.
2. A booking's kind: custom design, repair or appraisal as booked; bridal is a **purchase question**.
3. A word in a form's item type or a booking's name: *apprais, valuation, insurance* is **appraisal**; *repair, resiz, sizing, solder, prong, restring, fix, broken, watch battery, clean* is **repair**; *custom, design, bespoke, cad, remake, redesign, reset* is **custom design**; *engagement, bridal, wedding, price, availability, in stock, gift, buy, purchase* is a **purchase question**. Words are matched as plain text, never as patterns.
4. A form that gave a budget is a **purchase question**.
5. Anything else is **other**. A lead of messages alone is always other, since nothing says what it is about.

## Where a lead stands

| Status | When |
| --- | --- |
| `waiting` | Nobody has answered yet. `pastDue` is true once `replyDueAt` has passed |
| `replied` | The store answered on any channel (a message or a call that was picked up), or the customer booked an appointment themselves. A customer who writes again after the store's answer is shown in `awaitingAnswerSince` |
| `gone_quiet` | The store spoke last and the customer hasn't written for `LEAD_QUIET_DAYS`. `followUp` suggests what to do; KaratOS doesn't send it |
| `won` | A sale (`sale.completed`), a custom order (`custom_order.created`), a paid charge (`payment.charge_updated`, a deposit) or a paid or part-paid order (`order.updated`, Shopify's `PAID` or `PARTIALLY_PAID`) from the same customer came in after the lead started and within 90 days. `won` names the record and what it came to |
| `closed` | A person closed it, or 30 days passed with no word either way after the store replied (`closedBy: "auto"`) |

A person's close stands until the customer buys, which wins the lead all the same.

### The reply clock

A new lead's first reply is due `LEAD_REPLY_TARGET_HOURS` (2 by default) of the store's **open hours** after it was first seen. Open hours come from [`STORE_HOURS`, `STORE_CLOSED_DATES` and `STORE_TIME_ZONE`](deployment/instances.md#store-hours), the same hours the awaiting-reply rule counts, so a form sent at 17:30 on a Saturday with the store closed Sunday is due at 11:30 on Monday. `waitingBusinessHours` and `firstReplyBusinessHours` count open hours too. A lead that started with the customer booking a time has no reply clock.

The first time a lead goes past due, the desk adds one `lead.past_due` signal for it (subject `lead:<id>`, observed at the time it went past due, citing the events behind the lead), readable at `GET /v1/signals?kind=lead.past_due`. It is added once per lead, across restarts.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `LEAD_REPLY_TARGET_HOURS` | `2` | Open hours, 1 to 72, from first seen to the first reply's due time |
| `LEAD_QUIET_DAYS` | `3` | Days, 1 to 29, without a word from the customer after the store answered before a lead has gone quiet |

Both are plain settings checked when the instance starts. The desk reads signals the clienteling department extracts, so it needs clienteling on (it is unless `ENABLED_DEPARTMENTS` leaves it out). Wins from sales and custom orders need the sales and custom orders departments.

## Reading it

Every route needs the instance API key; the support key gets 403.

- `GET /v1/leads?status=waiting,gone_quiet&limit=50` lists leads, latest first seen first, with `summary` (counts by status, the past-due, waiting and gone-quiet lists and the text the brief shows) and `settings`. `status` is one or more of `waiting`, `replied`, `gone_quiet`, `won` and `closed`; `limit` is 1 to 200, 50 by default.
- `GET /v1/leads/:id` is one lead.
- `POST /v1/leads/:id/close` with `{"actor": "Sam", "note": "Bought in store"}` closes a lead in the instance's own record. Nothing is sent to anyone. Closing a closed lead changes nothing; a won lead can't be closed (409).

Each lead has `id`, `customerRef`, `knownCustomer`, `priorSpendCents`, `source`, `channel`, `sources`, `kind`, `kindReason`, `status`, `statusReason`, `firstSeenAt`, `inquiries`, `replyDueAt`, `firstReplyAt`, `firstReplyBusinessHours`, `pastDue`, `waitingBusinessHours`, `lastCustomerAt`, `lastStoreAt`, `awaitingAnswerSince`, `followUp`, `won`, `closedAt`, `closedBy`, `closeNote`, `pastDueSignaledAt`, `eventIds` and `updatedAt`.

The leads also appear:

- in the [daily brief](daily-brief.md), as a **Leads** section (`brief.leads`) before "Waiting on you", as the desk stood when the brief was built;
- in [ask](ask.md): "What leads are waiting?" or "Any new inquiries?";
- as the `leads` [task kind](sessions-and-tasks.md#allowed-kinds);
- to the [agent runtime](agent-runtime.md): a Slack request that mentions leads or inquiries gets the desk's summary beside it, so an agent answers "what leads are waiting?" from the desk.

## How it runs

Leads are worked out from the signals each time they are read, and after each sync round and every 15 minutes, so a lead goes past due without anyone asking. They are kept in the `leads` table (row-level security by organization, like every table), one row per lead with the lead as JSON. A refresh saves only the leads that changed.

## Limits

- Message text is never kept, so a lead of messages alone is of kind other. A form, a booking or a later order says more.
- A missed call is a lead only when the phone system marks it missed (`missed: true`), as Twilio's connector does.
- Two references are one customer only when some record links them. A customer who writes on Instagram and later fills in a form with an email address nothing links to Instagram is two leads.
- A purchase wins a lead only when it names the customer (a Shopify order with a customer, a Stripe charge with a linked customer). A cash sale with no customer can't, so close that lead by hand.

## Code

`packages/retail/src/lead-desk.ts` (the signals, the rules and the summary), `packages/core/src/lead-desk.ts` (the lead and the store), `packages/store-postgres/src/lead-desk.ts` and `supabase/migrations/20261218000003_lead_desk.sql` (Postgres), and `packages/server/src/lead-desk.ts` (the running desk).
