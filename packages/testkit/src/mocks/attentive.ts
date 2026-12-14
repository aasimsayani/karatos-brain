import { synthetic } from "../fixtures.js";
import { hmacSha256 } from "../webhooks.js";
import { checkDocMock, docMockFetch, type DocMock, type DocMockFetch, type DocMockModule, type DocMockResponse } from "../doc-mock.js";

/**
 * Attentive, from its webhook docs. The connector only receives webhooks,
 * so this module is mostly delivery builders: one per event type the
 * webhook payloads page lists, shaped like its examples, with synthetic
 * subscribers, plus the signature Attentive's authentication page
 * describes.
 *
 * The doc mock itself stands in for the four API endpoints KaratOS never
 * calls: subscribe, unsubscribe, and reading or setting custom attributes,
 * each needing a write scope (even the read). A test runs the connector
 * against it and checks no request was made.
 */

export const ATTENTIVE_API_URL = "https://api.attentivemobile.com/v1";

/** The pages the mock and the connector were built from, as read on 2026-12-14. */
export const ATTENTIVE_DOC_PAGES = {
  payloads: "https://docs.attentive.com/docs/webhook-payloads",
  addSubscriptions: "https://docs.attentive.com/reference/addsubscriptions.md",
  unsubscribe: "https://docs.attentive.com/reference/unsubscribesubscriptions.md",
  getCustomAttributes: "https://docs.attentive.com/reference/getcustomattributes.md",
  postCustomAttributes: "https://docs.attentive.com/reference/postcustomattributes.md",
} as const;

/** Pages cited in the docs and code but not watched through a route. */
export const ATTENTIVE_REFERENCE_PAGES = {
  overview: "https://docs.attentive.com/docs/overview",
  authentication: "https://docs.attentive.com/docs/webhook-authentication",
  createWebhooks: "https://docs.attentive.com/docs/create-and-manage-webhooks",
  bestPractices: "https://docs.attentive.com/docs/best-practices",
  customApps: "https://docs.attentive.com/docs/create-and-manage-custom-apps.md",
} as const;

/** Every event type the webhook payloads page lists. */
export const ATTENTIVE_WEBHOOK_EVENT_TYPES = [
  "email.subscribed",
  "sms.subscribed",
  "email.unsubscribed",
  "sms.unsubscribed",
  "email.sent",
  "sms.sent",
  "email.message_link_click",
  "sms.message_link_click",
  "sms.inbound_message",
  "custom_attribute.set",
  "email.opened",
] as const;
export type AttentiveWebhookEventType = (typeof ATTENTIVE_WEBHOOK_EVENT_TYPES)[number];

/** Where the docs and the mock part ways, or what the docs leave open. Checked on the first live delivery. */
export const ATTENTIVE_WEBHOOK_ASSUMPTIONS = [
  "x-attentive-hmac-sha256 is the lowercase hex HMAC-SHA256 of the raw body; the page's example compares a hexdigest and doesn't say",
  "Each delivery holds one event, as each example does; nothing says deliveries are batched",
  "timestamp is when the event happened, in Unix milliseconds, and a retry keeps it",
  "Deliveries carry no event or delivery id, so a retry is told apart only by its type, subscriber, message and timestamp",
  "subscriber.external_id is a whole number (a Long), the same for one subscriber in every event",
  "message_link_click uses the example's camelCase keys (messageId, messageType, linkId); the parameter table's snake_case keys are read too",
  "email.opened's channel is EMAIL; the example shows TEXT, so the channel is taken from the event type, never the body",
  "sms.inbound_message names no message id, so the subscriber and the time name the message",
  "Subscribe and unsubscribe events carry subscription.type MARKETING or TRANSACTIONAL",
  "A webhook needs no API permission on the custom app, so an app left at No Access for every API can still send them",
] as const;

export interface AttentiveDeliveryOptions {
  /** When the event happened, as Unix milliseconds. */
  at: number;
  /** Numbers the subscriber, from 1. */
  n?: number;
  /** Replaces whole top-level blocks of the example. */
  overrides?: Record<string, unknown>;
}

/** A subscriber block like the examples', with synthetic details. */
export function attentiveSubscriber(n: number, extra: Record<string, unknown> = {}) {
  return { email: synthetic.email(n), phone: synthetic.phone(n).replace(/ /g, ""), external_id: 1000 + n, ...extra };
}

/** One delivery body, shaped like the payloads page's example for its type. */
export function attentiveDelivery(type: AttentiveWebhookEventType, options: AttentiveDeliveryOptions): Record<string, unknown> {
  const n = options.n ?? 1;
  const company = { display_name: "Test Jewelers", company_id: "TestCompany01" };
  const base = { type, timestamp: options.at, company };
  const channel = type.startsWith("email.") ? "EMAIL" : "TEXT";
  let body: Record<string, unknown>;
  switch (type) {
    case "email.subscribed":
    case "sms.subscribed":
      body = { ...base, subscriber: attentiveSubscriber(n), creative: { name: "Test sign-up unit", type: "DESKTOP", subtype: "DYNAMIC" }, subscription: { type: "MARKETING" } };
      break;
    case "email.unsubscribed":
    case "sms.unsubscribed":
      body = { ...base, subscriber: attentiveSubscriber(n), subscription: { type: "MARKETING" } };
      break;
    case "email.sent":
      body = { ...base, subscriber: attentiveSubscriber(n), message: { id: `TestMsg${n}`, subject: "Test subject", from_email: "store@example.test", to_email: synthetic.email(n), channel } };
      break;
    case "sms.sent":
      body = { ...base, subscriber: attentiveSubscriber(n), message: { id: `TestMsg${n}`, type: "ONE_TIME", text: `Test message for ${synthetic.name(n)}`, channel } };
      break;
    case "email.opened":
      body = { ...base, subscriber: attentiveSubscriber(n), message: { id: `TestMsg${n}`, type: "JOURNEY", name: "Test journey email", channel } };
      break;
    case "email.message_link_click":
    case "sms.message_link_click":
      body = { ...base, subscriber: attentiveSubscriber(n), message_link_click: { linkTarget: `https://shop.example.test/sale?c=${n}`, messageId: `TestMsg${n}`, messageType: "AUTOMATED", linkId: `TestLink${n}`, channel } };
      break;
    case "sms.inbound_message":
      body = {
        ...base,
        subscriber: { phone: synthetic.phone(n).replace(/ /g, ""), external_id: 1000 + n, external_identifiers: { klaviyo_id: [`01JTESTPROFILE00000000000${n}`], shopify_id: [String(7000 + n)], client_user_id: [`client-${n}`], custom_identifiers: { test_custom_id: [`custom-${n}`] } } },
        message: { type: "TYPE_CONVERSATION", text: `Is the test ring ${n} still in stock?`, to_phone: "+12125550100" },
      };
      break;
    case "custom_attribute.set":
      body = { ...base, subscriber: attentiveSubscriber(n, { external_identifiers: { klaviyo_id: [`01JTESTPROFILE00000000000${n}`], shopify_id: [String(7000 + n)] } }), user_property: { id: `TestProp${n}`, name: "Favorite Color", value: "Blue" } };
      break;
  }
  return { ...body, ...options.overrides };
}

/** The x-attentive-hmac-sha256 header Attentive would send for a raw body. */
export const attentiveSignature = (secret: string, rawBody: string) => hmacSha256(secret, rawBody, "hex");

export interface AttentiveMock {
  api: DocMock;
  fetch: DocMockFetch;
}

/** The write-scoped endpoints, answering as the reference pages describe. KaratOS must never reach them. */
export function attentiveDocMock(): AttentiveMock {
  const accepted = (field: string, status: string): DocMockResponse => ({ status: 202, body: { subscriptionResponses: [{ [field]: status }] } });
  const user = (body: string): boolean => {
    try {
      const u = (JSON.parse(body) as { user?: { phone?: unknown; email?: unknown } }).user;
      return typeof u?.phone === "string" || typeof u?.email === "string";
    } catch {
      return false;
    }
  };
  const invalid: DocMockResponse = { status: 400, body: { errors: [{ message: "Invalid parameter in request body" }] } };
  const api = checkDocMock({
    integration: "attentive",
    baseUrl: ATTENTIVE_API_URL,
    source: { url: ATTENTIVE_DOC_PAGES.payloads, title: "Attentive webhook payloads", retrievedOn: "2026-12-14", version: "v1" },
    auth: "bearer",
    assumptions: [...ATTENTIVE_WEBHOOK_ASSUMPTIONS],
    routes: [
      {
        method: "POST",
        path: "/subscriptions",
        documentedAt: ATTENTIVE_DOC_PAGES.addSubscriptions,
        respond: (request) => (user(request.body) ? accepted("status", "NEWLY_CREATED") : invalid),
      },
      {
        method: "POST",
        path: "/subscriptions/unsubscribe",
        documentedAt: ATTENTIVE_DOC_PAGES.unsubscribe,
        respond: (request) => (user(request.body) ? accepted("subscriptionUnsubscribeStatus", "NEWLY_UNSUBSCRIBED") : invalid),
      },
      {
        method: "GET",
        path: "/attributes/custom",
        documentedAt: ATTENTIVE_DOC_PAGES.getCustomAttributes,
        respond: (request) => (request.url.searchParams.has("phone") === request.url.searchParams.has("email") ? invalid : { status: 200, body: [{ name: "Favorite Color", value: "Blue" }] }),
      },
      {
        method: "POST",
        path: "/attributes/custom",
        documentedAt: ATTENTIVE_DOC_PAGES.postCustomAttributes,
        respond: (request) => (user(request.body) ? { status: 200, body: {} } : invalid),
      },
    ],
  });
  return { api, fetch: docMockFetch(api) };
}

export default {
  integration: "attentive",
  covers: "Attentive's webhook deliveries (all eleven documented event types) and the four write-scoped endpoints KaratOS never calls",
  watchPages: Object.values(ATTENTIVE_DOC_PAGES),
  docMocks: () => [attentiveDocMock().api],
} satisfies DocMockModule;
