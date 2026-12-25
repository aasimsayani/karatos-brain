- The returns desk, at `GET /v1/returns` (instance key only): the open returns from the last 30 days, each with its
  best save by a named rule (a free resize for size, an exchange for not liking it or a change of mind, store credit for
  a gift, a repair for damage, "reason not given" when the platform says none), the refund at risk and the save's value
  (refund × a named rate, with its formula); the return rate by product, category, channel and reason over 30 and 90
  days against the period before; the pieces coming back well above the store's own rate (5 or more sold), with a
  likely cause and a listing fix; and what came of the returns (refunded, exchanged, resized, credited or repaired) and
  the revenue kept. A save is the same customer's purchase, store credit spent or repair ticket within 30 days.
- Return reasons are read as codes (`size`, `damaged`, `gift`, `didnt_like`, `changed_mind`, `wrong_item`, `other`):
  from a Shopify refund's `note` (now read in the orders query and the refunds webhook, under `read_orders`), and the
  WooCommerce, BigCommerce and Square refund's `reason`. A Square return now carries `orderId`, so its refund's reason
  joins it. Only the code is kept, never the text: the sales department records it as a signal, which outlasts
  retention. Store credit spent on a sale (a gift card payment) is a signal too.
- The daily brief gets a Returns section when there is an open return or a hotspot; ask answers "how are returns?" and
  "why is this ring coming back?" without naming a customer; Slack agents get counts and dollars only; the money list
  has a `return_save` entry for each open return (stable id) and a `return_hotspot` entry for the worst piece, and money
  list results count an exchange order, store credit spent or a resize or repair by the same customer as a save, never
  a refund.
- `RETURN_RATE_ALERT_PERCENT` (25 to 400, 100 by default) is a new instance setting, calibrated by the threshold
  suggestions and listed in the support status. Durable history keeps a return's id, order and line SKUs and units.
- Refund, return and exchange writes are declared on Shopify (`refund_order`, `create_return`, `create_exchange`),
  WooCommerce and BigCommerce (`create_refund`) and Square (`refund_payment`), each needing a named person's approval and
  capped at 5 a day, and all stay behind the write gate, turned down. No vendor scope is added.
