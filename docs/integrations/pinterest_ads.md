### Pinterest Ads

Reads one Pinterest ad account's campaigns and their analytics by day through Pinterest's API (v5), so marketing return can set Pinterest spend against the orders it brings. Read-only two ways over: the connection holds `ads:read` and nothing that writes (the connector stops if the token holds `ads:write` or any scope but `ads:read` and `user_accounts:read`), and the client's only requests are GETs of the ad account, its campaign list and its campaign analytics, for the ad account in the settings, with parameters it builds itself.

| Setting | What it is |
| --- | --- |
| `PINTEREST_CLIENT_ID`, `PINTEREST_CLIENT_SECRET` | The store's Pinterest app, the same one the [Pinterest](#pinterest) connector uses |
| `PINTEREST_ADS_REFRESH_TOKEN` | A refresh token of its own, from a user who can see the ad account, with only `ads:read` |
| `PINTEREST_ADS_AD_ACCOUNT_ID` | The ad account's numeric ID |

**What it reads.** The ad account (for its currency), every campaign that can have spend (`ACTIVE`, `PAUSED` and `ARCHIVED`, 250 a page), then `campaigns/analytics` by day for 250 campaigns a read: `SPEND_IN_MICRO_DOLLAR`, paid impressions (`IMPRESSION_1`), paid Pin clicks (`CLICKTHROUGH_1`), and the checkouts Pinterest attributes to the ads (`TOTAL_CHECKOUT`) with their value (`TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR`). The attribution windows are said out loud, Pinterest's defaults: 30 days after a click or an engagement, 1 day after a view, reported on the day of the ad action.

**Lookback.** Pinterest's campaign analytics reach back 90 days before today, in UTC, and a read covers at most 90 days. So the historical import reads those 90 days, and history older than that never reaches the instance; durable history keeps what was read past the raw-data window. Each later sync reads again from 30 days before the last day the previous pass read, never further back than Pinterest keeps, since checkouts keep being attributed to past clicks. A pass resumed after days off starts at the oldest day Pinterest still has.

**Privacy.** Analytics are totals by campaign and day, so nothing names a person. Campaign names are cut short, and one holding an @ is dropped.

**Rate limits and errors.** A 429 or a 5xx is retried three times, after Pinterest's `Retry-After` or doubling from a second, before the error goes to the sync runner, which resumes from its checkpoint next time. A 401 renews the access token once. A 403 means the connected user doesn't own the ad account or hold the Admin, Analyst or Campaign Manager role on it; a 404 means the ad account ID is wrong.

**Writes.** Pausing a campaign and changing its spend cap are declared, so they can be gated and audited, and both are turned off. Each needs a named person's approval and is capped at five a day. Turning them on would also need `ads:write`, which isn't requested.

**Events.** `ads.campaign_reported`, the same event Google Ads, Meta Ads and TikTok Ads give, one per campaign and day, with spend and checkout value in cents of the ad account's currency, checkouts as `conversions`, and days in UTC. Each is keyed by its day, its campaign and a digest of its numbers, so a revised row is stored as a new version and an unchanged one is a duplicate. A row without a campaign ID or a day that reads is dead-lettered. In [marketing return](../marketing-return.md) its spend is the **Pinterest Ads** channel, beside the orders the store traced to it (`epik` click IDs and paid Pinterest tags); unpaid Pinterest stays its own channel.

**Testing.** The tests run against a mock built from Pinterest's OpenAPI description (`packages/testkit/src/mocks/pinterest_ads.ts`), which checks the client credentials, `ads:read`, the one ad account, the 90-day window, 250 campaigns a read, the columns, granularity and attribution windows, page sizes and bookmarks. Pinterest's sandbox doesn't serve analytics, so the nightly run reads a test ad account through the real API once `SANDBOX_PINTEREST_ADS_REFRESH_TOKEN` and `SANDBOX_PINTEREST_ADS_AD_ACCOUNT_ID` are set with the test app's `SANDBOX_PINTEREST_ADS_CLIENT_ID` and `SANDBOX_PINTEREST_ADS_CLIENT_SECRET`.
