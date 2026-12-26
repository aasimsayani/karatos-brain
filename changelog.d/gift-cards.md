- The gift card desk, at `GET /v1/gift-cards` (instance key only): gift cards sold by period, month and channel, with
  the holiday window (November 15 to December 31) called out; the balance outstanding with age buckets; the
  redemption rate by the month sold; the spend over the card on redemption visits (the median and the total: the
  measured uplift); days to first redemption; the cards unredeemed after `GIFT_CARD_NUDGE_DAYS` (default 30, 7 to
  180); and the value of nudging them, the unredeemed balance × the store's own late redemption rate × (1 + its spend
  over the card), or the named planning figures (25% and 40%) while its history is thin, with the formula. A
  redemption is matched to its card by the card's keyed reference, else its recipient, else its buyer, else the oldest
  card with a balance, and each match says how. Connected platforms that don't show gift cards are named, and with
  nothing that reports them connected every figure is `null` with the not-connected wording, never 0. The desk notes
  that an outstanding balance is a liability and that escheat rules vary by state, as information only.
- Gift card lines and payments now reach the sales department from the connectors that already read orders: Shopify's
  `LineItem.isGiftCard` and the order's `gift_card` transactions (under `read_orders`; also `line_items[].gift_card` in
  webhooks), Square's `GIFT_CARD` line items, Lightspeed X-Series lines with a `gift_card_number` (never kept), and
  point-of-sale and SFTP exports' gift card columns, whose card numbers are kept only as an HMAC under
  `CUSTOMER_REF_KEY`. No new scope is asked for. A gift card payment's keyed reference rides on its
  `sale.credit_redeemed` signal. Durable history keeps a sale line's gift card mark and keyed references and a
  Squarespace order line's type, quantity and price, so the desk reads the same after retention.
- Shopify and Square declare `issue_gift_card`, `adjust_gift_card` and `deactivate_gift_card` behind the write gate
  (each needs a named person's approval, capped at 5 a day), turned down, with a test.
- The daily brief gets a Gift cards section when holiday cards are unredeemed past the nudge age; ask answers "how are
  gift cards doing?" and "how much gift card balance is outstanding?" without a holder or card reference; Slack agents
  get counts and dollars only; the money list has a `gift_card_nudge` entry for each of the 10 biggest cards past the
  age (stable id), and money list results credit a redemption by that card or its holder with the whole sale; audiences
  get "gift card holders yet to visit", recipients with consent on record who haven't spent the card or been in; and
  threshold calibration suggests `GIFT_CARD_NUDGE_DAYS` from the store's days to first redemption.
