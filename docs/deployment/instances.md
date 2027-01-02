# One instance per client

Brain A is open source, but every client's data lives in a deployment of its own. Fuse Jewelry is the first client and gets the first instance.

## What an instance is

| Piece | One per client | Why |
| --- | --- | --- |
| Supabase project | Yes | Separate database, backups, keys and bills. One client's breach or mistake can't reach another. |
| Running container | Yes | The `karatos-brain` image, started with that client's settings. |
| `ORGANIZATION_ID` | Yes | Stamped on every row. The API refuses events for any other organization. |
| `INSTANCE_API_KEY` | Yes | Only that client's agents and connectors can call the instance. |
| `SUPPORT_API_KEY` | Optional | Whoever supports the instance can check its health, setup and syncs without seeing the business's data. See [support access](../security.md#support-access-without-seeing-data). |
| Private instance repo | Yes | Holds the client's deploy settings and custom modules. Never holds secret values. |
| Code | Shared | Every instance runs the same public image, so a fix ships to everyone. |

Isolation is layered. A request needs the right API key. Every event is pinned to the instance's organization, and Postgres row-level security filters every table by organization. On top of that, each client has a physically separate database.

```
                    public repo: aasimsayani/karatos-brain
                    └── image: ghcr.io/aasimsayani/karatos-brain
                                 │
             ┌───────────────────┴───────────────────┐
             ▼                                       ▼
  Fuse Jewelry instance                    Next client's instance
  ├── private repo: fuse-jewelry-brain     ├── private repo: <client>-brain
  ├── container  (ORGANIZATION_ID=fuse-jewelry)    ├── container
  ├── Supabase project: fuse-jewelry-brain ├── Supabase project
  └── secrets in the host's secret store   └── secrets in the host's secret store
```

## Setting up a new client

1. **Create the client's Supabase project.** Name it `<client>-brain` and save the database password in your password manager.
2. **Create a private repo** from [`deploy/instance-template`](../../deploy/instance-template), named `<client>-brain`.
3. **Collect the settings.** In a checkout of this repo, run:
   ```bash
   cp .env.example .env.local
   npm run secrets:setup
   ```
   The tool generates the keys it can (API key, webhook secret) and walks you through the rest one at a time, with where to find each value. See [secrets](../secrets.md).
4. **Create the tables:** `npm run db:migrate`. The instance also does this on start when `MIGRATE_ON_START=true`.
5. **Deploy the image** to your host with the same settings in its secret store, and check `GET /healthz`. The log names any listed integration it can't sync yet and what it is missing; see [syncing on a schedule](../integrations.md#syncing-on-a-schedule).
6. **Hand out the API key** only to that client's agents and connectors.
7. **Set up support access, if the client wants it.** Generate a support key with `npm run secrets:setup -- --generate-only --purposes core,instance,migrations,support`, put `SUPPORT_API_KEY` in the host's secret store and restart. Give that key, never `INSTANCE_API_KEY`, to whoever supports the instance; it reaches only `GET /healthz`, `GET /v1/integrations` and `GET /v1/support/status`. For a client who wants their data kept from you, the client creates and owns the Supabase project and the host account in steps 1 and 5, and shares only the support key: anyone with database or host access can still read everything.

## Monitoring instances

Run the [instance monitor](../monitoring.md) from a private ops repo to hear when an instance stops answering, a connector fails or falls behind, dead letters pile up, migrations are missing, scheduled reasoning keeps failing or a [go-live readiness](#going-live) check fails. It uses only each instance's support key, so it never sees business data, and it can keep one GitHub issue per instance in the ops repo, closing it when the instance is healthy again.

## Verifying synced numbers

Once a client's systems are connected and their history has imported, run `npm run verify-sync` against the instance to show that its numbers match the source systems' own. For a period of store days, it compares Shopify and Square sale counts and gross, Stripe charges, refunds from all three and Klaviyo's new profiles with what synced, and lists the ids of any record on one side only. It needs the instance API key, because the ids are business records, and it makes no writes. See [verifying synced numbers](../verify-sync.md).

## Going live

When an instance is first connected to a real store, `GET /v1/readiness` answers one question: is it ready to go live, and if not, what's missing? It reads only what the instance already has: its settings (names and whether each is set and in the expected form, never a value), the sync runner's last runs, each connector's import checkpoint, dead-letter counts, which kinds of records are stored and when, scheduled reasoning, the last [sync verification](../verify-sync.md)'s outcome and the [threshold suggestions](../thresholds.md). It calls no vendor, and it never syncs, verifies or reasons itself. It needs the instance key: the support key gets 403, because the report says which kinds of business records the store has and when they are from, and works threshold suggestions out from them. The support status already gives support the rest, and a summary of readiness on request (see [readiness for the support key](#readiness-for-the-support-key)).

```bash
INSTANCE_API_KEY=... npm run readiness -- --url https://<instance-host>
INSTANCE_API_KEY=... npm run readiness -- --url https://<instance-host> --json
```

`npm run readiness` reads the key from `INSTANCE_API_KEY`, never from a flag, sends it only to `GET /v1/readiness` on the instance's own host, follows no redirect and replaces the key with `[redacted]` in anything it prints. It prints the verdict, the next steps and every check, failures first, then the reports: each with its share of inputs known, its money value where it has one, why and its next step. It exits 0 when the instance is ready, with or without warnings, 1 when it isn't, and 2 when the report couldn't be read.

The answer is `{ "readiness": { generatedAt, verdict, summary, nextSteps, moreSteps, checks } }`. `verdict` is `ready`, `ready_with_warnings` (nothing fails, something warns) or `not_ready` (something fails). `summary` counts the checks by status. `nextSteps` lists what to do, every failing check's step and then every warning's, in the order of the checks below and each once, at most 10; `moreSteps` counts any left off, which are still on their checks. Each check has `id`, `area`, `subject` (the integration or department, or null), `status` (`pass`, `warn`, `fail` or `not_applicable`), a one-line `reason` and the `nextStep` to take (null when there is none), and `at` and `ageHours` when it is about a time, such as a last sync.

| Check | Passes when | Otherwise |
| --- | --- | --- |
| `settings` | Every setting the instance itself needs, from the [secrets manifest](../secrets.md), is set and in the expected form | Fails naming what is missing or malformed; an optional setting in the wrong form warns |
| `connectors` | Present only when `ENABLED_INTEGRATIONS` is empty | Fails: no system is connected |
| `connector.<id>.settings` | The connector has its settings and is syncing | Fails when it isn't syncing (with why); warns when it syncs but a setting the manifest lists is missing or malformed |
| `connector.<id>.import` | Its historical import has finished, with when | Fails until it has, saying when the last attempt failed |
| `connector.<id>.sync` | Its last sync succeeded within 24 hours (or two `SYNC_INTERVAL_MINUTES`, if longer), with how long ago | Fails when the last sync failed (scrubbed error); warns when it is older, or hasn't run since the instance started |
| `connector.<id>.dead_letters` | No dead letters from it | Warns with the top reasons; fails at 100 or more |
| `connector.<id>.webhooks` | The [webhook route](../webhooks.md) takes its deliveries at `/v1/webhooks/<id>`: it is turned on and every setting its webhook needs is set | Warns when a webhook signing setting is set but another the route needs isn't, so the vendor's deliveries are answered 404. Once the route takes them, warns when none has been accepted for more than 7 days, or when at least 3 in the last 24 hours were all turned away (usually a wrong signing secret); see [delivery health](../webhooks.md#delivery-health). Not applicable when the route doesn't take that integration's webhooks or none of its settings are set: the scheduled sync reads every change |
| `dead_letters` | No dead letters from sources that aren't connectors turned on | As above |
| `departments` | At least one department turned on has the data its rules need | Fails when none does, or none is on |
| `department.<id>` | Each of its needs has records (inventory needs stock and sales, finance needs bank or books, repairs needs tickets, and so on), with when the newest is from, and the rules have run | Fails when a department named in `ENABLED_DEPARTMENTS` lacks data; warns when one is on only because the list is empty. Warns when it has data the rules haven't run over yet |
| `reasoning` | Scheduled reasoning is on and the rules finished a run within three intervals | Fails when they never have, or three runs in a row failed; warns when it is off, behind, or a run just failed |
| `verify` | The last sync verification matched every system it checked, with when and the days it covered | Warns when it hasn't been run, with the `npm run verify-sync` command for the last 14 store days, or a system couldn't be checked; fails on a mismatch. Not applicable when no system turned on can be verified yet |
| `thresholds` | The store's history agrees with every threshold it can suggest | Warns with how many suggestions differ, pointing at `GET /v1/thresholds/suggestions`; keeping your own values is fine. Not applicable with too little history |
| `backups` | A [recorded backup](#backups) finished within `BACKUP_MAX_AGE_HOURS` (default 26) and was read back first, with when, its size and whether it is kept off the database's machine; or `BACKUP_PROVIDER_MANAGED=on` says the database host takes the backups, which passes as provider-managed | Fails when no backup has been recorded; warns when the last one is older than `BACKUP_MAX_AGE_HOURS` or wasn't read back. Not applicable when the instance keeps no backup records |
| `retention` | Always, saying how many days raw vendor data is kept (`RAW_RETENTION_DAYS`) | |
| `monitoring` | A support key is set, so the [instance monitor](../monitoring.md) can watch the instance | Warns without one |
| `reports` | Present when any sales report is set up: every report set up has the data it needs, with the mean share of their inputs known | Warns when any report is missing data, pointing at `GET /v1/readiness/reports`; fails only when a report's own setting isn't in its expected form |
| `report.<id>` | One per report set up (the money list, the price check, the website funnel and the others), ordered by what each is worth now: every input it needs is known, with `knownShare` and `valueCents` | Warns naming the first input it is short of and the single most valuable step; never fails on missing data, only when one of its own settings (such as `PRICE_TARGET_MARGIN_PERCENT`) isn't in its expected form. See [report readiness](../report-readiness.md) |

### Report readiness

So the reports work from the first day, readiness also checks each sales report: what data it needs, how much of it is known, and the one step that would fill it most. The report gets a `reports` section (`{ summary, knownShare, nextSteps, reports }`, each report with its status, share known, money value, reason and next step) and a `reports` check with one `report.<id>` check per report set up. `GET /v1/readiness/reports` gives every input of every report. It takes the instance key only, exactly as `GET /v1/readiness` does, and answers 503 where readiness isn't set up. The reports count in the verdict only as warnings, so a store with nothing connected yet is `ready_with_warnings` on their account, never `not_ready`, unless a report's own setting is malformed. `npm run readiness` prints them in their own section. See [report readiness](../report-readiness.md) for what each report checks and the thresholds.

Sync verification is heavy, so readiness never runs it: each run of `POST /v1/verify` keeps its outcome (when, the store days and each system's match, mismatch or unavailable, never a record id or amount) in the `verify_runs` table, and readiness reads the latest.

### Backups

The instance can't see its database host's backups, so the backup job tells it about each one. After a backup finishes and has been read back (`pg_restore --list` on the dump), the job runs:

```sh
ORGANIZATION_ID=... SUPABASE_DB_URL=... npm run backup:record -- --where off_machine --verified --file <dump>
ORGANIZATION_ID=... SUPABASE_DB_URL=... npm run backup:record -- --where same_machine --verified --size <bytes> --sha256 <hex>
```

That keeps one row in the `backup_runs` table: when the backup finished (`--at`, an ISO time, default now), its size and SHA-256 (read from `--file`, or given), the kind of place it was kept (`--where`: `same_machine` or `off_machine`, nothing else) and whether it was read back (`--verified`). Never the dump, its path, a host, a bucket or a URL, which can carry credentials. It needs `npm run build` first, and exits 2 on a wrong argument and 1 when the database couldn't take the row. On the [self-hosted stack](self-hosted.md#backups), `scripts/install.sh backup` reads each dump back and records it on its own.

Readiness reads the backup that finished last. Its `backups` check fails until one is recorded, warns when that one is more than `BACKUP_MAX_AGE_HOURS` old (default 26: a daily backup with two hours' slack, allowed 1 to 720) or wasn't read back, and passes otherwise; a backup kept only on the database's machine passes with a reminder to copy it off. Where the database host takes the backups itself, such as a managed Postgres plan that includes them, set `BACKUP_PROVIDER_MANAGED=on` (default off) and the check passes as provider-managed without looking for records. Check the plan first: Supabase's free plan, for one, takes none. Both are plain settings, read when the instance starts.

### Readiness for the support key

`GET /v1/support/status?readiness=1` adds a `readiness` section to the support status, so whoever supports the instance, and the [instance monitor](../monitoring.md), can see whether it is ready without the instance key. It is the same report cut down to `{ generatedAt, verdict, summary, checks }`, each check only its `id`, its `status` and a fixed phrase for that kind of check and status, such as `{ "id": "connector.stripe.sync", "status": "fail", "reason": "last sync failed" }`. The report's own reasons and next steps are left out, because they name settings, counts, times, vendor errors and commands; so are `area`, `subject`, `at` and `ageHours`. A subject that isn't a plain lowercase id shows as `other`. `npm run readiness` with the instance key gives the full report.

It goes on the support status rather than opening `GET /v1/readiness` to the support key, so the support key still reaches only `GET /healthz`, `GET /v1/integrations` and `GET /v1/support/status`, and the full report stays the instance key's. It is worked out only when asked, since it reads stored records and the threshold history; without `?readiness=1` the status is unchanged. `readiness` is null when the instance doesn't make the report, and `{ "error": "..." }` with the error's class name when the report couldn't be worked out, which leaves the rest of the status answering. Any value other than `1` answers 400.

## Store hours

Clienteling's [customers waiting on a reply](../departments/README.md#customers-waiting-on-a-reply) counts only the hours the store is open, so a text sent at closing time isn't four hours late by morning. Each instance sets its own hours. Left unset, they stay Monday to Saturday, 10:00 to 18:00, as before.

`STORE_HOURS` is a list of entries separated by semicolons, each one days and then hours:

```
mon-fri 10:00-18:00; sat 10:00-17:00; sun closed
tue-sat 10:00-13:00, 14:00-19:00
```

- **Days** are `mon`, `tue`, `wed`, `thu`, `fri`, `sat` and `sun`, or the full English names. A range runs forward through the week from Monday to Sunday (`mon-fri`, `fri-sun`), so a range across the end of the week is split: `sat-sun, mon`. Days and ranges are joined with commas (`mon, wed, fri-sat`). Naming a day twice is an error.
- **Hours** are `closed`, or one or more 24-hour ranges joined with commas (`10:00-13:00, 14:00-18:00` for a store that closes for lunch). Times fall on the quarter hour (`:00`, `:15`, `:30` or `:45`), from `00:00` to `24:00`, and `24:00` closes at midnight. A day's ranges may touch but not overlap.
- **Past midnight** is rejected rather than guessed at: write `fri 22:00-02:00` as `fri 22:00-24:00; sat 00:00-02:00`.
- A day no entry names is closed, and a week that is never open is an error. Case and spacing don't matter, and a trailing semicolon is ignored.

`STORE_CLOSED_DATES` lists days the store is shut whatever its week says, such as holidays, as `YYYY-MM-DD` separated by commas (`2026-11-26,2026-12-25`). Dates are on the store's calendar, so a holiday in Los Angeles runs from midnight to midnight there.

Both are read on the clock of `STORE_TIME_ZONE`, so 10:00 stays 10:00 across a clock change and the 23- and 25-hour days count their real hours. `AWAITING_REPLY_HOURS` (default 4, allowed 1 to 72) is how many of those hours a customer waits before they are raised.

The instance checks all three when it starts and won't start with one it can't read, naming the setting and the part that's wrong, such as `STORE_HOURS: "tues" in "tues 10:00-14:00" isn't a day; use mon, tue, wed, thu, fri, sat or sun`. `GET /v1/support/status` shows what it read under `settings`: `{ storeHours: { timeZone, hours, week, closedDates }, awaitingReplyHours }`, where `hours` is the week written back in the same form (`mon-sat 10:00-18:00; sun closed`) and `week` lists each day's ranges, Monday first. These are settings, never business data.

| Setting | Default | What it does |
| --- | --- | --- |
| `STORE_HOURS` | `mon-sat 10:00-18:00; sun closed` | When the store is open, in the form above |
| `STORE_CLOSED_DATES` | none | Comma-separated `YYYY-MM-DD` days the store is shut |
| `AWAITING_REPLY_HOURS` | `4` | Open hours, 1 to 72, a message waits before clienteling raises it |
| `LEAD_REPLY_TARGET_HOURS` | `2` | Open hours, 1 to 72, from when the [lead desk](../lead-desk.md) first sees a new inquiry to when its first reply is due |
| `LEAD_QUIET_DAYS` | `3` | Days, 1 to 29, without a word from the customer after the store answered before the lead desk says a lead has gone quiet |

## File search exclusions

[Business file search](../file-search.md) indexes the files the file connectors already bring in, inside the instance. `FILE_SEARCH_EXCLUDE` leaves some out, so they are never searchable. A bad entry stops the instance from starting, naming the entry's position. `FILE_CONTENT_FETCH` also reads the text inside Dropbox and OneDrive text files, PDFs, Word documents, Excel workbooks and PowerPoint decks, and Notion pages, read-only and with the access those connectors already hold; the text stays in the instance's Postgres. It is off unless set, since it reads text the connectors never read before. Google Drive and Airtable stay names only: reading inside Drive files would need a broader scope the connector doesn't ask for. See [reading what is inside files](../file-search.md#reading-what-is-inside-files).

| Setting | Default | What it does |
| --- | --- | --- |
| `FILE_SEARCH_EXCLUDE` | none | Comma-separated sources (`dropbox`), a source's folder by name or reference (`google_workspace:HR`), or any source's folder (`*:Payroll`). Sources: `google_workspace`, `dropbox`, `microsoft_onedrive`, `notion`, `airtable` |
| `FILE_CONTENT_FETCH` | `off` | `off`, `on` for every connector that can, or comma-separated `dropbox`, `microsoft_onedrive`, `notion`. Each needs its connector's settings; one without them is logged as skipped, naming what it lacks. Excluded files are never read |

## Bench limits

The [bench department](../departments/bench.md) raises a job that sits in one stage longer than its limit, and one that loses more metal than the workshop's tolerance. Both are plain settings checked when the instance starts; one it can't read stops it, naming the part that's wrong.

| Setting | Default | What it does |
| --- | --- | --- |
| `BENCH_STAGE_LIMIT_DAYS` | design 7, casting 4, setting 4, finishing 3, qc 2, on_hold 14 | Whole days, 1 to 365, a job can be in a stage before it is raised: one number for every stage (`5`), stages of their own (`casting=5, setting=3`), or both (`5, qc=1`) |
| `BENCH_METAL_LOSS_PERCENT` | `3` | The metal a job may lose across its stages, as a percent of the most issued to it, above 0 and up to 50 |

Once the store has some history, [threshold calibration](../thresholds.md) suggests these two settings, `AWAITING_REPLY_HOURS` and the [retail day limits](#retail-day-limits) from it, with the evidence. It changes nothing; the settings stay yours to set.

## Retail day limits

[Retail rules](../departments/README.md#retail-day-limits) raise something after a number of days: aged stock, a finished repair waiting for its customer, a custom order stuck at one stage, a missed call, a lapsed VIP, an upcoming occasion, a memo coming due, an overdue invoice, cash not yet deposited, a custom order at risk of missing its date, an old insurance appraisal, a campaign ready to measure, cash payments to review, diamond paperwork to chase, a piece to reorder and a custom quote with no answer. Each is a plain setting checked when the instance starts; one it can't read stops it, naming the setting. Leaving them unset keeps the rules as they always were.

| Setting | Default | What it does |
| --- | --- | --- |
| `INVENTORY_AGED_DAYS` | `270` | Days, 1 to 1095, a piece in stock sits, since it was first received and since it last sold, before inventory raises it |
| `REPAIR_PICKUP_REMINDER_DAYS` | `30` | Days, 1 to 365, a finished repair waits before repairs says to remind the customer |
| `REPAIR_UNCLAIMED_DAYS` | `180` | Days, 2 to 1825, a finished repair waits before repairs says to send a written final notice. Must be more than `REPAIR_PICKUP_REMINDER_DAYS`, or the reminder would never be sent; the instance won't start otherwise |
| `CUSTOM_ORDER_STALLED_DAYS` | `14` | Days, 1 to 365, a custom order sits at one unfinished stage before custom orders raises it |
| `MISSED_CALL_DAYS` | `7` | Days, 1 to 60, back that clienteling raises a missed call nobody has called or texted back. Older calls drop off the list |
| `VIP_LAPSED_DAYS` | `365` | Days, 30 to 1825, since a VIP's last purchase before clienteling raises them as lapsed |
| `OCCASION_LEAD_DAYS` | `21` | Days, 1 to 90, ahead that clienteling raises a consenting customer's birthday or anniversary |
| `MEMO_WARNING_DAYS` | `14` | Days, 1 to 90, before a memo is due back that buying raises it |
| `INVOICE_OVERDUE_DAYS` | `30` | Days, 1 to 365, past its due date that an unpaid invoice counts as overdue |
| `CASH_DEPOSIT_LAG_DAYS` | `3` | Days, 1 to 14, cash sales have to reach the bank before finance compares them with cash deposits |
| `CASH_DEPOSIT_WINDOW_DAYS` | `30` | Days, 7 to 90, of cash sales and cash deposits finance compares. Must be more than `CASH_DEPOSIT_LAG_DAYS`, or there would be no cash sales to compare; the instance won't start otherwise |
| `CUSTOM_ORDER_AT_RISK_DAYS` | `7` | Days, 1 to 90, before its due date that custom orders raises an order still before finishing |
| `APPRAISAL_UPDATE_YEARS` | `3` | Years, 1 to 10, after an insurance appraisal that appraisals offers the customer an update |
| `CAMPAIGN_MEASURE_DAYS` | `14` | Days, 1 to 90, after a campaign is sent that marketing measures the sales attributed to it |
| `STRUCTURING_REVIEW_DAYS` | `30` | Days, 7 to 365, of one customer's cash payments that compliance's structuring watch adds up for AML review. Set it from the store's written AML program; no law sets it |
| `WARRANTY_REVIEW_DAYS` | `90` | Days, 7 to 365, back that compliance checks natural-diamond invoices and memos for their System of Warranties statement |
| `REORDER_SALES_DAYS` | `60` | Days, 14 to 365, of recent sales the reorder rule counts when a piece is down to one or none |
| `CUSTOM_QUOTE_FOLLOWUP_DAYS` | `3` | Days, 1 to 30, a custom quote waits with no answer before custom orders raises it and the [custom deal funnel](../custom-funnel.md#follow-ups) lists a follow-up |
| `SALES_PACE_ALERT_PERCENT` | `50` | Percent, 10 to 90, of a normal day's online sales by the same time of day below which [sales pace](../sales-pace.md) raises an alert, once a normal day has at least three orders by then |
| `MARKETING_NO_SALES_DAYS` | `7` | Days, 2 to 56, in a row a paid ad channel can spend with no online order traced to it before [marketing return](../marketing-return.md#spend-running-with-no-sales) raises it |
| `REVIEW_ASK_DAYS` | `7` | Days, 1 to 30, after an online order is delivered, a custom order picked up or a repair collected that the [review desk](../review-desk.md#ask-for-a-review) lists the customer to ask for a review |
| `APPOINTMENT_CONVERSION_DAYS` | `14` | Days, 1 to 60, after a kept consult within which a sale or a custom quote counts as its conversion on the [appointment desk](../appointment-desk.md#the-report) |
| `AUDIENCE_COOLDOWN_DAYS` | `14` | Days, 1 to 90, after a campaign reached a customer (a Mailchimp campaign to their audience, an Attentive one-time message) during which they are left out of every [audience](../audiences.md#who-is-kept-out) |
| `SEASON_LEAD_DAYS` | `45` | Days, 14 to 120, before a peak that the [season plan](../season-plan.md) starts showing in the brief and the money list |
| `SEASON_SHIP_DAYS` | `5` | Days, 1 to 21, before a peak that are the last day to ship an online order so it arrives in time, in the [season plan](../season-plan.md#the-checklist) |
| `SEASON_EVENTS` | empty | Peaks to add, move or leave out of the [season plan](../season-plan.md#the-calendar)'s calendar: `-graduation; anniversary_sale=03-15; trunk_show=2027-04-10/14`. A part that can't be read stops the instance from starting, with the part named |
| `PAIRING_MIN_ORDERS` | `5` | Visits, 2 to 100, a pair of pieces or categories must be bought together in (or customers must make a follow-on) before [pairings](../pairings.md) show it |
| `PAIRING_WINDOW_DAYS` | `365` | Days, 30 to 1096, of completed sales [pairings](../pairings.md) are worked out over, and the `ready_for_next_piece` audience with them |
| `STORE_GOALS` | (empty) | The store's [goals](../store-goals.md), one per metric, such as `web_sales_per_day=1..5; quality_custom_leads_per_week=10; online_revenue_per_month=25000`. A value it can't read stops the instance and names the setting. Empty: no goals, no Goals section |
| `QUALITY_LEAD_MIN_CENTS` | `300000` | Cents, 10000 to 10000000, a custom lead's budget, quote or order, or the customer's past spend, must reach to be a [quality lead](../store-goals.md#quality-custom-leads) |
| `FUNNEL_DROP_ALERT_PERCENT` | `25` | Percent, 5 to 90, a [website funnel](../website-funnel.md) step's conversion must fall against the period before to be the biggest drop (28 days) or the brief's alert (7 days) |
| `PRICE_TARGET_MARGIN_PERCENT` | `50` | Percent, 10 to 80, of margin over its known cost a piece's price should leave: [the price check](../price-check.md) flags a piece under it and works out the price that leaves it |
| `MONEY_RESULT_DAYS` | `14` | Days, 1 to 60, after a money list entry is marked done (or first shown, for the baseline) within which its outcome counts in [money list results](../money-list-results.md) |
| `RETURN_RATE_ALERT_PERCENT` | `100` | Percent, 25 to 400, above the store's own return rate at which a piece with 5 or more sold in 90 days is a [returns desk](../returns-desk.md) hotspot |
| `REPAIR_LATE_GRACE_DAYS` | `0` | Days, 0 to 30, past its promised day before an open repair counts as late on the [repair desk](../repair-desk.md#settings), and that a finished one may run and still be on time. An out-of-range value stops the instance and names the setting |
| `GOLD_HOLD_DAYS` | `10` | Days, 0 to 60, metal bought from the public is held before the [gold buying desk](../gold-buying-desk.md#the-hold) lists it as past the hold and ready to send to a refiner. Set it to at least your state's hold period for secondhand goods. An out-of-range value stops the instance and names the setting |

| `PO_LATE_GRACE_DAYS` | `3` | Days, 0 to 30, past its due day before an open purchase order counts as late on the [vendor desk](../vendor-desk.md#settings), and that a received one may run and still be on time. An out-of-range value stops the instance and names the setting |

| `GIFT_CARD_NUDGE_DAYS` | `30` | Days, 7 to 180, after a gift card is sold unredeemed before the [gift card desk](../gift-cards.md) lists it to nudge |
| `CATALOG_GAP_MIN_CENTS` | `50000` | Cents, 5000 to 1000000 ($50 to $10,000), of retail stock at or over which [catalog gaps](../catalog-gaps.md#catalog_gap_min_cents) raises a piece in stock but not on the website for 7 days |
| `PRODUCT_COVER_DAYS` | `14` | Days of cover, 3 to 90, under which [product performance](../product-performance.md#product_cover_days) calls a strong seller out to restock and the selling-out rule raises it |
| `OTB_MONTHS` | `3` | Months, 1 to 6, that [open to buy](../open-to-buy.md#settings) plans, this month first |
| `OTB_STOCK_TO_SALES` | `3.0` | Stock to carry at a month's end as a multiple of the next month's planned sales, 0.5 to 12, in [open to buy](../open-to-buy.md#settings) |
| `MEMO_TERM_DAYS` | `60` | Days, 7 to 365, a memo runs when its system gives no due-back day: [the memo desk](../memo-desk.md) estimates it as the memo date + this, labelled as an estimate |
| `CUSTOMER_VALUE_MIN_COHORT` | `10` | Customers, 3 to 200, a cohort or channel needs before [customer value](../customer-value.md#settings) judges its per-customer figures; under it, "too few to judge" |
| `COVERAGE_LOOKBACK_DAYS` | `90` | Days, 7 to 730, a record sent another way (`POST /v1/events`, an import) keeps its system connected for each report it feeds, in [coverage](../coverage.md#records-sent-another-way). Every system that sent within it counts, not only the one that sent last; one that has sent none of a report's records in that time counts as not connected, and the not-connected line says so |

[Threshold calibration](../thresholds.md) suggests `INVENTORY_AGED_DAYS`, `REPAIR_PICKUP_REMINDER_DAYS`, `CUSTOM_ORDER_STALLED_DAYS`, `CUSTOM_ORDER_AT_RISK_DAYS`, `VIP_LAPSED_DAYS`, `INVOICE_OVERDUE_DAYS`, `CASH_DEPOSIT_LAG_DAYS`, `SALES_PACE_ALERT_PERCENT`, `LEAD_REPLY_TARGET_HOURS`, `MARKETING_NO_SALES_DAYS`, `PRODUCT_COVER_DAYS`, `CATALOG_GAP_MIN_CENTS`, `CUSTOM_QUOTE_FOLLOWUP_DAYS`, `REVIEW_ASK_DAYS`, `APPOINTMENT_CONVERSION_DAYS`, `AUDIENCE_COOLDOWN_DAYS`, `SEASON_LEAD_DAYS`, `MONEY_RESULT_DAYS`, `RETURN_RATE_ALERT_PERCENT`, `REPAIR_LATE_GRACE_DAYS`, `GOLD_HOLD_DAYS`, `PO_LATE_GRACE_DAYS`, `GIFT_CARD_NUDGE_DAYS`, `QUALITY_LEAD_MIN_CENTS`, `OTB_STOCK_TO_SALES`, `OTB_MONTHS`, `MEMO_TERM_DAYS` and `CUSTOMER_VALUE_MIN_COHORT` from the store's history. `SEASON_SHIP_DAYS` is the store's own choice too, from its carriers' delivery times. The others are the store's own choice: set `REPAIR_UNCLAIMED_DAYS` from the store's repair terms and its state's unclaimed property rules, `MEMO_WARNING_DAYS` from the suppliers' memo terms, `MISSED_CALL_DAYS`, `OCCASION_LEAD_DAYS` and `LEAD_QUIET_DAYS` from how the store wants to follow up, `CASH_DEPOSIT_WINDOW_DAYS` from how often it reconciles cash, `APPRAISAL_UPDATE_YEARS` from its appraisal practice, `CAMPAIGN_MEASURE_DAYS` from the attribution window of whatever attributes sales to campaigns, `STRUCTURING_REVIEW_DAYS` from its AML program, `WARRANTY_REVIEW_DAYS` from how far back it wants to chase suppliers, and `REORDER_SALES_DAYS` from how fast its stock turns. The compliance numbers the law sets, such as Form 8300's $10,000, 24 hours and 15 days, aren't settings; see [what stays fixed](../departments/README.md#what-stays-fixed).

### What a store tuned

`GET /v1/support/status` lists every tunable rule setting under `limits`, so whoever supports the instance can see what the store changed without asking: `AWAITING_REPLY_HOURS`, the `BENCH_*` settings, `SALES_PACE_ALERT_PERCENT`, the lead desk's `LEAD_REPLY_TARGET_HOURS` and `LEAD_QUIET_DAYS`, `MARKETING_NO_SALES_DAYS`, `PRODUCT_COVER_DAYS`, `CATALOG_GAP_MIN_CENTS`, the review desk's `REVIEW_ASK_DAYS`, the appointment desk's `APPOINTMENT_CONVERSION_DAYS`, audiences' `AUDIENCE_COOLDOWN_DAYS`, the season plan's `SEASON_LEAD_DAYS` and `SEASON_SHIP_DAYS`, pairings' `PAIRING_MIN_ORDERS` and `PAIRING_WINDOW_DAYS`, the website funnel's `FUNNEL_DROP_ALERT_PERCENT`, store goals' `STORE_GOALS` (each metric's target in its unit, a range's top as `<metric>.high`) and `QUALITY_LEAD_MIN_CENTS`, the price check's `PRICE_TARGET_MARGIN_PERCENT`, money list results' `MONEY_RESULT_DAYS`, the returns desk's `RETURN_RATE_ALERT_PERCENT`, the repair desk's `REPAIR_LATE_GRACE_DAYS`, the gold buying desk's `GOLD_HOLD_DAYS`, the vendor desk's `PO_LATE_GRACE_DAYS`, the gift card desk's `GIFT_CARD_NUDGE_DAYS`, open to buy's `OTB_MONTHS` and `OTB_STOCK_TO_SALES`, the memo desk's `MEMO_TERM_DAYS`, customer value's `CUSTOMER_VALUE_MIN_COHORT`, coverage's `COVERAGE_LOOKBACK_DAYS`, and every retail day limit above. Each has its `value` as the instance runs it, its `default`, and `isDefault`, which is true when the value is the default, whether the setting was left unset or written at the default. `BENCH_STAGE_LIMIT_DAYS` gives days by stage. `BENCH_LABOR_RATE` (in dollars) and `BENCH_DAILY_HOURS` give everyone's figure and `jewelers`, how many jewelers have their own; a jeweler's name and own figure are never shown.

```json
"limits": {
  "VIP_LAPSED_DAYS": { "value": 200, "default": 365, "isDefault": false },
  "BENCH_LABOR_RATE": { "value": 50, "default": 45, "isDefault": false, "jewelers": 1 },
  "…": "…"
}
```

`settings.productDetails` says which Shopify metafields the [product details](../integrations/shopify.md#product-details) are read from and whether the price check may use a shipping weight: `{ "shopifyDetailMetafields": { "metal": ["custom.metal", "custom.metal_type"], "…": "…" }, "isDefault": true, "priceUseShippingWeight": false }`. They come from `SHOPIFY_DETAIL_METAFIELDS` (on the Shopify connector's settings) and `PRICE_USE_SHIPPING_WEIGHT` (`on` or `off`, `off` by default). Neither is a threshold, so calibration never suggests them. They are metafield keys and a switch, never a store's values.

## Bench labor and hours

[Production planning](../departments/production.md) prices each piece's bench minutes and plans open work against the bench's hours on the store's working days (from [store hours](#store-hours)). Both are plain settings checked when the instance starts; one it can't read stops it, naming the part that's wrong.

| Setting | Default | What it does |
| --- | --- | --- |
| `BENCH_LABOR_RATE` | `45` | What an hour of bench time costs, in dollars from 1 to 1000 with up to two decimals: one figure for everyone (`45`), jewelers' own (`Ana=55`), or both (`45, Ana=55`) |
| `BENCH_DAILY_HOURS` | `6` | Hours of bench work a jeweler does in a working day, 0.5 to 24, written the same way (`6, Ben=4`) |

## Scheduled reasoning

The department rules (payout matching, stock agreement, customers awaiting a reply, return rates and the rest) run on their own, so the findings in the [daily brief](../daily-brief.md) and in [answers](../ask.md) stay fresh without anyone calling `POST /v1/reason`. Each run does what that route does: it reasons over recent signals, shaped by what the owner did with earlier recommendations (see [the feedback loop](../feedback-loop.md)), then records the results now due on approved recommendations.

- **After a sync round that brought new events.** A round where every connector found nothing new, or failed, doesn't start a run.
- **Before the daily brief.** The brief runner reasons first, so the 7:00 brief has fresh findings. If a run is in progress, the brief waits for it (and for one queued after it). If a run succeeded in the last 10 minutes, the brief uses it instead of reasoning again.
- **At least every `REASON_INTERVAL_MINUTES`** (default 60, allowed 5 to 1440) otherwise. The interval counts from the end of the last run, whatever started it. The first run comes after the first sync round that brings events, the first brief, or one interval, whichever comes first.
- **Never two at once.** A trigger while a run is in progress queues one more run after it. Every later trigger joins that queued run, so a burst of triggers costs one extra run at most.
- **`POST /v1/reason` runs in the same line.** A call while another run is in progress waits for that run to end, then runs its own pass. It doesn't join the run in progress, which may have started before what the caller just sent arrived. It goes before a scheduled run queued behind the one in progress, and calls made together run one after the other. Each call still answers with its own recommendations and results measured, or 500 when its pass fails, as it always has. Its run is recorded with trigger `manual` and logged like the others, such as `reasoning (manual): 12 recommendations, 1 results measured`; it restarts the interval, counts toward failures in a row, and a brief built within 10 minutes of one that succeeded uses it.
- **Failures are retried at the next trigger.** A failed run is logged with its error's class name and how many runs have failed in a row, such as `reasoning (sync) failed: TypeError, 2 failed in a row; tried again at the next trigger`. A run that succeeds logs its counts only, such as `reasoning (interval): 12 recommendations, 1 results measured`. Neither line has recommendation text or an error message.
- **Stopped on shutdown.** On `SIGTERM` the interval is cleared, a queued run is dropped, and the instance waits for a run in progress to finish.
- **Reported on support status.** `GET /v1/support/status` has `reasoning`: `{ scheduled, intervalMinutes, lastRun, lastSucceededAt, consecutiveFailures }`. `lastRun` is `{ trigger: "sync" | "interval" | "brief" | "manual" | null, outcome, startedAt, finishedAt, recommendations, measured, error }`, where `error` is the class name only. It holds times and counts, never business data. The brief's and answers' "findings were last refreshed" sentence reads the same last run.
- **Carried over a restart.** At startup the instance reads the latest row of `reasoning_runs` (latest `finished_at`) and reports it until a run finishes, so a restart doesn't read as "hasn't finished a run". The table keeps a row only for a rules pass that finished, so that run reads as `succeeded`, with `recommendations` from its recommendation ids. It doesn't store what started a run, what the run measured or failed runs, so `trigger` and `measured` are `null` and `consecutiveFailures` starts at 0. With no rows, or when the read fails (logged with the error's class name), it reads as not run yet. A run whose rules finished but whose measuring step failed is reported `failed` before a restart and `succeeded` after one, since its findings were saved.

Set `REASON_SCHEDULE=off` to turn it off. Findings then refresh only when something calls `POST /v1/reason`, and the brief and answers say so, with when a call last succeeded. `POST /v1/reason` works as before either way, and its runs are recorded on support status (with `scheduled: false`) either way.

| Setting | Default | What it does |
| --- | --- | --- |
| `REASON_SCHEDULE` | `on` | `on` or `off`. Off leaves reasoning to `POST /v1/reason` |
| `REASON_INTERVAL_MINUTES` | `60` | Longest gap, 5 to 1440 minutes, between the end of one scheduled run and the start of the next |
| `FEEDBACK_COOLDOWN_DAYS` | `14` | Days, 0 to 90, a dismissed recommendation's rule and subject is held back unless it grew materially; 0 turns the cooldown off. See [the feedback loop](../feedback-loop.md) |
| `CLAUDE_REASONER` | `off` | `on` runs the Claude reasoner after the rules on every run, when `ANTHROPIC_API_KEY` is also set. See [the Claude reasoner](../claude-reasoner.md) |
| `CLAUDE_REASONER_MAX_TOKENS` | `40000` | The most tokens, in and out, 8000 to 200000, the Claude reasoner may spend on one run |
| `CLAUDE_REASONER_TIMEOUT_SECONDS` | `90` | Seconds, 5 to 300, the Claude reasoner waits before the run goes on with the rules' findings alone |

## Calling an instance

```bash
curl -X POST https://<instance-host>/v1/events \
  -H "Authorization: Bearer $INSTANCE_API_KEY" \
  -H "content-type: application/json" \
  -d '{"id":"evt_1","source":"manual","type":"order.created",
       "occurredAt":"2026-10-01T12:00:00Z","receivedAt":"2026-10-01T12:00:01Z",
       "idempotencyKey":"order-1001","payload":{"orderId":"1001"}}'
```

The support key gets 403 on every endpoint below except `/healthz`, `GET /v1/integrations` and `GET /v1/support/status`.

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /healthz` | None | Liveness check |
| `POST /v1/events` | API key | Ingest one event. Returns 202, or 200 for a replay with the same idempotency key, or 403 if the event names another organization |
| `POST /v1/reason` | API key | Run the reasoners and return recommendations. The instance also runs them on its own; see [scheduled reasoning](#scheduled-reasoning) |
| `GET /v1/recommendations` | API key | Latest recommendations, with provenance and the degraded flag (`?limit=`, up to 200) |
| `POST /v1/recommendations/:id/feedback` | API key | Record `accepted`, `rejected` or `overridden`, with the actor and an optional note |
| `POST /v1/recommendations/:id/result` | API key | Record what acting on it brought back: `cents` (whole, zero or more), the actor and an optional note. The kind comes from its estimate; one with no estimate needs `kind` (`makes`, `saves` or `protects`) |
| `GET /v1/value` | API key | The value ledger for the recommendations raised in a period: shown, approved, dismissed, overridden, returned and still to come, in cents by kind (`?from=2026-10-01&to=2026-11-01`, up to 366 days; this month by default). See [the value ledger](../value-ledger.md) |
| `GET /v1/feedback` | API key | Each rule's accepts, dismissals, overrides and returned cents over the last 180 days, how many of its subjects are cooling down, and the factor and note the next run ranks it by. See [the feedback loop](../feedback-loop.md) |
| `GET /v1/brief` | API key | The daily brief for a store day (`?date=2026-11-18`; yesterday in `STORE_TIME_ZONE` by default, up to today): sales, refunds and net by channel and system against the same weekday last week, open payout, stock, reply and return findings, sync problems, and the other open recommendations by impact, every figure citing its event ids and systems. Read-only. See [the daily brief](../daily-brief.md) |
| `POST /v1/ask`, `GET /v1/ask?q=` | API key | Answer a plain-language question (`{"question": "..."}` or `?q=`, 1 to 500 characters) about sales for a period, late or short payouts, low or disagreeing stock, customers waiting on a reply, open recommendations or sync health, from synced data only, or how to do or find something, from the docs, every number citing its event ids and systems. A question it can't answer gets "I can't answer that yet" with what it can. Read-only. See [asking the instance](../ask.md) |
| `GET /v1/docs/search?q=` | API key | The passages of the docs and the integration catalog closest to a query (1 to 500 characters; `?limit=` 1 to 20, 5 by default), each with its document, source, heading, version and score. Kept in Postgres, with pgvector's index where the database has it. `?corpus=files` searches the business's own files from its file connectors instead, each with its system, file id, link, folder and modified time, and `?corpus=all` both. Read-only. See [documentation search](../doc-search.md) and [business file search](../file-search.md) |
| `POST /v1/verify` | API key | Compare what has synced with each source system's own totals for whole store days (`{"from": "2026-11-01", "to": "2026-11-15"}`, both included, up to 92 days; optional `system` and `toleranceCents`): match, mismatch or unavailable for each metric, with source and synced totals, the difference and up to 20 ids missing or extra. Read-only, one run at a time (429 while one runs). `npm run verify-sync` calls it. See [verifying synced numbers](../verify-sync.md) |
| `GET /v1/readiness` | API key | Whether the instance is ready to go live and what's missing: a verdict, ordered next steps and each check of settings, connectors, departments' data, reasoning, the last sync verification, threshold suggestions, backups, retention and monitoring, each with a reason and the next step. Read-only, and calls no vendor. `npm run readiness` calls it. See [going live](#going-live) |
| `GET /v1/entities/:kind/:id` | API key | One canonical entity |
| `GET /v1/signals` | API key | The latest signals, oldest first (`?kind=` up to 10 comma-separated kinds such as `bank.balance,receivable.invoice`; `?limit=`, 200 by default, up to 1,000). The console reads cash position and receivables this way |
| `GET /v1/integrations` | API key or support key | Every catalog integration and whether this instance has all its settings (`configured`, `missingSettings`). Names settings, never their values |
| `GET /v1/support/status` | API key or support key | Operational metadata only: instance name, organization id, version, uptime, applied migrations, retention days, enabled departments and integrations, each integration's missing setting names and last sync (times, mode, outcome, counts, scrubbed last error), scheduled reasoning's last run (times, trigger, outcome, counts, error class name), the documentation index's last sync (times, outcome, counts, scrubbed error), the business file index's last sync (times, outcome and counts only, with a fixed sentence on failure), the [store hours](#store-hours) it read, every tunable rule setting under `limits` (see [what a store tuned](#what-a-store-tuned)), dead-letter counts by source and reason, and event counts by day, source and type (`?days=`, 14 by default, up to 90). With `?readiness=1`, a [readiness summary](#readiness-for-the-support-key): the verdict, counts and each check's id, status and a fixed phrase. Never payloads, ids, names, amounts, recommendation text or signal values |

## Choosing a host

The image runs anywhere that runs Docker containers. Pick the host once, and use it for every client so the runbook stays the same. Railway, Fly.io and Google Cloud Run all work: each gives a secret store, HTTPS and health checks.

To run an instance on a machine you own instead, with its own Postgres and no host account, `scripts/install.sh` does it in one command; see [self-hosted install](self-hosted.md).
