- The vendor desk, at `GET /v1/vendors` (instance key only): for each vendor, the open purchase orders and their value
  at cost, the late ones (past their expected date, or past the vendor's median lead time when there is none, by more
  than `PO_LATE_GRACE_DAYS`), lead time (median and 90th percentile over 365 days), fill rate and orders closed short,
  invoice accuracy against the order's unit cost with the money over-billed and its formula, invoices and memos with a
  natural diamond and no warranty statement (the compliance check's own), sell-through over 90 and 365 days and a memo
  vendor's memo sell-through, spend over 90 and 365 days, and a reliability ranking (0.4 × on time + 0.3 × fill rate +
  0.3 × invoice accuracy, over the parts known). Its actions each name a rule and its evidence: chase a late order,
  dispute an over-billed line, place open to buy's reorder with the more reliable vendor for the category, ask for a
  warranty statement. What isn't on record is "not known", never 0. KaratOS orders, disputes and sends nothing.
- The daily brief gets a Vendors section when an order is late, a line is over-billed or a statement is missing; ask
  answers "which purchase orders are late?" and "which vendor is most reliable?" (memo, open to buy, supplier invoice
  and warranty questions stay where they went); Slack agents get the desk for a vendor question; report readiness has a
  `vendor_desk` check. The money list has a `vendor_action` source (late orders to chase and over-billed lines to
  dispute) with stable ids, and money list results credit an order received and a vendor's credit line.
- `PO_LATE_GRACE_DAYS` (0 to 30, 3 by default) is a new instance setting, calibrated by the threshold suggestions and
  listed in the support status. Durable history keeps the purchase order, receipt, books order and supplier line fields
  the desk reads, none of them personal.
- Purchase orders may carry a vendor name, lines (SKU, quantity, unit cost, category) and no expected date; receipts may
  carry their lines and a closed-short flag; supplier invoice lines may name their purchase order. The late purchase
  order rule skips an order with no expected date. No vendor scope is added.
