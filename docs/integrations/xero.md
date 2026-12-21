### Xero

Reads the Xero Accounting API (`api.xro/2.0`) for one organisation. Read-only is enforced twice. The connection is granted read scopes only, and the client checks the scopes of every access token Xero issues and rejects to sync with one that could change data, so a connection set up with broader scopes stops with a message saying to reconnect. The client also sends GET requests to eight endpoints only, and its only POST is the token refresh to Xero's identity service. The writes it may do later (create invoices, bills and manual journals) are declared and stay behind the write gate.

| Setting | What it is |
| --- | --- |
| `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET` | The KaratOS app's keys from developer.xero.com (a Web app) |
| `XERO_TENANT_ID` | The organisation's tenant ID, from `GET /connections` after connecting |
| `XERO_REFRESH_TOKEN` | The refresh token from connecting the organisation. It only seeds the instance's own copy (below) |
| `XERO_WEBHOOK_KEY` | Optional. The app's webhooks key, for when webhooks are turned on |

**Scopes.** Connect with exactly `offline_access accounting.settings.read accounting.contacts.read accounting.invoices.read accounting.payments.read accounting.banktransactions.read accounting.manualjournals.read`. These are Xero's granular scopes, which apps created from 2 March 2026 must use.

**Tokens.** Access tokens last 30 minutes and are refreshed two minutes early, one refresh at a time. Xero retires the refresh token every time it's used and drops one that goes 60 days unused, so each new one is saved before anything else happens. The instance keeps it in its database, sealed the same way as QuickBooks' (AES-256-GCM under a key derived from the client secret and bound to the organization). If the stored token can't be read, or `XERO_REFRESH_TOKEN` is replaced after a reconnect, the setting is used again. An `invalid_grant` error means the organisation needs reconnecting.

**What it reads.** The historical import reads the chart of accounts and contacts (archived ones too), then quotes, invoices and bills, credit notes, payments, bank transactions and manual journals dated in the last six years, 1000 per page, oldest change first. Incremental syncs ask each endpoint for what changed since the previous pass started (`If-Modified-Since`), less five minutes so nothing saved mid-pass is missed; with no checkpoint the first pass looks back 48 hours. Xero keeps deleted and voided transactions with that status, so the same reads bring deletions. Xero doesn't stamp a few edits (a contact becoming a supplier, some due-date changes), so those arrive with the record's next stamped change.

**Quotes.** Sales quotes (`GET /Quotes`) are read with the same connection: Xero puts quotes under the invoices scope, so `accounting.invoices.read` covers them and nothing is added. They come 100 to a page with no page size to ask for; the historical import filters them by their own `DateFrom` (Quotes take no `where`), and incremental syncs use `If-Modified-Since` like everything else. Each becomes a quote for the [custom deal funnel](../custom-funnel.md), `custom_quote.sent` and `custom_quote.status_changed`, as `xero:quote:<QuoteID>` for `xero:contact:<ContactID>` at its `Total` in whole cents, holding to its `ExpiryDate`.

| In Xero | In the funnel |
| --- | --- |
| `DRAFT` | A draft: not counted |
| `SENT` | Sent and open |
| `ACCEPTED`, or `INVOICED` (turned into an invoice) | Accepted |
| `DECLINED` | Declined |
| `DELETED` | Declined, if it was sent |
| A new `Total` or `ExpiryDate` | A revision |
| Past its `ExpiryDate` with no answer | Expired, read by the funnel on the store's calendar |

Xero keeps the day a quote is dated but not when it was sent, so a quote counts as sent at noon UTC on its `Date`, or at its last change if that came first. Events are keyed by what they record, so re-reading an unchanged quote stores nothing and a status change stores exactly one event. Xero's API doesn't name the quote an invoice was made from, so the deposit comes from the custom order the store records, linked by customer.

**Rate limits.** Xero allows 60 calls a minute, 5 at once and a daily allowance per organisation. A minute limit is waited out (Xero's `Retry-After`, at most a minute, three tries); a daily limit stops the sync with a message, and the next run resumes from its checkpoint.

**Events.** The same neutral types as QuickBooks: `accounting.account_updated`, `accounting.vendor_updated` for suppliers, `accounting.invoice_updated` for sales invoices, `accounting.bill_updated` for bills, `accounting.credit_note_updated`, `accounting.payment_updated` (with the invoice or bill it was applied to), `accounting.bank_transaction_updated`, `accounting.journal_entry_updated` and `accounting.record_deleted`. Customers become `customer.profile_updated` events with marketing consent off; a contact that is both customer and supplier gives one of each. Amounts become whole cents with the currency alongside. Each event is keyed by endpoint, ID and `UpdatedDateUTC`, so each version is stored once and a replay is a duplicate. No email addresses, phone numbers, addresses, tax numbers, bank details or references are kept.

**Webhooks.** `verifyXeroWebhook` checks `x-xero-signature`, the base64 HMAC-SHA256 of the raw body keyed with the webhooks key. Anything but a match must be answered 401, which is also what Xero's intent-to-receive check expects. `xeroWebhookChanges` lists the invoice, contact and credit note changes for this organisation. A delivery names what changed without the record, so it is a prompt to sync, not data. The instance takes these pings at `PUBLIC_BASE_URL/v1/webhooks/xero` through `xeroPing`: a verified one is answered 200 at once and asks for an early incremental sync, coalesced with others within `WEBHOOK_PING_DEBOUNCE_SECONDS` and capped at `WEBHOOK_PING_MAX_SYNCS_PER_HOUR` (see [webhooks](../webhooks.md#pings)); the intent-to-receive check gets 200 for its correctly signed delivery (which lists no events, so runs nothing) and 401 for the others; the scheduled sync still reads every change.

**Testing.** The tests run against a mock built from Xero's docs (`packages/testkit/src/mocks/xero.ts`), which rotates refresh tokens, rejects the old one, issues access tokens carrying their scopes, answers 401 without a valid token, needs the tenant header and enforces paging, date filters and `If-Modified-Since`. For the nightly run, create a free Xero developer account, connect the Demo Company to an app with the read scopes above, and add `SANDBOX_XERO_CLIENT_ID`, `SANDBOX_XERO_CLIENT_SECRET`, `SANDBOX_XERO_TENANT_ID` and `SANDBOX_XERO_REFRESH_TOKEN` as GitHub Actions secrets. The nightly run can't save the token Xero rotates to, so expect it to fail with `invalid_grant` after its first use until the run can store tokens; reconnect and update the secret to check again.
