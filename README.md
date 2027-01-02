<h1 align="center">KaratOS</h1>

<p align="center"><strong>The operating brain for jewelry businesses, built on an open core.</strong><br>
It reads the systems you already run, sees what none of them can see alone, and hands each department a short list of what to do today, with the evidence behind each item.</p>

<p align="center">
  <a href="https://karatos.app/demo/">Live demo</a> ·
  <a href="https://karatos.app/">Website</a> ·
  <a href="#holiday-pilot-november-2122-2026">Holiday pilot</a> ·
  <a href="https://karatos.app/check/">Check your systems</a> ·
  <a href="docs/integrations.md">Integrations</a> ·
  <a href="docs/roadmap.md">Roadmap</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

### A morning at a store running KaratOS

> **Metals** · Gold is up 6%. Review prices on 140 gold pieces in the case.
>
> **Repairs** · Repair R-1042 is 4 days past the date the customer was promised. Call them today, before they call you.
>
> **Compliance** · A $14,900 sale was paid in cash. File IRS Form 8300 within 15 days.
>
> **Finance** · Cash sales are $1,200 more than the cash deposited this month. Reconcile the drawer.
>
> **Clienteling** · Two callers didn't get through this week and nobody called them back.

Most of these need two systems read together. The gold move comes from a metals price feed and the 140 pieces from the POS. The cash gap needs the POS and the bank side by side. The Form 8300 needs the sale, the payment type and the date. KaratOS reads them as one, and every item links to the exact records behind it, so you can check before you act. *(The numbers are made up. See them live in the [demo store](docs/demo.md).)*

**Who it's for:** independent jewelers with one to five stores, online and hybrid jewelry brands, studios where repairs and custom work carry the business, and the watch dealers, wholesalers and manufacturers who work alongside them. It suits anyone who already runs good systems and still decides by feel, because no one system sees the whole business.

## Why KaratOS

A jewelry store is a showroom, a repair bench, a custom studio, a gold buyer, an appraiser and a back office under one roof, each on its own system or on paper. Money leaks in the gaps:

- **Inventory sits** for a year while gold moves, and nobody reprices or remakes it.
- **Promises slip.** Repairs and custom orders run past the date the customer was given.
- **Cash drifts.** Sales, deposits and card fees never get matched, so true margin is a guess.
- **Deadlines hide.** A cash sale over $10,000 needs a Form 8300 within 15 days, and nobody is tracking it.
- **Customers go quiet.** Anniversaries and wish lists live in a notebook instead of a reminder.

What you get in return:

- **Read-only by default.** KaratOS reads your systems and never changes them unless you turn on a specific action.
- **Your data stays yours.** Each business runs its own isolated instance. On Core it lives in accounts the business owns; on Managed we host it, still walled off from every other client. Someone helping to run an instance can be given a support key that sees its health and sync status, never its records.
- **Gets sharper with every system you add.** POS alone shows what sells. Add the bank and the books, and it shows true margin and cash that never reached the bank.
- **Learns from you.** Every accept, reject and adjustment is kept, so the advice gets better.

<details>
<summary><strong>The question each kind of connection answers</strong></summary>

| When you connect | The question it answers | Why the owner cares |
| --- | --- | --- |
| **Online store and POS** | What sold, where, and what has sat too long? | Aged inventory is cash locked in the case. Seeing it by piece, not by category, is what makes a remake or markdown decision possible. |
| **Payments and processors** | What did each sale really net after fees, refunds and disputes? | A 3% fee on a $4,000 ring is a real cost. Margin is only true once processing is counted. |
| **Bank and card statements** | Did the money that was rung up actually arrive? | Unmatched deposits are the first sign of a drawer problem, a missed payout or fraud. |
| **Accounting** | Do the books agree with the store? | Month-end close stops being a weekend of spreadsheets, and the accountant gets a clean trail. |
| **Metal prices** | What is this inventory worth today, at melt and at retail? | Gold moves weekly. Repricing 140 pieces at the right moment protects margin; buying from the public too close to melt erodes it. |
| **Financing** | Which customers buy bigger when they can pay over time? | Financing lifts average ticket on bridal. Knowing who used it and who was declined shapes the next offer. |
| **Messages, email and calls** | Who asked for what, and did anyone answer? | A missed call about a custom order is lost revenue. Response time is a sales metric. |
| **CRM and marketing** | Which campaigns brought buyers, not just clicks? | Marketing spend gets judged by the sales it brought in, so the owner can repeat what worked and cut what didn't. |
| **Diamond and vendor feeds** | What can I source, and at what cost, for the customer in front of me? | Custom quotes go out the same day, priced from real availability. |

</details>

## What happens when systems are read together

These cross-department plays are built today:

- **Cash at the counter becomes compliance.** Sales records the cash, compliance tracks the Form 8300 deadline and watches for split payments, and finance checks that it reached the bank.
- **A gold price move becomes a pricing review.** Metals sees the spot change, inventory values aged gold pieces at melt, and gold buying flags offers that are too close to melt.
- **An anniversary becomes a sale.** Clienteling knows the date and the customer's wish list, and reaches out only to customers who agreed to marketing.
- **Late invoices become a follow-up list.** Finance reads open invoices from the books, totals what is more than 30 days past due, and lists the customers to call, oldest first.
- **A missed call gets a callback.** Clienteling sees calls and texts and flags callers nobody got back to within the week.

<details>
<summary><strong>More plays, and what comes next</strong></summary>

- **Sell-through drives reorders.** Sales feeds inventory, which recommends reordering what moves and marking down what sits. *(Built.)*
- **A repair pattern becomes a buying decision.** If a style keeps coming back for the same fix, flag the vendor and stop reordering it. *(Next.)*
- **A gold spike becomes a cash plan.** Heavy buying from the public plus a falling price becomes a finance alert. *(Next.)*
- **The owner's judgment teaches the system.** Every accept, reject or override is already stored with what happened next. That history will then tune which advice the system trusts. *(Next.)*

| Systems read | What becomes visible |
| --- | --- |
| POS only | What sold and what sits |
| + online store | Total demand across channels, and which pieces only sell in person |
| + repairs | Which customers come back, and which styles keep breaking |
| + bank statements | True margin after card fees, refunds and metal costs |
| + email and messages | Why customers buy, and what they asked for that you didn't have |

[Why Brain A gets more valuable over time](docs/vision/compounding-value.md) explains each of these and the code behind it.

</details>

## How it works

```
 Your systems (read-only)        One store              Eleven departments         You
 POS, Shopify, payments,   ──▶   every sale, repair,  ──▶  sales, repairs, metals,  ──▶  accept, reject
 bank, books, CRM, calls,        payment and bank line     finance, compliance ...      or adjust
 diamond feeds                   as one record             each with evidence           (it learns)
```

Every piece of data passes through the same seven layers, in order, and none is skipped: ingestion, normalization, signals, memory, reasoning, feedback and documentation. Each recommendation carries a confidence score, its expected impact and links to the events behind it. See [docs/architecture/overview.md](docs/architecture/overview.md).

<details>
<summary><strong>The seven layers</strong></summary>

1. **Event Ingestion:** raw source data becomes an immutable, validated event with an idempotency key. Invalid input is dead-lettered with the failing field, never dropped.
2. **Entity Normalization:** events map onto canonical entities: customer, product, order, payment and supplier.
3. **Signal Extraction:** typed observations derived from entities, traceable back to their events.
4. **Memory + State:** durable storage for events, entities, signals and decisions.
5. **Reasoning:** recommendations with confidence, expected impact and provenance.
6. **Feedback + Learning:** human accept, reject or override decisions are recorded as first-class signals.
7. **Documentation:** reasoning checks the current docs and marks itself *degraded* when they are stale.

</details>

<details>
<summary><strong>The thirteen departments, with an example from each</strong></summary>

Retail jewelry departments are built today, and two manufacturing departments: bench jobs and production planning.

| Department | What it watches | Example recommendation |
| --- | --- | --- |
| Sales and POS | Every sale and return, in store and online | "RING-14K-001 has been returned 3 of 8 times. Check its sizing and photos before restocking." |
| Inventory and merchandising | What's in the cases, what sells, what sits | "This pendant has sat for 290 days. It's worth $410 at today's gold price if you remake it." |
| Clienteling | Birthdays, anniversaries, wish lists, lifetime value | "Ana's anniversary is in 12 days, and her wish list has the emerald band." |
| Repairs and service | Every ticket from intake to pickup | "Repair R-1042 is 4 days past its promised date. Call the customer today." |
| Custom orders | Design to delivery, deposits and deadlines | "Custom order C-88 is due in 5 days but is still in CAD." |
| Appraisals | Insurance, estate and resale appraisals | "This insurance appraisal is 4 years old. Offer an update." |
| Buying and memo | Vendors, purchase orders, consignment goods | "Memo goods from Vendor X are due back in 6 days. Pay for what sold, and return the rest." |
| Metals and gold buying | Spot prices and buying from the public | "Gold is up 6%. Review prices on 140 gold pieces." |
| Marketing | Campaigns measured by the sales they bring | "The Mother's Day email returned 7x. Repeat it." |
| Finance | Bank activity against what the store took in | "Cash sales exceed cash deposits by $1,200 this month. Reconcile the drawer." |
| Compliance | Cash reporting, anti-money-laundering checks, secondhand-dealer rules | "$11,000 in cash came in for one sale. File IRS Form 8300 within 15 days." |
| Bench jobs | Design, casting, stone setting, finishing and quality control, with metal in and out | "Job J-1 has been in casting for 6 days with Ana, past the 4-day limit." |
| Production planning | Labor and metal cost per piece, shop-wide metal loss trends, and open work against the bench's hours | "Metal loss on 14K gold is rising: 3% of the 50.00 g issued in the last 30 days didn't come back, up from 1%." |

Check the linked records before acting. Compliance items are reminders for the owner, not legal advice.

Turn on only the departments the business runs, with one setting:

```bash
# A full-service retail store
ENABLED_DEPARTMENTS=            # empty means every retail department

# A repair-focused shop
ENABLED_DEPARTMENTS=sales,repairs,clienteling,compliance

# An online-only brand
ENABLED_DEPARTMENTS=sales,inventory,marketing,finance
```

A department turned on later reads everything already in memory, so it is useful on its first day. The [departments guide](docs/departments/README.md) lists every rule, threshold and event.

</details>

## Check a store's systems

Every jeweler runs a different mix of systems, so the first question is always "what does KaratOS do with mine?". It answers that before the first call.

- **On the website:** [karatos.app/check](https://karatos.app/check/). A store owner types what they run and sees which systems KaratOS reads on day one, which cross-system plays work, and what is worth adding. It runs in the browser; nothing typed is sent anywhere.
- **For onboarding:** `npm run assess` takes the systems a store named, its storefront's address, or both. It reads the storefront's public home page for the tools it loads (39 fingerprints, such as Shopify, Klaviyo, the Meta and TikTok pixels and Afterpay) and the marketplaces it links to, then writes a report and a first `instance.env` with no secrets in it.

```bash
npm run assess -- --systems "Square, QuickBooks, Quo, Instagram" --url examplejewelers.com --out ./onboarding
```

The report sorts every system into one of seven tiers (ready, built and waiting on its first live check, through its exports, needs a partnership, to build, set aside, not on the map), lists each built connector's settings by name, works out which of 14 plays the stack can run now or once a connector lands, and orders the spin-up: system of record first, then money, then everything that explains it. Systems without a connector of their own come in through their exports on day one where a built file route can carry them. See [docs/stack-assessment.md](docs/stack-assessment.md).

### Grown from a live store

KaratOS is built alongside a working jewelry business, and what that store takes on shapes what comes next. Recent additions that came straight from it:

- **Selling on more channels.** A store on its own site, Etsy, TikTok Shop and live shows needs each channel priced after its fees, so "price each channel after its fees" is now a play the assessment checks for, alongside live-selling recaps.
- **New ad and content channels.** ChatGPT Ads and Metricool are on the map, so ads bought in ChatGPT can be judged by the sales they bring, like Google, Meta and TikTok ads.
- **Working from Slack.** Owners ask KaratOS questions and approve its actions with `/karatos`, and agents answer @mentions and hand work to each other ([docs/slack-agents.md](docs/slack-agents.md)).
- **Live updates.** Vendors' webhooks land at `/v1/webhooks/<integration>`, signed and replay-safe, and prompt an early sync ([docs/webhooks.md](docs/webhooks.md)).

## What's built

**An honest note:** every integration below is built and tested against recorded vendor responses or mocks made from the vendor's own docs. None has run against a live client account yet. The first pilot stores will be the first live runs, and the trade systems that need a store's own account (IDEX, Nivoda, Stuller, GIA, RapNet) turn on with the first pilot that has one.

### Built so far

<details>
<summary><strong>Every system KaratOS can read today, and the departments it feeds</strong></summary>

The table is generated from the [integration catalog](docs/integrations.md), so it names exactly what is built.

<!-- connected:start -->
<!-- Generated from the integration catalog by npm run progress:write. Edit the catalog, not this block. -->

| System | What the business gets | Feeds |
| --- | --- | --- |
| Shopify | Imports five years of orders, refunds and fulfillments, then keeps them current as orders change | Sales, Inventory, Clienteling, Marketing |
| Inventory and POS systems | Imports item lists, stock counts, customer lists and sales from any POS that exports CSV | Sales, Inventory, Clienteling, Marketing, Repairs, Bench |
| Stripe | Imports five years of charges, refunds, disputes and payouts, then keeps them current from Stripe's events | Sales, Finance, Clienteling |
| Chase business bank accounts and credit cards | Imports six years of Chase business checking, savings and credit card activity from CSV downloads, PDF statements or both | Finance, Compliance |
| Bank and credit card statements (any bank) | Imports six years of bank and credit card transactions from any bank's CSV exports or PDF statements | Finance, Compliance |
| HubSpot | Imports five years of contacts, companies, deals, tickets and logged calls, emails, meetings, notes and tasks | Clienteling, Sales, Marketing |
| Monday.com | Imports five years of items from every board you can see, such as custom orders, repairs and production jobs, then keeps them current | Repairs, Custom orders, Sales |
| Custom forms | Imports five years of appointment requests, repair intake and custom order requests from Typeform, then keeps them current | Clienteling, Repairs, Custom orders |
| Gmail | Imports five years of mail metadata from one mailbox: who wrote to whom, when, which thread and which labels | Clienteling, Buying, Custom orders |
| Google Workspace and Drive | Imports the names, types, folders, sizes and edit times of the files in the folder the business shares, then keeps up with every change | Finance, Compliance |
| Slack | Imports five years of messages and threads from the channels the KaratOS app is invited to, and nothing else | Sales, Repairs, Custom orders |
| Instagram DMs, Facebook Messenger and WhatsApp Business | Imports the latest 20 messages of every Messenger and Instagram conversation from the last five years, then keeps them current | Clienteling, Marketing, Sales |
| Lightspeed Retail | Imports five years of sales and returns from every outlet, with every product, stock level and customer, then keeps them current | Sales, Inventory, Clienteling, Repairs |
| Lightspeed Retail R-Series | Imports five years of sales and refunds from every shop, with every item, stock level and customer, then keeps them current | Sales, Inventory, Clienteling, Repairs |
| Square | Imports five years of orders, payments and refunds from every location, then keeps them current | Sales, Inventory, Clienteling, Repairs |
| Clover | Imports five years of Clover orders, payments and refunds, then keeps them current as they change | Sales, Inventory, Clienteling, Repairs |
| WooCommerce | Imports five years of orders and refunds and the whole catalog, then keeps them current | Sales, Inventory, Clienteling, Marketing |
| BigCommerce | Imports five years of orders, refunds, products and customers, then keeps them current | Sales, Inventory, Clienteling, Marketing |
| Wix | Imports five years of orders and the whole catalog, stock and contact list, then keeps them current | Sales, Inventory, Clienteling, Marketing |
| RapNet and the Rapaport Price List | Reads the Rapaport Price List for round and pear diamonds every week it is published | Buying, Inventory, Appraisals, Wholesale |
| IDEX Online | Reads the diamonds the business offers from the IDEX network, with grades, measurements and its own asking prices | Buying, Inventory, Appraisals, Wholesale |
| Nivoda | Reads the diamonds a saved Nivoda search finds, with grades, measurements and prices | Buying, Inventory, Appraisals, Wholesale |
| Stuller | Reads every Stuller invoice from the last five years, with its lines, totals, status and tracking number | Buying, Custom orders, Inventory, Repairs |
| GIA Report Results | Confirms each GIA certificate number the business holds, with shape, carat weight, color, clarity, cut and proportions | Appraisals, Inventory, Buying |
| nFusion Solutions metals feed | Keeps gold, silver, platinum and palladium spot prices current from nFusion, in dollars per troy ounce | Metals, Buying |
| Metals-API | Keeps gold, silver, platinum and palladium spot prices current, in dollars per troy ounce | Metals, Buying |
| Birdeye | Imports five years of reviews from every site Birdeye gathers them from, then every new or changed review | Marketing, Clienteling |
| Klaviyo | Imports every profile, list, segment, campaign and flow, then keeps them current | Marketing, Clienteling |
| Attentive | Takes each email and text sign-up and unsubscribe as it happens, as the same consent change Klaviyo gives | Marketing, Clienteling |
| Twilio | Imports five years of the store's texts, WhatsApp messages and calls: who, when, which line and how each one ended | Clienteling, Repairs, Marketing |
| QuickBooks Online | Imports six years of invoices, bills, payments and journal entries, with the chart of accounts, customers and vendors | Finance, Compliance |
| Xero | Imports six years of invoices, bills, credit notes, payments, bank transactions and manual journals, with the chart of accounts and contacts | Finance, Compliance |
| Plaid | Imports up to two years of bank and card transactions from a bank linked through Plaid | Finance, Compliance |
| Authorize.net | Imports five years of settlement batches and the card and eCheck transactions in them, then keeps them current | Sales, Finance |
| Affirm | Imports five years of Affirm financed orders, refunds, disputes and daily settlements, then keeps them current | Sales, Finance |
| PIRO | Imports five years of PIRO manufacturing jobs: status, stage, style, order number, metal, dates and weights | Manufacturing, Inventory, Wholesale |
| Microsoft Dynamics 365 Business Central and Dynamics NAV | Imports every item, customer and vendor and five years of sales invoices, credit memos and purchase invoices, then what changed on each sync | Finance, Inventory, Buying, Wholesale, Sales |
| Acumatica JewelShop | Reads every stock item with what each warehouse has on hand, on every sync | Inventory, Buying, Manufacturing, Wholesale |
| EDI with retail partners (X12 850, 855, 856, 810, 846, 852) | Imports two years of purchase orders (850), inventory reports (846) and sell-through (852) from retail partners | Inventory, Sales, Wholesale |
| Calendly | Imports two years of appointments and the year ahead, such as bridal consultations, repair drop-offs and pickups, then keeps them current | Clienteling, Custom orders, Repairs |
| Acuity Scheduling | Imports two years of appointments and the 90 days ahead, such as bridal consultations, repair drop-offs and pickups | Clienteling, Custom orders, Repairs |
| Avalara AvaTax | Imports five years of sales tax for every sale, return and purchase, then keeps it current as transactions are committed, voided or adjusted | Compliance, Finance |
| TaxJar | Imports five years of the sales and refunds recorded in TaxJar, from each source named, then the last 31 days again on each sync | Compliance, Finance |
| FinCEN Form 8300 cash reporting | Imports five years of Form 8300 filings: date filed, sales covered, cash, and the BSA Tracking ID or BSA ID | Compliance |
| Refiner and scrap settlement statements | Imports five years of refiner and scrap settlements: lots, metals, weights, assays, metal credited and fees | Metals, Finance |
| Gusto | Imports three years of processed payrolls with their gross pay, taxes, benefits and company debit | Finance, Compliance |
| Mailchimp | Imports every audience and subscriber, and five years of sent campaigns with their reports, then keeps them current | Marketing, Clienteling |
| Google Analytics 4 | Imports two years of daily website sessions, users and new users by channel and by source and medium, then keeps them current | Marketing, Sales |
| Google Ads | Imports two years of daily spend, impressions, clicks, conversions and conversion value for every campaign, then keeps them current | Marketing |
| Meta Ads | Imports two years of daily Facebook and Instagram ad spend, reach, clicks and purchases for every campaign, then keeps them current | Marketing |
| Google Business Profile | Imports two years of Google reviews for every location, then the new and edited ones on each sync | Marketing, Clienteling |
| Etsy | Imports five years of Etsy orders, then reads every order changed since the last sync | Sales, Inventory, Marketing |
| eBay | Imports the two years of eBay orders that eBay keeps, then reads every order changed since the last sync | Sales, Inventory |
| Formlabs 3D printing | Imports a year of print runs, then the runs made in the last few days on each sync | Custom orders, Manufacturing |
| Microsoft 365 Outlook mail and calendar | Imports five years of the mailbox's Inbox and Sent Items, then keeps up with every new, changed and removed message | Clienteling, Buying, Custom orders, Repairs |
| Any other mailbox (IMAP) | Imports five years of mail metadata from INBOX and Sent on any IMAP mailbox: who wrote to whom, when and which thread | Clienteling, Buying, Custom orders, Repairs |
| Microsoft Teams | Imports five years of one team's channel messages and replies, then keeps up with every new, edited and deleted one | Sales, Repairs, Custom orders |
| RingCentral | Imports two years of calls, texts and voicemail on the store's RingCentral line, then rereads the last day on each sync | Clienteling, Repairs, Sales |
| Quo (formerly OpenPhone) | Imports two years of calls and texts on every Quo line, then rereads the last day on each sync | Clienteling, Repairs, Sales |
| Zoom | Imports six months of the account's past meetings, then the last two days again on each sync | Clienteling, Custom orders, Sales |
| Gorgias | Imports five years of helpdesk tickets and every message on them, then reads only the tickets that changed on each sync | Clienteling, Sales, Repairs |
| Zendesk | Imports five years of helpdesk tickets and customers, then reads only what changed on each sync | Clienteling, Sales, Repairs |
| Yotpo reviews and loyalty | Imports five years of product and store reviews, then the reviews changed in the last two days on each sync | Marketing, Clienteling |
| Judge.me | Imports five years of product and store reviews, then the reviews posted or changed in the last two days on each sync | Marketing, Clienteling |
| Smile.io | Imports five years of loyalty customers and points transactions, then reads only what changed on each sync | Marketing, Clienteling |
| Trustpilot | Imports five years of Trustpilot reviews, then rereads the last 30 days each sync so replies and edits show up | Marketing, Clienteling |
| Pinterest | Imports every Pin the store has made, with its title, the page it links to and its 90-day and lifetime metrics | Marketing, Sales |
| TikTok | Imports every public video the store posted in the last two years, with its title, link, length and views, likes, comments and shares | Marketing |
| TikTok Ads | Imports two years of daily TikTok ad spend, impressions, reach, clicks and purchases for every campaign, then keeps them current | Marketing |
| Pinterest Ads | Imports the 90 days Pinterest keeps of daily ad spend, impressions, clicks, checkouts and their value per campaign | Marketing |
| Microsoft Advertising (Bing Ads) | Imports two years of daily Bing ad spend, impressions, clicks, conversions and revenue for every campaign | Marketing |
| Yext | Imports two years of reviews from Google, Yelp, Facebook and the other sites Yext watches, with the rating, an excerpt and where to answer it | Marketing, Clienteling |
| Amazon (Selling Partner API) | Imports two years of Amazon orders with their status, totals and lines, counted as sales next to the store and website | Sales, Inventory, Finance |
| Squarespace Commerce | Reads the whole catalog with each variant's price, sale price and stock, on every sync | Sales, Inventory, Clienteling, Marketing |
| HRD Antwerp report check | Confirms each HRD Antwerp report number the business holds, with shape, carat weight, color, clarity, cut, polish, symmetry and proportions | Appraisals, Inventory, Buying |
| Extend product protection | Imports every product protection contract and order Extend holds for the store, then what changed | Sales, Repairs, Clienteling |
| Supplier invoices and memos | Imports six years of supplier invoice and memo lines: items, quantities, costs, memo terms and due dates | Buying, Inventory, Compliance, Finance |
| RFID and barcode tray counts | Imports two years of tray and case counts: what was read, when, and by whom | Inventory, Compliance |
| Scheduled exports over SFTP | Reads the exports a POS with no API sends to an SFTP or FTPS server each night, with no one moving files by hand | Sales, Inventory, Clienteling, Repairs |
| ShipStation | Imports two years of shipments and labels, then the shipments changed since the last sync and the last 30 days of labels on each sync | Sales, Inventory, Compliance |
| FedEx | Follows every FedEx package on the business's list, from label created to delivered or returned | Inventory, Repairs, Compliance |
| UPS | Follows every UPS package on the business's list, from label created to delivered or returned | Inventory, Repairs, Compliance |
| BILL | Imports six years of supplier bills with their due dates, balances, payment status and approval status | Finance, Buying |
| Ramp | Imports five years of company card transactions, then each one Ramp says changed since the last sync | Finance, Buying |
| NetSuite | Imports every item and vendor and six years of orders, invoices and journal entries, then what changed on each sync | Finance, Inventory, Manufacturing, Wholesale, Buying |
| Katana | Imports five years of manufacturing orders, then each one changed since the last sync, deleted ones as cancelled | Manufacturing, Inventory, Buying |
| Cin7 Core | Imports every product, customer and supplier and five years of sales and purchases, then what changed on each sync | Inventory, Sales, Wholesale, Buying |
| Klarna | Imports five years of Klarna payouts, then each new one, with every sale, return, fee and commission behind it | Sales, Finance |
| Afterpay | Imports five years of Afterpay orders and refunds, then keeps the last 60 days current as orders are captured, refunded or voided | Sales, Finance |
| Deputy | Imports every location, area and team member, and three years of shifts, timesheets and leave, then what changed | Sales, Finance, Manufacturing |
| Asana | Imports five years of tasks from every project you can see, such as repairs, custom orders and production jobs, then keeps them current | Repairs, Custom orders, Buying |
| Trello | Imports five years of cards from every board you can see, such as repairs, custom orders and buying, then keeps them current | Repairs, Custom orders, Buying |
| Airtable | Imports five years of records from every base you share, such as memo logs, repair intake and custom orders, then keeps them current | Repairs, Custom orders, Buying, Inventory |
| Notion | Imports five years of pages from every database you share, such as repairs, custom orders and buying, then keeps them current | Repairs, Custom orders, Buying |
| Docusign | Imports five years of agreements sent for signature, such as consignment and memo agreements, then keeps them current | Appraisals, Wholesale, Compliance, Custom orders |
| Dropbox | Imports the names, kinds, folders, sizes and edit times of the files in the folder you share, then keeps up with every change | Finance, Compliance, Custom orders |
| Microsoft OneDrive and SharePoint files | Imports the names, kinds, folders, sizes and edit times of the files in the library you share, then keeps up with every change | Finance, Compliance, Custom orders |
| Verkada store traffic | Imports two years of hourly people counts from every counting line, then the hours since the last sync | Sales, Marketing |
| e-Jewelry for Business Central | Imports every item and vendor and five years of sales and purchase invoices, then what changed on each sync | Inventory, Sales, Manufacturing, Wholesale, Finance, Metals |
| Aurora Payments | Imports five years of card and ACH settlement batches, each with its transactions, then each new or settled batch | Finance, Sales |
| Sola Payments (formerly Cardknox) | Imports five years of card and check payments and refunds, then the last two days again on each sync | Finance, Sales |
| Gem Logic | Imports every product on each sales channel, then reads them again on each sync so a new status shows | Inventory, Sales, Repairs, Appraisals, Metals, Wholesale |
| JM Shipping Solution | Imports five years of JM Shipping Solution shipments, then keeps the last 60 days current | Sales, Finance |
| Whatnot | Imports every Whatnot order and product, then keeps the last 60 days of orders and every product current | Sales, Inventory, Marketing |
| TheWatchSearch (by TheWatchCloud) | Turns the dealer WhatsApp groups the store is in into a feed of offers: brand, reference, buy or sell, price, year, condition and set | Buying, Sales, Inventory |
| Search The Watch Market Business API | Gives a fair market price for each reference the store follows: listings, low, high, mean and market value | Buying, Appraisals, Sales, Inventory |
| WatchBase Data Feed | Reads the reference specs of every watch of the brands the store deals in, from WatchBase | Inventory, Sales, Marketing |
| WatchTraderHub | Imports every published watch listing, spare part and reported order, then reads only what changed since the last sync | Inventory, Sales |
| RepairShopr | Imports five years of repair tickets, estimates and invoices, then what changed | Repairs, Clienteling |
<!-- connected:end -->

</details>

### Landing next

- **The owner's money view.** Cash in each bank account, what is owed on cards, what customers owe and which invoices are more than 30 days late, on one screen in the Brain Console.
- **Live checks with pilot stores.** The trade connectors turn on with a pilot client's own account.
- **Jewelry POS and the next wave.** The Edge, Jewel360 and ARMS through their exports, then Podium, Valigara and Attentive as access arrives.
- **Plain-language reasoning.** Claude explains each recommendation and learns from the owner's accept, reject and override decisions.

## Progress

This section updates itself from [docs/milestones.json](docs/milestones.json) and the [integration catalog](docs/integrations.md), and a test fails if it falls behind. Targets are estimates and move as priorities change.

<!-- progress:start -->
<!-- Generated from docs/milestones.json and the integration catalog by npm run progress:write. Edit those, not this block. -->

**Roadmap:** 30 of 83 items done. An integration counts as done once it has run against a real or sandbox account, not when its tests pass.

**Integrations:** 109 of the 260 systems in the catalog are built and tested against mocks made from each vendor's docs. 0 have been checked live so far.

| Milestone | What it gives a jeweler | Progress | Target |
| --- | --- | --- | --- |
| Foundation | Every record is validated, stored once and traceable to its source. | ██████████ 100% | Done |
| Retail departments | Eleven departments that turn store data into daily recommendations. | ████████░░ 83% | Dec 2026 |
| Core integrations | Connects what most jewelers already run: online store, POS, payments, bank and books. | █░░░░░░░░░ 14% (6 of 6 built, 0 checked live) | Nov 2026 |
| Client instances | Each business gets its own isolated instance, in accounts it owns. | █████████░ 86% | Dec 2026 |
| Website and demo | Jewelers can see what KaratOS does for their business before they talk to us. | ██████░░░░ 60% | Nov 2026 |
| AI reasoning | Claude explains each recommendation in plain language and learns from the owner's decisions. | ██████████ 100% | Done |
| Self-serve AI dashboards | Owners ask a question and get a dashboard, without a developer. | ██████████ 100% | Done |
| Self-hosted and managed plans | Run it in your own accounts on Core, or let us host it on Managed. | ███████░░░ 67% | Mar 2027 |
| Integrations, next wave | Jewelry POS, CRM, messaging, marketing and diamond feeds join the catalog. | ░░░░░░░░░░ 0% (19 of 19 built, 0 checked live) | Dec 2026 |
| Marketplaces, ads and office tools | Sales channels, ad spend and the files and tasks a team already keeps, in one place. | ░░░░░░░░░░ 0% (17 of 17 built, 0 checked live) | Dec 2026 |
| Shipping, payables and insurance | Packages, bills and care plans tracked next to the sale they belong to. | ░░░░░░░░░░ 0% (4 of 6 built, 0 checked live) | Jan 2027 |
| Manufacturing departments | Bench, casting and setting work tracked with metal loss and labor cost per piece. | ██████████ 100% | Done |

### Up next

- **Core integrations** (target Nov 2026): check live: Shopify, Inventory and POS systems, Stripe, Bank and card statements from CSV exports, Chase business bank accounts and credit cards, QuickBooks Online
- **Website and demo** (target Nov 2026): Demo walkthroughs of the biggest jeweler problems; Homepage video of the live dashboard solving real problems
- **Retail departments** (target Dec 2026): Tune thresholds against a live store's data
<!-- progress:end -->

The [roadmap](docs/roadmap.md) has the detail behind each milestone, and the [changelog](CHANGELOG.md) lists what shipped.

<details>
<summary><strong>How we'll know it works: the pilot measures</strong></summary>

We judge KaratOS by what changes in the store, not by how many recommendations it makes. These are targets for the first pilots, not results yet.

| Measure | What it shows | Pilot target |
| --- | --- | --- |
| Recommendations accepted | The advice is worth acting on | Half or more of recommendations accepted or adjusted, not rejected |
| Time to first useful recommendation | Value on day one | Within an hour of connecting the first system |
| Aged inventory acted on | Cash released from the case | Every piece over 270 days reviewed within the first month |
| Repairs and custom orders past their promise date | Promises kept | Every late job flagged before the customer calls |
| Unreconciled deposits | Cash that reached the bank | Every gap between sales and deposits explained at month end |
| Cash reporting deadlines | Compliance risk | No Form 8300 deadline missed |

Every accept, reject and override is stored, so these numbers come from the system itself rather than a survey.

</details>

## Holiday pilot: November 21–22, 2026

The weeks before Black Friday decide a jeweler's year, so that is when KaratOS has to prove itself. Sign-ups open November 16.

- **Jewelers:** connect your store, POS or bank in read-only mode and get your first list before the holiday rush. Nothing in your systems is changed.
- **Developers:** every connector runs offline against recorded responses or doc-built mocks, so `npm test` runs the whole suite. Help us break things before stores rely on them.

Sign up with the pilot form on the [KaratOS website](https://karatos.app/), or open an issue here to join as a tester.

## Getting started

**Just looking?** Open the [live demo](https://karatos.app/demo/): Example Street Jewelers, a made-up store running on the real connectors and the real brain. See [docs/demo.md](docs/demo.md).

**Running it on your own machine?** With Docker and Compose v2, one command builds the image, writes the instance's settings with fresh secrets (never printed, `chmod 600`) and starts Postgres with pgvector and the instance:

```bash
scripts/install.sh --name "Example Jewelers" --org example-jewelers
scripts/install.sh upgrade   # back up, pull, rebuild, apply new migrations
scripts/install.sh backup    # dump Postgres to deploy/self-hosted/backups/ and record it for readiness
```

Running it again never changes a secret. See [self-hosted install](docs/deployment/self-hosted.md) for connecting systems, HTTPS and restoring a backup.

**Developing it?** You need Node 22 or later.

```bash
npm ci                       # install exactly what the lockfile pins
npm test                     # every test runs offline, against embedded Postgres
cp .env.example .env.local
npm run secrets:setup        # generates keys, then asks for the rest one at a time
npm run supabase:check       # explains a 401 or 404 before you migrate
npm run db:migrate
```

Run `npm run secrets:plan` to see which settings are still missing, without printing any value.

<details>
<summary><strong>One instance per client</strong></summary>

Each business runs its own instance: its own Supabase project, container, API key and private deploy repo, all on the same public image. An instance serves exactly one organization and turns away events for any other. See [docs/deployment/instances.md](docs/deployment/instances.md), and [monitoring instances](docs/monitoring.md) to hear when one needs attention.

On the Core plan, the database, the container and every credential sit in accounts the business owns, so once setup is done we have no access to any of it. On the Managed plan we host the instance for the business, still isolated from every other client, and reach it only to keep it running and add integrations. See [docs/open-core.md](docs/open-core.md#your-instance-your-data).

| Endpoint | Purpose |
| --- | --- |
| `GET /healthz` | Liveness check, no key needed |
| `POST /v1/events` | Ingest one event; a replay with the same idempotency key is never stored twice |
| `POST /v1/reason` | Run the reasoners and return recommendations, shaped by what the owner did with earlier ones, and what was held back. See [the feedback loop](docs/feedback-loop.md). With `CLAUDE_REASONER=on`, [Claude's findings](docs/claude-reasoner.md) follow the rules' |
| `GET /v1/recommendations` | Latest recommendations, with provenance |
| `POST /v1/recommendations/:id/feedback` | Record an accept, reject or override |
| `POST /v1/recommendations/:id/result` | Record what an acted-on recommendation returned, for the value ledger |
| `GET /v1/value` | The value ledger: what acted-on recommendations returned, month by month |
| `GET /v1/feedback` | How the owner has treated each rule's recommendations, and how that ranks the next run. See [the feedback loop](docs/feedback-loop.md) |
| `GET /v1/brief` | The daily brief: yesterday's sales against the same day last week, anything unusual and what is waiting, each figure citing its events. See [the daily brief](docs/daily-brief.md) |
| `GET /v1/leads`, `GET /v1/leads/:id`, `POST /v1/leads/:id/close` | The lead desk: every new inquiry from a website form, a message, a missed call or a booking as a lead, with its source, the customer it resolves to (a keyed reference), what it is probably about, and whether it is waiting (and past its reply time on the store's hours), replied, gone quiet, won or closed. Sends nothing to customers. See [the lead desk](docs/lead-desk.md) |
| `GET /v1/leads/scorecard` | The lead scorecard: by week and over the last 28 days, by channel and by kind, leads in, median and 90th percentile time to a first reply in open hours, the share answered within the reply target, the share gone quiet, leads won, the win rate and won revenue, with the trend against the period before, the slowest channel and the best-converting source. Shares are held back under 5 leads. Instance key only. See [the scorecard](docs/lead-desk.md#the-scorecard) |
| `GET /v1/money-list/results` | Money list results: for each entry marked done, whether the outcome its source stands for (the sale, the order paid, the payment, the invoice paid, the quote accepted, the repair picked up) came within `MONEY_RESULT_DAYS` (14), matched by customer and by order, quote, invoice, ticket or SKU, each outcome credited once, to the earliest marked done. The last 30 and 90 days against the period before, by source: marked done, converted, dollars collected and booked, median days, and lift against a baseline of entries never marked done. Sources with 10 settled feed their measured conversion back into the list. Sends nothing. Instance key only. See [money list results](docs/money-list-results.md) |
| `GET /v1/money-list`, `POST /v1/money-list/:id/done`, `POST /v1/money-list/:id/snooze` | The money list: one ranked list of the actions most likely to bring in revenue today (inquiries waiting, abandoned checkouts, unpaid orders, lapsed best customers, repairs and custom orders ready for pickup, invoices due, occasions, bridal anniversaries, wish-listed pieces back in stock, appraisals due an update, CRM deals closing), each with its customer, why, an expected value and its formula, urgency, a next step and its evidence, once per customer. Done and snoozed marks last across restarts. Sends nothing. Instance key only. See [the money list](docs/money-list.md) |
| `GET /v1/custom/funnel` | The custom deal funnel: for the last 30 and 90 days against the period before, custom inquiries, quoted, accepted, deposited and delivered with the conversion at each step, median days between steps, the average quote and deposit share, conversion by lead source and won value, plus every deal needing a follow-up (a quote with no answer after `CUSTOM_QUOTE_FOLLOWUP_DAYS`, a quote about to run out, an accepted quote with no deposit, a custom inquiry never quoted), each with its expected value and next step. Figures from fewer than 5 deals are held back. Sends nothing. Instance key only. See [the custom deal funnel](docs/custom-funnel.md) |
| `GET /v1/appointments` | The appointment desk: who is coming in over the next 7 days, by type (bridal, custom, repair, appraisal, other), with what the store's own records say about each (past purchases, an open quote, an open lead, a past repair); consult outcomes over the last 30 and 90 days against the period before (booked, kept, no-shows, cancelled, rescheduled, conversion to a sale or quote within `APPOINTMENT_CONVERSION_DAYS`, the average sale after a kept consult, by type and booking source, held back under 5); and the consults to rebook, follow up and prepare for, each with its value and next step. From Acuity Scheduling and Calendly. Never books, cancels or messages anyone. Instance key only. See [the appointment desk](docs/appointment-desk.md) |
| `GET /v1/audiences`, `GET /v1/audiences/:id/export.csv` | Audiences: the store's own customers in ten campaign segments (lapsed best customers, bridal follow-on, anniversaries and occasions in the next 30 days, back-in-stock wish lists, viewed but not bought, repair customers who've never bought, first-time buyers 30 to 90 days ago, customers ready for the next piece, gift card holders yet to visit), each with its size, an estimated value (base × a named rate), a campaign theme and the best send window, leaving out customers without consent, with an open complaint or a refund, or reached by a campaign in the last `AUDIENCE_COOLDOWN_DAYS`, and how later Mailchimp and Attentive campaigns to it did. The export is one segment as a CSV of email, phone, first name, segment and reason only, for customers who agreed; it is personal data, rate-limited and audited. KaratOS never sends a campaign or pushes a list. Instance key only; the support key never exports. See [audiences](docs/audiences.md) |
| `GET /v1/season` | Season plan: the next retail jewelry peak (Valentine's Day, Mother's Day, graduation, Black Friday weekend, the holidays, engagement season, or the store's own from `SEASON_EVENTS`; `?event=` for one), the days to go and the last day to ship, last year's same window by category and SKU with its lift over a normal baseline, the planned revenue (last season × the year-over-year pace, with the formula; none without history), the top movers against stock, cover and listings now, ad spend and return then and now, and a dated checklist (reorder, list, ads, campaign, last day to ship) with what each step is worth. Instance key only. KaratOS orders, lists and sends nothing. See [season plan](docs/season-plan.md) |
| `GET /v1/open-to-buy` | Open to buy: for each of the next `OTB_MONTHS` months (`?month=YYYY-MM` for one) and each category, planned sales (last year's same month × the year-over-year pace, with the formula, season peaks included) + planned end-of-month stock (the next month's planned sales × `OTB_STOCK_TO_SALES`) − beginning stock − on order, all at cost (known costs first, else retail × a named cost ratio), positive for room to buy and negative for overbought; weeks of supply, 90-day sell-through and aged stock (no sale in 180 days) as cash tied up, by category; the reorders that fit the budget and the aged pieces to mark down (never below cost) or move. On order from Cin7 Core's and NetSuite's counts and purchase orders, else "on order not read". Instance key only. KaratOS orders, prices and sends nothing. See [open to buy](docs/open-to-buy.md) |
| `GET /v1/memo` | The memo desk: memo (consignment) pieces by vendor at cost with days on memo and due-back days (the system's own, else memo date + `MEMO_TERM_DAYS`, labelled as an estimate), those overdue and due within 14 days, memo sell-through by vendor and category over 90 and 365 days against owned stock's, and for each piece whether to buy it (it sells, inside open to buy's room), ask to extend it (it has interest) or send it back (none), with its rule, evidence and value: margin gained or cash avoided. Instance key only. KaratOS buys, returns and sends nothing. See [memo desk](docs/memo-desk.md) |
| `GET /v1/customers/value` | Customer value: cohorts by the month of each customer's first purchase (customers, first-order value, cumulative revenue per customer at 30, 90, 180, 365 and 730 days, repeat rate, median days to the second purchase), each acquisition channel's customers, first-order average, 365-day value per customer, repeat rate and VIP share, with cost per new customer and the 365-day value-to-cost against first orders alone where ad spend is known (`CUSTOMER_VALUE_MIN_COHORT`, under which it says too few to judge), tiers (new, repeat, VIP, lapsed, the top 10%'s share) and a labelled projection of this month's new customers' 365-day value, every formula shown. Counts and dollars only; nothing is sent. Instance key only, the support key gets 403. See [customer value](docs/customer-value.md) |
| `GET /v1/pairings` | Pairings: the pieces and categories bought together in one visit over `PAIRING_WINDOW_DAYS`, with support, confidence and lift (only pairs with `PAIRING_MIN_ORDERS` or more visits together and a lift of 1.5 or more, with the formula), what the same customer buys next and the median days until then, the cross-sells to show on each piece's page with what they are worth (leaving out those its Shopify page already shows, from its complementary and related products metafields), a top pair's partner out of stock, and the size and value of the `ready_for_next_piece` audience. Instance key only. KaratOS lists, links and sends nothing. See [pairings](docs/pairings.md) |
| `GET /v1/goals` | [Store goals](docs/store-goals.md) set in `STORE_GOALS`: for each, today, this week and this month so far, the pace to the period's end with its formula, the last four periods and the streak met, met, on pace, behind or not connected, the gap in units and dollars, and what on the money list, the website funnel, the lead desk and marketing return would close it, by id with values; quality custom leads with why each counted. Each goal not fed says it is not connected, never 0. With no goals set it says so. Instance key only. Read-only |
| `GET /v1/review` | The [year review](docs/year-review.md) for `?period=2026`, `2026-Q4` or `2026-12` (the last whole year by default, this year to date in December), against the period before: sales, online against the store, by month, each season peak against the year before and the top, growing and falling pieces and categories; new, returning and repeat customers; leads by kind and source with reply times and win rate, and custom deals won; ad spend and return by channel; reviews, returns saved and gift cards; each goal's periods met and longest run; what KaratOS brought in (the money list and the recommendations kept apart, measured, reported and estimates labelled); and three to five focus points for next year, each citing its report. `?format=md` prints it as Markdown. A section nothing feeds says it is not connected, never 0. Instance key only. Read-only |
| `GET /v1/funnel` | The [website funnel](docs/website-funnel.md): sessions → product views → add to cart → checkout started → purchase over the last 7, 28 and 90 days against the period before, from Google Analytics and the website store, each step's count and conversion; splits by device, channel, source and landing page (GA4) and by product, with catalog gaps' listing flags; the rules that fired (the biggest drop against the store's own past, when it is `FUNNEL_DROP_ALERT_PERCENT` or more; a step below the labelled planning benchmark; pieces with many views and few carts; mobile behind desktop at checkout; a channel with sessions and no carts; a landing page with a high exit rate) and each fix's value, sessions × (the better rate − the current rate) × the average order, with its formula. Each step not fed says what is missing, never 0. Instance key only. Read-only |
| `GET /v1/prices` | The price check: each piece for sale against its metal value today (weight × purity × spot, from Metals-API or nFusion), its known cost (the product's, else a supplier's or Stuller's invoice line) and the price at `PRICE_TARGET_MARGIN_PERCENT`, with its implied margin; the pieces under their metal value × 1.25, under the target margin, or with their metal up 5% or more since their price last changed, each with the corrected price and the margin recovered on the forecast units (with the formula); the pieces that sell well with margin room; and those priced well above similar pieces that haven't sold in 90 days, with a price to review that is never under cost. Metal, karat and weight come from the point of sale's receipts, then Shopify's product metafields, then (only with `PRICE_USE_SHIPPING_WEIGHT=on`) the shipping weight, with the source shown per piece. Weights, karats and costs not on record are "not known" and counted. Instance key only. KaratOS changes no price. See [the price check](docs/price-check.md) |
| `GET /v1/returns` | The returns desk: the open returns from the last 30 days, each with its best save by reason (a free resize for size, an exchange for not liking it or a change of mind, store credit for a gift, a repair for damage; "reason not given" when the platform says none) and its value (the refund at risk × a named rate), the return rate by product, category, channel and reason over 30 and 90 days against the period before, the pieces coming back `RETURN_RATE_ALERT_PERCENT` or more above the store's own rate with a likely cause, and what came of the returns: refunded, exchanged, resized, credited or repaired, and the revenue kept. KaratOS never refunds or exchanges. Instance key only. See [the returns desk](docs/returns-desk.md) |
| `GET /v1/repairs` | The repair desk: the open repair jobs by stage with their age, promised date and late flag (past `REPAIR_LATE_GRACE_DAYS`), and the count and value of late jobs; turnaround (median and 90th percentile days) and the on-time rate by job type over 30 and 90 days against the period before; finished jobs waiting to be picked up with their balance, days waiting and the follow-up rule's step; repair revenue and average ticket by type; and repair to sale, the share of repair customers who bought within 90 days of a pickup against all repair customers. Instance key only; nothing is sent. See [the repair desk](docs/repair-desk.md) |
| `GET /v1/gold-buying` | The gold buying desk: gold and silver bought from the public over 30, 90 and 365 days (grams by metal and karat with their fine grams, what was paid against melt at that day's spot as the buy margin, the purchases over 85% of melt and the payment mix), metal on hand not yet settled by a refiner at today's spot and the expected payable with the oldest waiting and what is past `GOLD_HOLD_DAYS`, settlements by lot and refiner (the realized margin, matched by lot or at the average cost as a labelled estimate, payable share of spot with the low-payable flag, fine-weight differences and fees), compliance facts (purchases without a verified seller ID, cash purchases at $10,000 or more) and the actions with their rules and evidence. Every money figure has its formula; anything not on record is "not known". Never a seller. Instance key only; nothing is sold, sent or paid. See [the gold buying desk](docs/gold-buying-desk.md) |

| `GET /v1/vendors` | The vendor desk: for each vendor, the open purchase orders and their value at cost, the late ones (past their expected date, or past the vendor's usual lead time when there is none, by more than `PO_LATE_GRACE_DAYS`), lead time (median and 90th percentile over 365 days), fill rate and orders closed short, invoice accuracy against the order's cost with the money over-billed and its formula, invoices missing a warranty statement, sell-through over 90 and 365 days (and a memo vendor's memo sell-through), spend over 90 and 365 days, and a reliability ranking with its formula; then the actions, each with its named rule and evidence: chase a late order, dispute an over-billed line, place open to buy's reorder with the more reliable vendor, ask for a warranty statement. What isn't on record is "not known", never 0. Instance key only. KaratOS orders, disputes and sends nothing. See [the vendor desk](docs/vendor-desk.md) |

| `GET /v1/gift-cards` | The gift card desk: gift cards sold by period, month and channel with the holiday window (November 15 to December 31) called out, the balance outstanding by age, the redemption rate by the month sold, what holders spend above the card on a redemption visit (the median and the total: the measured uplift), days to first redemption, the cards unredeemed after `GIFT_CARD_NUDGE_DAYS` and what nudging them is worth (balance × redemption rate × (1 + spend over the card), with the formula), and the connected platforms that don't show gift cards. An outstanding balance is a liability, and escheat rules vary by state (information only). KaratOS never issues, adjusts or deactivates a card. Instance key only. See [the gift card desk](docs/gift-cards.md) |
| `GET /v1/reviews`, `POST /v1/reviews/asks/:id/done` | The review desk: for the last 30 and 90 days against the period before, per platform and overall, reviews, the average rating and its trend, the share of 1 and 2 star reviews, the median time to reply, reviews still unanswered and reviews per 100 orders (held back under 5 reviews), then the reviews to reply to, oldest first, each with a template draft that names no one, and the happy customers to ask for a review (online orders delivered, custom orders picked up, repairs collected in the last `REVIEW_ASK_DAYS`, less complaints, returns, refunds, low reviews and those already asked). Marking a customer asked lasts across restarts. Never shows a reviewer's name or photo; posts no reply and sends no ask. Instance key only. See [the review desk](docs/review-desk.md) |
| `GET /v1/marketing/return` | Marketing return: for the last 7 and 28 days against the period before, per channel and per campaign, ad spend, the online orders and revenue the store traced to each from where the visit came from, ROAS and cost per order, beside what each ad platform, Google Analytics and the email tool report (listed apart, never added up), leads by source with the lead desk's win rate, and callouts for the best and lowest return, spend with no sales and sharp drops. Read-only. Instance key only. See [marketing return](docs/marketing-return.md) |
| `GET /v1/products/performance` | Product performance: for the last 7 and 28 days against the period before, per piece (GA4 items matched to catalog SKUs), views, add-to-cart and purchase rates, units and revenue beside what Google Analytics reports, stock on hand, days of cover and days since the last sale, by category and metal, and callouts with an estimate and a next step for pieces to push, pages to fix, strong sellers to restock before they sell out (`PRODUCT_COVER_DAYS`) and dead weight online. Read-only. Instance key only. See [product performance](docs/product-performance.md) |
| `GET /v1/catalog/gaps` | Catalog gaps: per piece, by SKU, what is in stock in the store but not online (no listing, draft, archived, hidden or unpublished), sold out online but in the case, listed with gaps (no photo, no or $0 price, no description, no metal or category) and online but not in stock anywhere, each with why, a value and a next step, by category and metal, with totals at retail and at cost. Needs a website store and a point of sale or inventory system, and says which isn't connected. Read-only: never creates or edits a listing. Instance key only. See [catalog gaps](docs/catalog-gaps.md) |
| `POST /v1/ask`, `GET /v1/ask?q=` | Ask a question in plain words, such as "what sold this week?" or "which payouts are late?", and get an answer from synced data only, each number citing its events. See [asking the instance](docs/ask.md) |
| `GET /v1/docs/search?q=` | Search the docs and the integration catalog by meaning, such as "where is the UPS tracking numbers file set", and get the closest passages with their source, heading, version and score. "How do I" and "where is" questions to `/v1/ask` use it too. See [documentation search](docs/doc-search.md) |
| `POST /v1/verify` | Check what has synced against each source system's own totals for a period: sale counts and gross for Shopify and Square, charges for Stripe, refunds for all three, new profiles for Klaviyo, with the ids of any record on one side only. See [verifying synced numbers](docs/verify-sync.md) |
| `GET /v1/thresholds/suggestions` | What the store's own history suggests for each rule's threshold setting (`AWAITING_REPLY_HOURS`, `BENCH_STAGE_LIMIT_DAYS` per stage, `BENCH_METAL_LOSS_PERCENT`): the sample size, the current and suggested values, how many each would have raised over the period, and a confidence, or why there is too little data to suggest. Read-only: nothing changes a setting. See [threshold calibration](docs/thresholds.md) |
| `GET /v1/readiness` | Whether the instance is ready to go live, and if not, what's missing: a verdict (ready, ready with warnings, not ready), ordered next steps, and a pass, warn, fail or not-applicable check with a reason and next step for settings, each connector's import, last sync, dead letters and webhooks, each department's data, scheduled reasoning, the last sync verification, threshold suggestions, backups, retention, monitoring and each sales report's data (warnings only, unless a report's own setting is malformed). Read-only, from what the instance already has; `npm run readiness` calls it. See [going live](docs/deployment/instances.md#going-live) |
| `GET /v1/readiness/reports` | What each sales report needs and has: per report (the money list, audiences, the price check, the website funnel, open to buy, customer value and the rest) a pass, warn or not-applicable check for each input with a reason and next step, the share of its inputs known and its single most valuable next step, ordered by what the report is worth. Instance key only, like readiness; read-only, from the reports as their routes serve them. See [report readiness](docs/report-readiness.md) |
| `POST /v1/sessions`, `GET /v1/sessions/:id` | Reasoning sessions: the notes, linked recommendations and evidence, and tasks around one question, kept across restarts. See [sessions and tasks](docs/sessions-and-tasks.md) |
| `POST /v1/tasks`, `POST /v1/tasks/claim`, `POST /v1/tasks/:id/run` | Agent tasks: an outside agent queues, claims under a lease that runs out, and runs or reports one of the instance's read-only operations, never a vendor write. See [sessions and tasks](docs/sessions-and-tasks.md) |
| `POST /v1/views`, `POST /v1/views/evaluate`, `GET /v1/views/catalog` | Self-serve views: describe one in plain words, such as "gross sales by channel this month" or "open repairs by status", or send a view spec, and get its figures from synced data, checked first against what the organization's data can answer. Claude builds a view only when the words don't match and the reasoner is on, and only as a checked spec. See [dashboards](docs/dashboards.md) |
| `POST /v1/dashboards`, `GET`, `PATCH`, `DELETE /v1/dashboards/:id` | Saved dashboards of views, kept across restarts and worked out again after every sync round that brings new events, with when they were last refreshed and each view's own error. See [dashboards](docs/dashboards.md) |
| `GET /v1/entities/:kind/:id` | One canonical entity |
| `GET /v1/signals` | The latest signals, filtered by kind, such as each bank balance or open invoice |
| `GET /v1/integrations` | Each catalog integration and whether this instance has its settings, by name only |
| `GET /v1/support/status` | Health, sync status, the documentation index's last sync and record counts for whoever supports the instance, with no business records |

</details>

<details>
<summary><strong>How connectors work</strong></summary>

An instance syncs every connector listed in `ENABLED_INTEGRATIONS` on a schedule, history first and then incrementally ([how](docs/integrations.md#syncing-on-a-schedule)). Connectors are read-only by default. A connector may declare write actions, but `WriteGate` blocks every write that is not listed in `ENABLED_WRITES`, and it audits every attempt. We never request write scopes from a vendor.

Every connector must:

- Run a historical import, an incremental sync and webhooks through `runSync`, resume exactly from its checkpoint, and retry from that checkpoint.
- Produce events in the shape of the department that owns them, and keep only what departments use. No email addresses, phone numbers or street addresses.
- Ship tests built with `@karatos/connector-testkit`: synthetic fixtures, recorded responses with secrets scrubbed, a full import, replay, resume and retry run, and a check that the write gate blocks writes.
- Pass the nightly sandbox run (`npm run sandbox:run`) against the vendor's free test account, once one is configured. A failure opens an issue naming the connector and the step.

Systems we can't reach yet are tested against mocks built from the vendor's docs. The daily vendor docs watch (`npm run docs:watch`) checks each vendor's API changelog and every page a mock was built from, and keeps one ranked checklist issue of the vendors whose docs changed, with the ones clients use first.

The Shopify connector was the first one built. See [docs/integrations.md](docs/integrations.md#shopify) for what it reads and how to connect a store. [Integration research](docs/research/README.md) records what each vendor's own docs say about API access, sign-up and test environments, with a source for every claim.

</details>

<details>
<summary><strong>Packages</strong></summary>

| Package | What it is |
| --- | --- |
| `@karatos/core` | Event envelope, layer contracts, pipeline, connector contract and `runSync`, write gate, integration catalog, in-memory store, jewelry math (karat purity, melt value), config validation |
| `@karatos/retail` | Retail jewelry departments: sales, inventory, clienteling, repairs, custom orders, appraisals, buying, metals, marketing, finance, compliance. See [departments](docs/departments/README.md) |
| `@karatos/manufacturing` | Manufacturing departments: bench jobs and production planning. See [bench jobs](docs/departments/bench.md) and [production planning](docs/departments/production.md) |
| `@karatos/store-postgres` | Postgres/Supabase `MemoryStore`, ingestion log and write audit, migration runner |
| `@karatos/connectors` | Every built connector, one folder each, from Shopify and QuickBooks to IDEX, Nivoda and Stuller |
| `@karatos/connector-testkit` | Shared connector test helpers: fixtures, replay, the `runSync` harness, webhook signing, doc mocks |
| `@karatos/server` | HTTP API for one client instance, shipped as the `ghcr.io/aasimsayani/karatos-brain` image |

The database schema lives in [`supabase/migrations`](supabase/migrations). See the [Supabase setup runbook](docs/runbooks/supabase-setup.md). The public website lives in [`site/`](site), and [the website guide](docs/website.md) covers it.

</details>

## Contributing

We'd love the help, especially from people who know jewelry systems. Before you push, run:

```bash
npm run secrets:scan
npm run typecheck
npm run test:coverage        # fails under 90% lines, functions and statements, or 85% branches
```

- Every behavior change needs a test, and every security control needs one that fails if the control is removed. See [docs/security.md](docs/security.md#the-break-it-check).
- Add a changelog fragment, `changelog.d/<branch>.md`, and update the relevant doc in the same PR. See [changelog.d/README.md](changelog.d/README.md).
- Adding a connector touches only its own files. See [CONTRIBUTING.md](CONTRIBUTING.md#adding-a-connector).

<details>
<summary><strong>More for contributors</strong></summary>

- A database change needs a migration and a test that runs it against PGlite.
- Don't edit `CHANGELOG.md` directly; it is built from the fragments.
- When a change finishes a roadmap item, mark it done in [docs/milestones.json](docs/milestones.json) and run `npm run progress:write`. Items tied to an integration update on their own once the catalog marks it built.
- `npm run registry:write` regenerates every shared list after a connector is added.
- `npm run prs:plan` prints the order to merge the open PRs in and what each waits on. After a PR merges, run `scripts/sync-open-prs.sh` to bring main into every other open PR, base PRs before the PRs stacked on them. It merges rather than rebases, regenerates the progress section and the connector registry, and pushes only after the checks pass. See [CONTRIBUTING.md](CONTRIBUTING.md#merging-prs-in-order).

AI agents working in this repo must read [AGENTS.md](AGENTS.md) first.

</details>

## Security

This repository is public. Never commit a secret, customer data, a bank statement, or anything specific to one client.

<details>
<summary><strong>How secrets and data are handled</strong></summary>

- Client specifics belong in that client's private instance repo; values belong in `.env.local` or a host's secret store.
- Every secret and setting an instance needs is described, without its value, in [`secrets/manifest.json`](secrets/manifest.json), generated from [`secrets/manifest/`](secrets/manifest/). Follow [docs/secrets.md](docs/secrets.md) to add one.
- Use test-only sandbox accounts for connector tests, never a client's.
- CI runs `npm run secrets:scan` on every push.
- Raw vendor payloads are cleared after 30 days; the facts drawn from them, the links back to their source, and the few fields long-range reports read (amounts, SKUs, dates, ids, never a name or contact detail) stay.
- `SUPPORT_API_KEY` lets someone debug an instance without reaching its data: it opens only the health, integrations and support status routes. See [support access](docs/security.md#support-access-without-seeing-data).
- The [instance monitor](docs/monitoring.md) checks each instance's health, syncs, dead letters, migrations and scheduled reasoning with the support key alone, from a private ops repo on a schedule, and can keep one GitHub issue per instance.
- How the code, the instance API, the website and CI are protected is in [docs/security.md](docs/security.md).

</details>

Report a vulnerability privately as [SECURITY.md](SECURITY.md) describes.

## Open core and license

The core is [MIT](LICENSE)-licensed and stays open: anyone can run the public image and build on its API. The Brain Console, the owner's daily dashboard, and some vertical modules ship under a commercial license, priced per store:

| Plan | Price | What it is |
| --- | --- | --- |
| Core | $299 a store a month | The Brain Console and every standard connection, running in accounts the business owns |
| Managed | $599 a store a month | Everything in Core, hosted, watched and kept current by us |
| Multi-store and custom | By quote | Several locations, wholesale, partner systems and history moved from old systems |

Each plan has a one-time setup fee. See [docs/open-core.md](docs/open-core.md) and the [website](https://karatos.app/#services).
