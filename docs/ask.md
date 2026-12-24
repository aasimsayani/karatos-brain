# Asking the instance

You can ask an instance a question in plain words, such as "what sold this week?" or "which payouts are late?". It answers only from the data it has synced. Every number in the answer names the events it was counted from and the systems that sent them. The instance never estimates a missing figure. If it has nothing for the question, it says so in words instead of showing zeros.

## What you can ask

| Ask about | For example | Answered from |
| --- | --- | --- |
| Sales | "What sold this week?", "How much did we make yesterday?", "Refunds last month" | `sale.completed` and `sale.returned` events dated in the period: sales, gross, refunds and net, by channel and by system. These are the same figures the [daily brief](daily-brief.md) counts |
| Sales pace | "How are online sales today?", "Are we on pace?", "Any abandoned checkouts?", "What are the best sellers?" | The [sales pace](sales-pace.md) report for the day the question names, today by default: today and this week against normal and last year, by channel, what can be recovered, and the best sellers. A longer period is answered for its last day, and the answer says so |
| Payouts | "Which payouts are late?", "Did the Stripe deposit come in?" | Open findings of the `finance.payout-match` rule: payouts that are late, never paid out, paid short, still pending, failed or have no record |
| Stock | "What's low on stock?", "Do the inventory counts agree?" | Open findings of `inventory.reorder` (low on stock), `inventory.stock-agreement` (counts that disagree between systems) and `inventory.selling-out` (strong sellers about to sell out, from [product performance](product-performance.md#the-selling-out-rule)) |
| Money list | "What should we do today to make money?", "Money list", "Who should we call today?", "Any quick wins?" | The [money list](money-list.md) for today: the top 10 actions most likely to bring in revenue, each with its customer, why, an expected value and its formula, urgency, a next step and the events it rests on. The count and the expected value of the whole list are cited facts. A period in the question doesn't change it, and the answer says so |
| Custom deals | "How are custom deals converting?", "Which quotes need a follow-up?", "Any quotes expiring soon?" | The [custom deal funnel](custom-funnel.md): the last 30 and 90 days against the period before, inquiry to quoted to accepted to deposited to delivered, median days between steps, the average quote and deposit share, by lead source, and the follow-ups with their values and next steps. A question asking what to follow up starts with the follow-ups. Custom inquiries, deals won, won value and the follow-ups' count and value are cited facts. A period in the question doesn't narrow it, and the answer says so |
| Reviews | "How are our reviews?", "Which reviews need a reply?", "Who should we ask for a review?" | The [review desk](review-desk.md): the last 30 and 90 days against the period before, overall and by platform, with the average rating and its trend, the share of 1 and 2 star reviews, the median time to reply, reviews still unanswered and reviews per 100 orders, then the reviews to reply to (each with a draft) and the happy customers to ask. A question about replies starts with the reply list, one about who to ask with the ask list. Reviews in the last 30 days, the average rating (`unit: "stars"`), reviews to reply to and customers to ask are cited facts. "Review" alone, as in "review my findings" or "flagged for review", isn't a review question. A period in the question doesn't narrow it, and the answer says so |
| Appointments | "Who's coming in today?", "How do consultations convert?", "Any no-shows this week?" | The [appointment desk](appointment-desk.md): who is coming in over the next 7 days and what the store's records say about each, consult outcomes over the last 30 and 90 days against the period before (booked, kept, no-shows, cancelled, rescheduled, conversion to a sale or quote and the average sale after a kept consult, by type and booking source), and the consults to rebook, follow up and prepare for, with their values and next steps. A question naming one day ("today", a date) lists that day's bookings; one about who is coming leads with the upcoming list and who to prepare for. Appointments in the period, bookings, kept and no-shows over the last 30 days and the average sale are cited facts. It comes before the custom deal funnel, so "how do custom consults convert?" is about consults, but a question about syncing or about leads ("which leads came in from bookings?") stays where it was |
| Audiences | "Who should we email?", "Which customers should we win back?", "Who should we text this week?", "Show our segments" | [Audiences](audiences.md): the store's own customers in eight campaign segments (lapsed best customers, bridal follow-on, anniversaries and occasions in the next 30 days, back-in-stock wish lists, viewed but not bought, repair customers who've never bought, first-time buyers 30 to 90 days ago), each with its size, estimated value, campaign theme, best send window and how later campaigns to it did. Each segment's size and value are cited facts. The answer carries the segments without their members, so it names no customer. It comes after the review desk, so "who should we ask for a review?" stays there, and a question about syncing or leads stays where it was. KaratOS sends nothing |
| Leads | "What leads are waiting?", "Any new inquiries?" | The [lead desk](lead-desk.md) as it stands now: new inquiries past their reply time, waiting, and gone quiet, each citing the events behind it |
| Lead scorecard | "How are we doing on leads?", "What's our lead conversion?", "How fast do we reply to inquiries?" | The [lead scorecard](lead-desk.md#the-scorecard): the last 28 days against the 28 before, the slowest channel and the best-converting source, by channel and kind, and last week. Leads in, leads won and won revenue are cited facts. A period in the question doesn't narrow it, and the answer says so |
| Marketing return | "Is our advertising working?", "Which ads bring sales?", "What's our ROAS on Meta?", "What's our cost per lead?" | [Marketing return](marketing-return.md): for the last 7 and 28 days against the period before, ad spend, the orders and revenue the store traced to each channel and campaign, ROAS and cost per order, beside what each platform reports, with the best and lowest return, spend with no sales and sharp drops. Ad spend, orders traced to ads and their revenue are cited facts. A period in the question doesn't narrow it, and the answer says so |
| Product performance | "Which products should we push?", "What's selling online?", "Which pieces convert best?", "Which product pages need fixing?" | [Product performance](product-performance.md): for the last 7 and 28 days against the period before, each piece's views, add-to-cart and purchase rates, units and revenue beside Google Analytics' figure, stock and days of cover, by category and metal, with the pieces to push, the pages to fix, the strong sellers to restock and the dead weight, each with an estimate and a next step. Product views, GA4 purchases, online units and online revenue are cited facts. A period in the question doesn't narrow it, and the answer says so. "Which pieces are low on stock?" and "what should we restock?" stay stock questions |
| Catalog gaps | "What's not on the website?", "Which pieces should we list online?", "What's sold out online?", "Which listings are missing photos?" | [Catalog gaps](catalog-gaps.md): pieces in stock but not online, sold out online but in the case, listed with gaps, and online but not in stock anywhere, each with why, a next step and a value, with totals at retail and at cost. The four counts and the stock with a gap at retail are cited facts. Needs both a website store and a point of sale or inventory system; with either not connected it says which. "Which products should we push?" stays product performance, and stock and sync questions stay where they were |
| Customers waiting | "Who is waiting on a reply?", "Any missed calls?" | Open findings of `clienteling.awaiting-reply` and the missed-call rule |
| What's waiting on you | "What's waiting on me?", "Open recommendations" | Every open recommendation, highest dollar impact first |
| Sync health | "Is everything syncing?", "Which connectors failed?" | The sync runner's last result for each connector: failed, stale (more than 24 hours old), not run yet, or turned on but not syncing |
| How to do or find something | "How do I connect Shopify?", "Where is the UPS tracking numbers file set?" | [Documentation search](doc-search.md): the three passages of the docs and the integration catalog closest to the question, each naming the document, heading and version it came from |
| Finding one of the business's files | "Find the document about appraisal pricing", "Which spreadsheet has the gold prices?", "Do we have a consignment agreement file?" | [Business file search](file-search.md): up to five of the business's files from its file connectors closest to the question, each with its kind, system, folder, modified day, link and reference |

A finding is open when nobody has accepted, rejected or overridden its latest raising in the last 14 days, as in the daily brief. Findings come from the latest reasoning run, so a finding can only be as recent as that run. The instance reasons on its own after each sync round that brings new events, before the daily brief and at least hourly (see [scheduled reasoning](deployment/instances.md#scheduled-reasoning)), and `POST /v1/reason` still runs it on demand. Answers about findings, and the sync health answer, end by saying when the findings were last refreshed, or that the last run failed, that none has run yet, or that scheduled reasoning is off. A `POST /v1/reason` call counts as a refresh like a scheduled run, and after a restart the last run in the database does.

Any other question gets "I can't answer that yet", with the list above.

## How a question is understood

The instance matches a question to one of the answers above by its words. No language model is involved: the repository has no model client, so none was added. The words are tried in this order, and the first match wins: the custom deal funnel, the lead scorecard, sync, marketing return, product performance, the money list, payouts, leads, replies, stock, sales pace, recommendations, sales. Sales pace takes "pace", "on track", "abandoned", "checkout", "cart", "recover", "best sellers", "movers" and "lapsed", and "how are sales" or "how are online sales" in any tense, so "how are sales?" gets the pace and "what sold today?" the sales figures. So "how are sales and payouts?" is answered as a payouts question. The lead scorecard takes a question that names leads or inquiries and also asks how the store is doing with them: "doing", "score", "scorecard", "convert", "conversion", "performance", "stats", "metrics", "win rate", "close rate", "response time", "reply time", "how fast", "how quickly" or "turn into". So "how are we doing on leads?" gets the scorecard and "what leads are waiting?" the desk. Marketing return takes a question naming ads, advertising, marketing, a campaign, UTMs, ROAS, return on ad spend, ad spend or a cost per order, lead, sale or acquisition, as whole words, so "which ads bring sales?" gets marketing return and "is Google Ads syncing?" the sync answer. The money list takes "money list", "make money", "bring in money" or "bring in revenue", "drive sales", "money on the table", "revenue opportunities", "sales opportunities", "who should we call" (or contact, or reach out to) and "quick wins", so "what should we do today to make money?" gets the list, not the open recommendations or today's sales; a question that also names ads or marketing gets marketing return. The custom deal funnel takes a question that names quotes, quoting or proposals, or the funnel, or that names custom, bespoke, engagement, commissioned or made-to-order work together with deals, the pipeline, converting, a close or win rate, winning, how it is doing, following up, deposits or signing, unless it asks whether something is syncing; so "how many custom deposits came in?" gets the funnel and "did Stripe's deposit come in?" payouts. Ask about one thing at a time.

A question that starts "how do I", "how can we", "how to", "where is", "where do I", "which setting" or the like asks how to do or find something, so it is answered from the documentation, whatever else it mentions, unless it names a period: "how do I see what sold yesterday?" is still a sales question. The answer quotes the closest passages with their sources. When nothing in the docs is close, it says so and suggests naming the system or the setting; on an instance without documentation search it says that search isn't set up.

A question that starts with a finding word ("find", "search for", "look up", "locate", "pull up", "show me", "open", "which", "do we have", "is there", after a greeting or "can you" if any) and names a file ("file", "document", "spreadsheet", "sheet", "PDF", "presentation", "deck", "folder", "database", "table", "notes", "contract", "template", "form", "policy", "invoice") is answered from the business's own files, before anything else, whatever period it names: "find the sales report file from yesterday" looks for that file. It searches by the question less its asking words ("find the file about the consignment agreement" searches "consignment agreement") and lists files scoring at least half the closest one. A "where is …" question still goes to the documentation. File search matches names, folders and Sheets cells, and, where `FILE_CONTENT_FETCH` is on, the text inside Dropbox and OneDrive text files, PDFs, Word documents, Excel workbooks and PowerPoint decks, and Notion pages; on an instance without it, the answer says so.

A sales question can name a period. Periods are whole days on the store's calendar, in `STORE_TIME_ZONE` (America/New_York by default):

| You write | It covers |
| --- | --- |
| `today` | Today so far. This is also the default when a sales question names no period, and the answer says so |
| `yesterday` | The day before today |
| `this week`, `week to date` | Monday through today. Weeks start on Monday |
| `last week`, `previous week` | The Monday through Sunday before this week |
| `last 7 days`, `past 30 days`, `past week` | That many days ending today, today included |
| `this month`, `last month` | The 1st through today, or the whole month before |
| `this year`, `ytd` | January 1 through today |
| `in October`, `for February 2024` | That whole month. With no year, a month still to come this year means last year's |
| `2026-11-18`, `November 18`, `18 Nov 2026` | That day. With no year, a day still to come this year means last year's |
| `2026-11-01 to 2026-11-15`, `between 2026-11-01 and 2026-11-03` | Both days and every day between |
| `since 2026-11-10` | That day through today |

The instance won't guess at a period it can't read. It answers with what was wrong in these cases:

- A day that isn't on the calendar, such as 2026-02-30.
- A range that runs backwards.
- A period that starts after today in the store's time zone.
- A period longer than 366 days.
- A date written like 11/12, which could be either November 12 or December 11. Write 2026-11-12 or November 12.

A period that runs past today is read up to today. A store day runs from local midnight to local midnight, so a day is 23 or 25 hours long when the clocks change, and a week across a change is 7 days and an hour more or less. A sale at 11:30 pm Eastern on the 18th is counted on the 18th, even though in UTC it happened on the 19th.

Payouts, stock, customers waiting, recommendations and sync health are answered as they stand now. If one of those questions names a period, the answer says the period didn't narrow it.

## Saying what it doesn't know

- **Nothing synced for the question.** If no event of the kind the question needs has ever synced, the answer is `no_data`. It says "Nothing has synced for that yet" and gives no figures. The kinds are sale events for sales; payout, balance, charge and refund events for payouts; stock counts, receipts and listings for stock; and messages and calls for customers waiting.
- **Nothing open, but data has synced.** For payouts, stock and customers waiting, the answer says nothing is open. It also names the latest record the rules could have used (its event id, system and time), so "none" is backed by a record.
- **A quiet period.** If sales synced before the period but none are dated in it, the answer says so and cites the latest earlier sale. If every sale the instance has comes after the period, the answer is `no_data` for that period.
- **Data it couldn't read.** Retention keeps the fields a sales answer reads when it clears a sale or a return ([durable history](architecture/data-retention.md#durable-history)), so an old period is counted in full. An event whose payload was cleared with nothing kept (before durable history), or that can't be read, isn't counted. Its id is listed under `uncounted` and the answer says the figures are a floor. The same applies past 20,000 sale events in one period: only the first 20,000 are read.
- **A system it couldn't look up.** To cite a finding's systems, the instance looks up the events in the finding's provenance, at most 500 per answer. Any event it couldn't find is shown as "system unknown", and its id is still listed. A dollar figure whose events have no known system isn't stated as a cited fact.
- **Sync results unknown.** If the instance has no sync results, the sync answer says it can't tell rather than reporting that nothing failed.
- **Nothing connected that would count it.** Before a question about sales, pace, leads, the scorecard, customers waiting, the money list, marketing, custom deals, reviews, appointments, audiences or online products is worked out, the instance checks what feeds it ([Not connected, never 0](coverage.md)). With nothing that feeds it connected, the answer is `not_connected` and names the kinds of system ("Orders and sales: not connected: Shopify, point of sale"). With a connected system that hasn't synced yet, it is `not_synced`. Neither gives a 0. When the feed is synced and nothing happened, the answer says it is a real 0 and cites the connected systems. The answer carries the feed's `coverage`.


## Asking

`POST /v1/ask` with `{ "question": "what sold this week?" }`, or `GET /v1/ask?q=what+sold+this+week`. Both need the instance API key. The support key gets 403, because answers contain business data. The route only reads: it doesn't run reasoning or save anything.

```
curl -s https://<instance>/v1/ask \
  -H "authorization: Bearer $KARATOS_API_KEY" \
  -H "content-type: application/json" \
  -d '{"question":"which payouts are late?"}'
```

A question is trimmed and must be 1 to 500 characters. An empty, missing or too long question, a body that isn't JSON, or a body that isn't an object with a string `question` gets 400 with the reason. A body over 8 KB gets 413. Any question that passes those checks gets 200, including one the instance can't answer.

The response is `{ "answer": { ... } }`. The answer has these fields:

- `question`, `intent` (`sales`, `pace`, `payouts`, `stock`, `leads`, `lead_scorecard`, `custom_funnel`, `review_desk`, `appointments`, `audiences`, `marketing_return`, `product_performance`, `catalog_gaps`, `awaiting_reply`, `open_recommendations`, `sync_health`, or null), `timeZone` and `generatedAt`.
- `status`: `answered`, `no_data`, `unsupported` or `unclear_period`.
- `text`: the answer in words. Each number is followed by its citation in brackets, with the first three event ids and a count of the rest. The JSON always has every id.
- `facts`: every number the answer states, each as `{ label, value, unit: "count" | "cents" | "stars", citation: { eventIds, systems } }`. A zero is never listed as a fact. For sales, the facts are the totals and each channel's and system's figures. For findings, they are how many are open, citing every finding's events, and each listed finding's dollar impact.
- `period`, when there is one: `{ label, fromDay, toDay, from, to, days, defaulted }`, where `from` and `to` are the UTC instants the store days cover.
- `sales`, for a sales question: `totals`, `byChannel`, `bySystem`, `uncounted` and `truncated`, in the same shape as a day in the daily brief.
- `findings` and `moreFindings`. Each finding is `{ recommendationId, rule?, kind?, summary, confidence, impact?, createdAt, eventIds, signalIds, systems, degraded }`. `kind` says which kind of finding it is within the answer: `late`, `missing`, `short`, `pending`, `failed` or `unrecorded` for payouts; `low`, `disagree` or `selling_out` for stock; `awaiting_reply` or `missed_calls` for customers. At most 10 are listed, and `moreFindings` counts the rest.
- `pace`, for a sales pace question: the report in the shape [`GET /v1/sales/pace`](sales-pace.md#reading-it) returns.
- `customFunnel`, for a custom deals question: the funnel in the shape [`GET /v1/custom/funnel`](custom-funnel.md#the-report) returns.
- `reviewDesk`, for a reviews question: the desk in the shape [`GET /v1/reviews`](review-desk.md#the-report) returns.
- `appointments`, for an appointments question: the desk in the shape [`GET /v1/appointments`](appointment-desk.md#the-report) returns.
- `audiences`, for an audiences question: the report in the shape [`GET /v1/audiences`](audiences.md#the-report) returns, with every segment's `members` empty.
- `leadScorecard`, for a lead scorecard question: the scorecard in the shape [`GET /v1/leads/scorecard`](lead-desk.md#reading-it) returns.
- `marketing`, for a marketing return question: the report in the shape [`GET /v1/marketing/return`](marketing-return.md#reading-it) returns.
- `products`, for a product performance question: the report in the shape [`GET /v1/products/performance`](product-performance.md#reading-it) returns.
- `catalog`, for a catalog gaps question: the report in the shape [`GET /v1/catalog/gaps`](catalog-gaps.md#reading-it) returns.
- `sync`, for a sync question, in the same shape as the daily brief's.
- `reasoning`, for findings and sync questions when the instance reports it: when the findings were last refreshed, in the same shape as the daily brief's `sync.reasoning`.
- `notes`: anything that qualifies the answer, such as figures being a floor.
- `canAnswer`, for an unsupported question: the list of what can be asked.

## Code

- [`packages/retail/src/ask.ts`](../packages/retail/src/ask.ts) holds `routeQuestion`, which matches a question's words and reads its period, and `answerQuestion`, which turns what the server read into the answer. Both are pure. They reuse the daily brief's sales counting, open-finding and sync helpers and its store-day functions.
- [`packages/server/src/ask.ts`](../packages/server/src/ask.ts) holds `readAnswer`. It reads only what a question needs: the period's sale events through `eventsBetween`, the latest relevant event through `latestEventBefore`, the last 14 days of recommendations and their feedback, and each cited event's system through `getEvent`.
- The route is in [`packages/server/src/app.ts`](../packages/server/src/app.ts). It uses the same time zone, clock and sync results as `GET /v1/brief`.
