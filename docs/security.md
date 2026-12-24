# Security model

KaratOS holds a jewelry business's sales, customers, stock, money and documents. One mistake can expose all of it, so security is treated like testing: every protection below has a test that fails if it is removed, and every PR's break-it (mutation) check includes security cases.

## What we protect

| Asset | Where it lives |
| --- | --- |
| A client's business data: events, signals, recommendations, documents | That client's own instance and database |
| Vendor credentials and the instance API key | The host's secret store, or `.env.local` (`chmod 600`) on the owner's machine. Never in git. |
| The code and container image every instance runs | This public repo and `ghcr.io/aasimsayani/karatos-brain` |
| Website inquiries | Issues in a private repository, filed by the website server |

## Public and private boundaries

| Repository | Visibility | Holds | Never holds |
| --- | --- | --- | --- |
| `karatos-brain` (this one) | Public, MIT | Engine, connectors, generic mapping profiles, tests with synthetic data, the website | Secrets, customer data, statements, anything about one client |
| A client's instance repo | Private | That client's settings, mapping profiles, deploy runbook | Secret values (they live in the host's secret store) |
| Commercial runbook | Private | Connection guides, vendor issues, sales and support playbooks | Secrets, customer data |
| Brain Console | Private | The paid console | Secrets, customer data |

Guards: `npm run secrets:scan` runs in CI on every push and fails on anything shaped like a key, token or private key. Fake keys in tests are assembled at runtime so no key-shaped literal is ever committed. Recorded vendor responses pass through `scrubRecording`, which refuses to save secret query parameters or headers.

## Threats and controls

## Keeping less

An instance holds a slim copy of a client's data. Raw vendor records (event payloads, dead-lettered input, uploaded file contents) are cleared after `RAW_RETENTION_DAYS` (default 30); the cleaned-up facts, signals and a reference back to each source record are kept, and so are the few payload fields the long-window reports read (amounts, SKUs, channels, states, dates, record ids, catalog and campaign names and customer references; never a name, email address, phone number, address, note or message; see [durable history](architecture/data-retention.md#durable-history)). Less raw data held means less to expose. See [data retention](architecture/data-retention.md).

**The audience export is personal data.** `GET /v1/audiences/:id/export.csv` is the one route that hands out customers' email addresses and phone numbers: only the instance key reaches it (the support key gets 403, and the route-table test checks it is not diagnostic), it gives only `email`, `phone`, `first_name`, `segment_id` and `reason_code`, only for customers who agreed where consent is tracked (a phone number only with express text consent), it is limited to 20 exports an hour, and every export is recorded in `audit_log` with who, when, which segment and how many rows, never a contact detail. The contact details come only from profiles the store's own systems post, which retention clears; the connectors never keep them. KaratOS sends nothing: the store sends from its own tool and is responsible for what it sends. See [audiences](audiences.md#the-export).

### Someone reaches an instance's API

- Every route except `/healthz` needs `Authorization: Bearer <INSTANCE_API_KEY>`. The key is compared with `timingSafeEqual` over fixed-width zero-padded buffers, then by length, so neither its contents nor its length leak through timing.
- An optional `SUPPORT_API_KEY` reaches only the diagnostic routes; every other route answers 403 to it. When it is set, both keys are compared the same way on every request, whichever was sent. See [support access without seeing data](#support-access-without-seeing-data).
- Every request is pinned to the instance's one organization. An event naming another organization is refused, so one client's instance can't write into another's data.
- Request bodies are capped (1 MB by default) and must be JSON.
- Responses carry `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, a `default-src 'none'` content policy that also forbids framing, and HSTS, so business data isn't cached by a proxy or browser, sniffed as another type, or framed.

- `POST /v1/slack/commands` is the one route authenticated otherwise: by Slack's request signature (constant-time HMAC over the raw body, a five-minute window, each signature taken once), then the configured workspace, member list and channels. Answers are ephemeral, follow-ups go only to `hooks.slack.com`, and approvals are decided only there, by a verified member, never over the instance key. Off unless `SLACK_COMMAND_SIGNING_SECRET` is set. See [Slack commands and approvals](slack-commands.md).
- `POST /v1/slack/events` is authenticated the same way, by the signing secret of the agent app its `api_app_id` names, and `/v1/slack/agent/…` by each agent's own key, which reaches only that agent's queue and nothing else; the instance key isn't accepted there. Bots' posts are never queued and never count as a founder's approval. `SLACK_LISTENER_ENABLED=false` stops queuing at once. See [Slack agents](slack-agents.md).
- The agent runtime (off unless `AGENT_RUNTIME_ENABLED=true`) gives agents no tools: they post text in the thread they were asked in, with their own bot tokens, and nothing else. A consequential action an agent proposes becomes a pending approval requested by `agent:<slot>`, which only a founder can decide. Model keys are sent only in each provider's own auth header and never logged. See [Agent runtime](agent-runtime.md).

### Support access without seeing data

A client may want help running their instance without showing the person helping everything their business has going on. `SUPPORT_API_KEY` is for that: a second key, different from `INSTANCE_API_KEY`, that the client can give whoever supports the instance.

| The support key reaches | The support key never reaches |
| --- | --- |
| `GET /healthz` | Audiences and their export (`GET /v1/audiences`, `GET /v1/audiences/:id/export.csv`), never. Events, entities, signals or recommendations, or anything else that reads business data, and documentation search (`GET /v1/docs/search`), which stays with the instance key like every other route that isn't diagnostic, as does its search of the business's own files (`?corpus=files` or `all`) |
| `GET /v1/integrations`: which integrations have their settings, by setting name, never value | Writing anything: ingesting events, running reasoning, recording feedback or results, or making, claiming or running reasoning sessions and agent tasks |
| `GET /v1/support/status`: instance name and organization id, version, uptime, applied migrations, retention days, enabled departments and integrations, each integration's missing setting names and last sync (when, mode, outcome, counts and the last error message), scheduled reasoning's last run (when, trigger, outcome, counts and the error's class name only), the documentation index's last sync (when, outcome, document and passage counts, scrubbed error), the business file index's last sync (when, outcome and counts, never a file's name, id, folder or text), the store hours, closed dates and awaiting-reply wait the instance read, every tunable rule setting's value, default and whether it was changed (for labor rates and daily hours, everyone's figure and a count of jewelers with their own, never their names or figures), dead-letter counts by source and reason, event counts by day, source and type, each enabled integration's webhook delivery health (when the route started taking deliveries, when one was last accepted, when one was last turned away and its category, and 24-hour counts), and with `?readiness=1` the go-live readiness verdict with each check's id, status and a fixed phrase | Payloads, entity ids, customer references, amounts, names, recommendation text or signal values |

Every other route answers 403 with a message naming the routes the support key can reach, before the route reads the body or touches the database. A test walks the route table, so a new route is turned down for the support key unless it is marked diagnostic on purpose.

Some of what the status shows is still about the business, and the client should know before handing the key out:

- Event counts by day and type show how busy the business is (for example, orders a day), though never what was in them.
- A sync's last error message is vendor text. Before it is shown, email addresses, bearer and basic credentials, URL paths and query strings, the values of anything named like a key, token, secret or password, other key-shaped runs and numbers of six or more digits are replaced, and the message is capped at 200 characters. Vendor text can still name something that doesn't look sensitive.
- Source names that aren't plain lowercase ids, which a caller or a malformed input could set, are grouped as `other` rather than shown.

The key only limits what the API shows. Anyone with access to the database (the Supabase project) or the host (its secret store, shell or logs) can still read everything, and could read `INSTANCE_API_KEY` from the host's secret store. So for a client who wants their data kept from whoever supports them, the client owns the Supabase project and the host account, keeps both keys in their own secret store, and shares only the support key. Leave `SUPPORT_API_KEY` unset to turn support access off, and remove it from the secret store to take it back.

### A connector or vendor misbehaves

- Every connector is read-only. Write actions are declared but run through a `WriteGate` that rejects them until the client turns writes on for that integration and action, and every attempt is audited. `assertWritesRefused` in the connector test kit checks this for every connector.
- When a write is turned on, it also runs through `SafeWriter`, which checks, in order: the action is a draft, append or update (never a delete); the policy allows it; the integration's breaker is not tripped; the input passes the action's schema and limits; a named person approved it (only a draft may declare none, and an instance can raise approval but never lower it); its idempotency key is new, so a replay sends nothing; the action's daily cap (25 at most) is not reached; and a fresh re-read of the record matches what the proposal saw, or it is rejected as stale. After the write, the record is read back; a mismatch is audited as unverified and turns off every write to that integration until a person clears it. The audit keeps who asked, who approved, the evidence and the before and after values of only the touched fields. `assertWriteSafety` in the connector test kit checks a write target against each of these. See [careful write-back](architecture/write-back.md).
- We never request write scopes from a vendor. Turning on a real write needs the owner's decision for that client, a sandbox run and the action's own `assertWriteSafety` tests.
- Webhooks are verified (`timingSafeEqual` on the HMAC) before anything is parsed.
- Incoming events are validated against each department's schema; anything malformed goes to the dead-letter table instead of into the brain.

### A file a client drops in is hostile

- POS and statement folders are read as plain CSV text. Nothing in a file is executed, followed as a path or used as a pattern: hidden files and subfolders are skipped, and only `.csv` (or `.txt` for POS) files are read.
- Mapping profiles are validated with a schema before use, and a profile that can't be parsed stops the sync with a named error.

### Someone attacks the website

- A strict `Content-Security-Policy`: `default-src 'none'`, the page's one inline script and one inline style allowed only by their SHA-256 hashes, fonts, form posts and requests only to the site itself, and no framing. An injected `<script>` would be refused by the browser.
- HSTS, `X-Frame-Options: DENY`, `nosniff`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, and a `Permissions-Policy` that turns off camera, microphone, location, payment and USB.
- Fonts are served by the site itself, so no third party sees visitors.
- The font route serves only file names it loaded at start-up; nothing under `/fonts/` can reach other files.
- The inquiry form refuses posts a browser marks as coming from another site, caps the body, drops honeypot submissions, and limits each address to five an hour. The address is the last `X-Forwarded-For` entry, the one Railway's proxy adds, so a sender can't dodge the limit by inventing addresses. The limiter sweeps stale addresses so it can't be grown without bound.
- Visitor text is fenced before it becomes a GitHub issue, so it can't inject markdown or mention people. The website's GitHub token is fine-grained: Issues read and write on the private inquiry repository only.
- `/demo` is passed only to a demo console on Railway's private network (`http://` to a host ending `.railway.internal`, with no path or credentials); any other `DEMO_CONSOLE_URL` leaves the route off. Paths with dot segments or encoded slashes are blocked before they leave the site, bodies are capped at 64 KB, connection-only headers are dropped both ways, and the console is sent only the address Railway's proxy saw. The demo itself is read-only and holds only made-up data.

### The supply chain is compromised

- Every GitHub Action is pinned to a full commit SHA, with its version in a comment. A tag can be moved to new code; a SHA can't.
- Every workflow starts with a read-only token; jobs that need more ask for exactly that (`packages: write` to publish the image, `issues: write` for the nightly reports, `security-events: write` for CodeQL). Checkouts don't keep the token on disk, no workflow uses `pull_request_target`, and event text (titles, branch names) never goes straight into a shell command.
- Dependabot opens weekly update PRs for npm packages, the pinned actions and both Docker base images, and security updates as soon as an advisory is published.
- CodeQL scans the TypeScript on every PR, on every push to `main` and weekly, with the `security-extended` queries.
- `npm ci` installs with `--ignore-scripts` in the Docker builds, and the runtime images run as the unprivileged `node` user.

## The break-it check

Every PR's mutation check now includes security mutations alongside the functional ones. Typical cases: remove an auth or signature check, loosen a key comparison, drop a security header or a CSP directive, widen an allowlist, trust a client-supplied address, let a write past the `WriteGate` or any `SafeWriter` check, or log a secret. Each must make a test fail. A surviving security mutation is fixed before the PR is opened.

## The running-system check

Unit tests run each piece against stand-ins. `npm run build && SYSTEM_CHECK_DB_URL=postgresql://… npm run system:check` runs the built server on a real Postgres and attacks it from outside: wrong, missing and support keys on every route; forged, stale and replayed Slack and vendor signatures; members outside the list, self-approval and hard gates; malformed, oversized, deeply nested and NUL-carrying bodies and ids; a fuzz of every route with hostile ids and bodies; a SIGKILL mid-work and a restart; a 300-request burst; and a scan of the server's log for keys and secrets. It exits non-zero on any failure, 5xx or dropped connection. Point it at a database you can throw away: it writes test data there.

## Reporting

See [SECURITY.md](../SECURITY.md).
