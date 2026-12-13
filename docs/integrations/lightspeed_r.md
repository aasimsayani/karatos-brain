### Lightspeed Retail R-Series

Reads a store's items, stock at each shop, customers, and sales and refunds from Lightspeed Retail R-Series (formerly Lightspeed Retail, and Merchant OS before that), for the sales, inventory and clienteling departments. It gives the same events as the [X-Series connector](#lightspeed-retail), so the departments and the stock agreement check read either Lightspeed the same way.

| Setting | What it is |
| --- | --- |
| `LIGHTSPEED_R_ACCOUNT_ID` | The store's account number, as in `/API/V3/Account/<number>` |
| `LIGHTSPEED_R_CLIENT_ID` | The client ID of the KaratOS app registered with Lightspeed |
| `LIGHTSPEED_R_CLIENT_SECRET` | That app's client secret, which also encrypts the stored refresh token |
| `LIGHTSPEED_R_REFRESH_TOKEN` | The refresh token from connecting the store; it only seeds the stored one |
| `CUSTOMER_REF_KEY` | The instance's customer reference key, shared with Square, X-Series and the custom forms |

**Sign-in.** The app is registered at `https://cloud.lightspeedapp.com/oauth/register.php`, and the store is connected over OAuth with exactly three scopes, each of which only reads:

- `employee:inventory_read` (view items and inventory) for items and stock;
- `employee:customers_read` (view customer accounts) for customers;
- `employee:register_read` (read sales history) for sales, with their lines and payments.

`employee:all` reads and writes, and every other R-Series scope creates, changes, archives, or reaches something the connector doesn't read, so none is asked for. The client refreshes at `POST https://cloud.lightspeedapp.com/auth/oauth/token`. Every refresh gives a new refresh token, which is saved (encrypted, in the instance's database) before anything else, and only one refresh runs at a time. The connector stops if the token response reports any scope beyond the three (Lightspeed's `systemuserid:<n>` names the user, not a right), or none at all, and if `GET /API/V3/Account.json` shows the token belongs to a different account. A 401 refreshes once.

**Missing scopes.** A list whose scope the connection wasn't granted is never asked for. It is skipped with one undated `lightspeed_r.stream_not_read` notice, which the pipeline dead-letters so the store sees why, and the other lists are still read; the same happens when Lightspeed answers a list with 403. It's tried again on each sync, and the notice comes once until it changes. The connector never asks for a broader scope to make up for one.

**What it reads.** Each pass reads, from `https://api.lightspeedapp.com/API/V3/Account/<account>/`, `Item.json` (with `load_relations=["Category"]`), `ItemShop.json` (with `["Item"]`, for the SKU), `Customer.json` and `Sale.json` (with `["SaleLines","SaleLines.Item","SalePayments","SalePayments.PaymentType"]`), in that order, 100 records a page, `sort=timeStamp`, and `archived=true` for items and customers so archiving one shows up. Each list is asked for the records changed at or after (`timeStamp=>=,<time>`) the latest change the last pass saw, and each answer's `@attributes.next` is followed until it is empty. A next link is followed only when it is `https://api.lightspeedapp.com` with no port or credentials and names the same list of the same account; anything else stops the sync, so the token never goes anywhere else. The checkpoint keeps each list's latest change and, mid-list, the next link, so an interrupted pass resumes on its page. A record changed exactly at the latest time is read again and comes back as a duplicate. The first import reads every item, stock level and customer and five years of sales; an incremental sync with no checkpoint does the same, and one after a finished import carries on from it.

**Rate limit.** Lightspeed meters calls with a leaky bucket per store and app and reports it on every answer in `X-LS-API-Bucket-Level` (`used/size`) and `X-LS-API-Drip-Rate`. The client waits for the bucket to drain whenever fewer than 10 units are left, rather than running into a 429. A 429 (or a 502, 503 or 504) is waited out three times, honoring `Retry-After` up to a minute or else the bucket, before the sync stops and resumes from its checkpoint.

**Events.** The same types and shapes the X-Series connector gives:

- `order.updated` for each change to a sale: its state (open, closed or voided), shop, register, total, line count, customer reference, and when it was voided.
- `sale.completed` once a sale is completed, keyed by sale so an edit never counts it twice: each line's SKU, quantity, unit price before discount and discount (the line's own and its share of the sale's), the total with tax, and how it was paid (the store's payment type names read as card, cash, check, gift card, financing, wire or other).
- `sale.returned` for lines taken back (a negative quantity), with the refund per line. A refund in R-Series is a sale of its own, so the return is recorded against it. An exchange gives both.
- `product.updated` with the item's one variant: its SKU (the store's custom SKU, else Lightspeed's system SKU), its default price, its category as the product type, and whether it's active or archived.
- `inventory.counted` for each shop's stock of an item, dated when it was read. Lightspeed's row for shop 0, the total across shops, is left out. A negative or fractional count is dead-lettered by the inventory schema.
- `customer.profile_updated` under a keyed reference, with a label in place of a name and marketing consent off. Archived customers are left out.

A sale with no readable completion time is dead-lettered. Customer names, emails, phone numbers, birthdays, addresses and notes are never kept, nor sale notes, staff, gift card numbers or costs.

**Writes.** `adjust_inventory` and `update_item_price` are declared behind the write gate and declined while writes are off; no write scope is asked for, so neither could run anyway. Webhooks aren't used: the scheduled sync reads changes by time.

**Testing.** Lightspeed's own R-Series reference (`developers.lightspeedhq.com/retail`) turns automated readers away, so the mock (`packages/testkit/src/mocks/lightspeed_r.ts`) is built from [Lightspeed's support article on the API](https://retail-support.lightspeedhq.com/hc/en-us/articles/229129268-Integrating-with-the-Lightspeed-Retail-POS-R-Series-API) and pages that quote or use the reference, each named in the mock. Its assumptions list what the first live run must confirm, among them the `timeStamp` filter and sort, the token response's `scope`, the meaning of a sale line's amounts, and the shop 0 stock row. The nightly sandbox run reads a trial store once the `SANDBOX_LIGHTSPEED_R_*` secrets are set; as with X-Series, the run can't save the new refresh token, so the secret needs updating after each run.
