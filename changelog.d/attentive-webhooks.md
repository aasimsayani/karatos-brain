- Take Attentive's text and email sign-ups, unsubscribes, sends, opens, clicks and texts back by webhook only. Attentive's API has no
  read-only access (an app's permissions are No Access or Write, and even reading custom attributes asks for `attributes:write`), so
  the connector holds no API key and sends nothing to Attentive. Each delivery's `x-attentive-hmac-sha256` signature is checked in
  constant time over the raw body, a body stamped outside Attentive's three days of retries is turned down, and a retried or replayed
  delivery is taken once. Consent changes arrive as `marketing.consent_changed`, as Klaviyo's do, and messages as
  `communication.message_logged`, as Twilio's do, under keyed subscriber and contact references. Deliveries that don't read are
  dead-lettered without their contact details. Subscribing, unsubscribing, sending and setting custom attributes are declared
  behind the write gate and declined. See docs/integrations/attentive.md.
- Connector test kit: Attentive delivery builders for all eleven documented webhook event types, the signature Attentive sends,
  and a mock of the four write-scoped endpoints the connector must never reach. Its assumptions list what the first live delivery
  must confirm.
