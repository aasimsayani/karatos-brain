- Audiences, at `GET /v1/audiences` (instance key only): the store's own customers in eight campaign segments (lapsed
  best customers, bridal follow-on, anniversaries and occasions in the next 30 days, back-in-stock wish lists, viewed but
  not bought, repair customers who've never bought, first-time buyers 30 to 90 days ago), each with a description, a
  size, an estimated value (base × a named rate, as the money list values its entries), a campaign theme and the best
  send window. Customers without consent where it is tracked, with an open help desk ticket or a refund in 90 days, or
  reached by a Mailchimp or Attentive campaign in the last `AUDIENCE_COOLDOWN_DAYS` are left out. Each segment reports
  how later campaigns to it did (reached, bought within 14 days, revenue), or "not connected" when no tool that says who
  a campaign reached is.
- `GET /v1/audiences/:id/export.csv` (instance key only; the support key never exports): one segment as a CSV of
  email, phone, first name, segment id and reason code only, for customers who agreed, a phone number only with text
  consent, from the profiles the store's own systems post. Every export is recorded in `audit_log`, and exports are
  limited to 20 an hour. The export is personal data and the store is responsible for sending; KaratOS never sends and
  never pushes a list into Klaviyo, Mailchimp or Attentive, whose write actions stay behind the write gate, turned down.
- The daily brief names the two biggest audiences on Mondays; ask answers "who should we email?" and "which customers
  should we win back?" without naming a customer; Slack agents get sizes and values only; the money list has one
  "send the X campaign" entry (`audience_campaign`) for the biggest segment, with a stable id for the week.
- `AUDIENCE_COOLDOWN_DAYS` (1 to 90, 14 by default) is a new instance setting, calibrated by the threshold suggestions
  and listed in the support status. Durable history keeps the consent, campaign, audience member and Attentive message
  fields audiences read, by keyed reference only; customer profiles keep nothing, so retention clears contact details.
