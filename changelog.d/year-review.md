- The year review, at `GET /v1/review` (instance key only; `?period=2026`, `2026-Q4` or `2026-12`, by default the last
  whole year, or this year to date in December; `?format=md` for printable Markdown with the same figures): sales,
  online against the store and against the period before, by month with the best and worst, each season peak against
  the same peak a year before (the engagement season counting engagement rings only), and the top 10 pieces and
  categories with the biggest growers and fallers; new, returning and repeat customers; leads by kind and source with
  reply times and the win rate, and the custom funnel's deals won, their value and its biggest leak; ad spend and
  return by channel, the platforms' own claims listed apart; reviews gained and the average rating, returns and the
  revenue saved, gift card sales and redemption; each `STORE_GOALS` goal's periods met and longest run; what KaratOS
  brought in, with the money list's measured results and the recommendations' measured, reported and estimated
  figures kept apart and never added up; and three to five focus points for next year from named rules, each citing
  its report. A section nothing feeds is withheld, null with the not-connected words, never 0; a section whose records
  start partway into the period, or into the period before, says from when. Read-only: nothing is sent.
- The daily brief opens with "Your 2026 review is ready" and the review's top three lines on the first open day of
  January, and with the quarter just ended on the first open day of April, July and October. Ask answers "how was our
  year?", "how was last quarter?" and "what did KaratOS bring in this year?" (`year_review`), with "what did KaratOS
  bring in?" alone and "what did the money list bring in?" staying with money list results. Slack agents get the
  review as context, and the durable history test checks it reads the same after retention.
- Store goals can be read over any span of days (`storeGoalsOverPeriod`), and money list results over any period
  (`moneyResultPeriod`), for the review.
- The value ledger: when one measuring run records the 30, 60 and 90-day results of a recommendation at the same
  instant, the 90-day result now stands. Before, whichever the store listed last stood, so Postgres could report the
  30-day figure.
- The review's customers section links customer value (`customers.customerValue`, `GET /v1/customers/value`) on a
  running instance (with its figures, in the text and the Markdown too) and doesn't repeat customer value's figures.
