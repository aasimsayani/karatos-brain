- The gold buying desk, at `GET /v1/gold-buying` (instance key only), built from the metals department's
  `gold_purchase.completed`, `refining.settlement_line_imported` and `metal.price_updated` events: purchases over 30,
  90 and 365 days by metal and karat with their melt value at the spot of the day, the buy margin, thin-margin buys and
  the payment mix; metal still on hand by metal with its value at the latest spot and what the refiners would pay, the
  oldest lot and the purchases past the hold; refiner settlements by lot and refiner with the realized margin (matched
  by lot, else a fine-gram-weighted average cost labelled as an estimate), the payable share with the low-payable flag,
  fine-weight differences and fees; compliance facts (cash purchases at or over the line Form 8300 uses, purchases without a verified seller ID),
  never legal advice; and four actions, each with a named rule and the evidence. Every money figure carries its
  formula, and a figure not on record is "not known", never 0. Nothing is sold, sent or paid, and no seller name or id
  is kept in the report.
- The daily brief gets a Gold buying section when an action is open; ask answers "what's our margin on gold buying?"
  and "how did the refiner settlement go?" (other metals questions keep their routes); Slack agents get the desk's
  counts and dollars; report readiness has a `gold_buying_desk` check; coverage withholds the desk with the
  not-connected wording when refiner statements send nothing. The money list has `gold_send` (metal past the hold
  after a spot rise), and money list results credit it when a refiner settles that metal.
- `GOLD_HOLD_DAYS` (0 to 60, 10 by default) is a new instance setting, calibrated by the threshold suggestions from the
  days between a purchase and its lot's settlement, and listed in the support status. Gold purchases read an optional
  `lot`. Durable history keeps the purchase and settlement fields the desk reads, none of them personal. No vendor
  scope is added.
- Fixed: an nFusion connector test read its live import up to today by the real clock from a mock market that ended
  on 2026-12-31, so it failed from 2027-01-02 on. The mock market now runs to a day past today.
