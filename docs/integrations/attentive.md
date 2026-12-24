### Attentive

Takes Attentive's webhooks, and nothing else. Attentive's API has no read-only access: a custom app's API permissions are only No Access or Write ([custom apps](https://docs.attentive.com/docs/create-and-manage-custom-apps.md)), and even reading a subscriber's custom attributes asks for `attributes:write` ([get custom attributes](https://docs.attentive.com/reference/getcustomattributes.md)). So KaratOS asks Attentive for no API access at all. The connector holds no API key, has no client and sends nothing to Attentive; it only checks and reads the deliveries Attentive posts ([webhooks overview](https://docs.attentive.com/docs/overview)).

| Setting | What it is |
| --- | --- |
| `ATTENTIVE_WEBHOOK_SECRET` | The signing key of the custom app's webhook, which signs every delivery |
| `CUSTOMER_REF_KEY` | Generated. Keys the subscriber and contact references (below); the same key custom forms, Klaviyo and Twilio use |

**Setting it up.** An Attentive user who can manage integrations does this once ([create and manage webhooks](https://docs.attentive.com/docs/create-and-manage-webhooks)):

1. In Attentive, open the integrations page and choose **Create App**. Name it KaratOS, give a contact email, and leave **every API permission at No Access**. Attentive shows an API key once; don't keep it, as KaratOS never uses one.
2. Open the app's **Webhooks** tab and turn on **Event Webhook Status**.
3. Choose **Universal webhook** and enter the instance's webhook URL, `PUBLIC_BASE_URL/v1/webhooks/attentive` (such as `https://brain.example.test/v1/webhooks/attentive`; see [webhooks](../webhooks.md)).
4. Copy the **signing key** straight into the host's secret store as `ATTENTIVE_WEBHOOK_SECRET`.
5. Under **Select events to post to URL**, pick `email.subscribed`, `sms.subscribed`, `email.unsubscribed`, `sms.unsubscribed`, `email.sent`, `sms.sent`, `email.opened`, `email.message_link_click`, `sms.message_link_click` and `sms.inbound_message`. Leave `custom_attribute.set` off: it is dropped. Attentive asks that each event type go to one app only, and that a URL take only the events it needs ([best practices](https://docs.attentive.com/docs/best-practices)).
6. Save, then use **Send test event** and check the instance answered 200.

To turn KaratOS off, switch off Event Webhook Status, or delete the app.

**Signature.** Each delivery carries `x-attentive-hmac-sha256`, the hex HMAC-SHA256 of the raw body keyed with the signing key ([webhook authentication](https://docs.attentive.com/docs/webhook-authentication)). `verifyAttentiveWebhook` (and the connector's `verifyWebhook`) checks it in constant time before anything else reads the body; a missing, malformed or wrong signature, or a body over 256 KiB, is answered 401 and nothing is processed. Attentive signs no timestamp header, but every body has a `timestamp` in Unix milliseconds, covered by the signature. Attentive retries a failed delivery for up to three days, so a body stamped more than 73 hours ago, or more than 5 minutes ahead, is turned down as stale: a captured delivery can't be replayed later.

**Duplicates.** Deliveries carry no event or delivery id. Each event is keyed by its type, the subscriber, the message (and link, for a click) and the timestamp, so a retry or a replay inside the window gives the same key: the connector drops one it has already taken, and the pipeline stores it once even after a restart. Two different events with the same type, subscriber, message and millisecond would be taken as one. Attentive doesn't promise order (a sign-up and the text it sets off can arrive either way round), and nothing here depends on it.

**Events.** Built from the [webhook payloads page](https://docs.attentive.com/docs/webhook-payloads), in the shapes Klaviyo and Twilio already give, so marketing and clienteling read Attentive the same way:

| Attentive event | Event | Kept |
| --- | --- | --- |
| `email.subscribed`, `sms.subscribed`, `email.unsubscribed`, `sms.unsubscribed` | `marketing.consent_changed`, as Klaviyo's webhooks give | Subscriber reference, channel (`email` or `sms`), consent (`subscribed` or `unsubscribed`), time, subscription type (`marketing`, `transactional` or `other`), the sign-up unit's kind for a sign-up (such as `desktop`), contact references |
| `email.sent`, `sms.sent`, `email.opened`, `email.message_link_click`, `sms.message_link_click` | `communication.message_logged`, one per status as Twilio gives: `sent`, `opened` or `clicked` | The message to that subscriber, the campaign or journey message it belongs to, channel, message type (such as `one_time`, `journey`, `automated`), the link's id for a click, subscriber and contact references. Outbound and marked `byRule`, as a campaign send is never someone answering a customer, so it never closes a question in the awaiting-reply list |
| `sms.inbound_message` | `communication.message_logged`, inbound, status `received` | Subscriber and contact references, message type and time |
| `custom_attribute.set` | none | Dropped, as Klaviyo's connector keeps no custom properties: a value can be anything a person typed |

**Privacy.** Email addresses and phone numbers are used only to make references and are never stored. The subscriber reference is an HMAC-SHA256 of Attentive's `subscriber.external_id` keyed with `CUSTOMER_REF_KEY`, never the id itself. Contact references are made exactly the way custom forms and Klaviyo make them, so an Attentive subscriber lines up with the same person's forms, texts and Klaviyo profile. When a delivery names the subscriber's Klaviyo profile or Shopify customer (`external_identifiers`), Klaviyo's keyed profile reference and Shopify's `shopify:customer:` reference are added too. Message text, subjects, sender and recipient addresses, link targets, sign-up unit names, custom attribute values, client and custom identifiers and the company's name are never kept.

**Dead letters.** A verified delivery that doesn't read is dead-lettered listing what was wrong, with nothing from the body but its event type: a body that isn't a JSON object, an event type the payloads page doesn't list, a timestamp that isn't Unix milliseconds, a subscriber without an `external_id` that reads, or a sent, opened or clicked message without an id.

**Sync.** There is nothing to import or sync: both passes end at once, so a scheduled run is a quiet success. Attentive's history from before the webhook was turned on is never read. Deliveries reach the instance at `PUBLIC_BASE_URL/v1/webhooks/attentive`, where the route calls the connector's `verifyWebhook` and then `handleWebhook` (see [webhooks](../webhooks.md)).

**Writes.** Subscribing and unsubscribing a person (`attentive:subscribe_user`, `attentive:unsubscribe_user`), sending a message (`attentive:send_message`) and setting a custom attribute (`attentive:set_custom_attribute`) are declared behind the write gate, needing approval each time, and turned down while writes are off. The connector has no client and no key to send them with.

**Audiences.** [Audiences](../audiences.md) read Attentive's consent changes (text consent must be express: a phone number goes in an export only for a subscriber who agreed) and its sent one-time (campaign) messages as who a campaign reached, for `AUDIENCE_COOLDOWN_DAYS` and each segment's results. Triggered messages don't count as campaigns. KaratOS never subscribes anyone or sends a message: the connector's write actions stay behind the write gate, turned down, and a test checks it.

**Testing.** Attentive has no free sandbox; accounts are paid. The tests run on delivery builders and a mock built from Attentive's webhook and API pages (`packages/testkit/src/mocks/attentive.ts`): one delivery per documented event type, shaped like the payloads page's examples, signed the way the authentication page describes. The mock also stands in for the four write-scoped endpoints (subscribe, unsubscribe, read and set custom attributes), and a test checks the connector never reaches them. The mock lists its assumptions, among them that the signature is lowercase hex and that a delivery holds one event; they are checked on the first live delivery. Attentive publishes no API changelog; the vendor docs watch follows the mock's pages.
