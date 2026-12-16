import { createHmac } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrainPipeline, InMemoryStore, runSync, type Connector, type SourceBatch } from "@karatos/core";
import {
  createBrainApp,
  createInstancePipeline,
  createPingScheduler,
  createSyncRunner,
  DEFAULT_PING_DEBOUNCE_SECONDS,
  DEFAULT_PING_MAX_SYNCS_PER_HOUR,
  HISTORICAL_COMPLETE,
  instanceWebhooks,
  loadInstanceConfig,
  PING_ADAPTERS,
  PING_INTEGRATIONS,
  PING_MAX_BODY_BYTES,
  PINGS_NOT_TAKEN,
  readinessSetup,
  StaticDocumentationSource,
  WEBHOOK_INTEGRATIONS,
  webhookRouteStatus,
  type BrainWebhookSettings,
  type ScheduledConnector,
} from "../src/index.js";
import { FACTORIES } from "../src/connectors/index.js";

const ORG = "test-jeweler";
const KEY = "k".repeat(40);
const BASE = "https://brain.example.test";
// Secrets are assembled at runtime so no secret-shaped string sits in the repository.
const secret = (name: string) => [name, "test", "0".repeat(24)].join("-");
const mac = (algorithm: "sha256" | "sha512", key: string, ...parts: string[]) => {
  const h = createHmac(algorithm, key);
  for (const p of parts) h.update(p);
  return h.digest();
};
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const guid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;

const clientFetch = globalThis.fetch;
const outbound: string[] = [];

/** Every setting a connector's sync needs, as placeholders: a ping never builds the connector. */
const syncSettings = (id: string, extra: Record<string, string> = {}): Record<string, string> => {
  const names = FACTORIES[id]!.needs({});
  return { ...Object.fromEntries(names.map((n) => [n, `placeholder-${n.toLowerCase()}`])), ...extra };
};

interface Signed {
  body: string;
  headers: Record<string, string>;
  /** Path and query, when the ping carries its proof in the URL. */
  path?: string;
}

interface PingCase {
  id: string;
  env: Record<string, string>;
  at: Date;
  /** A signed ping naming a change this instance reads. */
  ping: () => Signed;
  /** Pings that must be answered 401: tampered, unsigned, wrongly signed. */
  bad: () => Signed[];
  /** Whether the signature covers the body, so an emptied body is turned down too. */
  bodySigned?: false;
}

const without = (headers: Record<string, string>, name: string) => Object.fromEntries(Object.entries(headers).filter(([k]) => k !== name));
const tamper = (body: string) => `${body.slice(0, -1)}${body.endsWith("}") ? " " : "}"}`;

const COMPANY = guid("a");
const TENANT = guid("b");
const STORE = "abc123";
const MERCHANT = "MERCHANTAB12C";
const REALM = "4620816365";
const STATE = "graph-client-state-".concat("s".repeat(16));
const MAILCHIMP_KEY = "m".repeat(40);

const CASES: PingCase[] = [
  {
    id: "affirm",
    env: syncSettings("affirm", { AFFIRM_WEBHOOK_SECRET: secret("affirm") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({ event: "charge_confirmed" });
      const t = String(Math.floor(this.at.getTime() / 1000));
      return { body, headers: { "affirm-signature": `t=${t},v0=${mac("sha512", this.env.AFFIRM_WEBHOOK_SECRET!, `${t}.`, body).toString("hex")}` } };
    },
    bad() {
      const ok = this.ping();
      const t = String(Math.floor(this.at.getTime() / 1000) - 3600);
      return [
        { ...ok, body: tamper(ok.body) },
        { ...ok, headers: {} },
        { ...ok, headers: { "x-affirm-signature": `t=${t},v0=${mac("sha512", this.env.AFFIRM_WEBHOOK_SECRET!, `${t}.`, ok.body).toString("hex")}` } },
      ];
    },
  },
  {
    id: "authorize_net",
    env: syncSettings("authorize_net", { AUTHORIZE_NET_SIGNATURE_KEY: secret("anet") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({ eventType: "net.authorize.payment.authcapture.created", eventDate: "2026-12-01T11:59:00Z", payload: { entityName: "transaction", id: "60012345" } });
      return { body, headers: { "x-anet-signature": `sha512=${mac("sha512", this.env.AUTHORIZE_NET_SIGNATURE_KEY!, body).toString("hex").toUpperCase()}` } };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, body: tamper(ok.body) }, { ...ok, headers: {} }, { ...ok, headers: { "x-anet-signature": `sha512=${mac("sha512", "another-key", ok.body).toString("hex")}` } }];
    },
  },
  {
    id: "bigcommerce",
    bodySigned: false,
    env: syncSettings("bigcommerce", { BIGCOMMERCE_STORE_HASH: STORE, BIGCOMMERCE_WEBHOOK_SECRET: "w".repeat(40) }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({ scope: "store/order/updated", producer: `stores/${STORE}`, hash: "a1".repeat(20), created_at: Math.floor(this.at.getTime() / 1000) - 30, data: { type: "order", id: 101 } });
      return { body, headers: { "x-karatos-webhook-secret": this.env.BIGCOMMERCE_WEBHOOK_SECRET! } };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, headers: {} }, { ...ok, headers: { "x-karatos-webhook-secret": "v".repeat(40) } }];
    },
  },
  {
    id: "clover",
    bodySigned: false,
    env: syncSettings("clover", { CLOVER_MERCHANT_ID: MERCHANT, CLOVER_APP_ID: "APPID0000TEST", CLOVER_WEBHOOK_AUTH_CODE: guid("c") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({ appId: "APPID0000TEST", merchants: { [MERCHANT]: [{ objectId: "O:ORDERAB12CDEF", type: "UPDATE", ts: this.at.getTime() - 1000 }] } });
      return { body, headers: { "x-clover-auth": this.env.CLOVER_WEBHOOK_AUTH_CODE! } };
    },
    bad() {
      const ok = this.ping();
      // Clover's one-off verification POST carries no auth code: turned down, and the code is never echoed.
      return [{ ...ok, headers: {} }, { ...ok, headers: { "x-clover-auth": guid("d") } }, { body: JSON.stringify({ verificationCode: "abcdef12-3456" }), headers: {} }];
    },
  },
  {
    id: "dropbox",
    env: syncSettings("dropbox"),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({ list_folder: { accounts: ["dbid:AAAtest"] }, delta: { users: [12] } });
      return { body, headers: { "x-dropbox-signature": mac("sha256", this.env.DROPBOX_APP_SECRET!, body).toString("hex") } };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, body: tamper(ok.body) }, { ...ok, headers: {} }, { ...ok, headers: { "x-dropbox-signature": "0".repeat(64) } }];
    },
  },
  {
    id: "gusto",
    env: syncSettings("gusto", { GUSTO_COMPANY_UUID: COMPANY, GUSTO_WEBHOOK_VERIFICATION_TOKEN: secret("gusto") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({
        uuid: guid("e"),
        event_type: "payroll.processed",
        resource_type: "Company",
        resource_uuid: COMPANY,
        entity_type: "Payroll",
        entity_uuid: guid("f"),
        timestamp: Math.floor(this.at.getTime() / 1000),
      });
      return { body, headers: { "x-gusto-signature": mac("sha256", this.env.GUSTO_WEBHOOK_VERIFICATION_TOKEN!, body).toString("hex") } };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, body: tamper(ok.body) }, { ...ok, headers: {} }, { ...ok, headers: { "x-gusto-signature": mac("sha256", "another", ok.body).toString("base64") } }];
    },
  },
  {
    id: "hubspot",
    env: syncSettings("hubspot", { HUBSPOT_WEBHOOK_SECRET: secret("hubspot"), PUBLIC_BASE_URL: BASE }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify([{ objectId: 1, subscriptionType: "contact.creation", portalId: 7, occurredAt: this.at.getTime() }]);
      const ts = String(this.at.getTime());
      const signature = mac("sha256", this.env.HUBSPOT_WEBHOOK_SECRET!, "POST", `${BASE}/v1/webhooks/hubspot`, body, ts).toString("base64");
      return { body, headers: { "x-hubspot-signature-v3": signature, "x-hubspot-request-timestamp": ts } };
    },
    bad() {
      const ok = this.ping();
      const old = String(this.at.getTime() - 10 * 60_000);
      const stale = mac("sha256", this.env.HUBSPOT_WEBHOOK_SECRET!, "POST", `${BASE}/v1/webhooks/hubspot`, ok.body, old).toString("base64");
      return [
        { ...ok, body: tamper(ok.body) },
        { ...ok, headers: without(ok.headers, "x-hubspot-signature-v3") },
        { ...ok, headers: { "x-hubspot-signature-v3": stale, "x-hubspot-request-timestamp": old } },
        // Signed for another URL: the signature covers the address HubSpot called.
        { ...ok, path: "/v1/webhooks/hubspot?x=1" },
      ];
    },
  },
  {
    id: "mailchimp",
    bodySigned: false,
    env: syncSettings("mailchimp", { MAILCHIMP_WEBHOOK_SECRET: MAILCHIMP_KEY }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = new URLSearchParams({ type: "subscribe", fired_at: "2026-12-01 11:59:00", "data[list_id]": "a1b2c3d4e5", "data[email]": "member@example.test" }).toString();
      return { body, headers: { "content-type": "application/x-www-form-urlencoded" }, path: `/v1/webhooks/mailchimp?key=${MAILCHIMP_KEY}` };
    },
    bad() {
      const ok = this.ping();
      return [
        { ...ok, path: "/v1/webhooks/mailchimp" },
        { ...ok, path: `/v1/webhooks/mailchimp?key=${"n".repeat(40)}` },
      ];
    },
  },
  {
    id: "microsoft_onedrive",
    env: syncSettings("microsoft_onedrive", { MICROSOFT_GRAPH_CLIENT_STATE: STATE }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      return { body: JSON.stringify({ value: [{ subscriptionId: guid("1"), clientState: STATE, changeType: "updated", resource: "drives/b!x/root" }] }), headers: {} };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, body: tamper(ok.body) }, { body: JSON.stringify({ value: [{ clientState: "another-client-state-value" }] }), headers: {} }, { body: JSON.stringify({ value: [{}] }), headers: {} }];
    },
  },
  {
    id: "monday",
    bodySigned: false,
    env: syncSettings("monday", { MONDAY_WEBHOOK_SIGNING_SECRET: secret("monday") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({ event: { type: "update_column_value", boardId: 123, pulseId: 456, triggerTime: "2026-12-01T11:59:00Z" } });
      const now = Math.floor(this.at.getTime() / 1000);
      return { body, headers: { authorization: jwt(this.env.MONDAY_WEBHOOK_SIGNING_SECRET!, { exp: now + 60, iat: now }) } };
    },
    bad() {
      const ok = this.ping();
      const now = Math.floor(this.at.getTime() / 1000);
      return [
        { ...ok, headers: {} },
        { ...ok, headers: { authorization: jwt("another-secret", { exp: now + 60 }) } },
        { ...ok, headers: { authorization: jwt(this.env.MONDAY_WEBHOOK_SIGNING_SECRET!, { exp: now - 600 }) } },
      ];
    },
  },
  {
    id: "quickbooks",
    env: syncSettings("quickbooks", { QUICKBOOKS_REALM_ID: REALM, QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN: secret("intuit") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify([{ specversion: "1.0", id: guid("2"), type: "qbo.invoice.updated.v1", intuitentityid: "145", intuitaccountid: REALM, time: "2026-12-01T11:59:00Z" }]);
      return { body, headers: { "intuit-signature": mac("sha256", this.env.QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN!, body).toString("base64") } };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, body: tamper(ok.body) }, { ...ok, headers: {} }, { ...ok, headers: { "intuit-signature": mac("sha256", "another", ok.body).toString("base64") } }];
    },
  },
  {
    id: "xero",
    env: syncSettings("xero", { XERO_TENANT_ID: TENANT, XERO_WEBHOOK_KEY: secret("xero") }),
    at: new Date("2026-12-01T12:00:00Z"),
    ping() {
      const body = JSON.stringify({
        events: [{ resourceId: guid("3"), eventCategory: "INVOICE", eventType: "UPDATE", tenantId: TENANT, tenantType: "ORGANISATION", eventDateUtc: "2026-12-01T11:59:00" }],
        firstEventSequence: 1,
        lastEventSequence: 1,
        entropy: "ABCDEFGHIJ",
      });
      return { body, headers: { "x-xero-signature": mac("sha256", this.env.XERO_WEBHOOK_KEY!, body).toString("base64") } };
    },
    bad() {
      const ok = this.ping();
      return [{ ...ok, body: tamper(ok.body) }, { ...ok, headers: {} }, { ...ok, headers: { "x-xero-signature": mac("sha256", "another", ok.body).toString("base64") } }];
    },
  },
];

function jwt(key: string, claims: Record<string, unknown>): string {
  const head = b64url({ alg: "HS256", typ: "JWT" });
  const body = b64url({ accountId: 1, userId: 2, ...claims });
  return `${head}.${body}.${mac("sha256", key, `${head}.${body}`).toString("base64url")}`;
}

const caseOf = (id: string) => CASES.find((c) => c.id === id)!;

let server: Server | undefined;
let logs: string[] = [];

beforeEach(() => {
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

/** A ping scheduler whose timers run when the test says, and which records the early syncs it asks for. */
function manualScheduler(options: { debounceMs?: number; maxPerHour?: number; syncEarly?: (id: string) => Promise<unknown> | null; now?: () => number } = {}) {
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const syncs: string[] = [];
  const schedulerLogs: Record<string, unknown>[] = [];
  const scheduler = createPingScheduler({
    syncEarly: options.syncEarly ?? ((id) => (syncs.push(id), Promise.resolve())),
    debounceMs: options.debounceMs ?? 60_000,
    maxPerHour: options.maxPerHour ?? 6,
    now: options.now ?? (() => Date.now()),
    setTimer: (run, ms) => timers.push({ run, ms, cleared: false }) - 1,
    clearTimer: (timer) => {
      timers[timer as number]!.cleared = true;
    },
    log: (fields) => schedulerLogs.push(fields),
  });
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cleared) t.run();
  };
  return { scheduler, timers, syncs, fire, logs: schedulerLogs };
}

interface Started {
  post: (id: string, signed: Signed) => Promise<Response>;
  call: (path: string, init: RequestInit) => Promise<Response>;
}

async function start(enabled: string[], env: Record<string, string>, extra: Partial<BrainWebhookSettings> = {}): Promise<Started> {
  const memory = new InMemoryStore();
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [] });
  const { receivers } = instanceWebhooks(enabled, env, { memory, organizationId: ORG });
  server = createServer(createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, webhooks: { receivers, publicBaseUrl: BASE, log: (fields) => logs.push(JSON.stringify(fields)), ...extra } }));
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit) => clientFetch(base + path, init);
  return {
    call,
    post: (id, signed) => call(signed.path ?? `/v1/webhooks/${id}`, { method: "POST", headers: { "content-type": "application/json", ...signed.headers }, body: signed.body }),
  };
}

describe("pings, for each notification-only connector", () => {
  it("covers every connector whose pings the route takes, and none it takes data from", () => {
    expect(PING_INTEGRATIONS.sort()).toEqual(CASES.map((c) => c.id).sort());
    expect(PING_INTEGRATIONS.filter((id) => WEBHOOK_INTEGRATIONS.includes(id))).toEqual([]);
    expect(Object.keys(PINGS_NOT_TAKEN).filter((id) => PING_INTEGRATIONS.includes(id))).toEqual([]);
  });

  for (const c of CASES) {
    describe(c.id, () => {
      it("answers a validly signed ping 200 at once, and schedules exactly one early sync after the window", async () => {
        vi.setSystemTime(c.at);
        const m = manualScheduler();
        const app = await start([c.id], c.env, { onPing: (id) => m.scheduler.ping(id) });
        const res = await app.post(c.id, c.ping());
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ received: true });
        // Nothing runs on the request: the sync waits for the window.
        expect(m.syncs).toEqual([]);
        expect(m.timers.map((t) => t.ms)).toEqual([60_000]);
        m.fire();
        expect(m.syncs).toEqual([c.id]);
        expect(logs.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([{ integration: c.id, outcome: "ping_scheduled", status: 200 }]);
        expect(outbound).toEqual([]);
      });

      it("answers 401 with a generic body for a tampered, missing or wrong signature, and schedules nothing", async () => {
        vi.setSystemTime(c.at);
        const onPing = vi.fn(() => "scheduled" as const);
        const app = await start([c.id], c.env, { onPing });
        for (const bad of [...c.bad(), ...(c.bodySigned === false ? [] : [{ ...c.ping(), body: "" }])]) {
          const res = await app.post(c.id, bad);
          expect(res.status, JSON.stringify(bad.headers)).toBe(401);
          expect(await res.text()).toBe('{"error":"unauthorized"}');
        }
        expect(onPing).not.toHaveBeenCalled();
        expect(outbound).toEqual([]);
      });

      it("answers 404 while the integration is off or lacks a setting its pings or sync need", async () => {
        vi.setSystemTime(c.at);
        const onPing = vi.fn(() => "scheduled" as const);
        const off = await start([], c.env, { onPing });
        expect((await off.post(c.id, c.ping())).status).toBe(404);
        server!.close();
        const unset = await start([c.id], {}, { onPing });
        expect((await unset.post(c.id, c.ping())).status).toBe(404);
        expect(onPing).not.toHaveBeenCalled();
        expect(PING_ADAPTERS[c.id]!.needs({}).length).toBeGreaterThan(0);
        expect(PING_ADAPTERS[c.id]!.needs(c.env)).toEqual([]);
        // The ping settings alone aren't enough: the sync it prompts needs the connector's own settings.
        const pingOnly = Object.fromEntries(PING_ADAPTERS[c.id]!.settings.map((n) => [n, c.env[n]!]));
        expect(PING_ADAPTERS[c.id]!.needs(pingOnly)).toEqual(expect.arrayContaining(FACTORIES[c.id]!.needs(pingOnly)));
        expect(FACTORIES[c.id]!.needs(pingOnly).length).toBeGreaterThan(0);
      });
    });
  }
});

describe("vendor handshakes and pings that name nothing", () => {
  it("echoes Dropbox's GET challenge as plain text, and answers a malformed one 400", async () => {
    const app = await start(["dropbox"], caseOf("dropbox").env);
    const ok = await app.call("/v1/webhooks/dropbox?challenge=abc_DEF-123", { method: "GET" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/plain");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await ok.text()).toBe("abc_DEF-123");
    const bad = await app.call("/v1/webhooks/dropbox?challenge=%3Cscript%3E", { method: "GET" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toBe("");
    expect(logs.map((l) => (JSON.parse(l) as { outcome: string }).outcome)).toEqual(["handshake", "handshake_rejected"]);
  });

  it("echoes Microsoft Graph's validationToken POST as plain text, decoded, and starts no sync", async () => {
    const onPing = vi.fn(() => "scheduled" as const);
    const app = await start(["microsoft_onedrive"], caseOf("microsoft_onedrive").env, { onPing });
    const res = await app.call("/v1/webhooks/microsoft_onedrive?validationToken=Validation%3A%20Testing%20client%20application", { method: "POST", headers: { "content-type": "text/plain" }, body: "" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe("Validation: Testing client application");
    const bad = await app.call("/v1/webhooks/microsoft_onedrive?validationToken=%3Cb%3E", { method: "POST", body: "" });
    expect(bad.status).toBe(400);
    expect(logs.map((l) => (JSON.parse(l) as { outcome: string }).outcome)).toEqual(["handshake", "handshake_rejected"]);
    expect(onPing).not.toHaveBeenCalled();
    // Graph has no GET check.
    expect((await app.call("/v1/webhooks/microsoft_onedrive", { method: "GET" })).status).toBe(405);
  });

  it("echoes monday.com's challenge as JSON without a token, and starts no sync", async () => {
    const onPing = vi.fn(() => "scheduled" as const);
    const app = await start(["monday"], caseOf("monday").env, { onPing });
    const res = await app.post("monday", { body: JSON.stringify({ challenge: "3eZbrw1aBm2rZgRN" }), headers: {} });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ challenge: "3eZbrw1aBm2rZgRN" });
    // Anything beside the challenge isn't a challenge, and needs the token.
    expect((await app.post("monday", { body: JSON.stringify({ challenge: "abc", event: {} }), headers: {} })).status).toBe(401);
    expect(onPing).not.toHaveBeenCalled();
  });

  it("answers Mailchimp's GET check 200 only with the URL's key", async () => {
    const app = await start(["mailchimp"], caseOf("mailchimp").env);
    const ok = await app.call(`/v1/webhooks/mailchimp?key=${MAILCHIMP_KEY}`, { method: "GET" });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("ok");
    expect((await app.call(`/v1/webhooks/mailchimp?key=${"n".repeat(40)}`, { method: "GET" })).status).toBe(401);
    expect((await app.call("/v1/webhooks/mailchimp", { method: "GET" })).status).toBe(401);
  });

  it("checks Mailchimp's signature as well as the key once MAILCHIMP_WEBHOOK_SIGNING_SECRET is set", async () => {
    const c = caseOf("mailchimp");
    vi.setSystemTime(c.at);
    const signing = secret("mcsign");
    const onPing = vi.fn(() => "scheduled" as const);
    const app = await start(["mailchimp"], { ...c.env, MAILCHIMP_WEBHOOK_SIGNING_SECRET: signing }, { onPing });
    const ping = c.ping();
    const t = String(Math.floor(c.at.getTime() / 1000));
    const header = (key: string, at = t) => `t=${at},v1=${mac("sha256", key, `${at}.`, ping.body).toString("hex")}`;
    expect((await app.post("mailchimp", ping)).status).toBe(401);
    expect((await app.post("mailchimp", { ...ping, headers: { ...ping.headers, "x-mailchimp-signature": header("another") } })).status).toBe(401);
    expect((await app.post("mailchimp", { ...ping, headers: { ...ping.headers, "x-mailchimp-signature": header(signing, String(Number(t) - 600)) } })).status).toBe(401);
    expect(onPing).not.toHaveBeenCalled();
    expect((await app.post("mailchimp", { ...ping, headers: { ...ping.headers, "x-mailchimp-signature": header(signing) } })).status).toBe(200);
    expect(onPing).toHaveBeenCalledTimes(1);
  });

  it("passes Xero's intent-to-receive: 200 for its signed empty delivery without a sync, 401 for its badly signed one", async () => {
    const c = caseOf("xero");
    const onPing = vi.fn(() => "scheduled" as const);
    const app = await start(["xero"], c.env, { onPing });
    const body = JSON.stringify({ events: [], firstEventSequence: 0, lastEventSequence: 0, entropy: "QWERTYUIOP" });
    const good = await app.post("xero", { body, headers: { "x-xero-signature": mac("sha256", c.env.XERO_WEBHOOK_KEY!, body).toString("base64") } });
    expect(good.status).toBe(200);
    const bad = await app.post("xero", { body, headers: { "x-xero-signature": mac("sha256", "not-the-key", body).toString("base64") } });
    expect(bad.status).toBe(401);
    expect(onPing).not.toHaveBeenCalled();
    expect(logs.map((l) => (JSON.parse(l) as { outcome: string }).outcome)).toEqual(["ping_ignored", "rejected"]);
  });

  it("answers a signed ping for something this instance doesn't read 200, and starts no sync", async () => {
    const onPing = vi.fn(() => "scheduled" as const);
    const sign = (id: string, body: string): Signed => {
      const c = caseOf(id);
      switch (id) {
        case "authorize_net":
          return { body, headers: { "x-anet-signature": `sha512=${mac("sha512", c.env.AUTHORIZE_NET_SIGNATURE_KEY!, body).toString("hex")}` } };
        case "gusto":
          return { body, headers: { "x-gusto-signature": mac("sha256", c.env.GUSTO_WEBHOOK_VERIFICATION_TOKEN!, body).toString("hex") } };
        case "quickbooks":
          return { body, headers: { "intuit-signature": mac("sha256", c.env.QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN!, body).toString("base64") } };
        case "xero":
          return { body, headers: { "x-xero-signature": mac("sha256", c.env.XERO_WEBHOOK_KEY!, body).toString("base64") } };
        default:
          return { ...caseOf(id).ping(), body };
      }
    };
    const others: [string, string][] = [
      ["authorize_net", JSON.stringify({ eventType: "net.authorize.customer.created", payload: { entityName: "customerProfile", id: "1" } })],
      ["gusto", JSON.stringify({ uuid: guid("e"), event_type: "payroll.processed", resource_type: "Company", resource_uuid: guid("9"), entity_type: "Payroll", entity_uuid: guid("f") })],
      ["quickbooks", JSON.stringify([{ specversion: "1.0", type: "qbo.invoice.updated.v1", intuitentityid: "145", intuitaccountid: "999" }])],
      ["xero", JSON.stringify({ events: [{ resourceId: guid("3"), eventCategory: "INVOICE", eventType: "UPDATE", tenantId: guid("4"), tenantType: "ORGANISATION" }] })],
      ["xero", "not json"],
      ["mailchimp", "type=nothing"],
    ];
    for (const [id, body] of others) {
      vi.setSystemTime(caseOf(id).at);
      const app = await start([id], caseOf(id).env, { onPing });
      expect((await app.post(id, sign(id, body))).status, id).toBe(200);
      server!.close();
    }
    for (const id of ["bigcommerce", "clover", "monday"]) {
      vi.setSystemTime(caseOf(id).at);
      const app = await start([id], caseOf(id).env, { onPing });
      expect((await app.post(id, { ...caseOf(id).ping(), body: "{}" })).status, id).toBe(200);
      server!.close();
    }
    expect(onPing).not.toHaveBeenCalled();
  });

  it("asks for one sync per BigCommerce or Clover event, however often the vendor resends it", async () => {
    for (const id of ["bigcommerce", "clover"]) {
      vi.setSystemTime(caseOf(id).at);
      const onPing = vi.fn(() => "scheduled" as const);
      const app = await start([id], caseOf(id).env, { onPing });
      const ping = caseOf(id).ping();
      expect((await app.post(id, ping)).status).toBe(200);
      expect((await app.post(id, ping)).status).toBe(200);
      expect(onPing, id).toHaveBeenCalledTimes(1);
      server!.close();
    }
  });

  it("runs nothing for a Clover ping from another app", async () => {
    const onPing = vi.fn(() => "scheduled" as const);
    const clover = caseOf("clover");
    vi.setSystemTime(clover.at);
    let app = await start(["clover"], clover.env, { onPing });
    const otherApp = JSON.stringify({ appId: "OTHERAPP00000", merchants: { [MERCHANT]: [{ objectId: "O:ORDERAB12CDEF", type: "UPDATE", ts: clover.at.getTime() }] } });
    expect((await app.post("clover", { body: otherApp, headers: clover.ping().headers })).status).toBe(200);
    server!.close();
    // Without CLOVER_APP_ID (a merchant API token), the app isn't checked.
    const { CLOVER_APP_ID: _, ...tokenOnly } = clover.env;
    app = await start(["clover"], { ...tokenOnly, CLOVER_API_TOKEN: "placeholder-token" }, { onPing });
    expect((await app.post("clover", { body: otherApp, headers: clover.ping().headers })).status).toBe(200);
    expect(onPing).toHaveBeenCalledTimes(1);
  });

  it("doesn't route ids that are only inherited object keys", () => {
    expect(instanceWebhooks(["constructor", "toString", "__proto__"], {})).toEqual({ receivers: {}, skipped: [], pings: [] });
  });

  it("needs PUBLIC_BASE_URL for HubSpot, whose signature covers the URL, and turns down a ping without one", async () => {
    const { PUBLIC_BASE_URL: _, ...env } = caseOf("hubspot").env;
    expect(PING_ADAPTERS.hubspot!.needs(env)).toEqual(["PUBLIC_BASE_URL"]);
    const c = caseOf("hubspot");
    vi.setSystemTime(c.at);
    const app = await start(["hubspot"], c.env, { publicBaseUrl: undefined as unknown as string });
    expect((await app.post("hubspot", c.ping())).status).toBe(401);
  });

  it("answers 503 when MICROSOFT_GRAPH_CLIENT_STATE isn't a client state, naming only the error class", async () => {
    const app = await start(["microsoft_onedrive"], { ...caseOf("microsoft_onedrive").env, MICROSOFT_GRAPH_CLIENT_STATE: "short" });
    expect((await app.post("microsoft_onedrive", caseOf("microsoft_onedrive").ping())).status).toBe(503);
    expect(logs.join("\n")).not.toContain("short");
  });

  it("reads at most PING_MAX_BODY_BYTES of a ping", async () => {
    const app = await start(["xero"], caseOf("xero").env);
    const res = await app.post("xero", { body: " ".repeat(PING_MAX_BODY_BYTES + 1), headers: {} });
    expect(res.status).toBe(413);
  });

  it("answers 200 and runs nothing when no scheduler is given, and when the scheduler throws", async () => {
    const c = caseOf("dropbox");
    vi.setSystemTime(c.at);
    let app = await start(["dropbox"], c.env);
    expect((await app.post("dropbox", c.ping())).status).toBe(200);
    server!.close();
    app = await start(["dropbox"], c.env, {
      onPing: () => {
        throw new Error("scheduler broke");
      },
    });
    expect((await app.post("dropbox", c.ping())).status).toBe(200);
    expect(logs.map((l) => (JSON.parse(l) as { outcome: string }).outcome)).toEqual(["ping_ignored", "ping_failed"]);
  });

  it("logs ids and outcomes only: never a secret, a signature, a token or the body", async () => {
    for (const c of CASES) {
      vi.setSystemTime(c.at);
      const m = manualScheduler();
      const app = await start([c.id], c.env, { onPing: (id) => m.scheduler.ping(id) });
      const ping = c.ping();
      await app.post(c.id, ping);
      for (const bad of c.bad()) await app.post(c.id, bad);
      const text = logs.join("\n") + JSON.stringify(m.logs);
      for (const value of [...Object.values(c.env).filter((v) => v.length > 8 && !v.startsWith("https://")), ping.body, ...Object.values(ping.headers).filter((v) => v.length > 20)]) {
        expect(text, c.id).not.toContain(value);
      }
      server!.close();
    }
  });

  it("never makes an outbound call, whatever it is sent", async () => {
    for (const c of CASES) {
      vi.setSystemTime(c.at);
      const app = await start([c.id], c.env, { onPing: () => "scheduled" });
      await app.post(c.id, c.ping());
      for (const bad of c.bad()) await app.post(c.id, bad);
      await app.call(`/v1/webhooks/${c.id}?challenge=x&validationToken=y&key=z`, { method: "GET" });
      server!.close();
    }
    expect(outbound).toEqual([]);
  });
});

describe("the ping scheduler", () => {
  it("coalesces a burst of pings into one early sync, then takes the next burst after the window", () => {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const m = manualScheduler({ now: () => now });
    expect(m.scheduler.ping("xero")).toBe("scheduled");
    for (let i = 0; i < 20; i++) expect(m.scheduler.ping("xero")).toBe("coalesced");
    // Another connector has its own window.
    expect(m.scheduler.ping("quickbooks")).toBe("scheduled");
    expect(m.timers).toHaveLength(2);
    m.fire();
    expect(m.syncs).toEqual(["xero", "quickbooks"]);
    now += 61_000;
    expect(m.scheduler.ping("xero")).toBe("scheduled");
    m.fire();
    expect(m.syncs).toEqual(["xero", "quickbooks", "xero"]);
    expect(m.scheduler.startedLastHour("xero")).toBe(2);
    expect(m.logs).toEqual([
      { integration: "xero", outcome: "sync_started" },
      { integration: "quickbooks", outcome: "sync_started" },
      { integration: "xero", outcome: "sync_started" },
    ]);
  });

  it("caps early syncs per connector per hour, and takes pings again an hour after the first", () => {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const m = manualScheduler({ now: () => now, maxPerHour: 2 });
    for (let i = 0; i < 2; i++) {
      expect(m.scheduler.ping("hubspot")).toBe("scheduled");
      m.fire();
      now += 120_000;
    }
    expect(m.scheduler.ping("hubspot")).toBe("capped");
    expect(m.timers).toHaveLength(0);
    expect(m.syncs).toEqual(["hubspot", "hubspot"]);
    // An hour after the first early sync, one slot is free again.
    now = Date.parse("2026-12-01T13:00:00Z");
    expect(m.scheduler.ping("hubspot")).toBe("scheduled");
    m.fire();
    expect(m.syncs).toHaveLength(3);
    now += 1;
    expect(m.scheduler.ping("hubspot")).toBe("capped");
  });

  it("logs a connector the runner doesn't schedule and a sync that throws or rejects, and keeps going", async () => {
    let now = Date.parse("2026-12-01T12:00:00Z");
    const results: (Promise<unknown> | null | Error)[] = [null, new Error("x"), Promise.reject(new TypeError("y"))];
    const m = manualScheduler({
      now: () => now,
      syncEarly: () => {
        const next = results.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
    });
    for (let i = 0; i < 3; i++) {
      m.scheduler.ping("xero");
      m.fire();
      now += 61_000;
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(m.logs).toEqual([
      { integration: "xero", outcome: "not_scheduled" },
      { integration: "xero", outcome: "sync_failed", error: "Error" },
      { integration: "xero", outcome: "sync_started" },
      { integration: "xero", outcome: "sync_failed", error: "TypeError" },
    ]);
    // Only the sync that started counts toward the cap.
    expect(m.scheduler.startedLastHour("xero")).toBe(1);
  });

  it("starts nothing after it stops", () => {
    const m = manualScheduler();
    m.scheduler.ping("xero");
    const pending = m.timers.slice();
    m.scheduler.stop();
    expect(pending[0]!.cleared).toBe(true);
    pending[0]!.run();
    expect(m.syncs).toEqual([]);
    expect(m.scheduler.ping("xero")).toBe("capped");
  });

  it("uses real timers by default, with the defaults the docs give", async () => {
    expect(DEFAULT_PING_DEBOUNCE_SECONDS).toBe(60);
    expect(DEFAULT_PING_MAX_SYNCS_PER_HOUR).toBe(6);
    vi.useRealTimers();
    const syncs: string[] = [];
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const scheduler = createPingScheduler({ syncEarly: (id) => (syncs.push(id), Promise.resolve()), debounceMs: 5, maxPerHour: 1 });
    scheduler.ping("xero");
    scheduler.ping("dropbox");
    scheduler.stop();
    const again = createPingScheduler({ syncEarly: (id) => (syncs.push(id), Promise.resolve()), debounceMs: 5, maxPerHour: 1 });
    again.ping("xero");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(syncs).toEqual(["xero"]);
    expect(lines).toEqual([JSON.stringify({ msg: "ping", integration: "xero", outcome: "sync_started" })]);
    spy.mockRestore();
  });
});

describe("early syncs in the sync runner", () => {
  /** A connector whose incremental sync waits until released, counting how many run at once. */
  function slowConnector(source: string) {
    const state = { running: 0, most: 0, runs: 0, release: [] as (() => void)[] };
    const connector: Connector = {
      source,
      async *historicalImport(): AsyncIterable<SourceBatch> {
        yield { events: [], cursor: "h" };
      },
      async *incrementalSync(): AsyncIterable<SourceBatch> {
        state.running++;
        state.runs++;
        state.most = Math.max(state.most, state.running);
        await new Promise<void>((resolve) => state.release.push(resolve));
        state.running--;
        yield { events: [], cursor: `i${state.runs}` };
      },
    };
    return { connector, state };
  }

  async function runner(connectors: ScheduledConnector[], historicalDone = true) {
    const memory = new InMemoryStore();
    if (historicalDone) for (const c of connectors) await memory.saveCheckpoint(ORG, c.id, HISTORICAL_COMPLETE, "2026-12-01T00:00:00Z");
    const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]) });
    const lines: string[] = [];
    const timers: (() => void)[] = [];
    const sync = createSyncRunner({
      connectors,
      pipeline,
      memory,
      organizationId: ORG,
      intervalMs: 60_000,
      log: (line) => lines.push(line),
      now: () => new Date("2026-12-01T12:00:00Z"),
      sync: (options) => runSync({ ...options, sleep: async () => {} }),
      setTimer: (run) => timers.push(run),
      clearTimer: () => {},
    });
    return { sync, lines, timers, memory };
  }

  const tick = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  it("runs one connector's incremental sync early, the same read-only sync, recorded like any other", async () => {
    const { connector, state } = slowConnector("xero");
    const { sync, lines } = await runner([{ id: "xero", make: async () => connector }]);
    sync.start();
    // The first round starts with a timer; the early sync doesn't wait for it.
    const early = sync.syncEarly("xero")!;
    await tick();
    expect(sync.syncing("xero")).toBe(true);
    state.release.shift()!();
    const outcome = await early;
    expect(sync.syncing("xero")).toBe(false);
    expect(outcome).toMatchObject({ id: "xero", mode: "incremental" });
    expect(lines).toEqual(["sync xero incremental early: 0 new, 0 duplicates, 0 dead-lettered in 1 batches"]);
    expect(sync.latest()).toMatchObject([{ id: "xero", mode: "incremental", outcome: "succeeded" }]);
    expect(sync.syncEarly("unknown")).toBeNull();
    await sync.stop();
  });

  it("never overlaps two syncs of one connector: a ping during a sync runs one more after it, however many pings came", async () => {
    const { connector, state } = slowConnector("quickbooks");
    const { sync, timers } = await runner([{ id: "quickbooks", make: async () => connector }]);
    sync.start();
    timers.shift()!();
    await tick();
    expect(state.running).toBe(1);
    // Pings during the round's sync: they join it, with one more run to follow.
    const joined = sync.syncEarly("quickbooks");
    sync.syncEarly("quickbooks");
    sync.syncEarly("quickbooks");
    await tick();
    expect(state.running).toBe(1);
    expect(state.runs).toBe(1);
    state.release.shift()!();
    await joined;
    await tick();
    expect(state.runs).toBe(2);
    expect(state.running).toBe(1);
    state.release.shift()!();
    await tick();
    expect(state.runs).toBe(2);
    expect(state.most).toBe(1);
    await sync.stop();
  });

  it("makes a round wait for an early sync in progress instead of starting a second one", async () => {
    const { connector, state } = slowConnector("hubspot");
    const { sync, timers } = await runner([{ id: "hubspot", make: async () => connector }]);
    sync.start();
    const early = sync.syncEarly("hubspot")!;
    await tick();
    const round = sync.runOnce();
    timers.length = 0;
    await tick();
    expect(state.runs).toBe(1);
    state.release.shift()!();
    const [outcome] = await round;
    expect(outcome).toEqual(await early);
    expect(state.most).toBe(1);
    expect(state.runs).toBe(1);
    await sync.stop();
  });

  it("leaves a connector whose historical import hasn't finished to its round, which then imports", async () => {
    const calls: string[] = [];
    const connector: Connector = {
      source: "gusto",
      async *historicalImport(): AsyncIterable<SourceBatch> {
        calls.push("historical");
        yield { events: [], cursor: "h" };
      },
      async *incrementalSync(): AsyncIterable<SourceBatch> {
        calls.push("incremental");
        yield { events: [], cursor: "i" };
      },
    };
    const { sync, lines } = await runner([{ id: "gusto", make: async () => connector }], false);
    sync.start();
    expect(await sync.syncEarly("gusto")).toMatchObject({ skipped: true });
    expect(calls).toEqual([]);
    expect(sync.latest()).toEqual([]);
    expect(lines).toEqual(["sync gusto early: skipped, the historical import hasn't finished"]);
    // A round that joins a skipped early sync runs the import itself.
    let release!: () => void;
    const slowMake = new Promise<void>((resolve) => (release = resolve));
    const { sync: joined } = await runner(
      [
        {
          id: "gusto",
          make: async () => {
            await slowMake;
            return connector;
          },
        },
      ],
      false,
    );
    joined.start();
    const early = joined.syncEarly("gusto")!;
    const round = joined.runOnce();
    release();
    expect(await early).toMatchObject({ skipped: true });
    expect((await round)[0]).toMatchObject({ mode: "historical" });
    expect(calls).toEqual(["historical"]);
    await sync.stop();
    await joined.stop();
  });

  it("logs an early sync that fails, and runs nothing early once stopped or before it starts", async () => {
    const { sync, lines } = await runner([
      {
        id: "xero",
        make: async () => {
          throw new Error("token refresh failed");
        },
      },
    ]);
    expect(sync.syncEarly("xero")).toBeNull();
    sync.start();
    expect(await sync.syncEarly("xero")).toMatchObject({ mode: "incremental", error: "Error: token refresh failed" });
    expect(lines).toEqual(["sync xero incremental early failed: Error: token refresh failed"]);
    await sync.stop();
    expect(sync.syncEarly("xero")).toBeNull();
  });

  it("drops the follow-up run when stopped during a sync, and waits for the run in progress", async () => {
    const { connector, state } = slowConnector("dropbox");
    const { sync } = await runner([{ id: "dropbox", make: async () => connector }]);
    sync.start();
    sync.syncEarly("dropbox");
    await tick();
    sync.syncEarly("dropbox");
    const stopping = sync.stop();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await tick();
    expect(stopped).toBe(false);
    state.release.shift()!();
    await stopping;
    await tick();
    expect(state.runs).toBe(1);
  });

  it("takes a ping through the route, the scheduler and the runner to one early sync, never on the request", async () => {
    const c = caseOf("xero");
    vi.setSystemTime(c.at);
    const { connector, state } = slowConnector("xero");
    const { sync } = await runner([{ id: "xero", make: async () => connector }]);
    sync.start();
    const m = manualScheduler({ syncEarly: (id) => sync.syncEarly(id) });
    const app = await start(["xero"], c.env, { onPing: (id) => m.scheduler.ping(id) });
    for (let i = 0; i < 5; i++) expect((await app.post("xero", c.ping())).status).toBe(200);
    expect(state.runs).toBe(0);
    m.fire();
    await tick();
    expect(state.runs).toBe(1);
    state.release.shift()!();
    await tick();
    expect(state.most).toBe(1);
    expect(outbound).toEqual([]);
    await sync.stop();
  });
});

describe("readiness and settings for pings", () => {
  it("says, per notification-only connector, whether its pings are set up", () => {
    const env = { ...caseOf("xero").env, ...caseOf("dropbox").env, ...syncSettings("gusto"), ...syncSettings("plaid") };
    const webhooks = instanceWebhooks(["xero", "dropbox", "gusto", "plaid", "shopify"], env);
    expect(webhooks.pings.sort()).toEqual(["dropbox", "xero"]);
    const route = webhookRouteStatus(webhooks);
    expect(route.pings!.sort()).toEqual(["dropbox", "gusto", "xero"]);
    const setup = readinessSetup(null, env, ["xero", "gusto", "plaid"], route);
    expect(setup.webhooks.xero).toEqual({ names: [], set: [], route: { status: "receiving", ping: true } });
    expect(setup.webhooks.gusto).toEqual({ names: [], set: [], route: { status: "missing", missing: ["GUSTO_WEBHOOK_VERIFICATION_TOKEN"], ping: true } });
    expect(setup.webhooks.plaid).toBeUndefined();
  });

  it("reads WEBHOOK_PING_DEBOUNCE_SECONDS and WEBHOOK_PING_MAX_SYNCS_PER_HOUR with their bounds", () => {
    const valid = { INSTANCE_NAME: "Test Jeweler", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "a".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    const config = loadInstanceConfig(valid);
    expect(config.WEBHOOK_PING_DEBOUNCE_SECONDS).toBe(60);
    expect(config.WEBHOOK_PING_MAX_SYNCS_PER_HOUR).toBe(6);
    for (const n of [1, 3600]) expect(loadInstanceConfig({ ...valid, WEBHOOK_PING_DEBOUNCE_SECONDS: String(n) }).WEBHOOK_PING_DEBOUNCE_SECONDS).toBe(n);
    for (const n of [1, 60]) expect(loadInstanceConfig({ ...valid, WEBHOOK_PING_MAX_SYNCS_PER_HOUR: String(n) }).WEBHOOK_PING_MAX_SYNCS_PER_HOUR).toBe(n);
    for (const bad of ["0", "3601", "1.5", "soon"]) expect(() => loadInstanceConfig({ ...valid, WEBHOOK_PING_DEBOUNCE_SECONDS: bad }), bad).toThrow(/WEBHOOK_PING_DEBOUNCE_SECONDS/);
    for (const bad of ["0", "61", "1.5", "lots"]) expect(() => loadInstanceConfig({ ...valid, WEBHOOK_PING_MAX_SYNCS_PER_HOUR: bad }), bad).toThrow(/WEBHOOK_PING_MAX_SYNCS_PER_HOUR/);
  });
});
