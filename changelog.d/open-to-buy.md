- Open to buy, at `GET /v1/open-to-buy` (instance key only; `?month=YYYY-MM` for one month): for each of the next
  `OTB_MONTHS` months (1 to 6, 3 by default) and each category, planned sales (last year's same month × the
  year-over-year pace, season peaks lined up by the season plan's calendar, with the formula) + planned end-of-month
  stock (the next month's planned sales × `OTB_STOCK_TO_SALES`, 0.5 to 12, 3.0 by default) − beginning stock − on
  order, all at cost: known costs first (the product's, else a supplier invoice line), else retail × the store's own
  cost ratio or a named 50%, labelled. On order comes from Cin7 Core's and NetSuite's counts and purchase orders,
  else "on order not read". Positive is room to buy, negative is overbought. By category it also shows weeks of supply,
  90-day sell-through and aged stock (no sale in 180 days) as cash tied up, and it suggests reorders inside the budget
  (top movers with low cover, the season plan's gaps, a top pair's partner out of stock) and aged pieces to mark down,
  never below cost, or move. KaratOS orders, prices and sends nothing; the purchase order write actions stay turned
  down by the write gate.
- The daily brief has an Open to buy section on the first day of the month the store is open, and an alert when a
  category goes overbought. The money list gains `otb_reorder` (the top 10 reorders inside the budget, worth half their
  retail value) and `aged_stock` (the category with the most cash tied up in aged stock, worth a quarter of it); money
  list results count stock received, or a stock count going up, for a reorder and a sale of a named piece for aged
  stock. Ask answers "how much should we buy for February?" and "are we overstocked?", Slack agents get the plan as
  context, threshold calibration suggests `OTB_STOCK_TO_SALES` and `OTB_MONTHS`, the support status lists both, and
  the durable history test checks the plan reads the same after retention.
- Catalog gaps (and everything that reads its stock: season plan, pairings, open to buy) adds up a Cin7 Core product's
  stock split by bin and batch at one location, where before the last split read stood for the whole location.
