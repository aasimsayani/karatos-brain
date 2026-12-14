import type { Connector, SourceBatch, WriteAction } from "@karatos/core";
import { checkAttentiveCustomerKey } from "./customer.js";
import { attentiveWebhookEvents, type AttentiveEvent } from "./normalize.js";
import { AttentiveWebhookDeduper, verifyAttentiveWebhook, type AttentiveSignatureCheck } from "./webhooks.js";

/**
 * Attentive, by webhook only. Attentive's API has no read-only access: a
 * custom app's permissions are No Access or Write, and even reading a
 * subscriber's custom attributes asks for `attributes:write`. So the
 * connector holds no API key and sends nothing to Attentive; it takes the
 * signed deliveries Attentive posts (webhooks.ts) and turns each into the
 * events Klaviyo and Twilio give (normalize.ts).
 *
 * There is nothing to import or sync: both passes end at once without a
 * batch, so a scheduled run is a quiet success, and Attentive's history
 * before the webhook was turned on is never read.
 */

/** Declared so they can be gated and audited. None runs while writes are off, and the connector has no client to send them with. */
export const ATTENTIVE_WRITES: WriteAction[] = [
  { integration: "attentive", name: "subscribe_user", description: "Subscribe a person to email or text marketing" },
  { integration: "attentive", name: "unsubscribe_user", description: "Unsubscribe a person from email or text messages" },
  { integration: "attentive", name: "send_message", description: "Send a text or email to a subscriber" },
  { integration: "attentive", name: "set_custom_attribute", description: "Set a custom attribute on a subscriber" },
];

export interface AttentiveConnectorOptions {
  /** The instance's CUSTOMER_REF_KEY, for subscriber and contact references. */
  customerKey: string;
  /** ATTENTIVE_WEBHOOK_SECRET: the custom app's webhook signing key. */
  webhookSecret: string;
  now?: () => Date;
}

export interface AttentiveConnector extends Connector {
  /** One verified delivery's events, less any already taken. Check it with verifyWebhook first. */
  handleWebhook(body: unknown): AttentiveEvent[];
  /** Checks x-attentive-hmac-sha256 against the raw body, then the body's signed timestamp. */
  verifyWebhook(rawBody: string | Buffer, header: string | undefined | null): AttentiveSignatureCheck;
}

export class AttentiveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttentiveConfigError";
  }
}

/** Nothing to read: Attentive sends, the connector never asks. */
async function* nothing(): AsyncIterable<SourceBatch> {}

export function attentiveConnector(options: AttentiveConnectorOptions): AttentiveConnector {
  const customerKey = checkAttentiveCustomerKey(options.customerKey);
  const webhookSecret = typeof options.webhookSecret === "string" ? options.webhookSecret.trim() : "";
  if (!webhookSecret) throw new AttentiveConfigError("set ATTENTIVE_WEBHOOK_SECRET to the signing key of the Attentive app's webhook");
  const now = options.now ?? (() => new Date());
  const deduper = new AttentiveWebhookDeduper();
  return {
    source: "attentive",
    historicalImport: () => nothing(),
    incrementalSync: () => nothing(),
    handleWebhook: (body) => deduper.fresh(attentiveWebhookEvents(body, { customerKey, receivedAt: now().toISOString() })),
    verifyWebhook: (rawBody, header) => verifyAttentiveWebhook(webhookSecret, rawBody, header, now().getTime()),
    writes: ATTENTIVE_WRITES,
  };
}
