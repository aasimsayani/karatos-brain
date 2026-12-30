- Customer value, at `GET /v1/customers/value` (instance key only): cohorts by the month of each customer's first
  purchase (customers, first-order value, cumulative revenue per customer at 30, 90, 180, 365 and 730 days once every
  customer has had them, repeat rate and median days to the second purchase), and by acquisition channel (the channel
  marketing return credits the first order's visit to, else the lead desk's source for a customer who came in as a
  lead, else in store): customers, first-order average, 365-day value per customer, repeat rate and VIP share
  (`VIP_LIFETIME_CENTS`). Where an ad connector reports spend, each month's cost per new customer and the 365-day
  value-to-cost against the first-order-only ratio, over the months whose customers are a year old. Tiers (new,
  repeat, VIP, lapsed by clienteling's rule, and the top 10%'s share of revenue) and a labelled projection of this
  month's new customers' 365-day value (channel mix × each channel's measured value, never guessed past the store's
  history). Every formula is shown. `CUSTOMER_VALUE_MIN_COHORT` (3 to 200, 10 by default) is the size under which a
  cohort or channel reads "too few to judge". Counts and dollars only; KaratOS sends nothing and changes no budget.
- The daily brief has a Customer value section on the first day of the month the store is open, for the month just
  ended. The money list gains `channel_value`: one entry when a paid channel's customers pay back 1.25 × or more what
  the next best's do while it gets no more than a quarter of the paid spend, worth the amount moved (10% of the other
  channels' last 90 days' spend) × the measured difference in 365-day value-to-cost; money list results count the
  channel's new customers rising afterwards, with no dollars credited. Ask answers "which channel brings the best
  customers?" and "what's a customer worth?", Slack agents get the report as context, threshold calibration suggests
  `CUSTOMER_VALUE_MIN_COHORT` from the spread of the store's customers' 365-day value, the support status lists it,
  coverage reports ad spend as not known rather than $0 with no ad connector, and the durable history test checks
  the report reads the same after retention.
