# Webhooks

Vendors that push changes send them to the instance at one route:

```
POST PUBLIC_BASE_URL/v1/webhooks/<integration>
```

`<integration>` is the integration's id from the [catalog](integrations.md), such as `shopify` or `square`. The scheduled sync still reads every change, so a webhook only makes a change arrive sooner; nothing is lost while webhooks are off.

The route only receives. It never calls a vendor and performs no write: a delivery is checked, turned into events by the connector's own code and stored. Vendors whose webhooks only say that something changed (pings) are taken at the same route: a verified ping asks for an early incremental sync of that connector, as [Pings](#pings) describes. The code is [`packages/server/src/webhooks.ts`](../packages/server/src/webhooks.ts).

## Setting it up

1. Put HTTPS in front of the instance (see [self-hosted](deployment/self-hosted.md#https), or the host's own domain).
2. Set `PUBLIC_BASE_URL` to that address as vendors see it, such as `https://brain.example.test`. It must be https, with no query or fragment; a path is kept, for an instance served under one (`https://example.test/brain`). The instance never works the address out from the request's `Host` or `X-Forwarded-*` headers.
3. Turn the integration on (`ENABLED_INTEGRATIONS`) and set its settings and its webhook secret, listed below.
4. Restart the instance (or run `scripts/install.sh` again), then register `PUBLIC_BASE_URL/v1/webhooks/<integration>` with the vendor, as below.
5. Check `GET /v1/readiness`: `connector.<id>.webhooks` passes once the route takes that integration's deliveries (or, for a notification-only connector, its pings), and warns when one webhook setting is set but another it needs isn't. After the vendor's first delivery it says when the last one was accepted, and it warns when deliveries stop arriving or are all turned away: see [Delivery health](#delivery-health). The startup log names each turned-on integration whose webhooks are off and what they still need, never a value.

## What each vendor needs

Each integration also needs its usual settings (see its doc); the route takes its deliveries only when the scheduled sync could run it too, except signed website forms, which need only the instance's own signing secret.

| Integration | URL to register | Webhook setting | Signed with | Where to register it |
| --- | --- | --- | --- | --- |
| [Attentive](integrations/attentive.md) | `/v1/webhooks/attentive` | `ATTENTIVE_WEBHOOK_SECRET` | `x-attentive-hmac-sha256` | The custom app's Webhooks tab: Universal webhook |
| [Custom forms](integrations/custom_forms.md) | `/v1/webhooks/custom_forms` | `WEBHOOK_SIGNING_SECRET` for website forms; `TYPEFORM_WEBHOOK_SECRET` for Typeform | `X-KaratOS-Signature` and `X-KaratOS-Timestamp`, or `Typeform-Signature` | The website's own server, which signs each submission; each Typeform form's webhook |
| [Docusign](integrations/docusign.md) | `/v1/webhooks/docusign` | `DOCUSIGN_CONNECT_HMAC_KEYS` | `X-Docusign-Signature-1` and on | Settings > Connect: the configuration's URL to Publish, JSON SIM, HMAC on |
| [Klaviyo](integrations/klaviyo.md) | `/v1/webhooks/klaviyo` | `KLAVIYO_WEBHOOK_SECRET` | `Klaviyo-Signature`, `Klaviyo-Timestamp`, `Klaviyo-Webhook-Id` | The Webhooks API (Advanced KDP or a Klaviyo app only) |
| [Meta (WhatsApp, Messenger, Instagram)](integrations/meta.md) | `/v1/webhooks/meta` | `META_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | `X-Hub-Signature-256` | The Meta app's webhook settings: callback URL and verify token; WhatsApp's `messages` field, the Page's `messages` and `message_echoes`, Instagram's `messages` |
| [Shopify](integrations/shopify.md) | `/v1/webhooks/shopify` | `SHOPIFY_WEBHOOK_SECRET` | `X-Shopify-Hmac-SHA256` | The app's webhook subscriptions (orders, refunds, products, customers) |
| [Slack](integrations/slack.md) | `/v1/webhooks/slack` | `SLACK_SIGNING_SECRET` | `X-Slack-Signature`, `X-Slack-Request-Timestamp` | The app's Event Subscriptions Request URL; `message.channels` and `message.groups` |
| [Square](integrations/square.md) | `/v1/webhooks/square` | `SQUARE_WEBHOOK_SIGNATURE_KEY`, and `PUBLIC_BASE_URL` or `SQUARE_WEBHOOK_URL` | `x-square-hmacsha256-signature`, over the notification URL and the body | The Developer Console: Webhooks > Subscriptions, Notification URL |
| [Stripe](integrations/stripe.md) | `/v1/webhooks/stripe` | `STRIPE_WEBHOOK_SECRET` | `Stripe-Signature` | Developers > Webhooks: an endpoint with the charge, refund, dispute, payout and customer events |
| [Wix](integrations/wix.md) | `/v1/webhooks/wix` | `WIX_WEBHOOK_PUBLIC_KEY` | The body is a JWT signed RS256 | The app's dashboard: Develop > Webhooks |
| [WooCommerce](integrations/woocommerce.md) | `/v1/webhooks/woocommerce` | `WOOCOMMERCE_WEBHOOK_SECRET` | `X-WC-Webhook-Signature` | WooCommerce > Settings > Advanced > Webhooks: Delivery URL and Secret |

Square signs the notification URL with the body, so the URL must match character for character. The route checks against `SQUARE_WEBHOOK_URL` when it is set, and otherwise against `PUBLIC_BASE_URL` followed by the path and query the request came in on. Register `PUBLIC_BASE_URL/v1/webhooks/square` exactly, without a trailing slash.

An unsigned request, such as a test ping without a signature header, is answered 401 like any other. A WooCommerce delivery without a readable `X-WC-Webhook-Delivery-ID` is treated as one the connector's replay guard has already seen: answered 200, nothing stored.

### Handshakes

Only the connector's own code answers a vendor's handshake:

- **Meta** (WhatsApp, Messenger and Instagram share the URL) checks it with a `GET` carrying `hub.mode=subscribe`, `hub.challenge` and `hub.verify_token`. The connector's `webhookChallenge` compares the token with `WHATSAPP_VERIFY_TOKEN` in constant time; a match is answered 200 with the challenge as plain text, anything else 403.
- **Slack** sends a signed `url_verification` when the Request URL is saved. The signature is checked first, then `slackUrlVerification` gives the challenge, answered 200 as plain text.

The ping handshakes (Dropbox, Microsoft Graph, monday.com, Mailchimp and Xero's intent-to-receive) are listed under [Pings](#pings). No other connector defines one, and `GET` on their paths is answered 405.

## What the route answers

| Status | When |
| --- | --- |
| 200 `{"received": true}` | A verified ping, whether or not it asks for an early sync; or a verified delivery, stored (a duplicate, or one the connector's replay guard has seen, is stored once); or one that failed after it was verified and was dead-lettered |
| 401 `{"error": "unauthorized"}` | The signature is missing, malformed, wrong or stale. The body never says which |
| 403 `forbidden` | Meta's verification `GET` with the wrong token |
| 404 `{"error": "not found"}` | An unknown id, or an integration that isn't turned on or lacks a setting its webhook needs. The same answer as any path that doesn't exist, and the body isn't read |
| 405 | A method other than `POST` (or `GET` for Meta, Dropbox and Mailchimp) |
| 413 `{"error": "request body too large"}` | A body over the integration's cap, checked from `Content-Length` and again while reading |
| 429 `{"error": "too many requests"}` | More than `WEBHOOK_RATE_LIMIT_PER_MINUTE` deliveries (default 600) for that integration in the current minute. `Retry-After: 60`; vendors retry |
| 500 | Only when a dead letter can't be written either, so the vendor tries again later |
| 503 `{"error": "unavailable"}` | The connector couldn't be built from its settings, such as a `WIX_WEBHOOK_PUBLIC_KEY` that isn't a key. The log names the error class; the next delivery tries again |

The instance key isn't needed and opens nothing more here: each delivery is trusted only on the vendor's signature.

## How a delivery is handled

1. The integration is looked up among those turned on with every webhook setting. Anything else is 404 before the body is read.
2. The per-integration rate limit is checked.
3. The raw body is read, up to its cap: 1 MiB by default, 256 KiB for Attentive and 2 MB for Wix, the caps those connectors declare. It is never parsed or re-encoded before the signature check, which gets the exact bytes received, every header as sent (a header sent twice counts as missing, so a second signature can't be slipped in) and, for Square, the public URL.
4. The connector's own verifier checks it, in constant time; the timestamped schemes (Stripe, Slack, Klaviyo, custom forms, Attentive's signed body timestamp, Wix's token times) also turn down a stale delivery. Square, Wix and WooCommerce deliveries then pass a replay guard that lasts across a restart (see [Replays](#replays)).
5. The connector's own `handleWebhook` (or, for website forms, `formWebhookEvents`) turns it into events, the same ones the sync makes, under the same idempotency keys.
6. Each event goes through the same pipeline as a scheduled sync: stamped with the instance's organization and the connector's source, validated (an invalid one is dead-lettered, as in a sync), stored once by its key, normalized and read for signals. A delivery for a record the sync already read, or a vendor's retry, is a duplicate.
7. If anything after the signature check fails (a body that isn't JSON, a connector error, the store), the delivery is dead-lettered with reason `webhook_processing_failed`, its integration, size and SHA-256, and answered 200, so the vendor doesn't retry it for days. The body itself isn't kept: it can hold what the connector would never store, such as message text or contact details. The scheduled sync reads the same records, and most vendors can resend from their dashboard.

The answer comes once the events are stored, within the few seconds vendors allow.

## Logs

One JSON line per delivery to a turned-on integration: `{"msg":"webhook","integration":"shopify","outcome":"accepted","status":200,"events":3,"ingested":2,"duplicates":1,"deadLettered":0}`. Outcomes are `accepted`, `replay` (verified, but a replay guard had already taken it), `rejected`, `handshake`, `handshake_rejected`, `too_large`, `rate_limited`, `method_not_allowed`, `dead_lettered`, `unavailable` and `failed`, and for pings `ping_scheduled`, `ping_coalesced`, `ping_capped`, `ping_ignored` (verified, but names nothing this instance reads, or no scheduler), `ping_replay` (a BigCommerce or Clover ping a replay guard had already taken) and `ping_failed`. The ping scheduler logs `{"msg":"ping","integration":"xero","outcome":"sync_started"}` when an early sync starts, or `not_scheduled` or `sync_failed` with the error class; the sync runner logs the sync itself as `sync xero incremental early: …`. A line never holds a header, a body, a signature, a secret or an address. A request for an unknown id isn't logged.

## Delivery health

The instance keeps a small record of each integration's deliveries in its own database (the `webhook_health` and `webhook_health_hours` tables), so the store and support can see whether a vendor's deliveries are arriving once its URL is registered. For each integration the route takes:

- when the route started taking its deliveries (`receivingSince`, set at startup and kept from the first time);
- when a delivery was last accepted (`lastAcceptedAt`): any verified one, whether data, a ping, a replay the connector's guard drops, or a signed handshake;
- when one was last turned away (`lastRejectedAt`) and the category why (`lastRejectedReason`): `unauthorized` (answered 401: unsigned or wrongly signed, or a handshake the connector turned down), `too_large` (413), `rate_limited` (429) or `processing_failed` (verified, but dead-lettered and answered 200, or answered 500 or 503);
- counts for the last 24 hours, by the hour: `accepted`, `rejected`, `pings` (verified pings, also counted as accepted), `earlySyncs` (early syncs pings started) and `replays` (verified deliveries and pings a [replay guard](#replays) had already taken, also counted as accepted).

Times, counts and categories only: never a body, a header, a signature, a secret or a delivery id. A `GET` handshake and a 405 aren't counted. Hours older than two days are dropped as the record is written.

The record is written after the answer is sent, one write at a time for each integration, so a burst of deliveries becomes a few writes. It is best-effort: a write that fails is logged as `{"msg":"webhook_health","integration":"shopify","outcome":"health_write_failed","error":"TypeError"}` (the error class only) and dropped, and the answer is the same as if the record weren't kept.

Where it shows:

- `GET /v1/readiness`, in `connector.<id>.webhooks`. It passes with when the last delivery was accepted, or "none has arrived yet". It warns with code `quiet` when none has been accepted for more than 7 days (counted from when the route started taking them, if none ever was): the URL may not be registered with the vendor, or the vendor's own delivery log shows failures. It warns with code `rejected_<category>` when at least 3 deliveries in the last 24 hours were turned away and none was accepted. For `rejected_unauthorized` that usually means the signing setting doesn't match the secret in the vendor's webhook settings. Turned away is checked before quiet.
- `GET /v1/support/status`, as `webhooks`: for each enabled integration with a record, its `receivingSince`, `lastAcceptedAt`, `lastRejectedAt`, `lastRejectedReason` and `last24h` counts. With `?readiness=1`, each of the warnings above has its own fixed phrase.

### What lasts across a restart

The same row keeps the route's per-minute rate window (when it opened and how many deliveries it has counted) and the start times of the pings' early syncs in the last hour. A restarted instance reads them once, before the first delivery's rate check, so `WEBHOOK_RATE_LIMIT_PER_MINUTE` and `WEBHOOK_PING_MAX_SYNCS_PER_HOUR` keep counting instead of starting afresh. Because the window is written after each answer, a restart can lose the last few deliveries' counts; the limit is a guard against floods, not an exact quota.

The ping debounce window isn't kept: the sync runner starts a full round as soon as the instance starts, which reads whatever a waiting early sync would have. The replay guards last across a restart too, in their own table: see [Replays](#replays).

## Replays

Some vendors sign no timestamp (Square, WooCommerce) or retry for days (Wix, BigCommerce, Clover), so a captured delivery that is correctly signed can be sent again while it still checks out. For these, a replay guard takes each delivery id once while the vendor could still send it, and a replay is answered 200 `{"received": true}` with nothing stored and no early sync, logged `replay` (or `ping_replay`) and counted in [delivery health](#delivery-health) as accepted and as a replay.

| Guard | What it takes | Kept for |
|---|---|---|
| Square | The notification's `event_id` | 25 hours (Square retries for 24) |
| Wix | The event's `id`, in either case | 49 hours (Wix retries for about 47) |
| WooCommerce | `X-WC-Webhook-Delivery-ID`; a delivery without a readable one is treated as a replay | 25 hours |
| BigCommerce pings | The notification's `hash` | 49 hours and 5 minutes (its replay window and clock skew) |
| Clover pings | Each change's merchant, object, type and time; a ping is a replay when every change it lists was taken | 24 hours and 5 minutes |
| [Slack commands](slack-commands.md) | The request's signature | 10 minutes (twice Slack's 5-minute window) |

Each guard is checked on the request, in memory, and what it takes is kept in the instance's database (the `webhook_replays` table): only an HMAC-SHA256 digest of the integration and the id, under a key derived from `INSTANCE_API_KEY`, and when it may be forgotten. Never a body, a header, a signature, a secret or the id itself. A restarted instance reads the table once, before the first delivery is checked, so a replay after a restart is answered and counted as it would have been before. Expired rows are dropped as each integration's guard writes, and past 10,000 per integration the ones soonest to expire go first; a guard keeps the same 10,000 in memory.

It is written after the answer, one write at a time per integration, and is best-effort like delivery health: a failed read or write is logged as `{"msg":"webhook_replay","outcome":"replay_read_failed","error":"TypeError"}` or `replay_write_failed` (the error class only), the guard goes on in memory, and a fresh delivery is answered exactly as it would be without the table. After a failed read the next delivery tries again, at most once a minute.

Limits:

- A delivery taken in the moment between its answer and the write, just before the instance stops, isn't kept; a replay of it after the restart is processed again, and the pipeline's idempotency keys still store nothing twice.
- Changing `INSTANCE_API_KEY` changes the digest key, so what was kept is no longer recognized; for at most the longest window above, a replay is processed again (and again stored nothing twice).
- Meta's and Attentive's dedupers drop repeated events inside the connector, not deliveries: after a restart a repeated event reaches the pipeline, whose idempotency keys make it a duplicate, and the answer and counts are the same. Klaviyo's events are keyed the same way.

## Pings

Some vendors' webhooks only say that something changed, without the record. For these the route checks the ping with the connector's own verifier (a small `<vendor>Ping` export next to the connector's webhook code), answers 200 at once, and asks the sync runner for an early incremental sync of that connector. Nothing from a ping's body is stored, and the request never waits for the sync.

The early sync is the same read-only incremental sync the schedule runs, built from the same settings, under the same per-connector lock in [`packages/server/src/sync.ts`](../packages/server/src/sync.ts): two syncs of one connector never overlap. A ping that arrives while the connector is already syncing (on its schedule or early) adds one more run after that one, because the running sync may have read past the change. A round that reaches a connector already syncing waits for that run instead of starting another. An early sync never runs the historical import: until that has finished once, a ping leaves the connector to its round.

Pings are coalesced and capped, in [`packages/server/src/pings.ts`](../packages/server/src/pings.ts):

- The first ping for a connector opens a window of `WEBHOOK_PING_DEBOUNCE_SECONDS` (default 60). Pings inside it join it (`ping_coalesced`). When it ends, one early sync starts.
- A connector gets at most `WEBHOOK_PING_MAX_SYNCS_PER_HOUR` (default 6) early syncs in any hour, a cap that lasts across a restart ([Delivery health](#what-lasts-across-a-restart)). A ping past that is answered 200 and logged `ping_capped`; the scheduled sync reads the change.
- A verified ping that names nothing this instance reads (another company, store or tenant, a duplicate, an event type the connector doesn't read, Xero's intent-to-receive check) is answered 200 and logged `ping_ignored`.

The usual per-integration rate limit (`WEBHOOK_RATE_LIMIT_PER_MINUTE`) applies first. A ping's body is read up to 256 KiB.

| Integration | URL to register | Ping setting | Checked with | Handshake |
| --- | --- | --- | --- | --- |
| [Affirm](integrations/affirm.md) | `/v1/webhooks/affirm` | `AFFIRM_WEBHOOK_SECRET` | `Affirm-Signature` (or `X-Affirm-Signature`): `t=` and `v0=` HMAC-SHA512 of `<t>.<body>`, five minutes' tolerance | None; Affirm sets webhooks up itself on request |
| [Authorize.Net](integrations/authorize_net.md) | `/v1/webhooks/authorize_net` | `AUTHORIZE_NET_SIGNATURE_KEY` | `X-ANET-Signature`: `sha512=` HMAC-SHA512 of the body | None |
| [BigCommerce](integrations/bigcommerce.md) | `/v1/webhooks/bigcommerce` | `BIGCOMMERCE_WEBHOOK_SECRET` | The `x-karatos-webhook-secret` custom header set when the webhook is created; replays and other stores are dropped | None |
| [Clover](integrations/clover.md) | `/v1/webhooks/clover` | `CLOVER_WEBHOOK_AUTH_CODE` | `X-Clover-Auth`, the app's auth code; replays and other merchants are dropped | Clover's verification POST: see below |
| [Dropbox](integrations/dropbox.md) | `/v1/webhooks/dropbox` | `DROPBOX_APP_SECRET` (the sync's own) | `X-Dropbox-Signature`: hex HMAC-SHA256 of the body | `GET ?challenge=` echoed as plain text |
| [Gusto](integrations/gusto.md) | `/v1/webhooks/gusto` | `GUSTO_WEBHOOK_VERIFICATION_TOKEN` | `X-Gusto-Signature`: HMAC-SHA256 of the body; other companies are dropped | Gusto's verification token: see below |
| [HubSpot](integrations/hubspot.md) | `/v1/webhooks/hubspot`, exactly | `HUBSPOT_WEBHOOK_SECRET`, and `PUBLIC_BASE_URL` | `X-HubSpot-Signature-v3` over method, public URL, body and `X-HubSpot-Request-Timestamp`, five minutes' tolerance | None |
| [Mailchimp](integrations/mailchimp.md) | `/v1/webhooks/mailchimp?key=<MAILCHIMP_WEBHOOK_SECRET>` | `MAILCHIMP_WEBHOOK_SECRET`; optionally `MAILCHIMP_WEBHOOK_SIGNING_SECRET` | The URL's `key`; with signing on, also `X-Mailchimp-Signature`: `t=` and `v1=` HMAC-SHA256 of `<t>.<body>`, five minutes' tolerance | A `GET` with the right key is answered 200 |
| [monday.com](integrations/monday.md) | `/v1/webhooks/monday` | `MONDAY_WEBHOOK_SIGNING_SECRET` | The `Authorization` JWT, HS256 with the app's Signing Secret, unexpired | The creation challenge, echoed as JSON |
| [OneDrive and SharePoint](integrations/microsoft_onedrive.md) | `/v1/webhooks/microsoft_onedrive` | `MICROSOFT_GRAPH_CLIENT_STATE` | The `clientState` in the notification, in constant time (Graph doesn't sign) | `POST ?validationToken=` echoed as plain text |
| [QuickBooks](integrations/quickbooks.md) | `/v1/webhooks/quickbooks` | `QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN` | `intuit-signature`: base64 HMAC-SHA256 of the body; other companies are dropped | None |
| [Xero](integrations/xero.md) | `/v1/webhooks/xero` | `XERO_WEBHOOK_KEY` | `x-xero-signature`: base64 HMAC-SHA256 of the body; other organisations are dropped | Intent to receive: 200 for its correctly signed delivery, 401 for the others |

Each also needs the settings its scheduled sync needs: the route takes pings only for an integration the runner syncs. Every comparison is constant-time, and headers are read with `split` and loops or anchored character classes, never a backtracking pattern.

Handshakes, as each vendor's docs describe them:

- **Dropbox** checks the URL with a `GET` carrying `challenge`, echoed as `text/plain` with `X-Content-Type-Options: nosniff`; anything but a short token is answered 400. Unsigned, as Dropbox sends it; it runs nothing.
- **Microsoft Graph** checks the URL with a `POST` carrying `validationToken`, answered 200 with the decoded token as `text/plain` within Graph's ten seconds; a token with control characters or `<` `>` is answered 400. It runs nothing.
- **monday.com** posts `{"challenge": "..."}` when a webhook is created; the same JSON is echoed back. Any other body needs the JWT. A webhook made from a board's automation arrives unsigned and is answered 401, so make webhooks with the monday app's token.
- **Mailchimp**: a `GET` carrying the right `key` is answered 200 `ok`, anything else 401. Mailchimp's guide doesn't describe a `GET` check, so this only covers one if it is sent.
- **Xero**'s intent-to-receive sends correctly and wrongly signed deliveries and expects 200 and 401: the route answers exactly that, and its own deliveries list no events, so they run nothing.
- **Clover** posts a one-off `verificationCode` when the URL is saved, before the auth code exists. It carries no `X-Clover-Auth`, so the route answers it 401, and it never shows or logs a body. To verify the URL, have Clover send the code while the URL points at a receiver the owner controls and reads directly, paste the code in, then point the URL at the instance.
- **Gusto** posts the subscription's `verification_token` to the URL when the subscription is made, and that token is the signing key. The route never shows or logs a body, so capture it the same way, on a receiver the owner controls, put it straight into the host's secret store as `GUSTO_WEBHOOK_VERIFICATION_TOKEN`, verify the subscription, and then point it at the instance.

### Not taken

- **Google Drive and Calendar** push notifications come only on channels the instance opens with `changes.watch` or `events.watch`, which are writes kept behind the write gate. With them off no channel exists, and a notification can't be checked against one, so the route doesn't take them.
- **Plaid**'s `Plaid-Verification` JWT is checked with a key fetched from Plaid by the JWT's key id, and the route never calls a vendor, so it doesn't take Plaid's webhooks.

Both rely on the scheduled sync, and readiness says so.

To take a new connector's pings, export a `<vendor>Ping` from its webhook code that returns a `PingVerifier` (in `@karatos/core`), and add it to `PING_ADAPTERS` in `packages/server/src/pings.ts`. The test in `packages/server/test/pings.test.ts` fails until the new connector has a signed ping there. A connector whose deliveries carry the record itself goes in `WEBHOOK_ADAPTERS` in `packages/server/src/webhooks.ts` instead; its test is `packages/server/test/webhooks.test.ts`.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | unset | The https address vendors reach the instance at; the base of every webhook URL and of the URL Square signs |
| `WEBHOOK_RATE_LIMIT_PER_MINUTE` | 600 | Deliveries each integration may make a minute before the route answers 429; the count lasts across a restart |
| `WEBHOOK_PING_DEBOUNCE_SECONDS` | 60 | How long a first ping waits for others to join it before its early sync starts, 1 to 3600 |
| `WEBHOOK_PING_MAX_SYNCS_PER_HOUR` | 6 | Early syncs pings may start for one connector each hour, 1 to 60 |

Each vendor's signing secret is a secret: keep it in the host's secret store, as [secrets](secrets.md) says, and never paste it into a chat or an issue.
