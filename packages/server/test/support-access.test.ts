import { randomBytes } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryDashboardStore, InMemoryStore, InMemoryWorkStore, type IntegrationStatus, type Reasoner } from "@karatos/core";
import { storeHours } from "@karatos/retail";
import {
  brainRoutes,
  createBrainApp,
  inMemoryDiagnostics,
  instanceLimits,
  loadInstanceConfig,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
  type BrainAppOptions,
  type DocSearchStatus,
  type FileSearchStatus,
  type SupportStatusOptions,
  type SyncStatus,
} from "../src/index.js";

const ORG = "example-jewelers";
// Built at runtime so no key-shaped literal sits in the repository. The letter prefix keeps an upper-cased copy different.
const newKey = (prefix: string) => `${prefix}${randomBytes(32).toString("hex")}`;
const INSTANCE_KEY = newKey("i");
const SUPPORT_KEY = newKey("s");

/** The only routes the support key may reach, besides /healthz. */
const SUPPORT_ROUTES = ["GET /v1/integrations", "GET /v1/support/status"];

const NOW = new Date("2026-11-12T15:30:00Z");
/** The store tuned four limits, and gave one jeweler (named like the seeded customer) a rate of their own. */
const LIMITS = instanceLimits(
  loadInstanceConfig({
    INSTANCE_NAME: "Example Jewelers",
    ORGANIZATION_ID: ORG,
    INSTANCE_API_KEY: "b".repeat(64),
    SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres",
    VIP_LAPSED_DAYS: "200",
    CASH_DEPOSIT_LAG_DAYS: "5",
    CUSTOM_ORDER_AT_RISK_DAYS: "10",
    APPRAISAL_UPDATE_YEARS: "2",
    BENCH_LABOR_RATE: "50, Zephyrine=81",
  }),
);
const DOC_SEARCH_STATUS: DocSearchStatus = {
  embedder: "local-hash-v1",
  syncing: false,
  lastSync: { outcome: "succeeded", startedAt: "2026-11-12T13:00:01.000Z", finishedAt: "2026-11-12T13:00:02.000Z", result: { documents: 3, unchanged: 1, saved: 2, removed: 0, chunks: 9, embedded: 4, reused: 5 }, error: null },
};
const FILE_SEARCH_STATUS: FileSearchStatus = {
  embedder: "local-hash-v1",
  syncing: false,
  exclusions: 1,
  content: ["dropbox"],
  lastSync: {
    outcome: "succeeded",
    startedAt: "2026-11-12T13:00:03.000Z",
    finishedAt: "2026-11-12T13:00:04.000Z",
    counts: { events: 12, cleared: 0, files: 4, bySystem: { dropbox: 3, notion: 1 }, saved: 4, unchanged: 0, dropped: 0, held: 0, removed: 1, excluded: 2, skipped: 3, passages: 4, embedded: 4, reused: 0,
      content: { files: 2, fetched: 1, unchanged: 1, tooLarge: 0, failed: 0, givenUp: 0, deferred: 0, dropped: 0, bytes: 120, pages: 0, checked: 0, passedOver: 0, rows: 0, databasesSkipped: 0, lookups: 0, partial: 0 } },
    error: null,
  },
};
const STARTED = new Date("2026-11-12T13:00:00Z");

const reasoner: Reasoner = {
  name: "never-runs",
  reason: () => {
    throw new Error("reasoning must not run for the support key");
  },
};

const integrations: IntegrationStatus[] = [
  { id: "shopify", name: "Shopify", domain: "ecommerce", departments: ["sales"], access: "public_api", catalogStatus: "built", configured: false, missingSettings: ["SHOPIFY_SHOP_DOMAIN", "SHOPIFY_ADMIN_ACCESS_TOKEN"] },
  { id: "stripe", name: "Stripe", domain: "financial", departments: ["finance"], access: "public_api", catalogStatus: "built", configured: true, missingSettings: [] },
  { id: "gia", name: "GIA", domain: "inventory", departments: ["inventory"], access: "public_api", catalogStatus: "built", configured: true, missingSettings: [] },
] as IntegrationStatus[];

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

type Omitted = "supportApiKey" | "support";

function appOptions(memory: InMemoryStore, overrides: Partial<BrainAppOptions> = {}, syncStatus: SyncStatus[] = [], omit: Omitted[] = []): BrainAppOptions {
  const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [reasoner], documentation: new StaticDocumentationSource(["doc_arch"]) });
  const support: SupportStatusOptions = {
    instanceName: "Example Jewelers",
    version: "0.1.0",
    startedAt: STARTED,
    retentionDays: 30,
    settings: { storeHours: storeHours("America/Chicago", "mon-fri 10:00-18:00; sat 10:00-17:00; sun closed", "2026-12-25"), awaitingReplyHours: 6 },
    limits: LIMITS,
    departments: ["sales", "inventory"],
    enabledIntegrations: ["stripe", "shopify"],
    skipped: [{ id: "shopify", reason: "missing SHOPIFY_SHOP_DOMAIN, SHOPIFY_ADMIN_ACCESS_TOKEN" }],
    syncStatus: () => syncStatus,
    reasoning: () => ({
      scheduled: true,
      intervalMinutes: 60,
      lastRun: { trigger: "sync", outcome: "succeeded", startedAt: "2026-11-12T15:00:05.000Z", finishedAt: "2026-11-12T15:00:06.000Z", recommendations: 4, measured: 1, error: null },
      lastSucceededAt: "2026-11-12T15:00:06.000Z",
      consecutiveFailures: 0,
    }),
    docSearch: () => (DOC_SEARCH_STATUS),
    fileSearch: () => FILE_SEARCH_STATUS,
    diagnostics: inMemoryDiagnostics(memory, ["0001_core_schema.sql", "0002_ingestion.sql"]),
    now: () => NOW,
  };
  const options: BrainAppOptions = { pipeline, memory, organizationId: ORG, apiKey: INSTANCE_KEY, supportApiKey: SUPPORT_KEY, integrations, support, ...overrides };
  for (const name of omit) delete options[name];
  return options;
}

async function start(overrides: Partial<BrainAppOptions> = {}, syncStatus: SyncStatus[] = [], omit: Omitted[] = []) {
  const memory = new InMemoryStore();
  // Sessions and tasks are set up, so a route the support key reached would have something to change.
  const work = new InMemoryWorkStore();
  // Dashboards too, so a dashboards route the support key reached could save or change one.
  const dashboards = new InMemoryDashboardStore();
  server = createServer(createBrainApp(appOptions(memory, { work: { store: work }, dashboards: { store: dashboards, departments: ["sales"] }, ...overrides }, syncStatus, omit)));
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit & { auth?: string | false } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (init.auth !== false) headers.authorization = `Bearer ${init.auth ?? INSTANCE_KEY}`;
    return fetch(base + path, { ...init, headers });
  };
  return { memory, work, dashboards, call, base };
}

/** A concrete path for a route's pattern: each captured segment becomes "abc". */
function samplePath(pattern: RegExp): string {
  const path = pattern.source.replace(/^\^/, "").replace(/\$$/, "").replace(/\([^)]*\)/g, "abc").replace(/\\\//g, "/").replace(/\\\./g, ".");
  expect(pattern.test(path), `sample for ${pattern.source}`).toBe(true);
  return path;
}

const table = () => brainRoutes(appOptions(new InMemoryStore())).map((r) => ({ name: `${r.method} ${samplePath(r.pattern)}`, method: r.method, path: samplePath(r.pattern), access: r.access }));

const validEvent = {
  id: "evt_1",
  source: "manual",
  type: "order.created",
  occurredAt: "2026-11-12T12:00:00Z",
  receivedAt: "2026-11-12T12:00:01Z",
  idempotencyKey: "order-1",
  payload: { orderId: "1" },
};

describe("support access: which routes the support key reaches", () => {
  it("marks exactly the diagnostic routes as open to the support key", () => {
    expect(table().filter((r) => r.access === "support").map((r) => r.name).sort()).toEqual(SUPPORT_ROUTES);
    expect(table().length).toBeGreaterThan(SUPPORT_ROUTES.length);
    // Documentation search reads docs, not business data, but stays with the instance key like every route that isn't diagnostic.
    expect(table().find((r) => r.name === "GET /v1/docs/search")).toMatchObject({ access: "instance" });
    // The same route searches the business's own files with ?corpus=files or all: business data, so never the support key.
    const search = brainRoutes(appOptions(new InMemoryStore())).filter((r) => r.pattern.test("/v1/docs/search"));
    expect(search.map((r) => [r.method, r.access])).toEqual([["GET", "instance"]]);
    // Threshold suggestions are worked out from the store's own customers, sales, repairs and bench jobs: business data, so never the support key.
    expect(table().find((r) => r.name === "GET /v1/thresholds/suggestions")).toMatchObject({ access: "instance" });
    // The readiness report carries which kinds of business records are stored and when, threshold suggestions worked
    // out from them and the last verification's outcome: the instance key's alone. Support status has the rest, and with
    // ?readiness=1 a summary of it: each check's id, status and a fixed phrase, on the route the support key already reads.
    expect(table().find((r) => r.name === "GET /v1/readiness")).toMatchObject({ access: "instance" });
  });

  it("turns the support key down on threshold suggestions, before reading any history", async () => {
    const read: string[] = [];
    const thresholds = { storeHours: storeHours("America/Chicago") };
    const { call, memory } = await start({ thresholds });
    const recentSignals = memory.recentSignals.bind(memory);
    memory.recentSignals = async (org, limit, kinds) => (read.push(org), recentSignals(org, limit, kinds));
    const res = await call("/v1/thresholds/suggestions", { auth: SUPPORT_KEY });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(read).toEqual([]);
    expect((await call("/v1/thresholds/suggestions", { auth: INSTANCE_KEY })).status).toBe(200);
    // One read each for replies, bench work, stock, customers, finance, leads, custom quotes and gift card redemptions.
    expect(read).toEqual([ORG, ORG, ORG, ORG, ORG, ORG, ORG, ORG]);
  });

  it("turns the support key down on a search of the business's files, before searching", async () => {
    const searched: string[] = [];
    const files = { embedder: "local-hash-v1", search: async (q: string) => (searched.push(q), []) };
    const { call } = await start({ files, docs: { embedder: "local-hash-v1", search: async (q: string) => (searched.push(q), []) } });
    for (const corpus of ["files", "all", "docs"]) {
      const res = await call(`/v1/docs/search?q=payroll&corpus=${corpus}`, { auth: SUPPORT_KEY });
      expect(res.status, corpus).toBe(403);
      expect(await res.json()).toEqual({ error: SUPPORT_KEY_REFUSAL });
    }
    expect(searched).toEqual([]);
    expect((await call("/v1/docs/search?q=payroll&corpus=files", { auth: INSTANCE_KEY })).status).toBe(200);
    expect(searched).toEqual(["payroll"]);
  });

  it("reaches /healthz and each diagnostic route", async () => {
    const { call } = await start();
    expect((await call("/healthz", { auth: SUPPORT_KEY })).status).toBe(200);
    for (const route of table().filter((r) => r.access === "support")) {
      expect((await call(route.path, { method: route.method, auth: SUPPORT_KEY })).status, route.name).toBe(200);
    }
  });

  it("is turned down with 403 on every other route in the table, before the route does anything", async () => {
    const { call, memory, work, dashboards } = await start();
    const others = table().filter((r) => r.access !== "support");
    for (const route of others) {
      const res = await call(route.path, { method: route.method, auth: SUPPORT_KEY, ...(route.method === "POST" ? { body: JSON.stringify(validEvent) } : {}) });
      expect(res.status, route.name).toBe(403);
      expect(await res.json(), route.name).toEqual({ error: SUPPORT_KEY_REFUSAL });
    }
    // Nothing was ingested, dead-lettered, reasoned over or recorded.
    expect(memory.events).toEqual([]);
    expect(memory.deadLetters).toEqual([]);
    expect(memory.reasoningRuns).toEqual([]);
    expect(memory.feedback).toEqual([]);
    expect(memory.valueResults).toEqual([]);
    // No session or task was made, claimed or changed, and nothing reached their audit trail.
    expect(others.some((r) => r.name === "POST /v1/sessions") && others.some((r) => r.name === "POST /v1/tasks/claim")).toBe(true);
    expect([work.sessions.size, work.tasks.size, work.audit.length]).toEqual([0, 0, 0]);
    // Every dashboards route is the instance key's alone, and none saved, changed or deleted a dashboard.
    const dashboardRoutes = table().filter((r) => r.path.startsWith("/v1/dashboards") || r.path.startsWith("/v1/views"));
    expect(dashboardRoutes.map((r) => r.name).sort()).toEqual([
      "DELETE /v1/dashboards/abc",
      "GET /v1/dashboards",
      "GET /v1/dashboards/abc",
      "GET /v1/views/catalog",
      "PATCH /v1/dashboards/abc",
      "POST /v1/dashboards",
      "POST /v1/dashboards/abc/refresh",
      "POST /v1/views",
      "POST /v1/views/evaluate",
    ]);
    expect(dashboardRoutes.every((r) => r.access === "instance")).toBe(true);
    expect(dashboards.dashboards.size).toBe(0);
  });

  it("turns the support key down without waiting for the request body", async () => {
    const { base, memory } = await start();
    // The body is announced but never finished: an answer can only come if nothing reads it.
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/v1/events`, { method: "POST", headers: { authorization: `Bearer ${SUPPORT_KEY}`, "content-type": "application/json", "content-length": "1000" } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
        req.destroy();
      });
      req.on("error", reject);
      req.write("{");
    });
    expect(status).toBe(403);
    expect(memory.events).toEqual([]);
  });

  it("names what the support key can reach when it turns a request down", async () => {
    const { call } = await start();
    const body = (await (await call("/v1/recommendations", { auth: SUPPORT_KEY })).json()) as { error: string };
    expect(body.error).toBe(SUPPORT_KEY_REFUSAL);
    for (const route of ["GET /healthz", ...SUPPORT_ROUTES]) expect(body.error).toContain(route);
  });

  it("keeps the instance key working on every route, the support status included", async () => {
    const { call } = await start();
    expect((await call("/healthz")).status).toBe(200);
    for (const route of table()) {
      const res = await call(route.path, { method: route.method, ...(route.method === "POST" ? { body: "{}" } : {}) });
      expect([401, 403], route.name).not.toContain(res.status);
    }
    expect((await call("/v1/support/status")).status).toBe(200);
    expect((await call("/v1/recommendations")).status).toBe(200);
  });

  it("still answers 404 and 405 before looking at any key", async () => {
    const { call } = await start();
    expect((await call("/v1/nope", { auth: SUPPORT_KEY })).status).toBe(404);
    expect((await call("/v1/support/status", { method: "POST", auth: SUPPORT_KEY, body: "{}" })).status).toBe(405);
  });
});

describe("support access: the key itself", () => {
  it("answers 401, not 403, for a missing, wrong, short, long or altered key", async () => {
    const { call } = await start();
    const wrong = [
      newKey("s"),
      SUPPORT_KEY.slice(0, -1),
      `${SUPPORT_KEY}0`,
      SUPPORT_KEY.toUpperCase(),
      ` ${SUPPORT_KEY}`,
      `${SUPPORT_KEY}${INSTANCE_KEY}`,
      SUPPORT_KEY.slice(0, 32),
      "s".repeat(400),
      "s".repeat(5_000),
    ];
    for (const auth of wrong) {
      for (const path of ["/v1/support/status", "/v1/integrations", "/v1/recommendations"]) {
        const res = await call(path, { auth });
        expect(res.status, `${path} with a ${auth.length}-character key`).toBe(401);
        expect(await res.json()).toEqual({ error: "missing or invalid API key" });
      }
    }
    expect((await call("/v1/support/status", { auth: false })).status).toBe(401);
    expect((await call("/v1/support/status", { auth: SUPPORT_KEY })).status).toBe(200);
  });

  it("only counts when the instance was given one", async () => {
    const { call } = await start({}, [], ["supportApiKey"]);
    for (const path of ["/v1/support/status", "/v1/integrations", "/v1/recommendations"]) {
      expect((await call(path, { auth: SUPPORT_KEY })).status, path).toBe(401);
    }
    expect((await call("/v1/support/status")).status).toBe(200);
  });

  it("can't be the instance key", () => {
    expect(() => createBrainApp(appOptions(new InMemoryStore(), { supportApiKey: INSTANCE_KEY }))).toThrow("the support key must differ from the instance API key");
  });
});

/** Recognisable synthetic business data that must never reach the support status. */
const MARKERS = ["Zephyrine", "Quillfeather", "example.test", "cust_marker", "4815162", "sapphire", "271828", "rec_marker", "idem_marker", "evt_marker", "srcrec_marker", "dl_marker", "Halo ring"];

async function seedBusinessData(memory: InMemoryStore) {
  const customer = { ref: { kind: "customer", id: "cust_marker_7731" }, organizationId: ORG, attributes: { name: "Zephyrine Quillfeather", email: "zephyrine@example.test", lifetimeCents: 4815162 }, sourceEventIds: ["evt_marker_1"], updatedAt: "2026-11-12T12:00:00Z" };
  const event = (n: number, receivedAt: string, source: string, type: string) => ({
    id: `evt_marker_${n}`,
    organizationId: ORG,
    source,
    type,
    occurredAt: receivedAt,
    receivedAt,
    idempotencyKey: `idem_marker_${n}`,
    payload: { customer: "Zephyrine Quillfeather", email: "zephyrine@example.test", totalCents: 4815162, item: "Halo ring with sapphire" },
    sourceRecord: { id: `srcrec_marker_${n}` },
  });
  await memory.appendEvent(event(1, "2026-11-12T09:00:00Z", "shopify", "order.created"));
  await memory.appendEvent(event(2, "2026-11-12T10:00:00Z", "shopify", "order.created"));
  await memory.appendEvent(event(3, "2026-11-10T10:00:00Z", "stripe", "payment.succeeded"));
  // A free-text source is grouped, not shown.
  await memory.appendEvent(event(4, "2026-11-11T10:00:00Z", "Zephyrine Quillfeather", "order.created"));
  // Older than the default 14 days.
  await memory.appendEvent(event(5, "2026-10-01T10:00:00Z", "shopify", "order.created"));
  // Another organization's event is never counted.
  await memory.appendEvent({ ...event(6, "2026-11-12T10:00:00Z", "shopify", "order.created"), organizationId: "other-jeweler" });
  await memory.upsertEntities([customer]);
  await memory.appendSignals([
    { id: "sig_marker_1", organizationId: ORG, kind: "customer.lifetime_value", subject: customer.ref, value: 271828, confidence: 0.9, derivedFromEventIds: ["evt_marker_1"], observedAt: "2026-11-12T12:00:00Z" },
  ]);
  await memory.saveRecommendations([
    {
      id: "rec_marker_1",
      organizationId: ORG,
      summary: "Offer Zephyrine Quillfeather the sapphire Halo ring",
      confidence: 0.8,
      expectedImpact: "4815162 cents from Zephyrine",
      provenance: { eventIds: ["evt_marker_1"], signalIds: ["sig_marker_1"], documentIds: [] },
      degraded: false,
      createdAt: "2026-11-12T12:00:00Z",
    },
  ]);
  const dead = (n: number, source: string | undefined, reason: string, organizationId: string | undefined = ORG) => ({
    id: `dl_marker_${n}`,
    ...(organizationId ? { organizationId } : {}),
    ...(source ? { source } : {}),
    reason,
    issues: [{ path: "payload.email", message: "zephyrine@example.test is not allowed" }],
    raw: { customer: "Zephyrine Quillfeather", totalCents: 4815162 },
    receivedAt: "2026-11-12T11:00:00Z",
  });
  await memory.appendDeadLetter(dead(1, "shopify", "validation_failed"));
  await memory.appendDeadLetter(dead(2, "shopify", "validation_failed"));
  await memory.appendDeadLetter(dead(3, "Zephyrine Quillfeather", "Zephyrine broke it"));
  await memory.appendDeadLetter(dead(4, undefined, "validation_failed", undefined));
  await memory.appendDeadLetter(dead(5, "shopify", "validation_failed", "other-jeweler"));
}

const syncRuns: SyncStatus[] = [
  {
    id: "stripe",
    mode: "incremental",
    outcome: "failed",
    startedAt: "2026-11-12T15:00:00.000Z",
    finishedAt: "2026-11-12T15:00:04.000Z",
    error: "Error: GET https://api.vendor.test/v1/customers/cust_marker_7731?key=abc failed for zephyrine@example.test, authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789",
  },
];

describe("GET /v1/support/status", () => {
  it("reports operational metadata and counts in a fixed shape", async () => {
    const { call, memory } = await start({}, syncRuns);
    await seedBusinessData(memory);
    const res = await call("/v1/support/status", { auth: SUPPORT_KEY });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      instance: { name: "Example Jewelers", organizationId: ORG, version: "0.1.0", startedAt: "2026-11-12T13:00:00.000Z", uptimeSeconds: 9000 },
      migrations: { count: 2, applied: ["0001_core_schema.sql", "0002_ingestion.sql"] },
      retention: { rawRetentionDays: 30 },
      settings: {
        storeHours: {
          timeZone: "America/Chicago",
          hours: "mon-fri 10:00-18:00; sat 10:00-17:00; sun closed",
          week: { mon: ["10:00-18:00"], tue: ["10:00-18:00"], wed: ["10:00-18:00"], thu: ["10:00-18:00"], fri: ["10:00-18:00"], sat: ["10:00-17:00"], sun: [] },
          closedDates: ["2026-12-25"],
        },
        awaitingReplyHours: 6,
      },
      limits: {
        AWAITING_REPLY_HOURS: { value: 4, default: 4, isDefault: true },
        BENCH_STAGE_LIMIT_DAYS: {
          value: { design: 7, casting: 4, setting: 4, finishing: 3, qc: 2, on_hold: 14 },
          default: { design: 7, casting: 4, setting: 4, finishing: 3, qc: 2, on_hold: 14 },
          isDefault: true,
        },
        BENCH_METAL_LOSS_PERCENT: { value: 3, default: 3, isDefault: true },
        BENCH_LABOR_RATE: { value: 50, default: 45, isDefault: false, jewelers: 1 },
        BENCH_DAILY_HOURS: { value: 6, default: 6, isDefault: true, jewelers: 0 },
        SALES_PACE_ALERT_PERCENT: { value: 50, default: 50, isDefault: true },
        LEAD_REPLY_TARGET_HOURS: { value: 2, default: 2, isDefault: true },
        LEAD_QUIET_DAYS: { value: 3, default: 3, isDefault: true },
        MARKETING_NO_SALES_DAYS: { value: 7, default: 7, isDefault: true },
        REVIEW_ASK_DAYS: { value: 7, default: 7, isDefault: true },
        PRODUCT_COVER_DAYS: { value: 14, default: 14, isDefault: true },
        CATALOG_GAP_MIN_CENTS: { value: 50000, default: 50000, isDefault: true },
        APPOINTMENT_CONVERSION_DAYS: { value: 14, default: 14, isDefault: true },
        AUDIENCE_COOLDOWN_DAYS: { value: 14, default: 14, isDefault: true },
        SEASON_LEAD_DAYS: { value: 45, default: 45, isDefault: true },
        SEASON_SHIP_DAYS: { value: 5, default: 5, isDefault: true },
        PAIRING_MIN_ORDERS: { value: 5, default: 5, isDefault: true },
        PAIRING_WINDOW_DAYS: { value: 365, default: 365, isDefault: true },
        FUNNEL_DROP_ALERT_PERCENT: { value: 25, default: 25, isDefault: true },
        STORE_GOALS: { value: {}, default: {}, isDefault: true },
        QUALITY_LEAD_MIN_CENTS: { value: 300000, default: 300000, isDefault: true },
        PRICE_TARGET_MARGIN_PERCENT: { value: 50, default: 50, isDefault: true },
        MONEY_RESULT_DAYS: { value: 14, default: 14, isDefault: true },
        RETURN_RATE_ALERT_PERCENT: { value: 100, default: 100, isDefault: true },
        GIFT_CARD_NUDGE_DAYS: { value: 30, default: 30, isDefault: true },
        OTB_MONTHS: { value: 3, default: 3, isDefault: true },
        OTB_STOCK_TO_SALES: { value: 3, default: 3, isDefault: true },
        MEMO_TERM_DAYS: { value: 60, default: 60, isDefault: true },
        CUSTOMER_VALUE_MIN_COHORT: { value: 10, default: 10, isDefault: true },
        COVERAGE_LOOKBACK_DAYS: { value: 90, default: 90, isDefault: true },
        REPAIR_LATE_GRACE_DAYS: { value: 0, default: 0, isDefault: true },
        GOLD_HOLD_DAYS: { value: 10, default: 10, isDefault: true },

        PO_LATE_GRACE_DAYS: { value: 3, default: 3, isDefault: true },

        INVENTORY_AGED_DAYS: { value: 270, default: 270, isDefault: true },
        REPAIR_PICKUP_REMINDER_DAYS: { value: 30, default: 30, isDefault: true },
        REPAIR_UNCLAIMED_DAYS: { value: 180, default: 180, isDefault: true },
        CUSTOM_ORDER_STALLED_DAYS: { value: 14, default: 14, isDefault: true },
        MISSED_CALL_DAYS: { value: 7, default: 7, isDefault: true },
        VIP_LAPSED_DAYS: { value: 200, default: 365, isDefault: false },
        OCCASION_LEAD_DAYS: { value: 21, default: 21, isDefault: true },
        MEMO_WARNING_DAYS: { value: 14, default: 14, isDefault: true },
        INVOICE_OVERDUE_DAYS: { value: 30, default: 30, isDefault: true },
        CASH_DEPOSIT_LAG_DAYS: { value: 5, default: 3, isDefault: false },
        CASH_DEPOSIT_WINDOW_DAYS: { value: 30, default: 30, isDefault: true },
        CUSTOM_ORDER_AT_RISK_DAYS: { value: 10, default: 7, isDefault: false },
        APPRAISAL_UPDATE_YEARS: { value: 2, default: 3, isDefault: false },
        CAMPAIGN_MEASURE_DAYS: { value: 14, default: 14, isDefault: true },
        STRUCTURING_REVIEW_DAYS: { value: 30, default: 30, isDefault: true },
        WARRANTY_REVIEW_DAYS: { value: 90, default: 90, isDefault: true },
        REORDER_SALES_DAYS: { value: 60, default: 60, isDefault: true },
        CUSTOM_QUOTE_FOLLOWUP_DAYS: { value: 3, default: 3, isDefault: true },
      },
      departments: ["sales", "inventory"],
      integrations: [
        {
          id: "stripe",
          configured: true,
          missingSettings: [],
          syncing: true,
          notSyncingReason: null,
          lastSync: {
            mode: "incremental",
            outcome: "failed",
            startedAt: "2026-11-12T15:00:00.000Z",
            finishedAt: "2026-11-12T15:00:04.000Z",
            ingested: null,
            duplicates: null,
            deadLettered: null,
            batches: null,
            error: "Error: GET https://api.vendor.test/[redacted] failed for [email], authorization: [redacted] [redacted]",
          },
        },
        {
          id: "shopify",
          configured: false,
          missingSettings: ["SHOPIFY_SHOP_DOMAIN", "SHOPIFY_ADMIN_ACCESS_TOKEN"],
          syncing: false,
          notSyncingReason: "missing SHOPIFY_SHOP_DOMAIN, SHOPIFY_ADMIN_ACCESS_TOKEN",
          lastSync: null,
        },
      ],
      reasoning: {
        scheduled: true,
        intervalMinutes: 60,
        lastRun: { trigger: "sync", outcome: "succeeded", startedAt: "2026-11-12T15:00:05.000Z", finishedAt: "2026-11-12T15:00:06.000Z", recommendations: 4, measured: 1, error: null },
        lastSucceededAt: "2026-11-12T15:00:06.000Z",
        consecutiveFailures: 0,
      },
      docSearch: DOC_SEARCH_STATUS,
      fileSearch: FILE_SEARCH_STATUS,
      webhooks: null,
      deadLetters: { total: 4, bySource: { shopify: 2, other: 1, unknown: 1 }, byReason: { validation_failed: 3, other: 1 } },
      events: {
        days: 14,
        since: "2026-10-30T00:00:00.000Z",
        total: 4,
        byDay: [
          { day: "2026-11-10", source: "stripe", type: "payment.succeeded", count: 1 },
          { day: "2026-11-11", source: "other", type: "order.created", count: 1 },
          { day: "2026-11-12", source: "shopify", type: "order.created", count: 2 },
        ],
      },
    });
  });

  it("never carries business data: payloads, ids, customer refs, amounts, names, recommendation text or signal values", async () => {
    // Readiness is set up, so ?readiness=1 adds its summary, worked out over the same seeded data.
    const { call, memory } = await start({ readiness: { setup: { settings: null, webhooks: {} }, departmentsExplicit: true, syncIntervalMinutes: 60, selfHosted: false } }, syncRuns);
    await seedBusinessData(memory);
    // The data is there for the instance key to read...
    const recs = await (await call("/v1/recommendations")).text();
    expect(recs).toContain("Zephyrine");
    // ...and absent from the status, whichever key asks.
    for (const auth of [SUPPORT_KEY, INSTANCE_KEY]) {
      for (const query of ["", "?days=90", "?readiness=1", "?days=90&readiness=1"]) {
        const text = await (await call(`/v1/support/status${query}`, { auth })).text();
        for (const marker of MARKERS) expect(text, `${marker} with ${query || "no query"}`).not.toContain(marker);
        expect(text.includes('"readiness":{"generatedAt"'), query).toBe(query.includes("readiness"));
      }
    }
  });

  it("lists limits as setting names, numbers and stage names only, whatever it is handed", async () => {
    const handed = {
      VIP_LAPSED_DAYS: { value: 200, default: 365, isDefault: false },
      "zephyrine@example.test": { value: 1, default: 1, isDefault: true },
      BENCH_STAGE_LIMIT_DAYS: { value: { casting: 5, "Halo ring": 9, qc: "two" as unknown as number }, default: { casting: 4 }, isDefault: "no" as unknown as boolean },
      BENCH_LABOR_RATE: { value: 50, default: 45, isDefault: false, jewelers: "Quillfeather" as unknown as number },
    };
    const { call } = await start({ support: { ...appOptions(new InMemoryStore()).support!, limits: handed } });
    const body = (await (await call("/v1/support/status", { auth: SUPPORT_KEY })).json()) as { limits: unknown };
    expect(body.limits).toEqual({
      VIP_LAPSED_DAYS: { value: 200, default: 365, isDefault: false },
      BENCH_STAGE_LIMIT_DAYS: { value: { casting: 5 }, default: { casting: 4 }, isDefault: false },
      BENCH_LABOR_RATE: { value: 50, default: 45, isDefault: false },
    });
  });

  it("reports limits as null when the instance wasn't given them", async () => {
    const { limits: _, ...rest } = appOptions(new InMemoryStore()).support!;
    const { call } = await start({ support: rest });
    expect(((await (await call("/v1/support/status", { auth: SUPPORT_KEY })).json()) as { limits: unknown }).limits).toBeNull();
  });

  it("counts events for the days asked, from 1 to 90", async () => {
    const { call, memory } = await start();
    await seedBusinessData(memory);
    const status = async (days: string) => (await (await call(`/v1/support/status?days=${days}`, { auth: SUPPORT_KEY })).json()) as { events: { days: number; since: string; total: number } };
    expect((await status("1")).events).toMatchObject({ days: 1, since: "2026-11-12T00:00:00.000Z", total: 2 });
    expect((await status("3")).events).toMatchObject({ days: 3, since: "2026-11-10T00:00:00.000Z", total: 4 });
    expect((await status("90")).events).toMatchObject({ days: 90, total: 5 });
    for (const bad of ["0", "91", "-1", "1.5", "abc", ""]) {
      const res = await call(`/v1/support/status?days=${bad}`, { auth: SUPPORT_KEY });
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: "days must be a whole number from 1 to 90" });
    }
  });

  it("answers 503 when the instance wasn't given what to report", async () => {
    const { call } = await start({}, [], ["support"]);
    const res = await call("/v1/support/status", { auth: SUPPORT_KEY });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "support status isn't set up on this instance" });
  });

  it("lists integration setup to the support key by setting names only", async () => {
    const { call } = await start();
    const res = await call("/v1/integrations", { auth: SUPPORT_KEY });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ integrations });
  });
});
