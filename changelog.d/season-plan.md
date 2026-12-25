- Season plan, at `GET /v1/season` (instance key only; `?event=` for one peak): a built-in calendar of retail jewelry
  peaks (Valentine's Day, Mother's Day and Black Friday weekend computed each year, graduation, the holidays,
  engagement season), changed per instance with `SEASON_EVENTS`. For the next peak it shows the days to go, the last
  day to ship (`SEASON_SHIP_DAYS`, 5 by default), last year's same window by category and SKU with its lift over the
  56 days before, the planned revenue (last season × the year-over-year pace from the last 28 days, with the formula;
  none, said plainly, without history), last season's top movers against stock, days of cover and listings now, paid ad
  spend and return then and now, and a dated checklist (reorder, list, start ads, send the audience campaign with the
  audiences that fit, last day to ship), each step with a stable id and a value from the plan's formula. Dates on a
  day the store is closed move to the open day before. KaratOS orders, lists and sends nothing.
- From `SEASON_LEAD_DAYS` (14 to 120, 45 by default) before the peak, the daily brief has a Season plan section and the
  money list a `season_prep` source for the top gaps (a top mover out of stock, short of cover, or not live online),
  valued at half the season sales the gap puts at risk; money list results count a restock or a live listing of the
  piece as its outcome. Ask answers "are we ready for Valentine's?" and "what should we stock for Mother's Day?", and
  Slack agents get the plan as context. Threshold calibration suggests `SEASON_LEAD_DAYS`, and the support status lists
  both new limits. The durable history test checks the plan reads the same after retention.
