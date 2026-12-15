# Webhooks

Vendors that push changes send them to the instance at one route:

```
POST PUBLIC_BASE_URL/v1/webhooks/<integration>
```

`<integration>` is the integration's id from the [catalog](integrations.md), such as `shopify` or `square`. The scheduled sync still reads every change, so a webhook only makes a change arrive sooner; nothing is lost while webhooks are off.

The route only receives. It never calls a vendor and performs no write: a delivery is checked, turned into events by the connector's own code and stored. The code is [`packages/server/src/webhooks.ts`](../packages/server/src/webhooks.ts).

## Setting it up

1. Put HTTPS in front of the instance (see [self-hosted](deployment/self-hosted.md#https), or the host's own domain).
2. Set `PUBLIC_BASE_URL` to that address as vendors see it, such as `https://brain.example.test`. It must be https, with no query or fragment; a path is kept, for an instance served under one (`https://example.test/brain`). The instance never works the address out from the request's `Host` or `X-Forwarded-*` headers.
3. Turn the integration on (`ENABLED_INTEGRATIONS`) and set its settings and its webhook secret, listed below.
4. Restart the instance (or run `scripts/install.sh` again), then register `PUBLIC_BASE_URL/v1/webhooks/<integration>` with the vendor, as below.
5. Check `GET /v1/readiness`: `connector.<id>.webhooks` passes once the route takes that integration's deliveries, and warns when one webhook setting is set but another it needs isn't. The startup log names each turned-on integration whose webhooks are off and what they still need, never a value.

## What each vendor needs

Each integration also needs its usual settings (see its doc); the route takes its deliveries only when the scheduled sync could run it too, except signed website forms, which need only the instance's own signing secret.

| Integration | URL to register | Webhook setting | Signed with | Where to register it |
| --- | --- | --- | --- | --- |
| [Attentive](integrations/attentive.md) | `/v1/webhooks/attentive` | `ATTENTIVE_WEBHOOK_SECRET` | `x-attentive-hmac-sha256` | The custom app's Webhooks tab: Universal webhook |
| [Custom forms](integrations/custom_forms.md) | `/v1/webhooks/custom_forms` | `WEBHOOK_SIGNING_SECRET` for website forms; `TYPEFORM_WEBHOOK_SECRET` for Typeform | `X-KaratOS-Signature` and `X-KaratOS-Timestamp`, or `Typeform-Signature` | The website's own server, which signs each submission; each Typeform form's webhook |
| [Docusign](integrations/docusign.md) | `/v1/webhooks/docusign` | `DOCUSIGN_CONNECT_HMAC_KEYS` | `X-Docusign-Signature-1` and on | Settings > Connect: the configuration's URL to Publish, JSON SIM, HMAC on |
| [Klaviyo](integrations/klaviyo.md) | `/v1/webhooks/klaviyo` | `KLAVIYO_WEBHOOK_SECRET` | `Klaviyo-Signature`, `Klaviyo-Timestamp`, `Klaviyo-Webhook-Id` | The Webhooks API (Advanced KDP or a Klaviyo app only) |
| [Meta (WhatsApp)](integrations/meta.md) | `/v1/webhooks/meta` | `META_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | `X-Hub-Signature-256` | The Meta app's webhook settings: callback URL and verify token, `messages` field |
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

- **Meta** checks the URL with a `GET` carrying `hub.mode=subscribe`, `hub.challenge` and `hub.verify_token`. The connector's `webhookChallenge` compares the token with `WHATSAPP_VERIFY_TOKEN` in constant time; a match is answered 200 with the challenge as plain text, anything else 403.
- **Slack** sends a signed `url_verification` when the Request URL is saved. The signature is checked first, then `slackUrlVerification` gives the challenge, answered 200 as plain text.

No other connector defines one, and `GET` on their paths is answered 405.

## What the route answers

| Status | When |
| --- | --- |
| 200 `{"received": true}` | A verified delivery, stored (a duplicate, or one the connector's replay guard has seen, is stored once); or one that failed after it was verified and was dead-lettered |
| 401 `{"error": "unauthorized"}` | The signature is missing, malformed, wrong or stale. The body never says which |
| 403 `forbidden` | Meta's verification `GET` with the wrong token |
| 404 `{"error": "not found"}` | An unknown id, or an integration that isn't turned on or lacks a setting its webhook needs. The same answer as any path that doesn't exist, and the body isn't read |
| 405 | A method other than `POST` (or `GET` for Meta) |
| 413 `{"error": "request body too large"}` | A body over the integration's cap, checked from `Content-Length` and again while reading |
| 429 `{"error": "too many requests"}` | More than `WEBHOOK_RATE_LIMIT_PER_MINUTE` deliveries (default 600) for that integration in the current minute. `Retry-After: 60`; vendors retry |
| 500 | Only when a dead letter can't be written either, so the vendor tries again later |
| 503 `{"error": "unavailable"}` | The connector couldn't be built from its settings, such as a `WIX_WEBHOOK_PUBLIC_KEY` that isn't a key. The log names the error class; the next delivery tries again |

The instance key isn't needed and opens nothing more here: each delivery is trusted only on the vendor's signature.

## How a delivery is handled

1. The integration is looked up among those turned on with every webhook setting. Anything else is 404 before the body is read.
2. The per-integration rate limit is checked.
3. The raw body is read, up to its cap: 1 MiB by default, 256 KiB for Attentive and 2 MB for Wix, the caps those connectors declare. It is never parsed or re-encoded before the signature check, which gets the exact bytes received, every header as sent (a header sent twice counts as missing, so a second signature can't be slipped in) and, for Square, the public URL.
4. The connector's own verifier checks it, in constant time; the timestamped schemes (Stripe, Slack, Klaviyo, custom forms, Attentive's signed body timestamp, Wix's token times) also turn down a stale delivery. Square, Wix and WooCommerce deliveries then pass the connector's replay guard.
5. The connector's own `handleWebhook` (or, for website forms, `formWebhookEvents`) turns it into events, the same ones the sync makes, under the same idempotency keys.
6. Each event goes through the same pipeline as a scheduled sync: stamped with the instance's organization and the connector's source, validated (an invalid one is dead-lettered, as in a sync), stored once by its key, normalized and read for signals. A delivery for a record the sync already read, or a vendor's retry, is a duplicate.
7. If anything after the signature check fails (a body that isn't JSON, a connector error, the store), the delivery is dead-lettered with reason `webhook_processing_failed`, its integration, size and SHA-256, and answered 200, so the vendor doesn't retry it for days. The body itself isn't kept: it can hold what the connector would never store, such as message text or contact details. The scheduled sync reads the same records, and most vendors can resend from their dashboard.

The answer comes once the events are stored, within the few seconds vendors allow.

## Logs

One JSON line per delivery to a turned-on integration: `{"msg":"webhook","integration":"shopify","outcome":"accepted","status":200,"events":3,"ingested":2,"duplicates":1,"deadLettered":0}`. Outcomes are `accepted`, `replay`, `rejected`, `handshake`, `handshake_rejected`, `too_large`, `rate_limited`, `method_not_allowed`, `dead_lettered`, `unavailable` and `failed`. A line never holds a header, a body, a signature, a secret or an address. A request for an unknown id isn't logged.

## Webhooks the route doesn't take

These connectors check their vendor's signature, but their deliveries only say that something changed, without the record: a prompt to sync. Acting on one would mean calling the vendor from the route, which receives only, so the scheduled sync reads those changes instead: Affirm, Authorize.Net, BigCommerce, Clover, Dropbox, Google Drive and Calendar, Gusto, HubSpot, Mailchimp, monday.com, OneDrive and SharePoint, QuickBooks and Xero. Plaid's check also needs a key fetched from Plaid. Their readiness check says the instance doesn't take their webhooks.

To take a new connector's webhooks, give it `handleWebhook` and add a small adapter to `WEBHOOK_ADAPTERS` in `packages/server/src/webhooks.ts` that hands the raw body and headers to the connector's verifier. The route test in `packages/server/test/webhooks.test.ts` fails until the new connector has a signed delivery there.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | unset | The https address vendors reach the instance at; the base of every webhook URL and of the URL Square signs |
| `WEBHOOK_RATE_LIMIT_PER_MINUTE` | 600 | Deliveries each integration may make a minute before the route answers 429 |

Each vendor's signing secret is a secret: keep it in the host's secret store, as [secrets](secrets.md) says, and never paste it into a chat or an issue.
