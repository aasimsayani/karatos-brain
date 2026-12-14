import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, runSync } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import {
  ATTENTIVE_API_URL,
  ATTENTIVE_DOC_PAGES,
  ATTENTIVE_REFERENCE_PAGES,
  ATTENTIVE_WEBHOOK_ASSUMPTIONS,
  ATTENTIVE_WEBHOOK_EVENT_TYPES,
  DOC_MOCK_MODULES,
  TEST_ORG,
  UndocumentedRequestError,
  assertSynthetic,
  attentiveDelivery,
  attentiveDocMock,
  attentiveSignature,
  checkConnectorSync,
  tamper,
  testPipeline,
  type AttentiveWebhookEventType,
} from "@karatos/connector-testkit";
import {
  ATTENTIVE_EVENTS,
  ATTENTIVE_SIGNATURE_HEADER,
  ATTENTIVE_SUBSCRIBER_PREFIX,
  ATTENTIVE_WEBHOOK_FUTURE_SKEW_MS,
  ATTENTIVE_WEBHOOK_MAX_BYTES,
  ATTENTIVE_WEBHOOK_TYPES,
  ATTENTIVE_WEBHOOK_WINDOW_MS,
  ATTENTIVE_WRITES,
  AttentiveConfigError,
  AttentiveWebhookDeduper,
  attentiveConnector,
  attentiveCustomerRefs,
  attentiveSubscriberId,
  attentiveSubscriberRef,
  attentiveTimestamp,
  attentiveWebhookEvents,
  formCustomerRefs,
  klaviyoProfileRef,
  verifyAttentiveWebhook,
  type AttentiveEvent,
} from "@karatos/connectors";

// Assembled at runtime so no secret-shaped string sits in the repository.
const SECRET = ["attn", "test", "0".repeat(24)].join("-");
const OTHER_SECRET = ["attn", "test", "1".repeat(24)].join("-");
const CUSTOMER_KEY = "k".repeat(16) + "0123456789abcdef0123456789abcdef";
const OTHER_KEY = "z".repeat(48);
const NOW_MS = Date.parse("2026-01-20T00:00:00Z");
const RECEIVED = "2026-01-20T00:00:00.000Z";
/** When the deliveries' events happened: a minute before they arrive. */
const AT = NOW_MS - 60_000;
const AT_ISO = new Date(AT).toISOString();
const ctx = (key = CUSTOMER_KEY) => ({ customerKey: key, receivedAt: RECEIVED });
const connector = (now = NOW_MS) => attentiveConnector({ customerKey: CUSTOMER_KEY, webhookSecret: SECRET, now: () => new Date(now) });
const delivery = (type: AttentiveWebhookEventType, extra: { n?: number; at?: number; overrides?: Record<string, unknown> } = {}) =>
  attentiveDelivery(type, { at: extra.at ?? AT, n: extra.n ?? 1, ...(extra.overrides ? { overrides: extra.overrides } : {}) });
const raw = (body: unknown) => JSON.stringify(body);
const subRef = (id: unknown = 1001) => attentiveSubscriberRef(CUSTOMER_KEY, id)!;
const one = (type: AttentiveWebhookEventType, extra?: Parameters<typeof delivery>[1]) => {
  const events = attentiveWebhookEvents(delivery(type, extra), ctx());
  expect(events, type).toHaveLength(1);
  return events[0]!;
};

/** Anything in a delivery that names or reaches a person, or that the connector promises not to keep. */
/** Shopify's customer id is kept on purpose, as the Shopify connector keeps it; the subscriber id never is. */
const NEVER_KEPT = /example\.test|2125550|Test Customer|Test message|Test subject|test ring|shop\.example|Favorite|Blue|Test Jewelers|TestCompany01|Test sign-up unit|Test journey email|client-1|custom-1|[^0-9a-f]1001[^0-9a-f]|"external_id"/;

describe("Attentive webhook signatures", () => {
  const body = raw(delivery("sms.subscribed"));
  const sig = attentiveSignature(SECRET, body);

  it("accepts a delivery signed over its raw body with the app's signing key, in either case of hex", () => {
    expect(ATTENTIVE_SIGNATURE_HEADER).toBe("x-attentive-hmac-sha256");
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyAttentiveWebhook(SECRET, body, sig, NOW_MS)).toEqual({ ok: true });
    expect(verifyAttentiveWebhook(SECRET, Buffer.from(body), sig, NOW_MS)).toEqual({ ok: true });
    expect(verifyAttentiveWebhook(SECRET, body, sig.toUpperCase(), NOW_MS)).toEqual({ ok: true });
    expect(verifyAttentiveWebhook(` ${SECRET} `, body, ` ${sig} `, NOW_MS)).toEqual({ ok: true });
    expect(connector().verifyWebhook(body, sig)).toEqual({ ok: true });
  });

  it("rejects a tampered body, another key, or a signature over something else", () => {
    expect(verifyAttentiveWebhook(SECRET, tamper(body), sig, NOW_MS)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyAttentiveWebhook(OTHER_SECRET, body, sig, NOW_MS)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyAttentiveWebhook(SECRET, body, attentiveSignature(OTHER_SECRET, body), NOW_MS)).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyAttentiveWebhook(SECRET, body, attentiveSignature(SECRET, `${body} `), NOW_MS)).toEqual({ ok: false, reason: "mismatch" });
    // The body is checked as received, never re-serialized: the same JSON with other spacing doesn't match.
    expect(verifyAttentiveWebhook(SECRET, JSON.stringify(JSON.parse(body), null, 1), sig, NOW_MS)).toEqual({ ok: false, reason: "mismatch" });
    expect(connector().verifyWebhook(tamper(body), sig)).toEqual({ ok: false, reason: "mismatch" });
  });

  it("rejects a delivery with no signature, or with no key to check it, before reading anything", () => {
    expect(verifyAttentiveWebhook(SECRET, body, undefined, NOW_MS)).toEqual({ ok: false, reason: "missing" });
    expect(verifyAttentiveWebhook(SECRET, body, null, NOW_MS)).toEqual({ ok: false, reason: "missing" });
    expect(verifyAttentiveWebhook(SECRET, body, "   ", NOW_MS)).toEqual({ ok: false, reason: "missing" });
    expect(verifyAttentiveWebhook("", body, sig, NOW_MS)).toEqual({ ok: false, reason: "missing" });
    expect(verifyAttentiveWebhook("  ", body, sig, NOW_MS)).toEqual({ ok: false, reason: "missing" });
    expect(verifyAttentiveWebhook(undefined as unknown as string, body, sig, NOW_MS)).toEqual({ ok: false, reason: "missing" });
  });

  it("rejects a signature that isn't 64 hex characters, and a body too large to be one event", () => {
    for (const bad of ["zz", sig.slice(1), `${sig}0`, `sha256=${sig}`, "g".repeat(64), "a".repeat(129)]) {
      expect(verifyAttentiveWebhook(SECRET, body, bad, NOW_MS), bad.slice(0, 12)).toEqual({ ok: false, reason: "malformed" });
    }
    const big = raw({ ...delivery("sms.subscribed"), pad: "x".repeat(ATTENTIVE_WEBHOOK_MAX_BYTES) });
    expect(verifyAttentiveWebhook(SECRET, big, attentiveSignature(SECRET, big), NOW_MS)).toEqual({ ok: false, reason: "malformed" });
    const edge = "x".repeat(ATTENTIVE_WEBHOOK_MAX_BYTES - raw({ timestamp: AT, p: "" }).length);
    const fits = raw({ timestamp: AT, p: edge });
    expect(fits.length).toBe(ATTENTIVE_WEBHOOK_MAX_BYTES);
    expect(verifyAttentiveWebhook(SECRET, fits, attentiveSignature(SECRET, fits), NOW_MS)).toEqual({ ok: true });
    const over = raw({ timestamp: AT, p: `${edge}x` });
    expect(over.length).toBe(ATTENTIVE_WEBHOOK_MAX_BYTES + 1);
    expect(verifyAttentiveWebhook(SECRET, over, attentiveSignature(SECRET, over), NOW_MS)).toEqual({ ok: false, reason: "malformed" });
  });

  it("rejects a signed body that isn't a JSON object with a millisecond timestamp", () => {
    for (const signed of ["not json", "[]", "null", raw([delivery("sms.subscribed")]), raw({ type: "sms.subscribed" }), raw({ timestamp: "soon" }), raw({ timestamp: -5 })]) {
      expect(verifyAttentiveWebhook(SECRET, signed, attentiveSignature(SECRET, signed), NOW_MS), signed.slice(0, 20)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("turns down a body stamped before Attentive's three days of retries, or from the future", () => {
    const at = (stamp: number) => {
      const b = raw(delivery("sms.subscribed", { at: stamp }));
      return verifyAttentiveWebhook(SECRET, b, attentiveSignature(SECRET, b), NOW_MS);
    };
    expect(ATTENTIVE_WEBHOOK_WINDOW_MS).toBe(73 * 3_600_000);
    expect(ATTENTIVE_WEBHOOK_FUTURE_SKEW_MS).toBe(5 * 60_000);
    expect(at(NOW_MS - ATTENTIVE_WEBHOOK_WINDOW_MS)).toEqual({ ok: true });
    expect(at(NOW_MS - ATTENTIVE_WEBHOOK_WINDOW_MS - 1)).toEqual({ ok: false, reason: "stale" });
    expect(at(NOW_MS - 30 * 86_400_000)).toEqual({ ok: false, reason: "stale" });
    expect(at(NOW_MS + ATTENTIVE_WEBHOOK_FUTURE_SKEW_MS)).toEqual({ ok: true });
    expect(at(NOW_MS + ATTENTIVE_WEBHOOK_FUTURE_SKEW_MS + 1)).toEqual({ ok: false, reason: "stale" });
    // The connector checks against its own clock.
    const b = raw(delivery("sms.subscribed"));
    expect(connector(AT + ATTENTIVE_WEBHOOK_WINDOW_MS + 1).verifyWebhook(b, attentiveSignature(SECRET, b))).toEqual({ ok: false, reason: "stale" });
  });

  it("reads Attentive's timestamps as whole positive milliseconds", () => {
    expect(attentiveTimestamp(AT)).toBe(AT);
    expect(attentiveTimestamp(String(AT))).toBe(AT);
    expect(attentiveTimestamp(` ${AT} `)).toBe(AT);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2, "1".repeat(17), "12a", "", "1e12", "0x1F", "-5", null, undefined, {}]) {
      expect(attentiveTimestamp(bad), String(bad)).toBeUndefined();
    }
    expect(attentiveTimestamp(1)).toBe(1);
  });
});

describe("Attentive subscriber references", () => {
  it("hashes the subscriber id with CUSTOMER_REF_KEY, never keeping it", () => {
    const ref = subRef();
    expect(ATTENTIVE_SUBSCRIBER_PREFIX).toBe("attentive:subscriber:");
    // Pinned: the id is hashed under its own label, so it never matches another system's reference for the same number.
    expect(ref).toBe(`attentive:subscriber:${createHmac("sha256", CUSTOMER_KEY).update("attentive:subscriber:v1:1001").digest("hex").slice(0, 32)}`);
    expect(ref).not.toContain("1001");
    expect(subRef("1001")).toBe(ref);
    expect(subRef(" 1001 ")).toBe(ref);
    expect(subRef(1002)).not.toBe(ref);
    expect(attentiveSubscriberRef(OTHER_KEY, 1001)).not.toBe(ref);
    for (const bad of [0, -3, 1.5, "01", "abc", "", "1".repeat(21), null, undefined, {}]) expect(attentiveSubscriberRef(CUSTOMER_KEY, bad), String(bad)).toBeUndefined();
    expect(attentiveSubscriberId("9".repeat(20))).toBe("9".repeat(20));
    expect(attentiveSubscriberId(7)).toBe("7");
    expect(() => attentiveSubscriberRef("short", 1001)).toThrow(/CUSTOMER_REF_KEY/);
  });

  it("makes the contact references custom forms and Klaviyo make, plus the Klaviyo and Shopify ones the delivery names", () => {
    const contact = { email: "Customer1@Example.test ", phone: "+12125550101" };
    expect(attentiveCustomerRefs(CUSTOMER_KEY, contact)).toEqual(formCustomerRefs(CUSTOMER_KEY, contact));
    const refs = attentiveCustomerRefs(CUSTOMER_KEY, { ...contact, external_identifiers: { klaviyo_id: ["01JTESTPROFILE000000000001"], shopify_id: ["7001"] } });
    expect(refs).toEqual([...formCustomerRefs(CUSTOMER_KEY, contact), klaviyoProfileRef(CUSTOMER_KEY, "01JTESTPROFILE000000000001"), "shopify:customer:7001"]);
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { external_identifiers: { klaviyo_id: "01JTESTPROFILE000000000001", shopify_id: 7001 } })).toEqual([klaviyoProfileRef(CUSTOMER_KEY, "01JTESTPROFILE000000000001"), "shopify:customer:7001"]);
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { external_identifiers: { klaviyo_id: ["not an id!"], shopify_id: ["12ab", "7002"] } })).toEqual([]);
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { external_identifiers: { shopify_id: [" 7003 "] } })).toEqual(["shopify:customer:7003"]);
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { external_identifiers: { shopify_id: ["1".repeat(21)] } })).toEqual([]);
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { external_identifiers: "x" })).toEqual([]);
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { email: "", phone: "" })).toEqual([]);
    // The same address on a form and in Attentive is the same person, whatever the case.
    expect(attentiveCustomerRefs(CUSTOMER_KEY, { email: "customer1@example.test" })).toEqual(attentiveCustomerRefs(CUSTOMER_KEY, { email: "CUSTOMER1@example.test" }));
  });
});

describe("Attentive normalization", () => {
  it("knows every event type the payloads page lists, and nothing else", () => {
    expect(Object.keys(ATTENTIVE_WEBHOOK_TYPES).sort()).toEqual([...ATTENTIVE_WEBHOOK_EVENT_TYPES].sort());
    expect(ATTENTIVE_EVENTS).toEqual({ consent: "marketing.consent_changed", message: "communication.message_logged" });
  });

  it("turns sign-ups and unsubscribes into Klaviyo's consent change, under the subscriber reference", () => {
    const signup = one("sms.subscribed");
    expect(signup).toEqual({
      id: `attentive_consent_sms_${subRef().slice(ATTENTIVE_SUBSCRIBER_PREFIX.length)}_marketing_${AT}_subscribed`,
      type: "marketing.consent_changed",
      occurredAt: AT_ISO,
      receivedAt: RECEIVED,
      idempotencyKey: `attentive:consent:sms:${subRef().slice(ATTENTIVE_SUBSCRIBER_PREFIX.length)}:marketing:${AT}:subscribed`,
      payload: {
        profileRef: subRef(),
        channel: "sms",
        consent: "subscribed",
        changedAt: AT_ISO,
        subscriptionType: "marketing",
        signupSource: "desktop",
        contactRefs: formCustomerRefs(CUSTOMER_KEY, { email: "customer1@example.test", phone: "+12125550101" }),
        system: "attentive",
      },
    });
    expect(one("email.subscribed").payload).toMatchObject({ channel: "email", consent: "subscribed" });
    const out = one("email.unsubscribed");
    expect(out.payload).toMatchObject({ channel: "email", consent: "unsubscribed", subscriptionType: "marketing" });
    expect(out.payload).not.toHaveProperty("signupSource");
    // Only a sign-up names its sign-up unit, even if an unsubscribe carried one.
    expect(one("sms.unsubscribed", { overrides: { creative: { type: "DESKTOP" } } }).payload).not.toHaveProperty("signupSource");
    expect(one("sms.unsubscribed").payload).toMatchObject({ channel: "sms", consent: "unsubscribed" });
    // Every kind of change is its own event, even at the same moment.
    const keys = (["email.subscribed", "sms.subscribed", "email.unsubscribed", "sms.unsubscribed"] as const).map((t) => one(t).idempotencyKey);
    expect(new Set(keys).size).toBe(4);
  });

  it("keeps the subscription type as one of a few values, and the sign-up unit's kind only when it reads", () => {
    const sub = (subscription: unknown, creative: unknown = { type: "MOBILE" }) => one("sms.subscribed", { overrides: { subscription, creative } }).payload;
    expect(sub({ type: "TRANSACTIONAL" })).toMatchObject({ subscriptionType: "transactional", signupSource: "mobile" });
    expect(sub({ type: "CHECKOUT_ABANDONED" }).subscriptionType).toBe("other");
    expect(sub(undefined).subscriptionType).toBe("other");
    expect(sub({ type: " marketing " }).subscriptionType).toBe("marketing");
    expect(sub({ type: "MARKETING" }, { type: "Desktop Fullscreen 15% Off" })).not.toHaveProperty("signupSource");
    expect(sub({ type: "MARKETING" }, null)).not.toHaveProperty("signupSource");
    expect(one("sms.subscribed", { overrides: { subscription: { type: "TRANSACTIONAL" } } }).idempotencyKey).not.toBe(one("sms.subscribed").idempotencyKey);
  });

  it("turns sends, opens and clicks into Twilio's message event, one per status, never answering a customer", () => {
    const who = subRef().slice(ATTENTIVE_SUBSCRIBER_PREFIX.length);
    const sent = one("sms.sent");
    expect(sent).toEqual({
      id: `attentive_message_sms_TestMsg1_${who}_sent_-_${AT}`,
      type: "communication.message_logged",
      occurredAt: AT_ISO,
      receivedAt: RECEIVED,
      idempotencyKey: `attentive:message:sms:TestMsg1:${who}:sent:-:${AT}`,
      payload: {
        messageId: `attentive:message:TestMsg1:${who}`,
        campaignMessageId: "attentive:message:TestMsg1",
        channel: "sms",
        contactRef: subRef(),
        customerRefs: formCustomerRefs(CUSTOMER_KEY, { email: "customer1@example.test", phone: "+12125550101" }),
        direction: "outbound",
        status: "sent",
        messageType: "one_time",
        byRule: true,
        system: "attentive",
        sentAt: AT_ISO,
      },
    });
    const email = one("email.sent");
    expect(email.payload).toMatchObject({ channel: "email", status: "sent", messageId: sent.payload.messageId });
    expect(email.payload).not.toHaveProperty("messageType");
    const opened = one("email.opened");
    // The example shows channel TEXT on an email open; the type says email.
    expect(opened.payload).toMatchObject({ channel: "email", status: "opened", messageType: "journey", messageId: sent.payload.messageId, byRule: true });
    const click = one("email.message_link_click");
    expect(click.payload).toMatchObject({ channel: "email", status: "clicked", messageType: "automated", linkId: "attentive:link:TestLink1", messageId: sent.payload.messageId, direction: "outbound" });
    expect(one("sms.message_link_click").payload).toMatchObject({ channel: "sms", status: "clicked" });
    expect(new Set([sent, email, opened, click].map((e) => e.idempotencyKey)).size).toBe(4);
  });

  it("reads a click's ids under the parameter table's snake_case names too, and tells links apart", () => {
    const snake = one("sms.message_link_click", { overrides: { message_link_click: { link_target: "https://shop.example.test/x", message_id: "TestMsg1", message_type: "ONE_TIME", link_id: "TestLink9" } } });
    expect(snake.payload).toMatchObject({ messageId: `attentive:message:TestMsg1:${subRef().slice(ATTENTIVE_SUBSCRIBER_PREFIX.length)}`, messageType: "one_time", linkId: "attentive:link:TestLink9" });
    const noLink = one("sms.message_link_click", { overrides: { message_link_click: { messageId: "TestMsg1" } } });
    expect(noLink.payload).not.toHaveProperty("linkId");
    expect(noLink.idempotencyKey).toContain(":clicked:-:");
    expect(snake.idempotencyKey).not.toBe(one("sms.message_link_click").idempotencyKey);
  });

  it("takes a subscriber's text back as an inbound message, linked to their Klaviyo profile and Shopify customer", () => {
    const who = subRef().slice(ATTENTIVE_SUBSCRIBER_PREFIX.length);
    const inbound = one("sms.inbound_message");
    expect(inbound).toMatchObject({ type: "communication.message_logged", occurredAt: AT_ISO, idempotencyKey: `attentive:message:sms:inbound:${who}:${AT}:received:-:${AT}` });
    expect(inbound.payload).toEqual({
      messageId: `attentive:message:inbound:${who}:${AT}`,
      channel: "sms",
      contactRef: subRef(),
      customerRefs: [...formCustomerRefs(CUSTOMER_KEY, { phone: "+12125550101" }), klaviyoProfileRef(CUSTOMER_KEY, "01JTESTPROFILE000000000001"), "shopify:customer:7001"],
      direction: "inbound",
      status: "received",
      messageType: "type_conversation",
      system: "attentive",
      sentAt: AT_ISO,
    });
  });

  it("leaves out custom attributes, which can hold anything a person typed", () => {
    expect(attentiveWebhookEvents(delivery("custom_attribute.set"), ctx())).toEqual([]);
    expect(attentiveWebhookEvents(delivery("custom_attribute.set", { overrides: { timestamp: "never" } }), ctx())).toEqual([]);
  });

  it("keeps no contact detail, message text, link, name or id from any documented delivery", () => {
    const all = ATTENTIVE_WEBHOOK_EVENT_TYPES.flatMap((t) => attentiveWebhookEvents(delivery(t), ctx()));
    expect(all).toHaveLength(10);
    expect(JSON.stringify(all)).not.toMatch(NEVER_KEPT);
    assertSynthetic(ATTENTIVE_WEBHOOK_EVENT_TYPES.map((t) => delivery(t)));
  });

  it("gives a delivery that doesn't read a time-less event naming only what was wrong", () => {
    const bad = (body: unknown) => {
      const events = attentiveWebhookEvents(body, ctx());
      expect(events).toHaveLength(1);
      expect(events[0]!.occurredAt).toBeUndefined();
      expect(events[0]!.idempotencyKey).toMatch(/^attentive:unreadable:[0-9a-f]{16}$/);
      expect(JSON.stringify(events)).not.toMatch(NEVER_KEPT);
      return events[0]!;
    };
    expect(bad(null)).toMatchObject({ type: "attentive.webhook_unreadable", payload: { system: "attentive", problems: ["delivery is not a JSON object"] } });
    expect(bad(undefined).payload).toEqual({ system: "attentive", problems: ["delivery is not a JSON object"] });
    expect(bad([delivery("sms.sent")]).type).toBe("attentive.webhook_unreadable");
    expect(bad({ ...delivery("sms.sent"), type: "sms.delivered" })).toMatchObject({ type: "attentive.webhook_unreadable", payload: { eventType: "sms.delivered", problems: ["event type is not one Attentive documents"] } });
    expect(bad({ ...delivery("sms.sent"), type: "Not A Type <script>" }).payload).toEqual({ system: "attentive", problems: ["event type is not one Attentive documents"] });
    expect(bad({ ...delivery("sms.sent"), type: 5 }).payload).not.toHaveProperty("eventType");
    expect(bad({ ...delivery("sms.sent"), type: "toString" }).payload).toMatchObject({ problems: ["event type is not one Attentive documents"] });
    expect(bad(delivery("sms.subscribed", { overrides: { timestamp: "yesterday" } }))).toMatchObject({ type: "marketing.consent_changed", payload: { eventType: "sms.subscribed", problems: ["timestamp is not Unix milliseconds"] } });
    expect(bad(delivery("email.unsubscribed", { overrides: { subscriber: { email: "customer1@example.test", external_id: "not an id" } } })).payload).toMatchObject({ problems: ["subscriber has no external_id that reads"] });
    expect(bad(delivery("sms.sent", { overrides: { timestamp: null, subscriber: null } })).payload).toMatchObject({ problems: ["timestamp is not Unix milliseconds", "subscriber has no external_id that reads"] });
    expect(bad(delivery("sms.sent", { overrides: { message: { id: "has spaces", text: "Test message" } } }))).toMatchObject({ type: "communication.message_logged", payload: { problems: ["message has no id that reads"] } });
    expect(bad(delivery("email.opened", { overrides: { message: null } })).payload).toMatchObject({ problems: ["message has no id that reads"] });
    expect(bad(delivery("sms.message_link_click", { overrides: { message_link_click: { linkId: "TestLink1" } } })).payload).toMatchObject({ problems: ["message has no id that reads"] });
    expect(bad(delivery("sms.inbound_message", { overrides: { subscriber: { phone: "+12125550101" } } })).payload).toMatchObject({ problems: ["subscriber has no external_id that reads"] });
    // The same unreadable delivery is keyed the same; another one isn't.
    expect(bad({ type: "sms.delivered" }).idempotencyKey).toBe(bad({ type: "sms.delivered" }).idempotencyKey);
    expect(bad({ type: "sms.delivered" }).idempotencyKey).not.toBe(bad({ type: "sms.bounced" }).idempotencyKey);
  });

  it("trims the message and link ids it keeps", () => {
    const padded = one("sms.sent", { overrides: { message: { id: " TestMsg1 ", type: "ONE_TIME" } } });
    expect(padded.payload.campaignMessageId).toBe("attentive:message:TestMsg1");
    expect(padded.idempotencyKey).toBe(one("sms.sent").idempotencyKey);
  });

  it("reads a numeric string timestamp and subscriber id as the numbers they are", () => {
    const asText = one("sms.sent", { overrides: { timestamp: String(AT), subscriber: { external_id: "1001", phone: "+12125550101", email: "customer1@example.test" } } });
    expect(asText).toEqual(one("sms.sent"));
  });
});

describe("Attentive connector", () => {
  it("dead-letters what doesn't read and stores the rest in shapes the retail departments accept", async () => {
    const memory = new InMemoryStore();
    const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: { current: () => ({ documentIds: [], stale: false }) } });
    const c = connector();
    const bodies = [...ATTENTIVE_WEBHOOK_EVENT_TYPES.map((t) => delivery(t)), { type: "sms.delivered", timestamp: AT }, delivery("sms.sent", { n: 2, overrides: { message: {} } }), "not an object"];
    const results = { ingested: 0, dead: 0 };
    for (const body of bodies) {
      for (const e of c.handleWebhook(body)) {
        await pipeline.ingest({ ...e, organizationId: TEST_ORG, source: "attentive" }).then(
          () => results.ingested++,
          () => results.dead++,
        );
      }
    }
    expect(results).toEqual({ ingested: 10, dead: 3 });
    expect(memory.deadLetters).toHaveLength(3);
    expect(memory.deadLetters.every((d) => d.source === "attentive" && d.issues.some((i) => i.path === "occurredAt"))).toBe(true);
    expect(JSON.stringify(memory.deadLetters)).not.toMatch(NEVER_KEPT);
    expect(JSON.stringify(memory.events)).not.toMatch(NEVER_KEPT);
    expect(memory.events.map((e) => e.type).filter((t) => t === "marketing.consent_changed")).toHaveLength(4);
  });

  it("takes a retried or replayed delivery once, even after a restart", async () => {
    const { memory, pipeline } = testPipeline();
    const ingest = (e: AttentiveEvent) => pipeline.ingest({ ...e, organizationId: TEST_ORG, source: "attentive" });
    const c = connector();
    const body = delivery("email.subscribed");
    const [first] = c.handleWebhook(body);
    expect((await ingest(first!)).duplicate).toBe(false);
    expect(c.handleWebhook(body)).toEqual([]);
    expect(c.handleWebhook(JSON.parse(raw(body)))).toEqual([]);
    // A new process has forgotten; the pipeline still knows the key.
    const [again] = connector().handleWebhook(body);
    expect((await ingest(again!)).duplicate).toBe(true);
    // Another moment is another event.
    expect(c.handleWebhook(delivery("email.subscribed", { at: AT + 1 }))).toHaveLength(1);
    expect(memory.events).toHaveLength(1);
  });

  it("forgets the oldest keys first once it holds the most it keeps", () => {
    const deduper = new AttentiveWebhookDeduper(2);
    const e = (k: string) => ({ idempotencyKey: k });
    expect(deduper.fresh([e("a"), e("b"), e("a")])).toEqual([e("a"), e("b")]);
    expect(deduper.fresh([e("c")])).toEqual([e("c")]);
    expect(deduper.fresh([e("b"), e("c")])).toEqual([]);
    expect(deduper.fresh([e("a")])).toEqual([e("a")]);
    expect(new AttentiveWebhookDeduper().fresh([e("x"), e("x")])).toEqual([e("x")]);
  });

  it("has nothing to import or sync, so a scheduled run is a quiet success", async () => {
    for (const mode of ["historical", "incremental"] as const) {
      const { memory, pipeline } = testPipeline();
      const report = await runSync({ connector: connector(), mode, pipeline, memory, organizationId: TEST_ORG });
      expect(report, mode).toEqual({ ingested: 0, duplicates: 0, deadLettered: 0, batches: 0, cursor: null });
    }
    const result = await checkConnectorSync({ makeConnector: () => connector(), expected: { ingested: 0 } });
    expect(result.full.batches).toBe(0);
  });

  it("needs CUSTOMER_REF_KEY and the webhook signing key, and stamps what it takes with its clock", () => {
    expect(() => attentiveConnector({ customerKey: CUSTOMER_KEY, webhookSecret: " " })).toThrow(AttentiveConfigError);
    expect(() => attentiveConnector({ customerKey: CUSTOMER_KEY, webhookSecret: undefined as unknown as string })).toThrow(/ATTENTIVE_WEBHOOK_SECRET/);
    expect(() => attentiveConnector({ customerKey: "short", webhookSecret: SECRET })).toThrow(/CUSTOMER_REF_KEY/);
    const c = attentiveConnector({ customerKey: CUSTOMER_KEY, webhookSecret: SECRET });
    expect(c.source).toBe("attentive");
    expect(c.handleWebhook(delivery("sms.sent"))[0]!.receivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(connector().handleWebhook(delivery("sms.sent"))[0]!.receivedAt).toBe(RECEIVED);
    expect(c.verifyWebhook("{}", "0".repeat(64))).toEqual({ ok: false, reason: "mismatch" });
    const fresh = raw(delivery("sms.sent", { at: Date.now() }));
    expect(c.verifyWebhook(fresh, attentiveSignature(SECRET, fresh))).toEqual({ ok: true });
  });

  it("declares its writes behind the gate, and a read-only gate declines each one without running it", async () => {
    expect(ATTENTIVE_WRITES.map((w) => [w.integration, w.name])).toEqual([
      ["attentive", "subscribe_user"],
      ["attentive", "unsubscribe_user"],
      ["attentive", "send_message"],
      ["attentive", "set_custom_attribute"],
    ]);
    const c = connector();
    expect(c.writes).toBe(ATTENTIVE_WRITES);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    for (const action of c.writes!) {
      let ran = false;
      const error = await gate
        .run(action, "attentive-test", async () => {
          ran = true;
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error, action.name).toBeInstanceOf(WritesDisabledError);
      expect(ran, action.name).toBe(false);
    }
    expect(audit.entries.map((e) => e.action)).toEqual(["subscribe_user", "unsubscribe_user", "send_message", "set_custom_attribute"]);
    expect(audit.entries.map((e) => e.outcome).filter((o) => o === "performed" || o === "failed")).toEqual([]);
  });

  it("never reaches Attentive's API, whose every endpoint needs a write scope", async () => {
    const mock = attentiveDocMock();
    const realFetch = globalThis.fetch;
    const reached: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      reached.push(String(input instanceof Request ? input.url : input));
      return mock.fetch(input, init);
    }) as typeof fetch;
    try {
      const c = connector();
      for (const t of ATTENTIVE_WEBHOOK_EVENT_TYPES) {
        const body = raw(delivery(t));
        expect(c.verifyWebhook(body, attentiveSignature(SECRET, body))).toEqual({ ok: true });
        c.handleWebhook(JSON.parse(body));
      }
      const { memory, pipeline } = testPipeline();
      await runSync({ connector: c, mode: "historical", pipeline, memory, organizationId: TEST_ORG });
      await runSync({ connector: c, mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(reached).toEqual([]);
    expect(mock.fetch.calls).toEqual([]);
  });
});

describe("Attentive doc mock", () => {
  it("is built from Attentive's pages, watches the ones it was built from and lists its assumptions", () => {
    const { api } = attentiveDocMock();
    expect(api.source).toEqual({ url: ATTENTIVE_DOC_PAGES.payloads, title: "Attentive webhook payloads", retrievedOn: "2026-12-14", version: "v1" });
    expect(api.baseUrl).toBe(ATTENTIVE_API_URL);
    expect(api.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /subscriptions", "POST /subscriptions/unsubscribe", "GET /attributes/custom", "POST /attributes/custom"]);
    expect(api.assumptions).toEqual([...ATTENTIVE_WEBHOOK_ASSUMPTIONS]);
    const module = DOC_MOCK_MODULES.find((m) => m.integration === "attentive")!;
    expect(module.watchPages).toEqual(Object.values(ATTENTIVE_DOC_PAGES));
    expect(module.docMocks()[0]!.integration).toBe("attentive");
    for (const page of [...Object.values(ATTENTIVE_DOC_PAGES), ...Object.values(ATTENTIVE_REFERENCE_PAGES)]) expect(page).toMatch(/^https:\/\/docs\.attentive\.com\//);
  });

  it("answers the write-scoped endpoints as the reference pages describe", async () => {
    const { fetch } = attentiveDocMock();
    const auth = { authorization: "Bearer test-token", "content-type": "application/json" };
    const post = (path: string, body: string) => fetch(`${ATTENTIVE_API_URL}${path}`, { method: "POST", headers: auth, body });
    expect((await fetch(`${ATTENTIVE_API_URL}/attributes/custom?email=customer1%40example.test`)).status).toBe(401);
    const added = await post("/subscriptions", raw({ user: { phone: "+12125550101" }, subscriptionType: "MARKETING" }));
    expect(added.status).toBe(202);
    expect(await added.json()).toEqual({ subscriptionResponses: [{ status: "NEWLY_CREATED" }] });
    expect((await post("/subscriptions", raw({ signUpSourceId: "1" }))).status).toBe(400);
    expect((await post("/subscriptions", "{")).status).toBe(400);
    const removed = await post("/subscriptions/unsubscribe", raw({ user: { email: "customer1@example.test" } }));
    expect(await removed.json()).toEqual({ subscriptionResponses: [{ subscriptionUnsubscribeStatus: "NEWLY_UNSUBSCRIBED" }] });
    expect((await post("/subscriptions/unsubscribe", raw({}))).status).toBe(400);
    expect((await post("/attributes/custom", raw({ user: { email: "customer1@example.test" }, properties: { a: "b" } }))).status).toBe(200);
    expect((await post("/attributes/custom", raw({ properties: { a: "b" } }))).status).toBe(400);
    const read = (q: string) => fetch(`${ATTENTIVE_API_URL}/attributes/custom${q}`, { headers: auth });
    expect((await read("?email=customer1%40example.test")).status).toBe(200);
    expect((await read("?email=customer1%40example.test&phone=%2B12125550101")).status).toBe(400);
    expect((await read("")).status).toBe(400);
    await expect(fetch(`${ATTENTIVE_API_URL}/text/send`, { method: "POST", headers: auth, body: "{}" })).rejects.toThrow(UndocumentedRequestError);
  });

  it("builds one synthetic delivery per documented type, shaped like the page's examples", () => {
    for (const t of ATTENTIVE_WEBHOOK_EVENT_TYPES) {
      const d = delivery(t);
      expect(d.type).toBe(t);
      expect(d.timestamp).toBe(AT);
      expect(d.company).toEqual({ display_name: "Test Jewelers", company_id: "TestCompany01" });
      expect(d).toHaveProperty("subscriber.external_id", 1001);
    }
    expect(delivery("sms.sent")).toHaveProperty("message.channel", "TEXT");
    expect(delivery("email.sent")).toHaveProperty("message.channel", "EMAIL");
    expect(delivery("sms.subscribed")).toHaveProperty("creative.type", "DESKTOP");
    // The example's camelCase keys, not the parameter table's snake_case ones.
    expect(Object.keys(delivery("sms.message_link_click").message_link_click as object)).toEqual(["linkTarget", "messageId", "messageType", "linkId", "channel"]);
    expect(delivery("custom_attribute.set")).toHaveProperty("user_property.name", "Favorite Color");
    expect(attentiveDelivery("sms.sent", { at: AT })).toHaveProperty("subscriber.external_id", 1001);
    expect(delivery("sms.sent", { n: 2 })).toHaveProperty("subscriber.email", "customer2@example.test");
  });
});
