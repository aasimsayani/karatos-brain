import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { squarePayment, wixContact, wixTestId, wooDates, wooOrder } from "@karatos/connector-testkit";
import { InMemoryStore, InMemoryWebhookReplayStore, type WebhookReplayDigest, type WebhookReplayStore } from "@karatos/core";
import { loadMigrations, migrate, PostgresWebhookHealthStore, PostgresWebhookReplayStore, type SqlClient } from "@karatos/store-postgres";
import { SQUARE_REPLAY_WINDOW_MS, WIX_REPLAY_WINDOW_MS, WOOCOMMERCE_REPLAY_WINDOW_MS, BIGCOMMERCE_REPLAY_GUARD_MS, CLOVER_REPLAY_GUARD_MS } from "@karatos/connectors";
import { createBrainApp, createInstancePipeline, createWebhookHealth, createWebhookReplay, instanceWebhooks, StaticDocumentationSource, type BrainWebhookSettings } from "../src/index.js";
import { FACTORIES } from "../src/connectors/index.js";

/** Replay guards that last across a restart: what is kept, how a replay is answered and counted, and failing open. */

const ORG = "example-jewelers";
const KEY = "k".repeat(40);
const BASE = "https://brain.example.test";
const REF_KEY = "c".repeat(64);
// Secrets are assembled at runtime so no secret-shaped string sits in the repository.
const secret = (name: string) => [name, "test", "0".repeat(24)].join("-");
const hmac = (key: string | Buffer, ...parts: (string | Buffer)[]) => {
  const mac = createHmac("sha256", key);
  for (const p of parts) mac.update(p);
  return mac.digest();
};
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const guid = (c: string) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const { publicKey: wixPublic, privateKey: wixPrivate } = generateKeyPairSync("rsa", { modulusLength: 2048 });

interface Signed {
  body: string;
  headers: Record<string, string>;
}

interface ReplayCase {
  id: string;
  env: Record<string, string>;
  at: Date;
  /** The id the guard takes, as the vendor sent it. */
  deliveryId: string;
  delivery: (id?: string) => Signed;
}

const SQUARE_EVENT = "00000000-0000-4000-8000-0000000000a1";
const WIX_EVENT = wixTestId("beef", 7);
const WOO_DELIVERY = "d1abc0042";

const CASES: ReplayCase[] = [
  {
    id: "square",
    env: { CUSTOMER_REF_KEY: REF_KEY, SQUARE_ACCESS_TOKEN: "sq-test-token", SQUARE_WEBHOOK_SIGNATURE_KEY: secret("sqkey"), PUBLIC_BASE_URL: BASE },
    at: new Date("2026-01-19T12:00:30Z"),
    deliveryId: SQUARE_EVENT,
    delivery(id = SQUARE_EVENT) {
      const payment = squarePayment.one();
      const body = JSON.stringify({ merchant_id: "MTEST0001", type: "payment.updated", event_id: id, created_at: "2026-01-19T12:00:00Z", data: { type: "payment", id: String(payment.id), object: { payment } } });
      return { body, headers: { "x-square-hmacsha256-signature": hmac(this.env.SQUARE_WEBHOOK_SIGNATURE_KEY!, `${BASE}/v1/webhooks/square`, body).toString("base64") } };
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
    deliveryId: WIX_EVENT,
    delivery(id = WIX_EVENT) {
      const contact = wixContact.one();
      const seconds = this.at.getTime() / 1000;
      const inner = { id, entityFqdn: "wix.contacts.v4.contact", slug: "created", entityId: contact.id, eventTime: "2026-01-19T23:59:00.000Z", createdEvent: { entity: contact } };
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
    deliveryId: WOO_DELIVERY,
    delivery(id = WOO_DELIVERY) {
      const body = JSON.stringify(wooOrder.one(wooDates("date_modified", "2026-01-01T05:00:00Z")));
      return { body, headers: { "x-wc-webhook-signature": hmac(this.env.WOOCOMMERCE_WEBHOOK_SECRET!, body).toString("base64"), "x-wc-webhook-topic": "order.updated", "x-wc-webhook-delivery-id": id } };
    },
  },
];
const caseOf = (id: string) => CASES.find((c) => c.id === id)!;

/** Every setting a connector's sync needs, as placeholders: a ping never builds the connector. */
const syncSettings = (id: string, extra: Record<string, string> = {}): Record<string, string> => ({
  ...Object.fromEntries(FACTORIES[id]!.needs({}).map((n) => [n, `placeholder-${n.toLowerCase()}`])),
  ...extra,
});
const STORE_HASH = "abc123";
const MERCHANT = "MERCHANTAB12C";
const PING_AT = new Date("2026-12-01T12:00:00Z");
const PINGS: Record<string, { env: Record<string, string>; ping: () => Signed }> = {
  bigcommerce: {
    env: syncSettings("bigcommerce", { BIGCOMMERCE_STORE_HASH: STORE_HASH, BIGCOMMERCE_WEBHOOK_SECRET: "w".repeat(40) }),
    ping: () => ({
      body: JSON.stringify({ scope: "store/order/updated", producer: `stores/${STORE_HASH}`, hash: "a1".repeat(20), created_at: Math.floor(PING_AT.getTime() / 1000) - 30, data: { type: "order", id: 101 } }),
      headers: { "x-karatos-webhook-secret": "w".repeat(40) },
    }),
  },
  clover: {
    env: syncSettings("clover", { CLOVER_MERCHANT_ID: MERCHANT, CLOVER_APP_ID: "APPID0000TEST", CLOVER_WEBHOOK_AUTH_CODE: guid("c") }),
    ping: () => ({
      body: JSON.stringify({ appId: "APPID0000TEST", merchants: { [MERCHANT]: [{ objectId: "O:ORDERAB12CDEF", type: "UPDATE", ts: PING_AT.getTime() - 1000 }] } }),
      headers: { "x-clover-auth": guid("c") },
    }),
  },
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

/** A replay store whose reads and writes can be made to fail, with messages that must never reach a log. */
class FlakyReplayStore implements WebhookReplayStore {
  readonly inner = new InMemoryWebhookReplayStore();
  failRead = false;
  failWrite = false;
  reads = 0;
  readonly saves: { integration: string; digests: WebhookReplayDigest[]; max: number | undefined }[] = [];
  async saveWebhookReplays(organizationId: string, integration: string, digests: readonly WebhookReplayDigest[], now: string, max?: number) {
    this.saves.push({ integration, digests: [...digests], max });
    if (this.failWrite) throw new TypeError("write failed at db.example.test with a password");
    return this.inner.saveWebhookReplays(organizationId, integration, digests, now, max);
  }
  async readWebhookReplays(organizationId: string, now: Date) {
    this.reads++;
    if (this.failRead) throw new RangeError("read failed at db.example.test with a password");
    return this.inner.readWebhookReplays(organizationId, now);
  }
}

let servers: Server[] = [];
let logs: Record<string, unknown>[] = [];
const clientFetch = globalThis.fetch;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  logs = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

/** One run of the instance: a new app, pipeline, health and replay guards, over the stores given. */
async function start(enabled: string[], env: Record<string, string>, stores: { replay?: WebhookReplayStore; db?: SqlClient }, extra: Partial<BrainWebhookSettings> = {}) {
  const memory = new InMemoryStore();
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [] });
  const log = (fields: Record<string, unknown>) => logs.push(fields);
  const replay = stores.replay ? createWebhookReplay({ store: stores.replay, organizationId: ORG, secret: KEY, log }) : undefined;
  const health = stores.db ? createWebhookHealth({ store: new PostgresWebhookHealthStore(stores.db), organizationId: ORG, log }) : undefined;
  const { receivers } = instanceWebhooks(enabled, env, { memory, organizationId: ORG }, replay);
  const server = createServer(
    createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, webhooks: { receivers, publicBaseUrl: BASE, log, ...(health ? { health } : {}), ...extra } }),
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (id: string, signed: Signed) => {
    const res = await clientFetch(`${base}/v1/webhooks/${id}`, { method: "POST", headers: { "content-type": "application/json", ...signed.headers }, body: signed.body });
    return { status: res.status, body: await res.json() };
  };
  const settled = async () => {
    await replay?.settled();
    await health?.settled();
  };
  const stop = async () => {
    await settled();
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  };
  return { memory, post, settled, stop };
}

const routeLogs = (id: string) => logs.filter((l) => l.integration === id && typeof l.status === "number").map((l) => l.outcome);
const eventCount = async (memory: InMemoryStore) => memory.events.filter((e) => e.organizationId === ORG).length;
const healthOf = async (db: SqlClient, id: string) => (await new PostgresWebhookHealthStore(db).readWebhookHealth(ORG, new Date())).find((r) => r.integration === id);

describe("replay guards across a restart", () => {
  it.each(["square", "wix", "woocommerce"])("answers and counts a replayed %s delivery after a restart as it did before", async (id) => {
    const c = caseOf(id);
    vi.setSystemTime(c.at);
    const db = await migratedDatabase();
    const signed = c.delivery();

    const first = await start([id], c.env, { replay: new PostgresWebhookReplayStore(db), db });
    expect(await first.post(id, signed)).toEqual({ status: 200, body: { received: true } });
    const stored = await eventCount(first.memory);
    expect(stored).toBeGreaterThan(0);
    expect(await first.post(id, signed)).toEqual({ status: 200, body: { received: true } });
    expect(routeLogs(id)).toEqual(["accepted", "replay"]);
    await first.stop();

    // A restart: a new app, guards and health over the same database, and an empty pipeline.
    const second = await start([id], c.env, { replay: new PostgresWebhookReplayStore(db), db });
    expect(await second.post(id, signed)).toEqual({ status: 200, body: { received: true } });
    expect(routeLogs(id)).toEqual(["accepted", "replay", "replay"]);
    expect(await eventCount(second.memory)).toBe(0);
    // A delivery the guard hasn't taken is still processed.
    const fresh = c.delivery(id === "wix" ? wixTestId("beef", 8) : id === "square" ? "00000000-0000-4000-8000-0000000000a2" : "d1abc0043");
    expect((await second.post(id, fresh)).status).toBe(200);
    expect(routeLogs(id).at(-1)).toBe("accepted");
    expect(await eventCount(second.memory)).toBeGreaterThan(0);
    await second.settled();

    // Health counts each replay as accepted and as a replay.
    expect((await healthOf(db, id))?.last24h).toEqual({ accepted: 4, rejected: 0, pings: 0, earlySyncs: 0, replays: 2 });
    // The table keeps a digest per delivery, never the id the vendor sent.
    const { rows } = await db.query<{ integration: string; digest: string; expires_at: Date }>("select integration, digest, expires_at from webhook_replays order by expires_at");
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.integration === id && /^[0-9a-f]{64}$/.test(r.digest))).toBe(true);
    const dump = JSON.stringify(rows);
    for (const raw of [c.deliveryId, c.deliveryId.toLowerCase(), createHash("sha256").update(c.deliveryId).digest("hex")]) expect(dump).not.toContain(raw);
    // Kept for the vendor's own window.
    const window = { square: SQUARE_REPLAY_WINDOW_MS, wix: WIX_REPLAY_WINDOW_MS, woocommerce: WOOCOMMERCE_REPLAY_WINDOW_MS }[id]!;
    expect(new Date(rows[0]!.expires_at).getTime()).toBe(c.at.getTime() + window);
  });

  it("without a lasting store, a replay after a restart is processed again (the limit this guards)", async () => {
    const c = caseOf("square");
    vi.setSystemTime(c.at);
    const signed = c.delivery();
    const first = await start(["square"], c.env, {});
    await first.post("square", signed);
    expect((await first.post("square", signed)).status).toBe(200);
    await first.stop();
    const second = await start(["square"], c.env, {});
    await second.post("square", signed);
    expect(routeLogs("square")).toEqual(["accepted", "replay", "accepted"]);
    expect(await eventCount(second.memory)).toBeGreaterThan(0);
  });

  it("takes a WooCommerce delivery without a readable id as already seen, either side of a restart", async () => {
    const c = caseOf("woocommerce");
    vi.setSystemTime(c.at);
    const store = new InMemoryWebhookReplayStore();
    const app = await start(["woocommerce"], c.env, { replay: store });
    const signed = c.delivery();
    const { "x-wc-webhook-delivery-id": _, ...headers } = signed.headers;
    await app.post("woocommerce", { body: signed.body, headers });
    await app.post("woocommerce", c.delivery("not a delivery id"));
    expect(routeLogs("woocommerce")).toEqual(["replay", "replay"]);
    expect(await eventCount(app.memory)).toBe(0);
    await app.settled();
    expect(await store.readWebhookReplays(ORG, new Date())).toEqual([]);
  });

  it("takes Wix event ids in either case as the same event", async () => {
    const c = caseOf("wix");
    vi.setSystemTime(c.at);
    const store = new InMemoryWebhookReplayStore();
    const first = await start(["wix"], c.env, { replay: store });
    await first.post("wix", c.delivery(WIX_EVENT));
    await first.stop();
    const second = await start(["wix"], c.env, { replay: store });
    await second.post("wix", c.delivery(WIX_EVENT.toUpperCase()));
    expect(routeLogs("wix")).toEqual(["accepted", "replay"]);
  });

  it.each(["bigcommerce", "clover"])("runs no early sync for a %s ping replayed after a restart, and counts it as a replayed ping", async (id) => {
    vi.setSystemTime(PING_AT);
    const db = await migratedDatabase();
    const { env, ping } = PINGS[id]!;
    const onPing = vi.fn(() => "scheduled" as const);
    const first = await start([id], env, { replay: new PostgresWebhookReplayStore(db), db }, { onPing });
    expect((await first.post(id, ping())).status).toBe(200);
    expect((await first.post(id, ping())).status).toBe(200);
    expect(onPing).toHaveBeenCalledTimes(1);
    await first.stop();
    const second = await start([id], env, { replay: new PostgresWebhookReplayStore(db), db }, { onPing });
    expect((await second.post(id, ping())).status).toBe(200);
    expect(onPing).toHaveBeenCalledTimes(1);
    expect(routeLogs(id)).toEqual(["ping_scheduled", "ping_replay", "ping_replay"]);
    await second.settled();
    expect((await healthOf(db, id))?.last24h).toEqual({ accepted: 3, rejected: 0, pings: 3, earlySyncs: 0, replays: 2 });
    const { rows } = await db.query<{ expires_at: Date }>("select expires_at from webhook_replays where integration = $1", [id]);
    expect(rows.map((r) => new Date(r.expires_at).getTime())).toEqual([PING_AT.getTime() + (id === "bigcommerce" ? BIGCOMMERCE_REPLAY_GUARD_MS : CLOVER_REPLAY_GUARD_MS)]);
  });

  it("answers a fresh delivery the same when the store can't be read or written, logging only the error class", async () => {
    const c = caseOf("square");
    vi.setSystemTime(c.at);
    const store = new FlakyReplayStore();
    store.failRead = true;
    store.failWrite = true;
    const app = await start(["square"], c.env, { replay: store });
    const signed = c.delivery();
    expect(await app.post("square", signed)).toEqual({ status: 200, body: { received: true } });
    expect(await eventCount(app.memory)).toBeGreaterThan(0);
    // The guard goes on in memory.
    expect(await app.post("square", signed)).toEqual({ status: 200, body: { received: true } });
    await app.settled();
    expect(routeLogs("square")).toEqual(["accepted", "replay"]);
    const failures = logs.filter((l) => typeof l.outcome === "string" && (l.outcome as string).startsWith("replay_"));
    expect(failures).toEqual([
      { outcome: "replay_read_failed", error: "RangeError" },
      { integration: "square", outcome: "replay_write_failed", error: "TypeError" },
    ]);
    expect(JSON.stringify(logs)).not.toMatch(/password|example\.test|00000000-0000/);
  });
});

describe("the lasting replay guard", () => {
  const NOW = new Date("2026-12-18T12:00:00.000Z");
  const T = NOW.getTime();
  const make = (store: WebhookReplayStore, extra: { secret?: string; maxPerIntegration?: number; retryReadMs?: number; now?: () => Date } = {}) =>
    createWebhookReplay({ store, organizationId: ORG, secret: extra.secret ?? KEY, log: (f) => logs.push(f), now: extra.now ?? (() => NOW), ...extra });

  it("needs a secret to key the digests", () => {
    expect(() => createWebhookReplay({ store: new InMemoryWebhookReplayStore(), organizationId: ORG, secret: "" })).toThrow(/key/);
  });

  it("takes an id once while it is remembered, per integration, and again once its window has passed", async () => {
    const r = make(new InMemoryWebhookReplayStore());
    const square = r.guard("square", 1000);
    expect(square.firstDelivery("evt-1", T)).toBe(true);
    expect(square.firstDelivery("evt-1", T + 999)).toBe(false);
    // The same id under another integration is another delivery.
    expect(r.guard("wix", 1000).firstDelivery("evt-1", T)).toBe(true);
    expect(square.firstDelivery("evt-2", T)).toBe(true);
    expect(square.firstDelivery("evt-1", T + 1000)).toBe(true);
    expect(square.firstDelivery("evt-1", T + 1500)).toBe(false);
    await r.settled();
  });

  it("keeps an HMAC of the integration and id under a key derived from the secret, and nothing else", async () => {
    const store = new InMemoryWebhookReplayStore();
    const r = make(store);
    r.guard("square", 60_000).firstDelivery("evt-1", T);
    await r.settled();
    const key = createHmac("sha256", KEY).update("karatos webhook replay guard v1").digest();
    expect(await store.readWebhookReplays(ORG, NOW)).toEqual([
      { integration: "square", digest: createHmac("sha256", key).update("square\nevt-1").digest("hex"), expiresAt: new Date(T + 60_000).toISOString() },
    ]);
    // Under another secret the same id is another digest, so what was kept is not recognized.
    const other = make(store, { secret: "another-secret-value" });
    await other.ready();
    expect(other.guard("square", 60_000).firstDelivery("evt-1", T + 1)).toBe(true);
    // Under the same secret it is.
    const same = make(store);
    await same.ready();
    expect(same.guard("square", 60_000).firstDelivery("evt-1", T + 1)).toBe(false);
  });

  it("gathers what is taken while a write is under way into the next write, one write at a time per integration", async () => {
    const store = new FlakyReplayStore();
    const r = make(store);
    const g = r.guard("square", 60_000);
    g.firstDelivery("a", T);
    g.firstDelivery("b", T);
    await Promise.resolve();
    g.firstDelivery("c", T);
    g.firstDelivery("c", T);
    await r.settled();
    expect(store.saves.map((s) => s.digests.length)).toEqual([2, 1]);
    expect(store.saves.every((s) => s.integration === "square" && s.max === 10_000)).toBe(true);
    // A replay writes nothing.
    g.firstDelivery("a", T + 1);
    await r.settled();
    expect(store.saves).toHaveLength(2);
  });

  it("reads back once, sharing a read under way, and restores only what hasn't expired", async () => {
    const store = new FlakyReplayStore();
    let now = NOW;
    const before = make(store, { now: () => now });
    before.guard("square", 1000).firstDelivery("short", T);
    before.guard("square", 60_000).firstDelivery("long", T);
    await before.settled();
    now = new Date(T + 2000);
    const after = make(store, { now: () => now });
    await Promise.all([after.ready(), after.ready()]);
    await after.ready();
    expect(store.reads).toBe(1);
    expect(after.guard("square", 60_000).firstDelivery("long", T + 2000)).toBe(false);
    expect(after.guard("square", 60_000).firstDelivery("short", T + 2000)).toBe(true);
  });

  it("after a failed read, tries again on a later delivery but no more often than retryReadMs", async () => {
    const store = new FlakyReplayStore();
    const seed = make(store);
    seed.guard("square", 3_600_000).firstDelivery("evt-1", T);
    await seed.settled();
    let now = NOW;
    store.failRead = true;
    const r = make(store, { now: () => now, retryReadMs: 1000 });
    await r.ready();
    expect(store.reads).toBe(1);
    now = new Date(T + 999);
    await r.ready();
    expect(store.reads).toBe(1);
    store.failRead = false;
    now = new Date(T + 1000);
    await r.ready();
    expect(store.reads).toBe(2);
    expect(r.guard("square", 3_600_000).firstDelivery("evt-1", T + 1000)).toBe(false);
    expect(logs).toEqual([{ outcome: "replay_read_failed", error: "RangeError" }]);
  });

  it("retries a failed read after a minute by default", async () => {
    const store = new FlakyReplayStore();
    store.failRead = true;
    let now = NOW;
    const r = make(store, { now: () => now });
    await r.ready();
    now = new Date(T + 59_999);
    await r.ready();
    expect(store.reads).toBe(1);
    now = new Date(T + 60_000);
    await r.ready();
    expect(store.reads).toBe(2);
  });

  it("keeps at most maxPerIntegration in memory, forgetting the oldest taken first", async () => {
    const r = make(new InMemoryWebhookReplayStore(), { maxPerIntegration: 2 });
    const g = r.guard("square", 60_000);
    expect(g.firstDelivery("a", T)).toBe(true);
    expect(g.firstDelivery("b", T + 1)).toBe(true);
    expect(g.firstDelivery("c", T + 2)).toBe(true);
    expect(g.firstDelivery("c", T + 3)).toBe(false);
    expect(g.firstDelivery("b", T + 3)).toBe(false);
    // "a" was forgotten to make room.
    expect(g.firstDelivery("a", T + 4)).toBe(true);
    await r.settled();
  });

  it("drops expired ids before forgetting live ones", async () => {
    const r = make(new InMemoryWebhookReplayStore(), { maxPerIntegration: 2 });
    const g = r.guard("square", 1000);
    const long = r.guard("square", 60_000);
    expect(long.firstDelivery("keep", T)).toBe(true);
    expect(g.firstDelivery("short", T)).toBe(true);
    // "short" has expired, so taking a third forgets it rather than "keep".
    expect(g.firstDelivery("third", T + 1000)).toBe(true);
    expect(long.firstDelivery("keep", T + 1001)).toBe(false);
    await r.settled();
  });
});
