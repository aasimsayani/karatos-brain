import { createHash } from "node:crypto";
import { attentiveCustomerRefs, attentiveSubscriberRef } from "./customer.js";
import { attentiveTimestamp } from "./webhooks.js";

/**
 * Turns one verified Attentive delivery into Brain A events, in the shapes
 * Klaviyo's and Twilio's connectors already give, so marketing and
 * clienteling read Attentive the same way:
 *
 * - `email.subscribed`, `sms.subscribed`, `email.unsubscribed` and
 *   `sms.unsubscribed` become `marketing.consent_changed`, Klaviyo's
 *   webhook event: the subscriber reference, the channel (email or sms), the
 *   consent (subscribed or unsubscribed) and when, plus the subscription
 *   type (marketing or transactional) and, for a sign-up, the kind of
 *   sign-up unit (such as DESKTOP).
 * - `email.sent`, `sms.sent`, `email.opened`, `email.message_link_click`
 *   and `sms.message_link_click` become `communication.message_logged`, one
 *   event per status the message reaches for that subscriber (sent, opened,
 *   clicked), as Twilio gives one per status. They are outbound and marked
 *   `byRule`, as a campaign or journey send is never a person answering a
 *   customer, so they never close a question in the awaiting-reply list.
 * - `sms.inbound_message`, a subscriber texting back, is an inbound
 *   `communication.message_logged`.
 * - `custom_attribute.set` is left out: Klaviyo's connector keeps no
 *   custom properties either, and a value can be anything a person typed.
 *
 * Only references are kept. Email addresses and phone numbers become keyed
 * contact references (customer.ts) and are never stored; message text,
 * subjects, sender and recipient addresses, link targets, creative names,
 * custom attribute values and the company's name are never kept.
 *
 * A delivery that doesn't read (not an object, an event type Attentive's
 * docs don't list, no readable time, subscriber or message) becomes an
 * event without a time, so the pipeline dead-letters it listing what was
 * wrong, with none of the delivery's contact details in it.
 */

/** The raw event the pipeline receives; organizationId and source are added by the caller. */
export interface AttentiveEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export interface AttentiveContext {
  /** CUSTOMER_REF_KEY. */
  customerKey: string;
  receivedAt: string;
}

export const ATTENTIVE_EVENTS = {
  consent: "marketing.consent_changed",
  message: "communication.message_logged",
} as const;

type Channel = "email" | "sms";
type Spec =
  | { kind: "consent"; channel: Channel; consent: "subscribed" | "unsubscribed" }
  | { kind: "message"; channel: Channel; status: "sent" | "opened" | "clicked" | "received" }
  | { kind: "ignored" };

/** Every event type Attentive's webhook payloads page lists, and what each becomes. */
export const ATTENTIVE_WEBHOOK_TYPES: Readonly<Record<string, Spec>> = {
  "email.subscribed": { kind: "consent", channel: "email", consent: "subscribed" },
  "sms.subscribed": { kind: "consent", channel: "sms", consent: "subscribed" },
  "email.unsubscribed": { kind: "consent", channel: "email", consent: "unsubscribed" },
  "sms.unsubscribed": { kind: "consent", channel: "sms", consent: "unsubscribed" },
  "email.sent": { kind: "message", channel: "email", status: "sent" },
  "sms.sent": { kind: "message", channel: "sms", status: "sent" },
  "email.opened": { kind: "message", channel: "email", status: "opened" },
  "email.message_link_click": { kind: "message", channel: "email", status: "clicked" },
  "sms.message_link_click": { kind: "message", channel: "sms", status: "clicked" },
  "sms.inbound_message": { kind: "message", channel: "sms", status: "received" },
  "custom_attribute.set": { kind: "ignored" },
};

const SYSTEM = "attentive";
/** Attentive's message and link ids. The docs show strings without saying their form, so any short run of plain characters reads. */
const MESSAGE_ID = /^[A-Za-z0-9_=-]{1,128}$/;
/** Attentive's upper-case labels, such as MARKETING, ONE_TIME or DESKTOP. */
const LABEL = /^[A-Za-z][A-Za-z_]{0,39}$/;
/** An event type that reads as one, so it can be named in a dead letter without echoing anything else. */
const TYPE = /^[a-z_]{1,40}\.[a-z_]{1,40}$/;

const obj = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
const hashOf = (ref: string) => ref.slice(ref.lastIndexOf(":") + 1);
const label = (value: unknown) => (typeof value === "string" && LABEL.test(value.trim()) ? value.trim().toLowerCase() : undefined);
const messageId = (value: unknown) => (typeof value === "string" && MESSAGE_ID.test(value.trim()) ? value.trim() : undefined);

function event(key: string, type: string, occurredAt: string | undefined, receivedAt: string, payload: Record<string, unknown>): AttentiveEvent {
  const idempotencyKey = `attentive:${key}`;
  return { id: idempotencyKey.replace(/[^A-Za-z0-9_.-]/g, "_"), type, occurredAt, receivedAt, idempotencyKey, payload };
}

/** A delivery that doesn't read: no time, so the pipeline dead-letters it, and nothing from the body but its type. */
function unreadable(type: string, eventType: string | undefined, problems: string[], raw: string, receivedAt: string): AttentiveEvent {
  return event(`unreadable:${digest(raw)}`, type, undefined, receivedAt, defined({ system: SYSTEM, eventType, problems }));
}

/** The subscription type a consent change is for: marketing, transactional, or other. */
function subscriptionType(value: unknown): string {
  const v = label(value);
  return v === "marketing" || v === "transactional" ? v : "other";
}

/**
 * Events for one verified delivery: one event, none for a type that is left
 * out, or one to dead-letter. `body` is the delivery as parsed JSON.
 */
export function attentiveWebhookEvents(body: unknown, ctx: AttentiveContext): AttentiveEvent[] {
  const raw = JSON.stringify(body) ?? "undefined";
  const d = obj(body);
  if (d !== body) return [unreadable("attentive.webhook_unreadable", undefined, ["delivery is not a JSON object"], raw, ctx.receivedAt)];
  const type = typeof d.type === "string" ? d.type : "";
  const spec = Object.hasOwn(ATTENTIVE_WEBHOOK_TYPES, type) ? ATTENTIVE_WEBHOOK_TYPES[type]! : undefined;
  if (!spec) return [unreadable("attentive.webhook_unreadable", TYPE.test(type) ? type : undefined, ["event type is not one Attentive documents"], raw, ctx.receivedAt)];
  if (spec.kind === "ignored") return [];

  const problems: string[] = [];
  const ms = attentiveTimestamp(d.timestamp);
  if (ms === undefined) problems.push("timestamp is not Unix milliseconds");
  const subscriber = obj(d.subscriber);
  const subscriberRef = attentiveSubscriberRef(ctx.customerKey, subscriber.external_id);
  if (!subscriberRef) problems.push("subscriber has no external_id that reads");
  const intended = spec.kind === "consent" ? ATTENTIVE_EVENTS.consent : ATTENTIVE_EVENTS.message;

  if (spec.kind === "consent") {
    if (problems.length) return [unreadable(intended, type, problems, raw, ctx.receivedAt)];
    const at = new Date(ms!).toISOString();
    const subscription = subscriptionType(obj(d.subscription).type);
    return [
      event(`consent:${spec.channel}:${hashOf(subscriberRef!)}:${subscription}:${ms}:${spec.consent}`, intended, at, ctx.receivedAt, defined({
        profileRef: subscriberRef,
        channel: spec.channel,
        consent: spec.consent,
        changedAt: at,
        subscriptionType: subscription,
        signupSource: spec.consent === "subscribed" ? label(obj(d.creative).type) : undefined,
        contactRefs: attentiveCustomerRefs(ctx.customerKey, subscriber),
        system: SYSTEM,
      })),
    ];
  }

  const message = obj(d.message);
  const click = obj(d.message_link_click);
  const sent = spec.status === "clicked" ? messageId(click.messageId ?? click.message_id) : messageId(message.id);
  if (spec.status !== "received" && !sent) problems.push("message has no id that reads");
  if (problems.length) return [unreadable(intended, type, problems, raw, ctx.receivedAt)];
  const at = new Date(ms!).toISOString();
  const who = hashOf(subscriberRef!);
  // An inbound text has no id of its own; the subscriber and the time name it.
  const record = spec.status === "received" ? `inbound:${who}:${ms}` : `${sent}:${who}`;
  const linkId = spec.status === "clicked" ? messageId(click.linkId ?? click.link_id) : undefined;
  const messageType = spec.status === "clicked" ? label(click.messageType ?? click.message_type) : label(message.type);
  return [
    event(`message:${spec.channel}:${record}:${spec.status}:${linkId ?? "-"}:${ms}`, intended, at, ctx.receivedAt, defined({
      messageId: `attentive:message:${record}`,
      campaignMessageId: sent ? `attentive:message:${sent}` : undefined,
      channel: spec.channel,
      contactRef: subscriberRef,
      customerRefs: attentiveCustomerRefs(ctx.customerKey, subscriber),
      direction: spec.status === "received" ? "inbound" : "outbound",
      status: spec.status,
      messageType,
      linkId: linkId ? `attentive:link:${linkId}` : undefined,
      byRule: spec.status === "received" ? undefined : true,
      system: SYSTEM,
      sentAt: at,
    })),
  ];
}
