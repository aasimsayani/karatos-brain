import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signFormWebhook } from "@karatos/connectors";
import {
  attentiveDelivery,
  attentiveSignature,
  instagramWebhookMessage,
  messengerWebhookEcho,
  messengerWebhookMessage,
  metaWebhookDelivery,
  squarePayment,
  whatsappDelivery,
  whatsappMessage,
  wixContact,
  wixTestId,
  wooDates,
  wooOrder,
} from "@karatos/connector-testkit";
import { InMemoryStore, type DeadLetter } from "@karatos/core";
import {
  createBrainApp,
  createInstancePipeline,
  DEFAULT_WEBHOOK_RATE_LIMIT,
  instanceWebhooks,
  parsePublicBaseUrl,
  StaticDocumentationSource,
  WEBHOOK_ADAPTERS,
  WEBHOOK_INTEGRATIONS,
  WEBHOOK_MAX_BODY_BYTES,
  webhookUrl,
  type BrainWebhookSettings,
} from "../src/index.js";

const ORG = "test-jeweler";
const KEY = "k".repeat(40);
const BASE = "https://brain.example.test";
const REF_KEY = "c".repeat(64);
// Signing secrets are assembled at runtime so no secret-shaped string sits in the repository.
const secret = (name: string) => [name, "test", "0".repeat(24)].join("-");
const hmac = (key: string | Buffer, ...parts: (string | Buffer)[]) => {
  const mac = createHmac("sha256", key);
  for (const p of parts) mac.update(p);
  return mac.digest();
};

// The client keeps the real fetch; the server side gets one that records any call, so a test can show none was made.
const clientFetch = globalThis.fetch;
const outbound: string[] = [];

const { publicKey: wixPublic, privateKey: wixPrivate } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const { privateKey: docusignKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64url = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

interface Signed {
  body: string | Buffer;
  headers: Record<string, string>;
}

/** One integration: its settings, the time its fixtures are for, and a signed delivery that gives events. */
interface Case {
  id: string;
  env: Record<string, string>;
  at: Date;
  delivery: () => Signed;
  /** The header that carries the signature, which the unsigned variant drops. */
  signatureHeaders: string[];
}

const guid = (c: string, tail = "") => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${(c.repeat(12) + tail).slice(tail.length)}`;
const DOCUSIGN_ACCOUNT = guid("c");
const ds = (iso: string) => iso.replace(/\.(\d{3})Z$/, ".$10000Z");

const CASES: Case[] = [
  {
    id: "attentive",
    env: { ATTENTIVE_WEBHOOK_SECRET: secret("attn"), CUSTOMER_REF_KEY: REF_KEY },
    at: new Date("2026-01-01T06:00:00Z"),
    signatureHeaders: ["x-attentive-hmac-sha256"],
    delivery() {
      const body = JSON.stringify(attentiveDelivery("sms.subscribed", { at: this.at.getTime() - 60_000 }));
      return { body, headers: { "x-attentive-hmac-sha256": attentiveSignature(this.env.ATTENTIVE_WEBHOOK_SECRET!, body) } };
    },
  },
  {
    id: "custom_forms",
    env: { WEBHOOK_SIGNING_SECRET: "f".repeat(64), CUSTOMER_REF_KEY: REF_KEY },
    at: new Date("2026-01-01T06:00:00Z"),
    signatureHeaders: ["x-karatos-signature"],
    delivery() {
      const body = JSON.stringify({ id: "sub_1", form: "repair-intake", submittedAt: "2026-01-01T05:59:00Z", kind: "repair_intake", fields: { "item type": "Ring", email: "customer1@example.test" } });
      return { body, headers: signFormWebhook(this.env.WEBHOOK_SIGNING_SECRET!, body, this.at.getTime() / 1000) };
    },
  },
  {
    id: "docusign",
    env: {
      DOCUSIGN_INTEGRATION_KEY: guid("a"),
      DOCUSIGN_USER_ID: guid("b"),
      DOCUSIGN_ACCOUNT_ID: DOCUSIGN_ACCOUNT,
      DOCUSIGN_PRIVATE_KEY: docusignKey.export({ type: "pkcs8", format: "pem" }).toString(),
      CUSTOMER_REF_KEY: REF_KEY,
      DOCUSIGN_CONNECT_HMAC_KEYS: `${secret("dsone")},${secret("dstwo")}`,
    },
    at: new Date("2026-11-08T12:00:00.000Z"),
    signatureHeaders: ["x-docusign-signature-1"],
    delivery() {
      const envelopeId = guid("e", "2");
      const changed = ds("2026-11-08T10:59:00.000Z");
      const summary = {
        envelopeId,
        status: "completed",
        emailSubject: "Memo",
        createdDateTime: ds("2026-10-01T09:00:00.000Z"),
        sentDateTime: ds("2026-10-01T09:05:00.000Z"),
        statusChangedDateTime: changed,
        lastModifiedDateTime: changed,
        sender: { userName: "Test Staff", email: "staff@example.test" },
        recipients: { signers: [{ recipientId: "1", recipientIdGuid: guid("9", "1"), name: "Test Customer", email: "customer1@example.test", status: "completed", routingOrder: "1", signedDateTime: changed }] },
      };
      const body = JSON.stringify({
        event: "recipient-completed",
        apiVersion: "v2.1",
        generatedDateTime: ds("2026-11-08T11:00:00.000Z"),
        data: { accountId: DOCUSIGN_ACCOUNT, userId: guid("b"), envelopeId, envelopeSummary: summary },
      });
      // Signed with the second key: any of the configuration's keys is accepted.
      return { body, headers: { "x-docusign-signature-1": hmac(secret("dstwo"), body).toString("base64") } };
    },
  },
  {
    id: "klaviyo",
    env: { KLAVIYO_PRIVATE_API_KEY: ["pk", "testkey".repeat(4)].join("_"), CUSTOMER_REF_KEY: REF_KEY, KLAVIYO_WEBHOOK_SECRET: secret("klav") },
    at: new Date("2026-01-20T00:00:00Z"),
    signatureHeaders: ["klaviyo-signature"],
    delivery() {
      const item = {
        external_id: "EV0001",
        topic: "event:klaviyo.subscribed_to_email_marketing",
        payload: { data: { type: "event", id: "EV0001", attributes: { datetime: "2026-01-19T23:59:00+00:00" }, relationships: { profile: { data: { type: "profile", id: "01JTESTPROFILE000000000001" } } } } },
      };
      const body = JSON.stringify({ data: [item], meta: { klaviyo_webhook_id: "WH0001", timestamp: "2026-01-20T00:00:00+00:00" } });
      const timestamp = this.at.toUTCString();
      return { body, headers: { "klaviyo-signature": hmac(this.env.KLAVIYO_WEBHOOK_SECRET!, body, timestamp).toString("hex"), "klaviyo-timestamp": timestamp, "klaviyo-webhook-id": "WH0001" } };
    },
  },
  {
    id: "meta",
    env: {
      META_PAGE_ID: "1000000001",
      META_PAGE_ACCESS_TOKEN: ["EAA", "test", "x".repeat(30)].join(""),
      META_INSTAGRAM_ACCOUNT_ID: "1780000001",
      META_APP_SECRET: "abcd".repeat(8),
      WHATSAPP_VERIFY_TOKEN: "v".repeat(24),
      WHATSAPP_PHONE_NUMBER_ID: "1060000001",
      CUSTOMER_REF_KEY: REF_KEY,
    },
    at: new Date("2026-01-01T06:00:00Z"),
    signatureHeaders: ["x-hub-signature-256"],
    delivery() {
      const body = JSON.stringify(whatsappDelivery({ messages: [whatsappMessage.one()] }));
      return { body, headers: { "x-hub-signature-256": `sha256=${hmac(this.env.META_APP_SECRET!, body).toString("hex")}` } };
    },
  },
  {
    id: "shopify",
    env: { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_ADMIN_ACCESS_TOKEN: "test-admin-token-value", SHOPIFY_WEBHOOK_SECRET: secret("shop") },
    at: new Date("2026-01-04T12:30:00Z"),
    signatureHeaders: ["x-shopify-hmac-sha256"],
    delivery() {
      const body = JSON.stringify({ id: 1, title: "Test ring", updated_at: "2026-01-04T12:00:00Z" });
      return { body, headers: { "x-shopify-hmac-sha256": hmac(this.env.SHOPIFY_WEBHOOK_SECRET!, body).toString("base64"), "x-shopify-topic": "products/create" } };
    },
  },
  {
    id: "slack",
    env: { SLACK_BOT_TOKEN: ["xoxb", "0".repeat(12), "TESTtokenTESTtoken"].join("-"), CORRESPONDENT_HASH_KEY: "0".repeat(64), SLACK_SIGNING_SECRET: "a".repeat(32) },
    at: new Date("2026-01-01T06:00:00Z"),
    signatureHeaders: ["x-slack-signature"],
    delivery() {
      const seconds = this.at.getTime() / 1000;
      const ts = `${seconds - 60}.000100`;
      const event = { type: "message", channel: "C0TEST0001", channel_type: "channel", user: "U0TEST0001", text: "Synthetic note", ts, event_ts: ts };
      const body = JSON.stringify({ team_id: "T0TEST0001", api_app_id: "A0TEST0001", type: "event_callback", event_id: "Ev0TEST0001", event_time: seconds, event });
      return { body, headers: slackHeaders(this.env.SLACK_SIGNING_SECRET!, body, seconds) };
    },
  },
  {
    id: "square",
    env: { CUSTOMER_REF_KEY: REF_KEY, SQUARE_ACCESS_TOKEN: "sq-test-token", SQUARE_WEBHOOK_SIGNATURE_KEY: secret("sqkey"), PUBLIC_BASE_URL: BASE },
    at: new Date("2026-01-19T12:00:30Z"),
    signatureHeaders: ["x-square-hmacsha256-signature"],
    delivery() {
      const payment = squarePayment.one();
      const body = JSON.stringify({ merchant_id: "MTEST0001", type: "payment.updated", event_id: "00000000-0000-4000-8000-000000000001", created_at: "2026-01-19T12:00:00Z", data: { type: "payment", id: String(payment.id), object: { payment } } });
      // Square signs the notification URL, as registered, followed by the body.
      return { body, headers: { "x-square-hmacsha256-signature": hmac(this.env.SQUARE_WEBHOOK_SIGNATURE_KEY!, `${BASE}/v1/webhooks/square`, body).toString("base64") } };
    },
  },
  {
    id: "stripe",
    env: { STRIPE_SECRET_KEY: ["rk", "test", "0".repeat(24)].join("_"), STRIPE_WEBHOOK_SECRET: ["whsec", "0".repeat(24)].join("_") },
    at: new Date("2026-01-10T00:00:00Z"),
    signatureHeaders: ["stripe-signature"],
    delivery() {
      const t = Math.floor(this.at.getTime() / 1000);
      const customer = { id: "cus_test1", object: "customer", created: t - 60, email: "customer1@example.test", name: "Test Customer" };
      const body = JSON.stringify({ id: "evt_test1", object: "event", type: "customer.created", created: t - 30, data: { object: customer } });
      return { body, headers: { "stripe-signature": `t=${t},v1=${hmac(this.env.STRIPE_WEBHOOK_SECRET!, `${t}.${body}`).toString("hex")}` } };
    },
  },
  {
    id: "wix",
    env: {
      WIX_APP_ID: "abcd0001-abcd-4abc-8def-abcdef000001",
      WIX_APP_SECRET: ["app", "secret", "0".repeat(24)].join("-"),
      WIX_INSTANCE_ID: "cafe0001-cafe-4abc-8def-abcdef000001",
      CUSTOMER_REF_KEY: REF_KEY,
      WIX_WEBHOOK_PUBLIC_KEY: wixPublic.export({ type: "spki", format: "pem" }).toString(),
    },
    at: new Date("2026-01-20T00:00:00Z"),
    signatureHeaders: [],
    delivery() {
      const contact = wixContact.one();
      const seconds = this.at.getTime() / 1000;
      const inner = { id: wixTestId("beef", 1), entityFqdn: "wix.contacts.v4.contact", slug: "created", entityId: contact.id, eventTime: "2026-01-19T23:59:00.000Z", createdEvent: { entity: contact } };
      const claims = { data: JSON.stringify({ eventType: "wix.contacts.v4.contact_created", instanceId: this.env.WIX_INSTANCE_ID, data: JSON.stringify(inner) }), iat: seconds - 10, exp: seconds + 300 };
      const signing = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(claims)}`;
      return { body: `${signing}.${sign("RSA-SHA256", Buffer.from(signing), wixPrivate).toString("base64url")}`, headers: { "content-type": "text/plain" } };
    },
  },
  {
    id: "woocommerce",
    env: {
      WOOCOMMERCE_STORE_URL: "https://shop.example.test",
      WOOCOMMERCE_CONSUMER_KEY: ["ck", "0".repeat(40)].join("_"),
      WOOCOMMERCE_CONSUMER_SECRET: ["cs", "0".repeat(40)].join("_"),
      CUSTOMER_REF_KEY: REF_KEY,
      WOOCOMMERCE_WEBHOOK_SECRET: "wooTestSecret0123456789",
    },
    at: new Date("2026-01-01T06:00:00Z"),
    signatureHeaders: ["x-wc-webhook-signature"],
    delivery() {
      const body = JSON.stringify(wooOrder.one(wooDates("date_modified", "2026-01-01T05:00:00Z")));
      return {
        body,
        headers: { "x-wc-webhook-signature": hmac(this.env.WOOCOMMERCE_WEBHOOK_SECRET!, body).toString("base64"), "x-wc-webhook-topic": "order.updated", "x-wc-webhook-delivery-id": "d1abc0001" },
      };
    },
  },
];

function slackHeaders(signingSecret: string, body: string, seconds: number): Record<string, string> {
  return { "x-slack-signature": `v0=${hmac(signingSecret, `v0:${seconds}:${body}`).toString("hex")}`, "x-slack-request-timestamp": String(seconds) };
}

const caseOf = (id: string) => CASES.find((c) => c.id === id)!;

let server: Server | undefined;
let logs: string[] = [];

beforeEach(() => {
  for (const builder of [squarePayment, whatsappMessage, wixContact, wooOrder, messengerWebhookMessage, messengerWebhookEcho, instagramWebhookMessage]) builder.reset();
  outbound.length = 0;
  logs = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("fetch", async (url: unknown) => {
    outbound.push(String(url));
    throw new Error("no outbound calls from the webhook route");
  });
  for (const mod of [http, https]) {
    vi.spyOn(mod, "request").mockImplementation((() => {
      outbound.push("http.request");
      throw new Error("no outbound calls from the webhook route");
    }) as never);
  }
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

interface Started {
  memory: InMemoryStore;
  post: (id: string, signed: Signed, path?: string) => Promise<Response>;
  get: (path: string) => Promise<Response>;
  call: (path: string, init: RequestInit) => Promise<Response>;
}

async function start(enabled: string[], env: Record<string, string>, extra: Partial<BrainWebhookSettings> = {}, memory = new InMemoryStore()): Promise<Started> {
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [] });
  const { receivers } = instanceWebhooks(enabled, env, { memory, organizationId: ORG });
  server = createServer(
    createBrainApp({
      pipeline,
      memory,
      organizationId: ORG,
      apiKey: KEY,
      webhooks: { receivers, publicBaseUrl: BASE, log: (fields) => logs.push(JSON.stringify(fields)), ...extra },
    }),
  );
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit) => clientFetch(base + path, init);
  return {
    memory,
    call,
    post: (id, signed, path = `/v1/webhooks/${id}`) => call(path, { method: "POST", headers: { "content-type": "application/json", ...signed.headers }, body: typeof signed.body === "string" ? signed.body : new Uint8Array(signed.body) }),
    get: (path) => call(path, { method: "GET" }),
  };
}

const storedEvents = async (memory: InMemoryStore) => memory.events.filter((e) => e.organizationId === ORG);

describe("the webhook route, for each connector", () => {
  it("covers every connector that turns webhook deliveries into events", () => {
    expect(WEBHOOK_INTEGRATIONS.sort()).toEqual(CASES.map((c) => c.id).sort());
  });

  for (const c of CASES) {
    describe(c.id, () => {
      it("stores a validly signed delivery's events once, through the sync's pipeline, and answers 200", async () => {
        vi.setSystemTime(c.at);
        const app = await start([c.id], c.env);
        const signed = c.delivery();
        const res = await app.post(c.id, signed);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ received: true });
        const events = await storedEvents(app.memory);
        expect(events.length).toBeGreaterThan(0);
        expect(events.every((e) => e.source === c.id)).toBe(true);
        // The same delivery again, as a vendor's retry: nothing is stored twice.
        expect((await app.post(c.id, signed)).status).toBe(200);
        expect(await storedEvents(app.memory)).toHaveLength(events.length);
        expect(app.memory.deadLetters).toEqual([]);
        expect(outbound).toEqual([]);
      });

      it("answers 401 with a generic body for a tampered, missing or wrong signature, and stores nothing", async () => {
        vi.setSystemTime(c.at);
        const app = await start([c.id], c.env);
        const signed = c.delivery();
        const raw = Buffer.from(signed.body);
        const tampered = Buffer.concat([raw.subarray(0, raw.length - 1), Buffer.from(raw.at(-1) === 0x7d ? " " : "}")]);
        const unsigned = { body: signed.body, headers: Object.fromEntries(Object.entries(signed.headers).filter(([k]) => !c.signatureHeaders.includes(k))) };
        for (const bad of [{ ...signed, body: tampered }, ...(c.signatureHeaders.length ? [unsigned] : []), { ...signed, body: "" }]) {
          const res = await app.post(c.id, bad);
          expect(res.status).toBe(401);
          expect(await res.text()).toBe('{"error":"unauthorized"}');
        }
        expect(await storedEvents(app.memory)).toEqual([]);
        expect(outbound).toEqual([]);
      });

      it("answers 404, as for any unknown path, while the integration is off or lacks its webhook settings", async () => {
        vi.setSystemTime(c.at);
        const notFound = await (await start([], {})).get("/v1/nowhere").then((r) => r.text());
        server!.close();
        const off = await start([], c.env);
        const res = await off.post(c.id, c.delivery());
        expect(res.status).toBe(404);
        expect(await res.text()).toBe(notFound);
        server!.close();
        const unset = await start([c.id], {});
        expect((await unset.post(c.id, c.delivery())).status).toBe(404);
        expect(await storedEvents(unset.memory)).toEqual([]);
      });
    });
  }
});

describe("the webhook route", () => {
  it("names each integration's missing webhook settings, never their values", () => {
    const shopify = caseOf("shopify").env;
    const { receivers, skipped } = instanceWebhooks(["shopify", "stripe", "inventory_pos", "shopify"], { ...shopify, SHOPIFY_WEBHOOK_SECRET: "" }, undefined);
    expect(Object.keys(receivers)).toEqual([]);
    expect(skipped).toEqual([
      { id: "shopify", missing: ["SHOPIFY_WEBHOOK_SECRET"] },
      { id: "stripe", missing: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] },
    ]);
    expect(JSON.stringify(skipped)).not.toContain(shopify.SHOPIFY_ADMIN_ACCESS_TOKEN);
    // Square signs its notification URL, so it needs that URL or the instance's public base.
    const { PUBLIC_BASE_URL: _, ...square } = caseOf("square").env;
    expect(WEBHOOK_ADAPTERS.square!.needs(square)).toEqual(["PUBLIC_BASE_URL"]);
    expect(WEBHOOK_ADAPTERS.square!.needs({ ...square, SQUARE_WEBHOOK_URL: `${BASE}/v1/webhooks/square` })).toEqual([]);
    // Signed website forms need only the instance's signing secret and the customer key.
    expect(WEBHOOK_ADAPTERS.custom_forms!.needs({})).toEqual(["WEBHOOK_SIGNING_SECRET", "CUSTOMER_REF_KEY"]);
  });

  it("answers 404 for an unknown integration or a malformed id, without reading the body", async () => {
    const app = await start(["shopify"], caseOf("shopify").env);
    for (const path of ["/v1/webhooks/", "/v1/webhooks/nothing", "/v1/webhooks/Shopify", "/v1/webhooks/shopify/extra", `/v1/webhooks/${"a".repeat(41)}`, "/v1/webhooks/shop%20ify", "/v1/webhooks/constructor", "/v1/webhooks/__proto__"]) {
      const res = await app.call(path, { method: "POST", body: "{}" });
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    }
    expect(logs).toEqual([]);
  });

  it("answers 405 for a method other than POST, and GET only where the connector has a handshake", async () => {
    vi.setSystemTime(caseOf("shopify").at);
    const app = await start(["shopify"], caseOf("shopify").env);
    expect((await app.call("/v1/webhooks/shopify", { method: "PUT", body: "{}" })).status).toBe(405);
    expect((await app.get("/v1/webhooks/shopify")).status).toBe(405);
  });

  it("answers 413 for a body over the cap, whether declared or streamed, before checking anything", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify"], c.env);
    const big = Buffer.alloc(WEBHOOK_MAX_BODY_BYTES + 1, 0x20);
    const declared = await app.post("shopify", { body: big, headers: c.delivery().headers });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: "request body too large" });
    // Streamed without a length: cut off as soon as it passes the cap.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(big.subarray(0, 600_000));
        controller.enqueue(big.subarray(600_000));
        controller.close();
      },
    });
    const streamed = await app.call("/v1/webhooks/shopify", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(streamed.status).toBe(413);
    // Exactly at the cap is read, then fails its signature.
    expect((await app.post("shopify", { body: Buffer.alloc(WEBHOOK_MAX_BODY_BYTES, 0x20), headers: c.delivery().headers })).status).toBe(401);
    expect(logs.filter((l) => l.includes("too_large"))).toHaveLength(2);
  });

  it("uses a connector's own cap where it declares one", async () => {
    const c = caseOf("attentive");
    vi.setSystemTime(c.at);
    const app = await start(["attentive"], c.env);
    expect((await app.post("attentive", { body: Buffer.alloc(256 * 1024 + 1, 0x20), headers: {} })).status).toBe(413);
    // Wix bodies may be larger than the default cap.
    const w = caseOf("wix");
    server!.close();
    const wix = await start(["wix"], w.env);
    expect((await wix.post("wix", { body: Buffer.alloc(WEBHOOK_MAX_BODY_BYTES + 10, 0x41), headers: {} })).status).toBe(401);
  });

  it("checks the raw bytes as sent, never a re-serialized body", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify"], c.env);
    // Spacing, key order, escapes and a byte that isn't valid UTF-8 would all change if the body were parsed and written again.
    const body = Buffer.concat([Buffer.from('{ "updated_at" : "2026-01-04T12:00:00Z",\n  "title": "Ring \\u00e9 é", "id": 2, "note": "'), Buffer.from([0xff, 0xfe]), Buffer.from('" }')]);
    const headers = { "x-shopify-hmac-sha256": hmac(c.env.SHOPIFY_WEBHOOK_SECRET!, body).toString("base64"), "x-shopify-topic": "products/create" };
    expect((await app.post("shopify", { body, headers })).status).toBe(200);
    expect((await storedEvents(app.memory)).length).toBeGreaterThan(0);
    const reserialized = JSON.stringify(JSON.parse(body.toString("utf8")));
    expect((await app.post("shopify", { body: reserialized, headers })).status).toBe(401);
  });

  it("turns down a repeated signature header", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify"], c.env);
    const signed = c.delivery();
    const signature = signed.headers["x-shopify-hmac-sha256"]!;
    // Sent on the wire as two headers, which Node would otherwise join with a comma.
    const raw = async (lines: string[]) => {
      const socket = connect((server!.address() as AddressInfo).port, "127.0.0.1");
      const chunks: Buffer[] = [];
      socket.on("data", (d: Buffer) => chunks.push(d));
      const body = String(signed.body);
      socket.end([`POST /v1/webhooks/shopify HTTP/1.1`, "host: 127.0.0.1", "connection: close", "content-type: application/json", "x-shopify-topic: products/create", ...lines, `content-length: ${Buffer.byteLength(body)}`, "", body].join("\r\n"));
      await new Promise((resolve) => socket.on("close", resolve));
      return Buffer.concat(chunks).toString("utf8").split(" ")[1];
    };
    expect(await raw([`x-shopify-hmac-sha256: ${signature}`, `x-shopify-hmac-sha256: ${signature}`])).toBe("401");
    expect(await raw([`x-shopify-hmac-sha256: ${signature}`])).toBe("200");
    expect(app.memory.events.length).toBeGreaterThan(0);
  });

  it("dead-letters a verified delivery it can't process, keeping only its size and hash, and answers 200", async () => {
    const c = caseOf("custom_forms");
    vi.setSystemTime(c.at);
    const app = await start(["custom_forms"], c.env);
    // Signed correctly, but not JSON: the vendor has nothing to fix by retrying.
    const body = "name=Test+Customer&email=customer1%40example.test";
    const res = await app.post("custom_forms", { body, headers: signFormWebhook(c.env.WEBHOOK_SIGNING_SECRET!, body, c.at.getTime() / 1000) });
    expect(res.status).toBe(200);
    const [letter] = (app.memory.deadLetters) as DeadLetter[];
    expect(letter).toMatchObject({ organizationId: ORG, source: "custom_forms", reason: "webhook_processing_failed", issues: [{ path: "webhook", message: "SyntaxError while processing a verified custom_forms delivery" }] });
    expect(letter!.raw).toEqual({ integration: "custom_forms", bytes: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex") });
    expect(JSON.stringify(letter)).not.toContain("example");
    expect(logs.some((l) => l.includes('"outcome":"dead_lettered"'))).toBe(true);
  });

  it("dead-letters a store failure after verification, and answers 500 only when even the dead letter can't be written", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const memory = new InMemoryStore();
    const app = await start(["shopify"], c.env, {}, memory);
    vi.spyOn(memory, "appendEvent").mockRejectedValue(new TypeError("store down"));
    expect((await app.post("shopify", c.delivery())).status).toBe(200);
    expect(memory.deadLetters).toHaveLength(1);
    vi.spyOn(memory, "appendDeadLetter").mockRejectedValue(new TypeError("store down"));
    const res = await app.post("shopify", c.delivery());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal error" });
  });

  it("counts an event the pipeline rejects as dead-lettered, as the sync does", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify"], c.env);
    const body = JSON.stringify({ id: 3, title: "No time" });
    const res = await app.post("shopify", { body, headers: { "x-shopify-hmac-sha256": hmac(c.env.SHOPIFY_WEBHOOK_SECRET!, body).toString("base64"), "x-shopify-topic": "products/create" } });
    expect(res.status).toBe(200);
    const line = JSON.parse(logs.at(-1)!) as Record<string, unknown>;
    expect(line).toMatchObject({ integration: "shopify", outcome: "accepted", status: 200 });
    expect(line).toMatchObject({ events: 1, ingested: 0, deadLettered: 1 });
    expect(app.memory.deadLetters).toMatchObject([{ source: "shopify", reason: "validation_failed" }]);
  });

  it("answers 503 when the connector can't be built, and builds it again on the next delivery", async () => {
    const c = caseOf("wix");
    vi.setSystemTime(c.at);
    const app = await start(["wix"], { ...c.env, WIX_WEBHOOK_PUBLIC_KEY: "not a key" });
    const res = await app.post("wix", c.delivery());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect(logs.at(-1)).toContain('"outcome":"unavailable"');
    expect((await app.post("wix", c.delivery())).status).toBe(503);
    expect(logs.filter((l) => l.includes("unavailable"))).toHaveLength(2);
  });

  it("limits each integration's deliveries a minute, before reading them", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify", "stripe"], { ...c.env, ...caseOf("stripe").env }, { rateLimitPerMinute: 2 });
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await app.post("shopify", { body: "{}", headers: {} })).status);
    expect(statuses).toEqual([401, 401, 429]);
    const limited = await app.post("shopify", c.delivery());
    expect(limited.headers.get("retry-after")).toBe("60");
    // Another integration has its own budget, and a new minute starts afresh.
    expect((await app.post("stripe", { body: "{}", headers: {} })).status).toBe(401);
    vi.setSystemTime(new Date(c.at.getTime() + 60_000));
    expect((await app.post("shopify", c.delivery())).status).toBe(200);
    expect(DEFAULT_WEBHOOK_RATE_LIMIT).toBe(600);
  });

  it("logs ids, outcomes and counts only: never a secret, a signature or the body", async () => {
    for (const c of CASES) {
      vi.setSystemTime(c.at);
      const app = await start([c.id], c.env);
      const signed = c.delivery();
      await app.post(c.id, signed);
      await app.post(c.id, { ...signed, body: Buffer.concat([Buffer.from(signed.body), Buffer.from(" ")]) });
      server!.close();
      const text = logs.join("\n");
      for (const value of [...Object.values(c.env).filter((v) => v.length >= 8), ...Object.values(signed.headers).filter((v) => v.length >= 16)]) expect(text, c.id).not.toContain(value);
      expect(text, c.id).not.toContain(String(signed.body).slice(0, 40));
      expect(text).not.toContain("example.test");
    }
    expect(logs.every((l) => Object.keys(JSON.parse(l) as object).every((k) => ["integration", "outcome", "status", "events", "ingested", "duplicates", "deadLettered", "error", "deadLetter"].includes(k)))).toBe(true);
  });

  it("answers a signed Slack url_verification with its challenge, through the connector's own check", async () => {
    const c = caseOf("slack");
    vi.setSystemTime(c.at);
    const app = await start(["slack"], c.env);
    const seconds = c.at.getTime() / 1000;
    const body = JSON.stringify({ token: "deprecated", challenge: "challengeTEST0001", type: "url_verification" });
    const res = await app.post("slack", { body, headers: slackHeaders(c.env.SLACK_SIGNING_SECRET!, body, seconds) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("challengeTEST0001");
    // Unsigned, it is turned down like any delivery; a stale timestamp too.
    expect((await app.post("slack", { body, headers: {} })).status).toBe(401);
    expect((await app.post("slack", { body, headers: slackHeaders(c.env.SLACK_SIGNING_SECRET!, body, seconds - 301) })).status).toBe(401);
    // A challenge the connector won't echo is no handshake: it becomes a delivery with no events.
    const odd = JSON.stringify({ challenge: "<script>", type: "url_verification" });
    expect((await app.post("slack", { body: odd, headers: slackHeaders(c.env.SLACK_SIGNING_SECRET!, odd, seconds) })).headers.get("content-type")).toBe("application/json");
    expect(await storedEvents(app.memory)).toEqual([]);
  });

  it("answers Meta's verification GET only with the right verify token", async () => {
    const c = caseOf("meta");
    vi.setSystemTime(c.at);
    const app = await start(["meta"], c.env);
    const query = (token: string, challenge = "1158201444") => `/v1/webhooks/meta?hub.mode=subscribe&hub.challenge=${challenge}&hub.verify_token=${token}`;
    const ok = await app.get(query(c.env.WHATSAPP_VERIFY_TOKEN!));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await ok.text()).toBe("1158201444");
    for (const path of [query("w".repeat(24)), query(c.env.WHATSAPP_VERIFY_TOKEN!, "<b>"), "/v1/webhooks/meta"]) {
      const res = await app.get(path);
      expect(res.status, path).toBe(403);
      expect(await res.text()).toBe("forbidden");
    }
    expect(logs.join("\n")).not.toContain(c.env.WHATSAPP_VERIFY_TOKEN!);
    // The handshake is only for a turned-on, set-up Meta.
    server!.close();
    expect((await (await start([], c.env)).get(query(c.env.WHATSAPP_VERIFY_TOKEN!))).status).toBe(404);
  });

  it("takes signed Messenger and Instagram deliveries for the store's Page and account, once, and only while their channel is on", async () => {
    const c = caseOf("meta");
    vi.setSystemTime(c.at);
    const signed = (value: unknown, key = c.env.META_APP_SECRET!) => {
      const body = JSON.stringify(value);
      return { body, headers: { "x-hub-signature-256": `sha256=${hmac(key, body).toString("hex")}` } };
    };
    const page = signed(metaWebhookDelivery("page", [messengerWebhookMessage.one(), messengerWebhookEcho.one()]));
    const instagram = signed(metaWebhookDelivery("instagram", [instagramWebhookMessage.one()]));
    const app = await start(["meta"], c.env);
    // Unsigned, signed with another secret, or changed after signing: 401, nothing stored.
    for (const bad of [{ body: page.body, headers: {} }, signed(JSON.parse(page.body), "ef".repeat(16)), { ...page, body: page.body.replace("Is my", "Is mine") }, { body: instagram.body, headers: { "x-hub-signature-256": "sha256=zz" } }]) {
      const res = await app.post("meta", bad);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('{"error":"unauthorized"}');
    }
    expect(await storedEvents(app.memory)).toEqual([]);
    for (const delivery of [page, instagram, page, instagram]) expect((await app.post("meta", delivery)).status).toBe(200);
    const stored = await storedEvents(app.memory);
    expect(stored.map((e) => [e.payload.channel, e.payload.direction])).toEqual([["messenger", "inbound"], ["messenger", "outbound"], ["instagram", "inbound"]]);
    expect(stored.every((e) => e.source === "meta" && e.type === "communication.message_logged")).toBe(true);
    expect(JSON.stringify(stored)).not.toMatch(/ring ready|rose gold|m_test|aWdfdGVzdF|7100000001|6500000001/);
    // Another Page's delivery, signed by the same app, is taken but gives nothing.
    expect((await app.post("meta", signed(metaWebhookDelivery("page", [messengerWebhookMessage.one()], "1000000002")))).status).toBe(200);
    expect(await storedEvents(app.memory)).toHaveLength(3);
    // A message for the Page that doesn't read is dead-lettered; a body that isn't JSON too, by its size and hash only.
    expect((await app.post("meta", signed(metaWebhookDelivery("page", [{ sender: { id: "7100000009" }, recipient: { id: c.env.META_PAGE_ID }, message: { text: "where is it" } }])))).status).toBe(200);
    const notJson = "object=page&text=Is+my+ring+ready";
    expect((await app.post("meta", { body: notJson, headers: { "x-hub-signature-256": `sha256=${hmac(c.env.META_APP_SECRET!, notJson).toString("hex")}` } })).status).toBe(200);
    const letters = app.memory.deadLetters as DeadLetter[];
    expect(letters).toHaveLength(2);
    expect(letters[1]).toMatchObject({ source: "meta", reason: "webhook_processing_failed", raw: { integration: "meta", bytes: notJson.length, sha256: createHash("sha256").update(notJson).digest("hex") } });
    expect(JSON.stringify(letters)).not.toMatch(/ring\+ready|where is it|7100000009/);
    expect(await storedEvents(app.memory)).toHaveLength(3);
    server!.close();
    // With Instagram off, its deliveries are taken and dropped; Messenger's still count.
    messengerWebhookMessage.reset();
    const messengerOnly = await start(["meta"], { ...c.env, META_CHANNELS: "messenger" });
    expect((await messengerOnly.post("meta", instagram)).status).toBe(200);
    expect(await storedEvents(messengerOnly.memory)).toEqual([]);
    expect((await messengerOnly.post("meta", page)).status).toBe(200);
    expect(await storedEvents(messengerOnly.memory)).toHaveLength(2);
    expect(outbound).toEqual([]);
    expect(logs.join("\n")).not.toMatch(/ring|sha256=|abcdabcd/);
  });

  it("takes Typeform deliveries beside website forms once Typeform is set up, each checked with its own secret", async () => {
    const c = caseOf("custom_forms");
    vi.setSystemTime(c.at);
    const typeformSecret = secret("tf");
    const env = { ...c.env, TYPEFORM_ACCESS_TOKEN: "typeform-token-value", TYPEFORM_FORM_IDS: "TestForm1", TYPEFORM_WEBHOOK_SECRET: typeformSecret };
    const body = JSON.stringify({
      event_id: "01TESTEVENT",
      event_type: "form_response",
      form_response: { form_id: "TestForm1", token: "tok000001testxxxxxxxx", submitted_at: "2026-01-01T05:59:00Z", landed_at: "2026-01-01T05:58:00Z", definition: { title: "Repair intake", fields: [{ id: "f1", ref: "item", type: "short_text", title: "Item type" }] }, answers: [{ type: "text", text: "Ring", field: { id: "f1", ref: "item", type: "short_text" } }] },
    });
    const headers = { "typeform-signature": `sha256=${hmac(typeformSecret, body).toString("base64")}` };
    const app = await start(["custom_forms"], env);
    expect((await app.post("custom_forms", { body, headers })).status).toBe(200);
    expect((await storedEvents(app.memory)).map((e) => e.idempotencyKey)).toEqual(["custom_forms:typeform:TestForm1:tok000001testxxxxxxxx"]);
    // Signed with the website's secret instead, or with Typeform's header but no Typeform set up: turned down.
    expect((await app.post("custom_forms", { body, headers: { "typeform-signature": `sha256=${hmac(c.env.WEBHOOK_SIGNING_SECRET!, body).toString("base64")}` } })).status).toBe(401);
    server!.close();
    const websiteOnly = await start(["custom_forms"], c.env);
    expect((await websiteOnly.post("custom_forms", { body, headers })).status).toBe(401);
  });

  it("checks Square's signature against the public URL from PUBLIC_BASE_URL or SQUARE_WEBHOOK_URL, never the Host header", async () => {
    const c = caseOf("square");
    vi.setSystemTime(c.at);
    const signed = c.delivery();
    const app = await start(["square"], c.env);
    // The Host header says something else; the signature is still checked against PUBLIC_BASE_URL.
    expect((await app.post("square", { ...signed, headers: { ...signed.headers, "x-forwarded-host": "attacker.example.test" } })).status).toBe(200);
    // The replay guard takes each event id once.
    expect((await app.post("square", signed)).status).toBe(200);
    expect(logs.at(-1)).toContain('"outcome":"replay"');
    server!.close();
    // Without PUBLIC_BASE_URL the route has no public URL; SQUARE_WEBHOOK_URL, exactly as registered, serves instead.
    const fixed = await start(["square"], { ...c.env, PUBLIC_BASE_URL: "", SQUARE_WEBHOOK_URL: `${BASE}/v1/webhooks/square` }, { publicBaseUrl: undefined as never });
    expect((await fixed.post("square", { ...signed, body: signed.body })).status).toBe(200);
    server!.close();
    const elsewhere = await start(["square"], c.env, { publicBaseUrl: "https://other.example.test" });
    expect((await elsewhere.post("square", signed)).status).toBe(401);
  });

  it("drops a WooCommerce or Wix delivery its replay guard has seen, without processing it again", async () => {
    for (const id of ["woocommerce", "wix"]) {
      const c = caseOf(id);
      vi.setSystemTime(c.at);
      const app = await start([id], c.env);
      const signed = c.delivery();
      expect((await app.post(id, signed)).status).toBe(200);
      expect((await app.post(id, signed)).status).toBe(200);
      expect(logs.at(-1), id).toContain('"outcome":"replay"');
      server!.close();
    }
    // A WooCommerce delivery without a readable delivery id counts as one already seen.
    const c = caseOf("woocommerce");
    vi.setSystemTime(c.at);
    const app = await start(["woocommerce"], c.env);
    const signed = c.delivery();
    const { "x-wc-webhook-delivery-id": _, ...headers } = signed.headers;
    expect((await app.post("woocommerce", { body: signed.body, headers })).status).toBe(200);
    expect(await storedEvents(app.memory)).toEqual([]);
  });

  it("never makes an outbound call, whatever it is sent", async () => {
    for (const c of CASES) {
      vi.setSystemTime(c.at);
      const app = await start([c.id], c.env);
      await app.post(c.id, c.delivery());
      await app.post(c.id, { body: "{}", headers: {} });
      await app.get(`/v1/webhooks/${c.id}?hub.mode=subscribe`);
      server!.close();
    }
    expect(outbound).toEqual([]);
  });

  it("is reached without the instance key, and the instance key opens nothing more", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify"], c.env);
    const signed = c.delivery();
    expect((await app.post("shopify", { ...signed, headers: { ...signed.headers, "x-shopify-hmac-sha256": "", authorization: `Bearer ${KEY}` } })).status).toBe(401);
  });
});

describe("the webhook route, at its edges", () => {
  it("answers 413 from a declared length alone, closing the connection, without waiting for the body", async () => {
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    await start(["shopify"], c.env);
    const socket = connect((server!.address() as AddressInfo).port, "127.0.0.1");
    // Declares more than the cap, sends a few bytes and keeps the request open: only the declared length can answer it.
    socket.write(["POST /v1/webhooks/shopify HTTP/1.1", "host: 127.0.0.1", "content-type: application/json", `content-length: ${WEBHOOK_MAX_BODY_BYTES + 1}`, "", "{}"].join("\r\n"));
    const head = await new Promise<string>((resolve) => socket.once("data", (d: Buffer) => resolve(d.toString("utf8"))));
    socket.destroy();
    expect(head.split(" ")[1]).toBe("413");
    expect(head.toLowerCase()).toContain("connection: close");
  });

  it("routes only ids of at most 40 characters", async () => {
    const receiver = async () => ({ source: "custom", maxBytes: 64, receive: () => ({ ok: false as const }) });
    const id40 = "a".repeat(40);
    const id41 = "a".repeat(41);
    await start([], {}, { receivers: { [id40]: receiver, [id41]: receiver } });
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1/webhooks/`;
    expect((await clientFetch(base + id40, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await clientFetch(base + id41, { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("answers 401 when a connector's check throws, as for any failed check", async () => {
    const receiver = async () => ({
      source: "custom",
      maxBytes: 64,
      receive: (): never => {
        throw new TypeError("malformed signature header");
      },
    });
    const app = await start([], {}, { receivers: { custom: receiver } });
    const res = await app.call("/v1/webhooks/custom", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(logs.at(-1)).toContain('"outcome":"rejected"');
  });

  it("logs how many events were stored and how many were duplicates, for each connector", async () => {
    for (const c of CASES) {
      vi.setSystemTime(c.at);
      logs = [];
      const app = await start([c.id], c.env);
      const signed = c.delivery();
      expect((await app.post(c.id, signed)).status, c.id).toBe(200);
      const first = JSON.parse(logs.at(-1)!) as Record<string, number>;
      const stored = (await storedEvents(app.memory)).length;
      expect(stored, c.id).toBeGreaterThan(0);
      expect(first, c.id).toMatchObject({ events: stored, ingested: stored, duplicates: 0, deadLettered: 0 });
      server!.close();
    }
    // A redelivery that passes the connector's checks is counted as duplicates, not stored again.
    const c = caseOf("shopify");
    vi.setSystemTime(c.at);
    const app = await start(["shopify"], c.env);
    const signed = c.delivery();
    await app.post("shopify", signed);
    await app.post("shopify", signed);
    const stored = (await storedEvents(app.memory)).length;
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ events: stored, ingested: 0, duplicates: stored });
  });

  it("prefers SQUARE_WEBHOOK_URL over PUBLIC_BASE_URL when both are set", async () => {
    const c = caseOf("square");
    vi.setSystemTime(c.at);
    const app = await start(["square"], { ...c.env, SQUARE_WEBHOOK_URL: `${BASE}/v1/webhooks/square` }, { publicBaseUrl: "https://other.example.test" });
    expect((await app.post("square", c.delivery())).status).toBe(200);
  });

  it("keeps taking website forms when TYPEFORM_WEBHOOK_SECRET is set without the rest of Typeform, and turns down Typeform's deliveries", async () => {
    const c = caseOf("custom_forms");
    vi.setSystemTime(c.at);
    const typeformSecret = secret("tf");
    const app = await start(["custom_forms"], { ...c.env, TYPEFORM_WEBHOOK_SECRET: typeformSecret });
    expect((await app.post("custom_forms", c.delivery())).status).toBe(200);
    const body = JSON.stringify({ event_id: "01TESTEVENT", event_type: "form_response", form_response: { form_id: "TestForm1", token: "tok000002testxxxxxxxx" } });
    expect((await app.post("custom_forms", { body, headers: { "typeform-signature": `sha256=${hmac(typeformSecret, body).toString("base64")}` } })).status).toBe(401);
  });

  it("tries to build a connector again after it failed to build", async () => {
    const c = caseOf("wix");
    vi.setSystemTime(c.at);
    const make = vi.spyOn(WEBHOOK_ADAPTERS.wix!, "make");
    const app = await start(["wix"], { ...c.env, WIX_WEBHOOK_PUBLIC_KEY: "not a key" });
    await app.post("wix", c.delivery());
    await app.post("wix", c.delivery());
    expect(make).toHaveBeenCalledTimes(2);
  });
});

describe("PUBLIC_BASE_URL", () => {
  it("is an https base with no query, fragment or user, and no trailing slash", () => {
    expect(parsePublicBaseUrl("https://brain.example.test/")).toBe("https://brain.example.test");
    expect(parsePublicBaseUrl(" https://example.test/brain// ")).toBe("https://example.test/brain");
    for (const bad of ["http://brain.example.test", "brain.example.test", "https://u:p@brain.example.test", "https://brain.example.test/?a=1", "https://brain.example.test/#x", "https://brain.example.test?", "https://brain.example.test#"]) {
      expect(() => parsePublicBaseUrl(bad), bad).toThrow(/PUBLIC_BASE_URL/);
    }
    expect(webhookUrl("https://brain.example.test", "square")).toBe("https://brain.example.test/v1/webhooks/square");
  });
});
