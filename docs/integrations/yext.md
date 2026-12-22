### Yext

Reads the store's Yext account through Yext's Management API (v2): its locations, the reviews Yext gathers from Google, Yelp, Facebook and the other publishers it watches, where each location is listed and whether each listing is live, and how often people found each location and called, asked for directions or visited its website each day. Read-only by request: its only requests are three GETs (the location, review and listing lists) and one POST that asks Analytics for a report and changes nothing, each with parameters or a body it builds and checks itself. Yext API keys carry no scopes the connector could check, so give the app the key belongs to read access to Entities, Reviews, Listings and Analytics and nothing else.

| Setting | What it is |
| --- | --- |
| `YEXT_API_KEY` | An API key of a Yext app the store owns, with read access to Entities, Reviews, Listings and Analytics |
| `YEXT_ACCOUNT_ID` | The account to read; unset reads the key's own account |
| `YEXT_ENVIRONMENT` | `production` (default) or `sandbox` |

**What it reads.** Each pass reads every location, 50 a page, with its name, address, time zone and whether it is closed. Then the reviews Yext last updated in a range of days, 100 a page: the last two years on the first import, and on each sync after, the days since the last pass ended, starting two days early so a review updated late on a day already read is read again. Then every publisher listing, 100 a page. Then each location's analytics by day, up to yesterday, 31 days a request: two years on the first import, and after that from a week before the last day read, since Yext keeps filling in recent days. Each window is two synchronous reports by day and location: listing impressions, profile views, searches and listing actions, and the actions split by kind.

**Listings and analytics are on by default,** as Google Business Profile's daily metrics are, and each needs its own access in the Yext app (and Listings needs the account's Listings subscription). When Yext answers 403 for either, that part is skipped: the sync writes one `yext.stream_not_read` notice saying which access to add, which the pipeline dead-letters so it shows up next to records that couldn't be read, and goes on. Locations and reviews are read first and are never held up. The notice is written once until the answer changes; each later sync tries again quietly, and the first one after access is given reads two years of analytics. Any other error goes to the sync runner as usual.

**Events.**
- `location.updated` for each location.
- `review.updated` for each review, with its location, publisher, rating, an excerpt, its status, when it was published and last updated, a link to it, how many comments it has, how many are the store's replies, and whether it is still awaiting one.
- `listing.updated` for each listing: its location and publisher, Yext's status, a plain state (`live`; `pending` while waiting on Yext, the store or the publisher; `unavailable`; `opted_out`; or `other` for a status Yext adds later), the listing's address, and for a listing that isn't live, up to five reasons Yext gives. Yext gives no time a listing changed, so it is dated when read.
- `analytics.local_listing_reported` for each location and day, in the shape the Google Business Profile connector gives, with `system: "Yext"`: `impressions`, `profileViews`, `searches` and `actions`, and of those actions `calls`, `directionRequests`, `websiteClicks`, `messages` and `bookings`. Yext leaves out a location's day with nothing to report, and a metric a row doesn't give is zero. A value that doesn't read is listed under `unread`; rows without a location or a day in the window are dead-lettered together.

Each event is keyed by a digest of what was kept, so a changed review, listing or day is stored as a new version and an unchanged one is a duplicate.

**Review desk.** Its reviews feed the [review desk](../review-desk.md) under their publisher, with whether the store replied. Only ratings from 1 to 5 count in the average, so a 10-point score above 5 is left out of it.

**Privacy.** A review is written by a customer, so it keeps no author name or email, and its title and excerpt (the first 500 characters) have email addresses and phone numbers masked. Replies are counted, not copied. A link keeps its address without the query string. A listing's login and screenshot addresses are not kept.

**Rate limits.** Yext allows 5,000 Management API requests an hour. A full two-year import is about 50 report requests on top of the lists. The client sends one request at a time and waits out a 429, a 500 or a 504, doubling from a second, three tries, before the error goes to the sync runner, which resumes from its checkpoint next time, at the page or analytics window it stopped at. A 401 means the key is wrong, and a 403 that the app lacks read access to what the error names.

**Writes.** Replying to a review and changing a location's hours are declared so they can be gated and audited, and are turned off. Each needs a named person's approval, and the client has no request to send either.

**Testing.** The tests run against a mock built from Yext's Management API and Analytics docs (`packages/testkit/src/mocks/yext.ts`), which checks the API key header, the version date, the account, the app's access to each endpoint, page sizes, update-date ranges, that a page token belongs to its query, and a report's metrics, dimensions and dates. Yext's docs show a report row's `day` and metric keys but not how it names the location or the kind of action; the connector reads `entity_id` (or `location_id`) and `action`, and the first live run must confirm those. For the nightly run, add an app in a Yext sandbox account with read access to Entities, Reviews, Listings and Analytics and add its key as the GitHub Actions secret `SANDBOX_YEXT_API_KEY`.
