import { createHmac } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryStore, InMemoryWebhookHealthStore, type IntegrationStatus, type WebhookHealthRecord, type WebhookHealthStore, type WebhookHealthUpdate } from "@karatos/core";
import { loadMigrations, migrate, PostgresWebhookHealthStore, type SqlClient } from "@karatos/store-postgres";
import {
  createBrainApp,
  createInstancePipeline,
  createPingScheduler,
  createWebhookHealth,
  inMemoryDiagnostics,
  instanceWebhooks,
  READINESS_WEBHOOK_QUIET_DAYS,
  READINESS_WEBHOOK_REJECTED_MIN,
  readReadiness,
  StaticDocumentationSource,
  SUPPORT_READINESS_PHRASES,
  supportReadiness,
  supportStatus,
  type BrainWebhookSettings,
  type ReadinessSources,
  type SupportStatusOptions,
  type WebhookHealth,
} from "../src/index.js";
import { FACTORIES } from "../src/connectors/index.js";

/** Webhook delivery health: what the route records, what survives a restart, and what readiness and support read. */

const ORG = "example-jewelers";
const KEY = "k".repeat(40);
const BASE = "https://brain.example.test";
const AT = new Date("2026-12-18T12:30:00.000Z");
// Secrets are assembled at runtime so no secret-shaped string sits in the repository.
const secret = (name: string) => [name, "test", "0".repeat(24)].join("-");
const mac = (key: string, body: string) => createHmac("sha256", key).update(body).digest("base64");
const guid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const counts = (accepted: number, rejected = 0, pings = 0, earlySyncs = 0, replays = 0) => ({ accepted, rejected, pings, earlySyncs, replays });

const SHOPIFY = { SHOPIFY_SHOP_DOMAIN: "demo.myshopify.com", SHOPIFY_ADMIN_ACCESS_TOKEN: "test-admin-token-value", SHOPIFY_WEBHOOK_SECRET: secret("shop") };
const TENANT = guid("b");
const XERO = { ...Object.fromEntries(FACTORIES.xero!.needs({}).map((n) => [n, `placeholder-${n.toLowerCase()}`])), XERO_TENANT_ID: TENANT, XERO_WEBHOOK_KEY: secret("xero") };

const product = JSON.stringify({ id: 1, title: "Test ring", updated_at: "2026-12-18T12:00:00Z" });
const shopifyDelivery = (body = product, key = SHOPIFY.SHOPIFY_WEBHOOK_SECRET) => ({ body, headers: { "x-shopify-hmac-sha256": mac(key, body), "x-shopify-topic": "products/create" } });
const xeroPing = () => {
  const body = JSON.stringify({
    events: [{ resourceId: guid("3"), eventCategory: "INVOICE", eventType: "UPDATE", tenantId: TENANT, tenantType: "ORGANISATION", eventDateUtc: "2026-12-18T12:29:00" }],
    firstEventSequence: 1,
    lastEventSequence: 1,
    entropy: "ABCDEFGHIJ",
  });
  return { body, headers: { "x-xero-signature": mac(XERO.XERO_WEBHOOK_KEY, body) } };
};

const MIGRATIONS_DIR = fileURLToPath(new URL("../../../supabase/migrations", import.meta.url));

function pgliteClient(db: PGlite): SqlClient {
  return {
    async query<T>(text: string, params?: unknown[]) {
      if (params === undefined || params.length === 0) return { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] };
      return { rows: (await db.query<T>(text, params)).rows };
    },
  };
}

async function migratedDatabase(): Promise<SqlClient> {
  const client = pgliteClient(new PGlite());
  await migrate(client, await loadMigrations(MIGRATIONS_DIR));
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
  return client;
}

/** A store whose every call can be made to fail. */
class FlakyStore implements WebhookHealthStore {
  readonly inner = new InMemoryWebhookHealthStore();
  readonly saves: WebhookHealthUpdate[] = [];
  failing = false;
  async markWebhooksReceiving(organizationId: string, ids: readonly string[], at: string) {
    if (this.failing) throw new TypeError("database down at db.example.test with a password");
    return this.inner.markWebhooksReceiving(organizationId, ids, at);
  }
  async saveWebhookHealth(u: WebhookHealthUpdate) {
    this.saves.push(structuredClone(u));
    if (this.failing) throw new TypeError("database down at db.example.test with a password");
    return this.inner.saveWebhookHealth(u);
  }
  async readWebhookHealth(organizationId: string, now: Date) {
    if (this.failing) throw new RangeError("database down");
    return this.inner.readWebhookHealth(organizationId, now);
  }
}

let servers: Server[] = [];
let logs: Record<string, unknown>[] = [];
const clientFetch = globalThis.fetch;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AT);
  logs = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(enabled: string[], env: Record<string, string>, health: WebhookHealth | undefined, extra: Partial<BrainWebhookSettings> = {}) {
  const memory = new InMemoryStore();
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [] });
  const { receivers } = instanceWebhooks(enabled, env, { memory, organizationId: ORG });
  const server = createServer(
    createBrainApp({
      pipeline,
      memory,
      organizationId: ORG,
      apiKey: KEY,
      webhooks: { receivers, publicBaseUrl: BASE, log: (fields) => logs.push(fields), ...(health ? { health } : {}), ...extra },
    }),
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (id: string, signed: { body: string; headers: Record<string, string> }) =>
    clientFetch(`${base}/v1/webhooks/${id}`, { method: "POST", headers: { "content-type": "application/json", ...signed.headers }, body: signed.body });
  return { memory, post, base };
}

const healthOf = (store: WebhookHealthStore, log: (f: Record<string, unknown>) => void = (f) => logs.push(f)) => createWebhookHealth({ store, organizationId: ORG, log });
const read = async (store: WebhookHealthStore, id: string) => (await store.readWebhookHealth(ORG, new Date())).find((r) => r.integration === id);

describe("recording delivery health", () => {
  it("counts accepted deliveries, pings, turned-away ones by category and early syncs, by the hour", async () => {
    const store = new InMemoryWebhookHealthStore();
    const health = healthOf(store);
    health.record("shopify", "accepted");
    health.record("shopify", "unauthorized", new Date(AT.getTime() - 60_000));
    health.record("shopify", "too_large");
    health.record("shopify", "accepted", new Date(AT.getTime() - 120_000));
    health.record("xero", "ping");
    health.earlySyncStarted("xero", [AT.getTime() - 1000, AT.getTime()]);
    await health.settled();
    expect(await read(store, "shopify")).toMatchObject({ lastAcceptedAt: AT.toISOString(), lastRejectedAt: AT.toISOString(), lastRejectedReason: "too_large", last24h: counts(2, 2) });
    expect(await read(store, "xero")).toMatchObject({ lastAcceptedAt: AT.toISOString(), lastRejectedAt: null, last24h: counts(1, 0, 1, 1), earlySyncs: [new Date(AT.getTime() - 1000).toISOString(), AT.toISOString()] });
    // An earlier turned-away delivery recorded after a later one keeps the later one's category.
    health.record("shopify", "rate_limited");
    health.record("shopify", "processing_failed", new Date(AT.getTime() - 1));
    await health.settled();
    expect(await read(store, "shopify")).toMatchObject({ lastRejectedReason: "rate_limited", last24h: counts(2, 4) });
  });

  it("writes after the caller returns, one write at a time per integration, gathering a burst into few writes", async () => {
    const store = new FlakyStore();
    const health = healthOf(store);
    for (let i = 0; i < 50; i++) health.record("shopify", i % 2 ? "accepted" : "unauthorized");
    // Nothing is written while the caller is still running.
    expect(store.saves).toHaveLength(0);
    health.rate("shopify", { start: AT.getTime(), count: 50 });
    await health.settled();
    expect(store.saves.length).toBeLessThanOrEqual(2);
    expect(await read(store, "shopify")).toMatchObject({ last24h: counts(25, 25), rateWindow: { start: AT.toISOString(), count: 50 } });
    await health.settled();
  });

  it("never has two writes for one integration in flight: what arrives during a write waits for it", async () => {
    const store = new FlakyStore();
    const release: (() => void)[] = [];
    let inFlight = 0;
    let most = 0;
    const save = store.saveWebhookHealth.bind(store);
    vi.spyOn(store, "saveWebhookHealth").mockImplementation(async (u) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise<void>((resolve) => release.push(resolve));
      await save(u);
      inFlight--;
    });
    const health = healthOf(store);
    health.record("shopify", "accepted");
    await vi.waitFor(() => expect(release).toHaveLength(1));
    // Two more while the first is written: gathered into one write after it.
    health.record("shopify", "accepted");
    health.record("shopify", "unauthorized");
    await Promise.resolve();
    await Promise.resolve();
    expect(release).toHaveLength(1);
    release.shift()!();
    await vi.waitFor(() => expect(release).toHaveLength(1));
    release.shift()!();
    await health.settled();
    expect(most).toBe(1);
    expect(store.saves).toHaveLength(2);
    expect((await read(store, "shopify"))?.last24h).toEqual(counts(2, 1));
  });

  it("logs a failed write by its error class only and never throws; later writes go on", async () => {
    const store = new FlakyStore();
    const health = healthOf(store);
    store.failing = true;
    expect(() => health.record("shopify", "accepted")).not.toThrow();
    await health.receiving(["shopify"]);
    await health.settled();
    expect(logs).toEqual([
      { outcome: "health_write_failed", error: "TypeError" },
      { integration: "shopify", outcome: "health_write_failed", error: "TypeError" },
    ]);
    expect(JSON.stringify(logs)).not.toContain("example.test");
    store.failing = false;
    health.record("shopify", "accepted");
    await health.settled();
    expect((await read(store, "shopify"))?.last24h).toEqual(counts(1));
  });

  it("reads the records once, and reads none when the read fails, logging only the error class", async () => {
    const store = new FlakyStore();
    const spy = vi.spyOn(store, "readWebhookHealth");
    const health = healthOf(store);
    expect(await health.load()).toEqual([]);
    await health.load();
    expect(spy).toHaveBeenCalledTimes(1);
    store.failing = true;
    const failing = healthOf(store);
    expect(await failing.load()).toEqual([]);
    expect(logs).toEqual([{ outcome: "health_read_failed", error: "RangeError" }]);
  });

  it("logs to the console as JSON by default, and uses the real clock", async () => {
    const store = new FlakyStore();
    store.failing = true;
    const health = createWebhookHealth({ store, organizationId: ORG });
    health.record("shopify", "accepted");
    await health.settled();
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ msg: "webhook_health", integration: "shopify", outcome: "health_write_failed", error: "TypeError" }));
    expect(store.saves[0]).toMatchObject({ at: AT.toISOString(), lastAcceptedAt: AT.toISOString() });
  });
});

describe("the webhook route's delivery health", () => {
  it("counts accepted and turned-away deliveries and pings as the route answers them", async () => {
    const store = new InMemoryWebhookHealthStore();
    const health = healthOf(store);
    const m = { pings: [] as string[] };
    const app = await start(["shopify", "xero"], { ...SHOPIFY, ...XERO }, health, { onPing: (id) => (m.pings.push(id), "scheduled") });
    expect((await app.post("shopify", shopifyDelivery())).status).toBe(200);
    expect((await app.post("shopify", shopifyDelivery(product, "wrong"))).status).toBe(401);
    expect((await app.post("xero", xeroPing())).status).toBe(200);
    expect((await app.post("xero", { ...xeroPing(), headers: {} })).status).toBe(401);
    await health.settled();
    expect(await read(store, "shopify")).toMatchObject({ lastAcceptedAt: AT.toISOString(), lastRejectedAt: AT.toISOString(), lastRejectedReason: "unauthorized", last24h: counts(1, 1) });
    expect(await read(store, "xero")).toMatchObject({ lastAcceptedAt: AT.toISOString(), lastRejectedReason: "unauthorized", last24h: counts(1, 1, 1, 0) });
    expect(m.pings).toEqual(["xero"]);
  });

  it("puts each turned-away delivery in its category: unauthorized, too large, rate limited or processing failed", async () => {
    const cases: [string, (app: Awaited<ReturnType<typeof start>>, memory: InMemoryStore) => Promise<number>, string, Partial<BrainWebhookSettings>?][] = [
      ["unauthorized", (app) => app.post("shopify", { body: "{}", headers: {} }).then((r) => r.status), "401"],
      ["too_large", (app) => app.post("shopify", shopifyDelivery("x".repeat(1_048_577))).then((r) => r.status), "413"],
      ["rate_limited", async (app) => (await app.post("shopify", shopifyDelivery()), (await app.post("shopify", shopifyDelivery())).status), "429", { rateLimitPerMinute: 1 }],
      // Signed, but not JSON: dead-lettered and answered 200, which the vendor can't fix by sending again.
      ["processing_failed", (app) => app.post("shopify", shopifyDelivery("not json")).then((r) => r.status), "200"],
      // Signed, but the dead letter can't be written either: answered 500.
      [
        "processing_failed",
        async (app, memory) => {
          vi.spyOn(memory, "appendEvent").mockRejectedValue(new TypeError("down"));
          vi.spyOn(memory, "appendDeadLetter").mockRejectedValue(new TypeError("down"));
          return (await app.post("shopify", shopifyDelivery())).status;
        },
        "500",
      ],
      // The connector can't be built: answered 503.
      ["processing_failed", (app) => app.post("shopify", shopifyDelivery()).then((r) => r.status), "503", { receivers: { shopify: () => Promise.reject(new Error("no")) } }],
    ];
    for (const [reason, send, status, extra = {}] of cases) {
      const store = new InMemoryWebhookHealthStore();
      const health = healthOf(store);
      const app = await start(["shopify"], SHOPIFY, health, extra);
      expect(String(await send(app, app.memory)), reason).toBe(status);
      await health.settled();
      expect(await read(store, "shopify"), `${reason} ${status}`).toMatchObject({ lastRejectedAt: AT.toISOString(), lastRejectedReason: reason });
    }
  });

  it("counts a replayed delivery as accepted and as a replay, a signed handshake as accepted, and a handshake the connector turns down as unauthorized", async () => {
    const store = new InMemoryWebhookHealthStore();
    const health = healthOf(store);
    const receivers = {
      replay: async () => ({ source: "replay", maxBytes: 1024, receive: () => ({ ok: true as const, replay: true as const }) }),
      handshake: async () => ({ source: "handshake", maxBytes: 1024, receive: () => ({ ok: true as const, answer: { status: 200, text: "ok" } }) }),
      declined: async () => ({ source: "declined", maxBytes: 1024, receive: () => ({ ok: true as const, answer: { status: 401, text: "no" } }) }),
      challenge: async () => ({ source: "challenge", maxBytes: 1024, challenge: () => ({ status: 200, text: "c" }), receive: () => ({ ok: false as const }) }),
    };
    const app = await start([], {}, health, { receivers });
    expect((await app.post("replay", { body: "{}", headers: {} })).status).toBe(200);
    expect((await app.post("handshake", { body: "{}", headers: {} })).status).toBe(200);
    expect((await app.post("declined", { body: "{}", headers: {} })).status).toBe(401);
    // A GET handshake isn't a delivery: it counts against the rate limit, but not as accepted or turned away.
    expect((await clientFetch(`${app.base}/v1/webhooks/challenge`)).status).toBe(200);
    await health.settled();
    expect(await read(store, "replay")).toMatchObject({ last24h: counts(1, 0, 0, 0, 1) });
    expect(await read(store, "handshake")).toMatchObject({ last24h: counts(1) });
    expect(await read(store, "declined")).toMatchObject({ last24h: counts(0, 1), lastRejectedReason: "unauthorized" });
    expect(await read(store, "challenge")).toMatchObject({ last24h: counts(0), lastAcceptedAt: null, lastRejectedAt: null, rateWindow: { start: AT.toISOString(), count: 1 } });
  });

  it("answers exactly as without it when every health write and read fails", async () => {
    const answers = async (health: WebhookHealth | undefined) => {
      const app = await start(["shopify"], SHOPIFY, health, { rateLimitPerMinute: 3 });
      const statuses: number[] = [];
      for (const signed of [shopifyDelivery(), shopifyDelivery(product, "wrong"), shopifyDelivery("x".repeat(1_048_577)), shopifyDelivery()]) {
        const res = await app.post("shopify", signed);
        statuses.push(res.status);
        await res.text();
      }
      return statuses;
    };
    const store = new FlakyStore();
    store.failing = true;
    const health = healthOf(store);
    const without = await answers(undefined);
    expect(without).toEqual([200, 401, 413, 429]);
    expect(await answers(health)).toEqual(without);
    await health.settled();
    expect(logs.filter((l) => l.outcome === "health_write_failed" || l.outcome === "health_read_failed").length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain("password");
  });
});

describe("after a restart", () => {
  it("keeps counts and last-seen times, and the rate limit, in the database: a new app over the same database carries on", async () => {
    const client = await migratedDatabase();
    const first = healthOf(new PostgresWebhookHealthStore(client));
    await first.receiving(["shopify"]);
    const before = await start(["shopify"], SHOPIFY, first, { rateLimitPerMinute: 3 });
    expect((await before.post("shopify", shopifyDelivery())).status).toBe(200);
    expect((await before.post("shopify", shopifyDelivery(product, "wrong"))).status).toBe(401);
    await first.settled();
    servers.forEach((s) => s.close());

    // A new instance over the same database, 20 seconds later: the minute's budget has one delivery left.
    vi.setSystemTime(new Date(AT.getTime() + 20_000));
    const store = new PostgresWebhookHealthStore(client);
    const second = healthOf(store);
    const after = await start(["shopify"], SHOPIFY, second, { rateLimitPerMinute: 3 });
    expect((await after.post("shopify", shopifyDelivery())).status).toBe(200);
    expect((await after.post("shopify", shopifyDelivery())).status).toBe(429);
    await second.settled();
    expect(await read(store, "shopify")).toMatchObject({
      receivingSince: AT.toISOString(),
      lastAcceptedAt: new Date(AT.getTime() + 20_000).toISOString(),
      lastRejectedAt: new Date(AT.getTime() + 20_000).toISOString(),
      lastRejectedReason: "rate_limited",
      last24h: counts(2, 2),
      rateWindow: { start: AT.toISOString(), count: 4 },
    });

    // A minute after the window opened, a third instance starts a new one.
    vi.setSystemTime(new Date(AT.getTime() + 60_000));
    const third = healthOf(store);
    const later = await start(["shopify"], SHOPIFY, third, { rateLimitPerMinute: 3 });
    expect((await later.post("shopify", shopifyDelivery())).status).toBe(200);
    await third.settled();
    expect((await read(store, "shopify"))?.rateWindow).toEqual({ start: new Date(AT.getTime() + 60_000).toISOString(), count: 1 });
  });

  it("starts a new window when the one kept opened later than now, as after the clock was set back", async () => {
    const store = new InMemoryWebhookHealthStore();
    await store.saveWebhookHealth({ organizationId: ORG, integration: "shopify", at: AT.toISOString(), rateWindow: { start: new Date(AT.getTime() + 30_000).toISOString(), count: 1 } });
    const health = healthOf(store);
    const app = await start(["shopify"], SHOPIFY, health, { rateLimitPerMinute: 1 });
    expect((await app.post("shopify", shopifyDelivery())).status).toBe(200);
    await health.settled();
    expect((await read(store, "shopify"))?.rateWindow).toEqual({ start: AT.toISOString(), count: 1 });
  });

  it("keeps the hourly early-sync cap: a new scheduler restored from the database caps the next ping", async () => {
    const client = await migratedDatabase();
    const store = new PostgresWebhookHealthStore(client);
    const scheduler = (health: WebhookHealth) => {
      const timers: (() => void)[] = [];
      const syncs: string[] = [];
      const s = createPingScheduler({
        syncEarly: (id) => (syncs.push(id), Promise.resolve()),
        debounceMs: 60_000,
        maxPerHour: 2,
        setTimer: (run) => timers.push(run),
        clearTimer: () => {},
        log: () => {},
        onStarted: (id, startTimes) => health.earlySyncStarted(id, startTimes),
      });
      return { s, syncs, fire: () => timers.splice(0).forEach((t) => t()) };
    };
    const first = healthOf(store);
    const a = scheduler(first);
    expect(a.s.ping("xero")).toBe("scheduled");
    a.fire();
    vi.setSystemTime(new Date(AT.getTime() + 120_000));
    expect(a.s.ping("xero")).toBe("scheduled");
    a.fire();
    expect(a.syncs).toEqual(["xero", "xero"]);
    expect(a.s.ping("xero")).toBe("capped");
    await first.settled();
    a.s.stop();

    // The restarted instance reads the start times back before taking pings.
    vi.setSystemTime(new Date(AT.getTime() + 600_000));
    const second = healthOf(store);
    const b = scheduler(second);
    expect(b.s.ping("quickbooks")).toBe("scheduled");
    for (const r of await second.load()) b.s.restore(r.integration, r.earlySyncs.map((t) => Date.parse(t)));
    expect(b.s.startedLastHour("xero")).toBe(2);
    expect(b.s.ping("xero")).toBe("capped");
    // An hour after the first early sync, a slot is free again.
    vi.setSystemTime(new Date(AT.getTime() + 3_600_000));
    expect(b.s.ping("xero")).toBe("scheduled");
    expect((await read(store, "xero"))?.last24h.earlySyncs).toBe(2);
  });

  it("restores start times only within the last hour and not in the future, and merges them with its own", () => {
    const now = AT.getTime();
    const s = createPingScheduler({ syncEarly: () => Promise.resolve(), debounceMs: 1, maxPerHour: 3, now: () => now, setTimer: () => 0, clearTimer: () => {}, log: () => {} });
    s.restore("xero", [now - 3_600_000, now - 3_599_999, now + 1, Number.NaN, now - 5]);
    expect(s.startedLastHour("xero")).toBe(2);
    s.restore("xero", [now - 5, now - 6]);
    expect(s.startedLastHour("xero")).toBe(3);
    expect(s.ping("xero")).toBe("capped");
  });

  it("goes on when telling delivery health of an early sync throws", () => {
    const timers: (() => void)[] = [];
    const syncs: string[] = [];
    const lines: Record<string, unknown>[] = [];
    const s = createPingScheduler({
      syncEarly: (id) => (syncs.push(id), Promise.resolve()),
      debounceMs: 1,
      maxPerHour: 3,
      setTimer: (run) => timers.push(run),
      clearTimer: () => {},
      log: (f) => lines.push(f),
      onStarted: () => {
        throw new Error("no");
      },
    });
    s.ping("xero");
    timers.splice(0).forEach((t) => t());
    expect(syncs).toEqual(["xero"]);
    expect(lines).toEqual([{ integration: "xero", outcome: "sync_started" }]);
    expect(s.startedLastHour("xero")).toBe(1);
  });
});

const catalog = (id: string, name: string): IntegrationStatus => ({ id, name, domain: "ecommerce", departments: ["sales"], access: "public_api", catalogStatus: "built", configured: true, missingSettings: [] }) as IntegrationStatus;

function sources(health: Pick<WebhookHealthStore, "readWebhookHealth"> | undefined, now = AT): ReadinessSources {
  const memory = new InMemoryStore();
  return {
    setup: {
      settings: null,
      webhooks: {
        shopify: { names: ["SHOPIFY_WEBHOOK_SECRET"], set: ["SHOPIFY_WEBHOOK_SECRET"], route: { status: "receiving" } },
        xero: { names: ["XERO_WEBHOOK_KEY"], set: ["XERO_WEBHOOK_KEY"], route: { status: "receiving", ping: true } },
      },
    },
    departmentsExplicit: true,
    syncIntervalMinutes: 60,
    selfHosted: false,
    memory,
    organizationId: ORG,
    timeZone: "America/Chicago",
    now,
    integrations: [catalog("shopify", "Shopify"), catalog("xero", "Xero")],
    enabledIntegrations: ["shopify", "xero"],
    skipped: [],
    syncStatus: [],
    reasoning: null,
    diagnostics: inMemoryDiagnostics(memory),
    departments: [],
    retentionDays: 30,
    supportKey: true,
    ...(health ? { webhookHealth: health } : {}),
  };
}

const DAY = 86_400_000;
const ago = (ms: number) => new Date(AT.getTime() - ms).toISOString();
const record = (extra: Partial<WebhookHealthRecord> = {}): WebhookHealthRecord => ({
  integration: "shopify",
  receivingSince: ago(30 * DAY),
  lastAcceptedAt: null,
  lastRejectedAt: null,
  lastRejectedReason: null,
  last24h: counts(0),
  rateWindow: null,
  earlySyncs: [],
  ...extra,
});
const fixed = (records: WebhookHealthRecord[]) => ({ readWebhookHealth: async () => records });

async function webhookCheck(records: WebhookHealthRecord[] | undefined, id = "shopify") {
  const report = await readReadiness(sources(records === undefined ? undefined : fixed(records)));
  const c = report.checks.find((x) => x.id === `connector.${id}.webhooks`)!;
  const cut = supportReadiness(report).checks.find((x) => x.id === `connector.${id}.webhooks`)!;
  return { ...c, support: cut.reason };
}

describe("readiness: webhook delivery health", () => {
  it("passes as before without delivery health, and says when the last delivery was accepted with it", async () => {
    expect(await webhookCheck(undefined)).toMatchObject({ status: "pass", reason: "Shopify's webhooks are taken at /v1/webhooks/shopify, each checked against its signature" });
    expect(await webhookCheck([record({ lastAcceptedAt: ago(3 * 3_600_000), last24h: counts(4) })])).toMatchObject({
      status: "pass",
      reason: "Shopify's webhooks are taken at /v1/webhooks/shopify, each checked against its signature; the last was accepted 3 hours ago",
      at: ago(3 * 3_600_000),
      ageHours: 3,
      nextStep: null,
    });
    // Newly set up, nothing yet: not a warning until the quiet days have passed.
    expect(await webhookCheck([record({ receivingSince: ago(DAY) })])).toMatchObject({ status: "pass", reason: expect.stringMatching(/; none has arrived yet$/) });
    expect(await webhookCheck([])).toMatchObject({ status: "pass", reason: expect.stringMatching(/; none has arrived yet$/) });
  });

  it(`warns when nothing has been accepted for more than ${READINESS_WEBHOOK_QUIET_DAYS} days, counting from setup when nothing ever was`, async () => {
    const quiet = READINESS_WEBHOOK_QUIET_DAYS * DAY;
    expect((await webhookCheck([record({ lastAcceptedAt: ago(quiet) })])).status).toBe("pass");
    const stale = await webhookCheck([record({ lastAcceptedAt: ago(quiet + 60_000) })]);
    expect(stale).toMatchObject({
      status: "warn",
      code: "quiet",
      reason: `no Shopify delivery has been accepted for more than ${READINESS_WEBHOOK_QUIET_DAYS} days; the last was ${READINESS_WEBHOOK_QUIET_DAYS} days ago; the scheduled sync still reads every change`,
      nextStep: "check that PUBLIC_BASE_URL/v1/webhooks/shopify is registered with Shopify, and that Shopify's own delivery log shows no failures",
      at: ago(quiet + 60_000),
    });
    expect(stale.support).toBe(SUPPORT_READINESS_PHRASES["connector.*.webhooks#quiet"]!.warn);
    expect((await webhookCheck([record({ receivingSince: ago(quiet) })])).status).toBe("pass");
    const never = await webhookCheck([record({ receivingSince: ago(quiet + 60_000) })]);
    expect(never).toMatchObject({ status: "warn", code: "quiet", reason: `no Shopify delivery has been accepted in the ${READINESS_WEBHOOK_QUIET_DAYS} days and more since the route started taking them; the scheduled sync still reads every change` });
    expect(never.at).toBeUndefined();
    // A ping integration says pings.
    const ping = await webhookCheck([record({ integration: "xero", lastAcceptedAt: ago(quiet + 60_000) })], "xero");
    expect(ping.reason).toMatch(/^no Xero ping has been accepted/);
  });

  it(`warns when at least ${READINESS_WEBHOOK_REJECTED_MIN} deliveries in the last 24 hours were all turned away, with what usually fixes each category`, async () => {
    const min = READINESS_WEBHOOK_REJECTED_MIN;
    expect((await webhookCheck([record({ lastAcceptedAt: ago(3_600_000), lastRejectedAt: ago(60_000), lastRejectedReason: "unauthorized", last24h: counts(0, min - 1) })])).status).toBe("pass");
    expect((await webhookCheck([record({ lastAcceptedAt: ago(3_600_000), lastRejectedAt: ago(60_000), lastRejectedReason: "unauthorized", last24h: counts(1, min + 10) })])).status).toBe("pass");
    const steps: Record<string, [string, RegExp]> = {
      unauthorized: ["unsigned or wrongly signed, which usually means a wrong signing secret", /^check that SHOPIFY_WEBHOOK_SECRET matches the secret in Shopify's webhook settings, then restart$/],
      too_large: ["too large to read", /^check which events Shopify sends/],
      rate_limited: ["over the per-minute limit", /WEBHOOK_RATE_LIMIT_PER_MINUTE/],
      processing_failed: ["signed correctly but couldn't be used", /^check the dead letters/],
    };
    for (const [reason, [what, step]] of Object.entries(steps)) {
      const c = await webhookCheck([record({ lastAcceptedAt: ago(3_600_000 * 30), lastRejectedAt: ago(60_000), lastRejectedReason: reason as never, last24h: counts(0, min) })]);
      expect(c, reason).toMatchObject({ status: "warn", code: `rejected_${reason}`, reason: `all ${min} of Shopify's deliveries in the last 24 hours were turned away, the last ${what}`, at: ago(60_000) });
      expect(c.nextStep, reason).toMatch(step);
      expect(c.support, reason).toBe(SUPPORT_READINESS_PHRASES[`connector.*.webhooks#rejected_${reason}`]!.warn);
    }
    // Turned away beats quiet; a ping integration says pings; with no category or signing setting named, it still reads.
    const ping = await webhookCheck([record({ integration: "xero", receivingSince: ago(30 * DAY), last24h: counts(0, 5, 0) })], "xero");
    expect(ping).toMatchObject({ status: "warn", code: "rejected_unauthorized", reason: "all 5 of Xero's pings in the last 24 hours were turned away, the last unsigned or wrongly signed, which usually means a wrong signing secret" });
    expect(ping.at).toBeUndefined();
    const report = await readReadiness({ ...sources(fixed([record({ last24h: counts(0, 3) })])), setup: { settings: null, webhooks: { shopify: { names: [], set: [], route: { status: "receiving" } } } } });
    expect(report.checks.find((c) => c.id === "connector.shopify.webhooks")?.nextStep).toBe("check that Shopify's signing setting matches the secret in Shopify's webhook settings, then restart");
  });

  it("still reports when delivery health can't be read, saying so", async () => {
    const report = await readReadiness(sources({ readWebhookHealth: () => Promise.reject(new Error("down")) }));
    expect(report.checks.find((c) => c.id === "connector.shopify.webhooks")).toMatchObject({ status: "pass", reason: expect.stringMatching(/; delivery health couldn't be read$/) });
  });

  it("uses the thresholds the docs give: seven quiet days, three turned away", () => {
    expect(READINESS_WEBHOOK_QUIET_DAYS).toBe(7);
    expect(READINESS_WEBHOOK_REJECTED_MIN).toBe(3);
  });

  it("gives the support key only fixed phrases, never a count, time, setting or id", () => {
    for (const [kind, phrases] of Object.entries(SUPPORT_READINESS_PHRASES).filter(([k]) => k.startsWith("connector.*.webhooks#"))) {
      for (const phrase of Object.values(phrases)) expect(phrase, kind).not.toMatch(/\d|_|SECRET|\/v1/);
    }
  });
});

describe("support status: webhook delivery health", () => {
  const options = (health: SupportStatusOptions["webhookHealth"]): SupportStatusOptions => ({
    instanceName: "Example Jewelers",
    version: "0.1.0",
    startedAt: AT,
    retentionDays: 30,
    departments: [],
    enabledIntegrations: ["shopify", "xero", "Xero Two"],
    diagnostics: inMemoryDiagnostics(new InMemoryStore()),
    now: () => AT,
    ...(health ? { webhookHealth: health } : {}),
  });

  it("shows each enabled integration's times, 24-hour counts and last category: nothing else", async () => {
    const store = new InMemoryWebhookHealthStore();
    const health = healthOf(store);
    await health.receiving(["shopify", "xero", "stripe"], new Date(ago(DAY)));
    health.record("shopify", "accepted");
    health.record("shopify", "unauthorized");
    health.record("shopify", "replay");
    health.rate("shopify", { start: AT.getTime(), count: 2 });
    health.record("xero", "ping");
    health.record("xero", "ping_replay");
    health.earlySyncStarted("xero", [AT.getTime()]);
    // Turned off since: not shown.
    health.record("stripe", "accepted");
    // Never in a real record (the table checks ids), but shown only as a label all the same.
    health.record("Xero Two", "accepted");
    await health.settled();
    const status = await supportStatus(ORG, options(store), []);
    expect(status.webhooks).toEqual([
      { id: "shopify", receivingSince: ago(DAY), lastAcceptedAt: AT.toISOString(), lastRejectedAt: AT.toISOString(), lastRejectedReason: "unauthorized", last24h: counts(2, 1, 0, 0, 1) },
      { id: "xero", receivingSince: ago(DAY), lastAcceptedAt: AT.toISOString(), lastRejectedAt: null, lastRejectedReason: null, last24h: counts(2, 0, 2, 1, 1) },
      { id: "other", receivingSince: null, lastAcceptedAt: AT.toISOString(), lastRejectedAt: null, lastRejectedReason: null, last24h: counts(1) },
    ]);
    // The rate window and early-sync times the instance keeps aren't shown.
    expect(JSON.stringify(status.webhooks)).not.toMatch(/rateWindow|"earlySyncs":\[/);
  });

  it("is null when not kept, or when it can't be read, and the rest of the status still stands", async () => {
    expect((await supportStatus(ORG, options(undefined), [])).webhooks).toBeNull();
    const status = await supportStatus(ORG, options({ readWebhookHealth: () => Promise.reject(new Error("down")) }), []);
    expect(status.webhooks).toBeNull();
    expect(status.instance.name).toBe("Example Jewelers");
  });
});
