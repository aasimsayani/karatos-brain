import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryBackupRunStore, InMemoryStore, InMemoryVerifyRunStore, parseManifest, type IntegrationStatus, type SavedBackupRun, type SavedVerifyRun, type Signal } from "@karatos/core";
import { storeHours, verifyPeriod } from "@karatos/retail";
import {
  createBrainApp,
  createVerifier,
  DEPARTMENT_DATA_NEEDS,
  HISTORICAL_COMPLETE,
  inMemoryDiagnostics,
  INSTANCE_DEPARTMENTS,
  isSelfHostedDatabase,
  READINESS_BACKUP_MAX_AGE_HOURS,
  READINESS_DEAD_LETTER_LIMIT,
  READINESS_MAX_STEPS,
  readinessSetup,
  readReadiness,
  StaticDocumentationSource,
  summarizeReadiness,
  SUPPORT_KEY_REFUSAL,
  SUPPORT_READINESS_PHRASES,
  supportReadiness,
  type ReadinessCheck,
  type ReadinessReport,
  type ReadinessSetting,
  type ReadinessSetup,
  type ReadinessSources,
  type SupportReadiness,
  type SupportReasoningStatus,
  type SupportStatusOptions,
  type SyncStatus,
} from "../src/index.js";

/** Go-live readiness from synthetic instances: every store, customer and sku here is made up. */

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const TZ = "America/Chicago";
const NOW = new Date("2026-12-04T15:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
const daysAgo = (d: number) => hoursAgo(d * 24);
const MANIFEST = parseManifest(JSON.parse(readFileSync(new URL("../../../secrets/manifest.json", import.meta.url), "utf8")));

const ok = (name: string, integrations: string[] = []): ReadinessSetting => ({ name, status: "ok", required: true, instance: integrations.length === 0, integrations });
const ALL_SET = [ok("INSTANCE_NAME"), ok("ORGANIZATION_ID"), ok("SUPABASE_DB_URL"), ok("SHOPIFY_SHOP_DOMAIN", ["shopify"]), ok("SHOPIFY_ADMIN_ACCESS_TOKEN", ["shopify"])];

const catalog = (id: string, name: string, configured = true, missingSettings: string[] = []): IntegrationStatus =>
  ({ id, name, domain: "ecommerce", departments: ["sales"], access: "public_api", catalogStatus: "built", configured, missingSettings }) as IntegrationStatus;
const INTEGRATIONS = [catalog("shopify", "Shopify"), catalog("stripe", "Stripe"), catalog("square", "Square", false, ["SQUARE_APPLICATION_ID"])];

const reasoningRan = (finishedAt: string | null, extra: Partial<SupportReasoningStatus> = {}): SupportReasoningStatus => ({
  scheduled: true,
  intervalMinutes: 60,
  lastRun: finishedAt ? { trigger: "interval", outcome: "succeeded", startedAt: finishedAt, finishedAt, recommendations: 3, measured: 0, error: null } : null,
  lastSucceededAt: finishedAt,
  consecutiveFailures: 0,
  ...extra,
});

const synced = (id: string, finishedAt: string, extra: Partial<SyncStatus> = {}): SyncStatus => ({
  id,
  mode: "incremental",
  outcome: "succeeded",
  startedAt: finishedAt,
  finishedAt,
  report: { ingested: 4, duplicates: 0, deadLettered: 0, batches: 1, cursor: null },
  ...extra,
});

let n = 0;
function signal(kind: string, observedAt: string, value: Record<string, unknown> = {}, organizationId = ORG): Signal {
  n++;
  return { id: `sig_${n}`, organizationId, kind, subject: { kind: "product", id: `sku_${n}` }, value, confidence: 1, derivedFromEventIds: [`evt_${n}`], observedAt };
}

/** 25 pieces received 30 days ago and sold 10 days ago: each sat 20 days, enough for an aged-stock suggestion. */
function stockAndSales(organizationId = ORG): Signal[] {
  return Array.from({ length: 25 }, (_, i) => [
    signal("inventory.received", daysAgo(30), { sku: `SKU-${i}`, quantity: 1 }, organizationId),
    signal("sale.line", daysAgo(10), { sku: `SKU-${i}`, quantity: 1 }, organizationId),
  ]).flat();
}

const deadLetter = (source: string | undefined, reason: string, organizationId: string | undefined = ORG) => ({
  id: `dl_${++n}`,
  ...(organizationId !== undefined ? { organizationId } : {}),
  ...(source !== undefined ? { source } : {}),
  reason,
  issues: [],
  raw: {},
  receivedAt: hoursAgo(2),
});

const matched = (organizationId = ORG, generatedAt = hoursAgo(5)): SavedVerifyRun => ({
  organizationId,
  generatedAt,
  startDay: "2026-11-20",
  endDay: "2026-12-03",
  timeZone: TZ,
  summary: { match: 1, mismatch: 0, unavailable: 0 },
  systems: [{ system: "shopify", status: "match" }],
});

const backedUp = (organizationId = ORG, completedAt = hoursAgo(6), extra: Partial<SavedBackupRun> = {}): SavedBackupRun => ({
  organizationId,
  completedAt,
  sizeBytes: 48_200_000,
  sha256: "ab".repeat(32),
  location: "off_machine",
  verified: true,
  ...extra,
});

function sources(memory: InMemoryStore, overrides: Partial<ReadinessSources> = {}): ReadinessSources {
  return {
    setup: { settings: ALL_SET, webhooks: {} },
    departmentsExplicit: true,
    syncIntervalMinutes: 60,
    selfHosted: false,
    memory,
    organizationId: ORG,
    timeZone: TZ,
    now: NOW,
    integrations: INTEGRATIONS,
    enabledIntegrations: [],
    skipped: [],
    syncStatus: [],
    reasoning: reasoningRan(null),
    diagnostics: inMemoryDiagnostics(memory),
    departments: [],
    retentionDays: 30,
    supportKey: true,
    ...overrides,
  };
}

const byId = (report: ReadinessReport) => Object.fromEntries(report.checks.map((c) => [c.id, c]));
const status = (report: ReadinessReport) => Object.fromEntries(report.checks.map((c) => [c.id, c.status]));

/** A fully ready instance: Shopify connected, imported and synced, its departments fed and reasoned over, verified. */
async function readyInstance(organizationId = ORG) {
  const memory = new InMemoryStore();
  await memory.appendSignals(stockAndSales(organizationId));
  await memory.saveCheckpoint(organizationId, "shopify", HISTORICAL_COMPLETE, daysAgo(3));
  const verifyRuns = new InMemoryVerifyRunStore();
  await verifyRuns.saveVerifyRun(matched(organizationId));
  const backupRuns = new InMemoryBackupRunStore();
  await backupRuns.saveBackupRun(backedUp(organizationId));
  const options: Partial<ReadinessSources> = {
    setup: { settings: ALL_SET, webhooks: { shopify: { names: ["SHOPIFY_WEBHOOK_SECRET"], set: ["SHOPIFY_WEBHOOK_SECRET"], route: { status: "receiving" } } } },
    enabledIntegrations: ["shopify"],
    syncStatus: [synced("shopify", hoursAgo(1))],
    reasoning: reasoningRan(hoursAgo(0.5)),
    departments: ["sales", "inventory"],
    verifyRuns,
    backupRuns,
    // The aged-stock limit the store's history suggests (each piece sat 20 days), so no suggestion differs.
    thresholds: { storeHours: storeHours(TZ), retailLimits: { inventoryAgedDays: 20 } },
  };
  return { memory, verifyRuns, backupRuns, options };
}

describe("readiness: a fresh, empty instance", () => {
  it("is not ready, and says what to do first", async () => {
    const memory = new InMemoryStore();
    const setup = readinessSetup(MANIFEST, { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, SUPABASE_DB_URL: "postgresql://brain@postgres:5432/brain" }, []);
    const report = await readReadiness(
      sources(memory, {
        setup,
        departmentsExplicit: false,
        departments: INSTANCE_DEPARTMENTS.map((d) => d.id),
        selfHosted: true,
        supportKey: false,
        verifyRuns: new InMemoryVerifyRunStore(),
        backupRuns: new InMemoryBackupRunStore(),
        thresholds: { storeHours: storeHours(TZ) },
      }),
    );
    expect(report.verdict).toBe("not_ready");
    const checks = byId(report);
    expect(checks.settings).toMatchObject({ status: "fail" });
    expect(checks.settings!.reason).toContain("missing ENABLED_INTEGRATIONS");
    expect(checks.settings!.reason).toContain("INSTANCE_API_KEY");
    expect(checks.connectors).toMatchObject({ status: "fail", reason: "no system is connected: ENABLED_INTEGRATIONS is empty" });
    // Every department is on by default, so one without data only warns; none having any fails.
    expect(checks.departments).toMatchObject({ status: "fail" });
    expect(checks["department.inventory"]).toMatchObject({ status: "warn", reason: "inventory is on but has no stock or sales yet, so its rules can't raise anything" });
    expect(checks["department.inventory"]!.nextStep).toMatch(/^connect a system that sends inventory its stock and sales \(such as .+\), or take inventory out of ENABLED_DEPARTMENTS$/);
    // Production has no system of its own in the catalog: the manufacturing systems feed it.
    expect(checks["department.production"]!.nextStep).toMatch(/^connect a system that sends production its bench jobs \(such as .+\)/);
    expect(checks.reasoning).toMatchObject({ status: "fail", reason: "the rules haven't finished a run yet" });
    expect(checks.verify).toMatchObject({ status: "not_applicable" });
    expect(checks.thresholds).toMatchObject({ status: "not_applicable" });
    expect(checks.backups).toMatchObject({
      status: "fail",
      reason: "no backup has been recorded, so nothing shows the business's data could be restored",
      nextStep: "run scripts/install.sh backup on a schedule (cron, say), which records each dump it reads back, and copy each dump off the machine",
    });
    expect(checks.monitoring).toMatchObject({ status: "warn" });
    expect(checks.dead_letters).toMatchObject({ status: "pass", reason: "no dead letters from any source" });
    // Failing checks' steps come first, in the order the checks are listed, then the warnings'.
    expect(report.nextSteps[0]).toBe("set them in the host's secret store and restart; npm run secrets:plan -- --json says where to find each");
    expect(report.nextSteps[1]).toMatch(/^add the business's systems to ENABLED_INTEGRATIONS/);
    expect(report.nextSteps.length).toBe(READINESS_MAX_STEPS);
    expect(report.moreSteps).toBeGreaterThan(0);
    expect(report.summary.fail).toBe(report.checks.filter((c) => c.status === "fail").length);
    expect(report.generatedAt).toBe(NOW.toISOString());
  });
});

describe("readiness: a half-connected instance", () => {
  it("names each connector's, department's and verification's gap", async () => {
    const memory = new InMemoryStore();
    await memory.appendSignals([signal("sale.line", hoursAgo(3), { sku: "SKU-1", quantity: 1 })]);
    await memory.saveCheckpoint(ORG, "shopify", HISTORICAL_COMPLETE, daysAgo(2));
    for (let i = 0; i < 3; i++) await memory.appendDeadLetter(deadLetter("shopify", "invalid_payload"));
    for (let i = 0; i < READINESS_DEAD_LETTER_LIMIT; i++) await memory.appendDeadLetter(deadLetter("stripe", i % 3 ? "invalid_payload" : "unknown_type"));
    await memory.appendDeadLetter(deadLetter(undefined, "unparseable", undefined));
    await memory.appendDeadLetter(deadLetter("klaviyo", "unknown_type"));
    const report = await readReadiness(
      sources(memory, {
        setup: {
          settings: [...ALL_SET, { name: "STRIPE_SECRET_KEY", status: "invalid", required: true, instance: false, integrations: ["stripe"] }],
          webhooks: { stripe: { names: ["STRIPE_WEBHOOK_SECRET"], set: [], route: { status: "missing", missing: ["STRIPE_WEBHOOK_SECRET"] } } },
        },
        enabledIntegrations: ["shopify", "stripe", "square"],
        skipped: [{ id: "square", reason: "missing SQUARE_APPLICATION_ID" }],
        syncStatus: [synced("shopify", hoursAgo(30)), synced("stripe", hoursAgo(2), { mode: "historical", outcome: "failed", error: "Error: vendor answered 500 for https://api.example.test/v1/charges?key=abc" })],
        reasoning: reasoningRan(hoursAgo(0.5), { consecutiveFailures: 1 }),
        departments: ["sales", "inventory", "finance"],
        verifyRuns: new InMemoryVerifyRunStore(),
      }),
    );
    expect(report.verdict).toBe("not_ready");
    expect(status(report)).toMatchObject({
      settings: "pass",
      "connector.shopify.settings": "pass",
      "connector.shopify.import": "pass",
      "connector.shopify.sync": "warn",
      "connector.shopify.dead_letters": "warn",
      "connector.shopify.webhooks": "not_applicable",
      "connector.stripe.settings": "warn",
      "connector.stripe.import": "fail",
      "connector.stripe.sync": "fail",
      "connector.stripe.dead_letters": "fail",
      "connector.stripe.webhooks": "not_applicable",
      "connector.square.settings": "fail",
      "connector.square.import": "not_applicable",
      "connector.square.sync": "not_applicable",
      dead_letters: "warn",
      departments: "pass",
      "department.sales": "pass",
      "department.inventory": "fail",
      "department.finance": "fail",
      reasoning: "warn",
      verify: "warn",
      thresholds: "not_applicable",
      backups: "not_applicable",
      retention: "pass",
      monitoring: "pass",
    });
    const checks = byId(report);
    expect(checks["connector.shopify.import"]).toMatchObject({ reason: "Shopify's historical import finished 2 days ago", at: daysAgo(2), ageHours: 48 });
    expect(checks["connector.shopify.sync"]).toMatchObject({ reason: "Shopify last synced 30 hours ago, more than 24 hours ago", ageHours: 30 });
    expect(checks["connector.shopify.dead_letters"]!.reason).toBe("3 dead letters from Shopify; most: invalid_payload 3");
    expect(checks["connector.stripe.dead_letters"]!.reason).toBe(`${READINESS_DEAD_LETTER_LIMIT} dead letters from Stripe (limit ${READINESS_DEAD_LETTER_LIMIT}); most: invalid_payload 66, unknown_type 34`);
    // The vendor's error is scrubbed: the URL keeps only its host.
    expect(checks["connector.stripe.sync"]!.reason).toBe("Stripe's last sync failed 2 hours ago: Error: vendor answered 500 for https://api.example.test/[redacted]");
    expect(checks["connector.stripe.import"]!.reason).toMatch(/^Stripe's historical import hasn't finished; its last attempt failed: /);
    expect(checks["connector.stripe.settings"]!.reason).toBe("Stripe is syncing, but STRIPE_SECRET_KEY isn't in the expected form");
    expect(checks["connector.stripe.webhooks"]).toMatchObject({
      status: "not_applicable",
      reason: "Stripe's webhooks aren't set up (STRIPE_WEBHOOK_SECRET isn't set); the scheduled sync reads every change",
      nextStep: "to take Stripe's webhooks, set STRIPE_WEBHOOK_SECRET and register PUBLIC_BASE_URL/v1/webhooks/stripe with Stripe",
    });
    expect(checks["connector.square.settings"]).toMatchObject({ reason: "Square isn't syncing: missing SQUARE_APPLICATION_ID" });
    expect(checks.dead_letters!.reason).toBe("2 dead letters from other sources; most: unknown_type 1, unparseable 1");
    expect(checks["department.sales"]!.reason).toBe("sales has sales (newest from 3 hours ago); the rules last ran 30 minutes ago");
    // Explicitly turned on, so a department without its data fails.
    expect(checks["department.inventory"]!.reason).toBe("inventory is on but has no stock yet, so its rules can't raise anything");
    expect(checks["department.finance"]!.reason).toBe("finance is on but has no bank or books yet, so its rules can't raise anything");
    expect(checks.verify!.reason).toBe("sync verification hasn't been run, so nothing shows shopify, stripe, square match their own numbers");
    expect(checks.verify!.nextStep).toBe("once the historical imports finish, run INSTANCE_API_KEY=... npm run verify-sync -- --url https://<instance-host> --from 2026-11-20 --to 2026-12-03");
    // Failures first, in check order; each step once.
    expect(report.nextSteps[0]).toBe(checks["connector.stripe.import"]!.nextStep);
    expect(report.nextSteps).toContain("add Square's settings to the host's secret store and restart; docs/integrations.md lists them");
    expect(new Set(report.nextSteps).size).toBe(report.nextSteps.length);
    const firstWarn = report.nextSteps.indexOf(checks["connector.shopify.sync"]!.nextStep!);
    const lastFail = report.nextSteps.indexOf(checks["department.finance"]!.nextStep!);
    expect(firstWarn).toBeGreaterThan(lastFail);
  });

  it("reads a historical import that is still running, and a connector with no connector yet", async () => {
    const memory = new InMemoryStore();
    const report = await readReadiness(
      sources(memory, {
        enabledIntegrations: ["shopify", "the_edge"],
        skipped: [{ id: "the_edge", reason: "no connector to sync yet" }],
        syncStatus: [],
      }),
    );
    const checks = byId(report);
    expect(checks["connector.shopify.import"]).toMatchObject({ status: "fail", reason: "Shopify's historical import hasn't finished yet; it runs every sync round until it does" });
    expect(checks["connector.shopify.sync"]).toMatchObject({ status: "warn", reason: "Shopify hasn't finished a sync since the instance started; it syncs every 60 minutes" });
    expect(checks["connector.the_edge.settings"]).toMatchObject({ status: "fail", nextStep: "take the_edge out of ENABLED_INTEGRATIONS, or bring its data in another way" });
    expect(checks["connector.the_edge.webhooks"]).toMatchObject({ status: "not_applicable" });
  });
});

describe("readiness: a fully ready instance", () => {
  it("is ready, with no steps left", async () => {
    const { memory, options } = await readyInstance();
    const report = await readReadiness(sources(memory, options));
    expect(report.checks.filter((c) => c.status === "warn" || c.status === "fail")).toEqual([]);
    expect(report.verdict).toBe("ready");
    expect(report.nextSteps).toEqual([]);
    expect(report.moreSteps).toBe(0);
    const checks = byId(report);
    expect(checks["connector.shopify.sync"]!.reason).toBe("Shopify synced 1 hour ago (incremental, 4 new)");
    expect(checks["connector.shopify.webhooks"]).toMatchObject({ status: "pass", reason: "Shopify's webhooks are taken at /v1/webhooks/shopify, each checked against its signature" });
    expect(checks.verify).toMatchObject({ status: "pass", reason: "the last sync verification (5 hours ago, 2026-11-20 to 2026-12-03) matched shopify", ageHours: 5 });
    expect(checks.thresholds).toMatchObject({ status: "pass", reason: "the store's history agrees with the current settings on all 1 thresholds it can suggest" });
    expect(checks.reasoning).toMatchObject({ reason: "scheduled reasoning is on, every 60 minutes at most; the rules last finished 30 minutes ago", at: hoursAgo(0.5), ageHours: 0.5 });
    expect(checks.retention!.reason).toContain("after 30 days");
    expect(checks.backups).toMatchObject({ status: "pass", ageHours: 6 });
  });

  it("is ready with warnings once a threshold suggestion differs, and points at the suggestions", async () => {
    const { memory, options } = await readyInstance();
    const report = await readReadiness(sources(memory, { ...options, thresholds: { storeHours: storeHours(TZ) } }));
    expect(report.verdict).toBe("ready_with_warnings");
    expect(byId(report).thresholds).toMatchObject({
      status: "warn",
      reason: "1 of 1 threshold suggestions differ from the current settings (0 higher, 1 lower)",
      nextStep: "review them at GET /v1/thresholds/suggestions (npm run thresholds); keeping your own values is fine",
    });
    expect(report.nextSteps).toEqual(["review them at GET /v1/thresholds/suggestions (npm run thresholds); keeping your own values is fine"]);
  });

  it("fails on a verification that found a mismatch, and warns on one that couldn't check a system", async () => {
    const { memory, verifyRuns, options } = await readyInstance();
    await verifyRuns.saveVerifyRun({ ...matched(), generatedAt: hoursAgo(1), summary: { match: 0, mismatch: 1, unavailable: 0 }, systems: [{ system: "shopify", status: "mismatch" }] });
    const mismatch = byId(await readReadiness(sources(memory, options))).verify!;
    expect(mismatch).toMatchObject({ status: "fail", reason: "the last sync verification (1 hour ago, 2026-11-20 to 2026-12-03) found shopify out of step with the source" });
    await verifyRuns.saveVerifyRun({ ...matched(), generatedAt: hoursAgo(0.5), summary: { match: 0, mismatch: 0, unavailable: 1 }, systems: [{ system: "shopify", status: "unavailable" }] });
    expect(byId(await readReadiness(sources(memory, options))).verify).toMatchObject({ status: "warn", reason: "the last sync verification (30 minutes ago, 2026-11-20 to 2026-12-03) couldn't check shopify" });
    await verifyRuns.saveVerifyRun({ ...matched(), generatedAt: hoursAgo(0.2), summary: { match: 0, mismatch: 0, unavailable: 0 }, systems: [] });
    expect(byId(await readReadiness(sources(memory, options))).verify).toMatchObject({ status: "warn", reason: "the last sync verification (2026-11-20 to 2026-12-03) checked no system" });
  });

  it("reports reasoning that is off, behind or failing", async () => {
    const { memory, options } = await readyInstance();
    const reasoning = async (r: SupportReasoningStatus) => byId(await readReadiness(sources(memory, { ...options, reasoning: r }))).reasoning!;
    expect(await reasoning(reasoningRan(hoursAgo(1), { scheduled: false, intervalMinutes: null }))).toMatchObject({ status: "warn", reason: "scheduled reasoning is off (REASON_SCHEDULE=off); the rules last ran 1 hour ago" });
    expect(await reasoning(reasoningRan(hoursAgo(4)))).toMatchObject({ status: "warn", reason: "the rules last finished a run 4 hours ago, more than three intervals ago" });
    expect(await reasoning(reasoningRan(hoursAgo(2.5)))).toMatchObject({ status: "pass" });
    expect(await reasoning(reasoningRan(hoursAgo(1), { consecutiveFailures: 3, lastRun: { trigger: "sync", outcome: "failed", startedAt: hoursAgo(0.1), finishedAt: hoursAgo(0.1), recommendations: 0, measured: 0, error: "TypeError" } }))).toMatchObject({
      status: "fail",
      reason: "the last 3 reasoning runs failed (TypeError)",
    });
    // A restarted instance reads its last run from the database, which only says it finished.
    expect(await reasoning({ scheduled: true, intervalMinutes: 60, lastRun: { trigger: null, outcome: "succeeded", startedAt: hoursAgo(0.3), finishedAt: hoursAgo(0.2), recommendations: 1, measured: null, error: null }, lastSucceededAt: null, consecutiveFailures: 0 })).toMatchObject({ status: "pass" });
    expect(await reasoning(null as unknown as SupportReasoningStatus)).toMatchObject({ status: "not_applicable" });
    // Departments with their data whose rules never ran only warn.
    const unrun = byId(await readReadiness(sources(memory, { ...options, reasoning: reasoningRan(null) })));
    expect(unrun["department.sales"]).toMatchObject({ status: "warn", reason: "sales has sales (newest from 10 days ago), but the rules haven't run over it yet" });
  });

  it("says when the instance's own settings or the manifest can't be checked", async () => {
    const { memory, options } = await readyInstance();
    const withSettings = async (settings: ReadinessSetting[] | null) => byId(await readReadiness(sources(memory, { ...options, setup: { settings, webhooks: {} } }))).settings!;
    expect(await withSettings(null)).toMatchObject({ status: "not_applicable" });
    expect(await withSettings([...ALL_SET, { name: "BRIEF_WEBHOOK_URL", status: "missing", required: false, instance: true, integrations: [] }])).toMatchObject({ status: "pass" });
    expect(await withSettings([...ALL_SET, { name: "BRIEF_WEBHOOK_URL", status: "invalid", required: false, instance: true, integrations: [] }])).toMatchObject({ status: "warn", reason: "optional settings not in the expected form: BRIEF_WEBHOOK_URL" });
    expect(await withSettings([...ALL_SET, { name: "SUPABASE_DB_URL", status: "invalid", required: true, instance: true, integrations: [] }])).toMatchObject({
      status: "fail",
      reason: "the instance's own settings are incomplete: not in the expected form: SUPABASE_DB_URL",
    });
    expect(await withSettings([ok("INSTANCE_NAME"), { name: "SHOPIFY_WEBHOOK_SECRET", status: "missing", required: true, instance: false, integrations: ["shopify"] }])).toMatchObject({ status: "pass" });
    const shopify = byId(await readReadiness(sources(memory, { ...options, setup: { settings: [ok("INSTANCE_NAME"), { name: "SHOPIFY_WEBHOOK_SECRET", status: "missing", required: true, instance: false, integrations: ["shopify"] }], webhooks: {} } })));
    expect(shopify["connector.shopify.settings"]).toMatchObject({ status: "warn", reason: "Shopify is syncing, but SHOPIFY_WEBHOOK_SECRET isn't set" });
    expect(shopify["connector.shopify.webhooks"]).toMatchObject({ status: "not_applicable", reason: "no webhook signing setting is listed for Shopify; the scheduled sync reads every change" });
  });

  it("says whether the webhook route takes each integration's deliveries, and what it still needs", async () => {
    const { memory, options } = await readyInstance();
    const webhooks = async (shopify: ReadinessSetup["webhooks"][string]) => byId(await readReadiness(sources(memory, { ...options, setup: { settings: ALL_SET, webhooks: { shopify } } })));
    // A signing setting set, but another the route needs missing: Shopify's deliveries would be answered 404.
    const half = await webhooks({ names: ["SHOPIFY_WEBHOOK_SECRET"], set: ["SHOPIFY_WEBHOOK_SECRET"], route: { status: "missing", missing: ["SHOPIFY_SHOP_DOMAIN"] } });
    expect(half["connector.shopify.webhooks"]).toMatchObject({
      status: "warn",
      reason: "SHOPIFY_WEBHOOK_SECRET is set, but Shopify's webhooks are answered 404 until SHOPIFY_SHOP_DOMAIN is set too; the scheduled sync reads every change meanwhile",
      nextStep: "set SHOPIFY_SHOP_DOMAIN, or point Shopify's webhooks away from the instance",
    });
    // A signing setting for an integration the route doesn't take changes nothing.
    const hubspot = byId(await readReadiness(sources(memory, { ...options, enabledIntegrations: ["shopify", "hubspot"], setup: { settings: ALL_SET, webhooks: { hubspot: { names: ["HUBSPOT_WEBHOOK_SECRET"], set: ["HUBSPOT_WEBHOOK_SECRET"] } } } })));
    expect(hubspot["connector.hubspot.webhooks"]).toMatchObject({ status: "not_applicable", reason: "the instance doesn't take hubspot's webhooks; the scheduled sync reads every change", nextStep: null });
    const support = supportReadiness(await readReadiness(sources(memory, { ...options, setup: { settings: ALL_SET, webhooks: { shopify: { names: ["SHOPIFY_WEBHOOK_SECRET"], set: ["SHOPIFY_WEBHOOK_SECRET"], route: { status: "missing", missing: ["SHOPIFY_SHOP_DOMAIN"] } } } } })));
    expect(support.checks.find((c) => c.id === "connector.shopify.webhooks")).toMatchObject({ status: "warn", reason: "a webhook setting is set but another it needs isn't" });
  });

  it("says, for each notification-only connector, whether its pings are set up, and why Google and Plaid's aren't taken", async () => {
    const { memory, options } = await readyInstance();
    const enabledIntegrations = ["shopify", "xero", "quickbooks", "gusto", "plaid", "google_workspace"];
    const report = byId(
      await readReadiness(
        sources(memory, {
          ...options,
          enabledIntegrations,
          setup: {
            settings: ALL_SET,
            webhooks: {
              xero: { names: [], set: [], route: { status: "receiving", ping: true } },
              quickbooks: { names: [], set: [], route: { status: "missing", missing: ["QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN"], ping: true } },
              gusto: { names: ["GUSTO_WEBHOOK_VERIFICATION_TOKEN"], set: ["GUSTO_WEBHOOK_VERIFICATION_TOKEN"], route: { status: "missing", missing: ["GUSTO_COMPANY_UUID"], ping: true } },
              plaid: { names: [], set: [] },
            },
          },
        }),
      ),
    );
    expect(report["connector.xero.webhooks"]).toMatchObject({
      status: "pass",
      reason: "xero's pings are taken at /v1/webhooks/xero, each checked against its signature, and prompt an early incremental sync; the scheduled sync still reads every change",
      nextStep: null,
    });
    expect(report["connector.quickbooks.webhooks"]).toMatchObject({
      status: "not_applicable",
      reason: "quickbooks's pings aren't set up (QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN isn't set); the scheduled sync reads every change",
      nextStep: "to have quickbooks's pings prompt an early sync, set QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN and register PUBLIC_BASE_URL/v1/webhooks/quickbooks with quickbooks",
    });
    // A ping setting set while another is missing warns, as for any webhook.
    expect(report["connector.gusto.webhooks"]).toMatchObject({ status: "warn" });
    expect(report["connector.plaid.webhooks"]).toMatchObject({ status: "not_applicable", reason: expect.stringContaining("the instance doesn't take plaid's pings: Plaid's check needs a key fetched from Plaid"), nextStep: null });
    expect(report["connector.google_workspace.webhooks"]).toMatchObject({ status: "not_applicable", reason: expect.stringContaining("push channels, which opening is a write") });
  });

  it("knows which connectors send no webhooks, and when no department is on", async () => {
    const { memory, options } = await readyInstance();
    const report = byId(await readReadiness(sources(memory, { ...options, enabledIntegrations: ["shopify", "inventory_pos"], departments: [] })));
    expect(report["connector.inventory_pos.webhooks"]).toMatchObject({ status: "not_applicable", reason: "inventory_pos doesn't send webhooks KaratOS uses; the scheduled sync reads every change" });
    expect(report.departments).toMatchObject({ status: "fail", reason: "no department is turned on" });
    const unknown = byId(await readReadiness(sources(memory, { ...options, departments: ["sales", "wholesale"] })));
    expect(unknown["department.wholesale"]).toMatchObject({ status: "not_applicable" });
  });

  it("says verification and threshold suggestions aren't set up when they aren't", async () => {
    const { memory, options } = await readyInstance();
    const { verifyRuns: _v, thresholds: _t, ...rest } = options;
    const checks = byId(await readReadiness(sources(memory, rest)));
    expect(checks.verify).toMatchObject({ status: "not_applicable", reason: "sync verification results aren't kept on this instance" });
    expect(checks.thresholds).toMatchObject({ status: "not_applicable", reason: "threshold calibration isn't set up on this instance" });
  });
});

describe("readiness: backups", () => {
  const backups = async (runs: SavedBackupRun[], overrides: Partial<ReadinessSources> = {}) => {
    const { memory, options } = await readyInstance();
    const backupRuns = new InMemoryBackupRunStore();
    for (const run of runs) await backupRuns.saveBackupRun(run);
    return byId(await readReadiness(sources(memory, { ...options, backupRuns, ...overrides }))).backups!;
  };
  const RECORD_STEP = "have the backup job run npm run backup:record after each backup it reads back, or set BACKUP_PROVIDER_MANAGED=on if the database host takes the backups (check its plan does)";
  const SELF_HOSTED_STEP = "run scripts/install.sh backup on a schedule (cron, say), which records each dump it reads back, and copy each dump off the machine";

  it("fails when no backup is recorded, saying how to record one for the host", async () => {
    expect(await backups([])).toEqual({ id: "backups", area: "backups", subject: null, status: "fail", reason: "no backup has been recorded, so nothing shows the business's data could be restored", nextStep: RECORD_STEP });
    expect(await backups([], { selfHosted: true })).toMatchObject({ status: "fail", nextStep: SELF_HOSTED_STEP });
    // Another organization's backup is not this one's.
    expect(await backups([backedUp(OTHER, hoursAgo(1))])).toMatchObject({ status: "fail" });
    const { memory, options } = await readyInstance();
    const report = await readReadiness(sources(memory, { ...options, backupRuns: new InMemoryBackupRunStore() }));
    expect([report.verdict, report.nextSteps]).toEqual(["not_ready", [RECORD_STEP]]);
  });

  it("passes a recent backup that was read back, saying where it is kept", async () => {
    expect(await backups([backedUp()])).toEqual({
      id: "backups",
      area: "backups",
      subject: null,
      status: "pass",
      reason: "the last recorded backup (6 hours ago, 48.2 MB) was read back and is kept off the database's machine",
      nextStep: null,
      at: hoursAgo(6),
      ageHours: 6,
    });
    expect(await backups([backedUp(ORG, hoursAgo(1), { location: "same_machine", sizeBytes: 800 })])).toMatchObject({
      status: "pass",
      reason: "the last recorded backup (1 hour ago, 800 bytes) was read back and is kept on the database's machine only, so copy it off too",
    });
    expect((await backups([backedUp(ORG, hoursAgo(2), { sizeBytes: 12_340 })])).reason).toContain("(2 hours ago, 12.3 kB)");
    expect((await backups([backedUp(ORG, hoursAgo(2), { sizeBytes: 1_250_000_000 })])).reason).toContain("(2 hours ago, 1.3 GB)");
    expect((await backups([backedUp(ORG, hoursAgo(2), { sizeBytes: 1000 })])).reason).toContain("(2 hours ago, 1 kB)");
  });

  it("reads the backup that finished last, whatever order they were recorded in", async () => {
    const check = await backups([backedUp(ORG, hoursAgo(3), { verified: false }), backedUp(ORG, hoursAgo(40)), backedUp(OTHER, hoursAgo(0.5))]);
    expect(check).toMatchObject({ status: "warn", at: hoursAgo(3) });
    expect((await backups([backedUp(ORG, hoursAgo(40)), backedUp(ORG, hoursAgo(3))])).status).toBe("pass");
  });

  it("warns once the last backup is older than BACKUP_MAX_AGE_HOURS, 26 unless set", async () => {
    expect(READINESS_BACKUP_MAX_AGE_HOURS).toBe(26);
    expect((await backups([backedUp(ORG, hoursAgo(26))])).status).toBe("pass");
    expect(await backups([backedUp(ORG, hoursAgo(26.1))])).toMatchObject({
      status: "warn",
      reason: "the last recorded backup (26 hours ago, 48.2 MB) is more than 26 hours old (BACKUP_MAX_AGE_HOURS)",
      nextStep: `check the backup job is still running; ${RECORD_STEP}`,
      ageHours: 26.1,
    });
    expect(await backups([backedUp(ORG, daysAgo(3))], { selfHosted: true })).toMatchObject({ status: "warn", nextStep: `check the backup job is still running; ${SELF_HOSTED_STEP}` });
    expect((await backups([backedUp(ORG, hoursAgo(30))], { backupMaxAgeHours: 48 })).status).toBe("pass");
    expect(await backups([backedUp(ORG, hoursAgo(3))], { backupMaxAgeHours: 2 })).toMatchObject({ status: "warn", reason: "the last recorded backup (3 hours ago, 48.2 MB) is more than 2 hours old (BACKUP_MAX_AGE_HOURS)" });
    // Old and not read back: the age is said first.
    expect((await backups([backedUp(ORG, daysAgo(2), { verified: false })])).reason).toContain("is more than 26 hours old");
  });

  it("warns about a recent backup that wasn't read back", async () => {
    expect(await backups([backedUp(ORG, hoursAgo(2), { verified: false })])).toMatchObject({
      status: "warn",
      reason: "the last recorded backup (2 hours ago, 48.2 MB) wasn't read back before it was recorded, so nothing shows it restores",
      nextStep: "read each dump back (pg_restore --list) before recording it, and record it with --verified; scripts/install.sh backup does both",
      ageHours: 2,
    });
  });

  it("passes as provider-managed when the operator says the database host takes them, without reading records", async () => {
    const reason = "provider-managed: BACKUP_PROVIDER_MANAGED=on says the database host takes the backups, so the instance doesn't record its own";
    expect(await backups([], { backupsProviderManaged: true })).toEqual({ id: "backups", area: "backups", subject: null, status: "pass", reason, nextStep: null });
    const unread = { saveBackupRun: async () => undefined, latestBackupRun: async () => Promise.reject(new Error("read")) };
    expect(await backups([], { backupsProviderManaged: true, backupRuns: unread })).toMatchObject({ status: "pass", reason });
    const { memory, options } = await readyInstance();
    const { backupRuns: _b, ...rest } = options;
    expect(byId(await readReadiness(sources(memory, { ...rest, backupsProviderManaged: true }))).backups).toMatchObject({ status: "pass", reason });
    expect(await backups([], { backupsProviderManaged: false })).toMatchObject({ status: "fail" });
  });

  it("doesn't apply when backup records aren't kept", async () => {
    const { memory, options } = await readyInstance();
    const { backupRuns: _b, ...rest } = options;
    expect(byId(await readReadiness(sources(memory, rest))).backups).toEqual({ id: "backups", area: "backups", subject: null, status: "not_applicable", reason: "backup records aren't kept on this instance", nextStep: null });
  });

  it("shows the support key a fixed phrase for each outcome", async () => {
    const cut = async (runs: SavedBackupRun[], overrides: Partial<ReadinessSources> = {}) => {
      const { memory, options } = await readyInstance();
      const backupRuns = new InMemoryBackupRunStore();
      for (const run of runs) await backupRuns.saveBackupRun(run);
      return supportReadiness(await readReadiness(sources(memory, { ...options, backupRuns, ...overrides }))).checks.find((c) => c.id === "backups");
    };
    expect(await cut([])).toEqual({ id: "backups", status: "fail", reason: "no backup is recorded" });
    expect(await cut([backedUp(ORG, daysAgo(2))])).toEqual({ id: "backups", status: "warn", reason: "the last recorded backup is old or wasn't read back" });
    expect(await cut([backedUp()])).toEqual({ id: "backups", status: "pass", reason: "a recent backup that was read back is recorded, or the database host takes them" });
    expect(await cut([], { backupsProviderManaged: true })).toEqual({ id: "backups", status: "pass", reason: "a recent backup that was read back is recorded, or the database host takes them" });
    const { memory, options } = await readyInstance();
    const { backupRuns: _b, ...rest } = options;
    expect(supportReadiness(await readReadiness(sources(memory, rest))).checks.find((c) => c.id === "backups")).toEqual({ id: "backups", status: "not_applicable", reason: "backup records aren't kept on this instance" });
    // The phrases carry no size, time or checksum.
    for (const phrase of Object.values(SUPPORT_READINESS_PHRASES.backups!)) expect(phrase).not.toMatch(/\d|MB|ago|sha/);
  });
});

describe("readiness: organization isolation", () => {
  it("reads only its own organization's records, checkpoints, dead letters, verifications and backups", async () => {
    // Another organization's instance data is complete; this one's is empty.
    const { memory, verifyRuns, options } = await readyInstance(OTHER);
    // The other organization, read on its own, is ready.
    expect((await readReadiness(sources(memory, { ...options, organizationId: OTHER }))).verdict).toBe("ready");
    for (let i = 0; i < 5; i++) await memory.appendDeadLetter(deadLetter("shopify", "invalid_payload", OTHER));
    const report = await readReadiness(sources(memory, options));
    expect(report.verdict).toBe("not_ready");
    expect(status(report)).toMatchObject({
      "connector.shopify.import": "fail",
      "connector.shopify.dead_letters": "pass",
      "department.sales": "fail",
      "department.inventory": "fail",
      verify: "warn",
      thresholds: "not_applicable",
      backups: "fail",
    });
    expect(await verifyRuns.latestVerifyRun(ORG)).toBeNull();
  });
});

describe("readiness: setup from the manifest", () => {
  it("reads names and statuses only, and each enabled integration's webhook signing settings", () => {
    const secret = "whsec_" + "a".repeat(24);
    const env = {
      INSTANCE_NAME: "Example Jewelers",
      ORGANIZATION_ID: ORG,
      ENABLED_INTEGRATIONS: "stripe, shopify",
      SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres",
      STRIPE_SECRET_KEY: "sk_test_not_restricted",
      STRIPE_WEBHOOK_SECRET: secret,
      SHOPIFY_SHOP_DOMAIN: "example-store.myshopify.com",
    };
    const setup = readinessSetup(MANIFEST, env, ["stripe", "shopify", "stripe"]);
    const named = Object.fromEntries(setup.settings!.map((s) => [s.name, s]));
    expect(named.STRIPE_SECRET_KEY).toEqual({ name: "STRIPE_SECRET_KEY", status: "invalid", required: true, instance: false, integrations: ["stripe"] });
    expect(named.STRIPE_WEBHOOK_SECRET).toMatchObject({ status: "ok", integrations: ["stripe"] });
    expect(named.INSTANCE_API_KEY).toMatchObject({ status: "missing", required: true, instance: true });
    expect(named.SUPABASE_DB_URL).toMatchObject({ status: "ok", instance: true });
    expect(named.SQUARE_APPLICATION_ID).toBeUndefined();
    expect(named.SUPPORT_API_KEY).toBeUndefined();
    expect(setup.webhooks.stripe).toEqual({ names: ["STRIPE_WEBHOOK_SECRET"], set: ["STRIPE_WEBHOOK_SECRET"] });
    expect(setup.webhooks.shopify).toEqual({ names: ["SHOPIFY_WEBHOOK_SECRET"], set: [] });
    expect(JSON.stringify(setup)).not.toContain(secret);
    expect(JSON.stringify(setup)).not.toContain("sk_test");
    expect(readinessSetup(null, env, ["stripe"])).toEqual({ settings: null, webhooks: {} });
    // Square's webhook URL is a setting beside its signature key, not a secret that verifies deliveries.
    expect(readinessSetup(MANIFEST, env, ["square"]).webhooks.square).toEqual({ names: ["SQUARE_WEBHOOK_SIGNATURE_KEY"], set: [] });
    // What the webhook route takes is added beside the signing settings, also with the manifest unread.
    const route = { receiving: ["stripe"], skipped: [{ id: "shopify", missing: ["SHOPIFY_WEBHOOK_SECRET"] }] };
    const routed = readinessSetup(MANIFEST, env, ["stripe", "shopify"], route);
    expect(routed.webhooks.stripe).toEqual({ names: ["STRIPE_WEBHOOK_SECRET"], set: ["STRIPE_WEBHOOK_SECRET"], route: { status: "receiving" } });
    expect(routed.webhooks.shopify).toEqual({ names: ["SHOPIFY_WEBHOOK_SECRET"], set: [], route: { status: "missing", missing: ["SHOPIFY_WEBHOOK_SECRET"] } });
    expect(readinessSetup(null, env, ["stripe"], route).webhooks).toEqual({ stripe: { names: [], set: [], route: { status: "receiving" } }, shopify: { names: [], set: [], route: { status: "missing", missing: ["SHOPIFY_WEBHOOK_SECRET"] } } });
  });

  it("knows the self-hosted stack's database", () => {
    expect(isSelfHostedDatabase("postgresql://brain:pw@postgres:5432/brain")).toBe(true);
    expect(isSelfHostedDatabase("postgresql://user:pass@db.example.test:5432/postgres")).toBe(false);
    expect(isSelfHostedDatabase("not a url")).toBe(false);
  });

  it("lists the data needs of every department the instance can run", () => {
    for (const d of INSTANCE_DEPARTMENTS) expect(DEPARTMENT_DATA_NEEDS[d.id]?.length, d.id).toBeGreaterThan(0);
  });
});

describe("readiness: the verdict", () => {
  const c = (status: ReadinessCheck["status"], nextStep: string | null): ReadinessCheck => ({ id: `c${++n}`, area: "settings", subject: null, status, reason: "r", nextStep });
  it("is ready, ready with warnings or not ready, with fails' steps before warnings' and each once", () => {
    expect(summarizeReadiness([c("pass", null), c("not_applicable", "x")], "t")).toMatchObject({ verdict: "ready", nextSteps: [], summary: { pass: 1, warn: 0, fail: 0, not_applicable: 1 } });
    expect(summarizeReadiness([c("warn", "w"), c("pass", null)], "t")).toMatchObject({ verdict: "ready_with_warnings", nextSteps: ["w"] });
    expect(summarizeReadiness([c("warn", "w"), c("fail", "f"), c("fail", "f"), c("fail", null)], "t")).toMatchObject({ verdict: "not_ready", nextSteps: ["f", "w"], moreSteps: 0 });
    const many = Array.from({ length: READINESS_MAX_STEPS + 2 }, (_, i) => c("fail", `s${i}`));
    expect(summarizeReadiness(many, "t")).toMatchObject({ moreSteps: 2, nextSteps: many.slice(0, READINESS_MAX_STEPS).map((x) => x.nextStep) });
  });
});

describe("readiness: sync verification keeps its outcome", () => {
  it("saves each run's days and statuses, and a failure to keep it doesn't fail the run", async () => {
    const memory = new InMemoryStore();
    const runs = new InMemoryVerifyRunStore();
    const period = verifyPeriod("2026-11-20", "2026-12-03", TZ);
    const report = await createVerifier({ memory, organizationId: ORG, connectors: [], skipped: [{ id: "square", reason: "missing SQUARE_APPLICATION_ID" }], runs, now: () => NOW }).run(period);
    expect(runs.runs).toEqual([
      {
        organizationId: ORG,
        generatedAt: NOW.toISOString(),
        startDay: "2026-11-20",
        endDay: "2026-12-03",
        timeZone: TZ,
        summary: { match: 0, mismatch: 0, unavailable: 4 },
        systems: report.systems.map((s) => ({ system: s.system, status: "unavailable" })),
      },
    ]);
    const lines: string[] = [];
    const broken = { saveVerifyRun: async () => Promise.reject(new RangeError("db down: secret detail")), latestVerifyRun: async () => null };
    const again = await createVerifier({ memory, organizationId: ORG, connectors: [], skipped: [], runs: broken, log: (l) => lines.push(l), now: () => NOW }).run(period, { system: "stripe" });
    expect(again.summary).toEqual({ match: 0, mismatch: 0, unavailable: 1 });
    expect(lines).toEqual(["verify: the outcome couldn't be kept (RangeError), so readiness won't see this run"]);
  });

  it("keeps the latest run per organization in memory", async () => {
    const runs = new InMemoryVerifyRunStore();
    await runs.saveVerifyRun(matched(ORG, hoursAgo(2)));
    await runs.saveVerifyRun({ ...matched(ORG, hoursAgo(2)), endDay: "2026-12-02" });
    await runs.saveVerifyRun(matched(ORG, hoursAgo(3)));
    await runs.saveVerifyRun(matched(OTHER, hoursAgo(1)));
    expect(await runs.latestVerifyRun(ORG)).toMatchObject({ generatedAt: hoursAgo(2), endDay: "2026-12-02" });
    expect(await runs.latestVerifyRun("nobody")).toBeNull();
  });
});

describe("readiness: what the support key sees", () => {
  /** A half-connected instance whose full report names settings, counts, times, a vendor error and commands. */
  async function halfConnected() {
    const memory = new InMemoryStore();
    await memory.appendSignals([signal("sale.line", hoursAgo(3), { sku: "SKU-1", quantity: 1 })]);
    await memory.saveCheckpoint(ORG, "shopify", HISTORICAL_COMPLETE, daysAgo(2));
    for (let i = 0; i < READINESS_DEAD_LETTER_LIMIT; i++) await memory.appendDeadLetter(deadLetter("stripe", "invalid_payload"));
    await memory.appendDeadLetter(deadLetter("klaviyo", "unknown_type"));
    return readReadiness(
      sources(memory, {
        setup: { settings: [...ALL_SET, { name: "STRIPE_SECRET_KEY", status: "invalid", required: true, instance: false, integrations: ["stripe"] }], webhooks: { stripe: { names: ["STRIPE_WEBHOOK_SECRET"], set: [] } } },
        enabledIntegrations: ["shopify", "stripe", "square"],
        skipped: [{ id: "square", reason: "missing SQUARE_APPLICATION_ID" }],
        syncStatus: [synced("shopify", hoursAgo(30)), synced("stripe", hoursAgo(2), { outcome: "failed", error: "Error: vendor answered 500 for https://api.example.test/v1/charges?key=abc for zephyrine@example.test" })],
        reasoning: reasoningRan(hoursAgo(0.5), { consecutiveFailures: 1 }),
        departments: ["sales", "inventory"],
        verifyRuns: new InMemoryVerifyRunStore(),
        backupRuns: new InMemoryBackupRunStore(),
        selfHosted: true,
      }),
    );
  }

  const phrases = new Set(Object.values(SUPPORT_READINESS_PHRASES).flatMap((p) => Object.values(p)));

  it("cuts each check to its id, its status and a fixed phrase", async () => {
    const report = await halfConnected();
    const cut = supportReadiness(report);
    expect(Object.keys(cut).sort()).toEqual(["checks", "generatedAt", "summary", "verdict"]);
    expect(cut).toMatchObject({ generatedAt: report.generatedAt, verdict: "not_ready", summary: report.summary });
    expect(cut.checks.map((c) => [c.id, c.status])).toEqual(report.checks.map((c) => [c.id, c.status]));
    for (const c of cut.checks) {
      expect(Object.keys(c).sort(), c.id).toEqual(["id", "reason", "status"]);
      expect(phrases.has(c.reason), `${c.id}: ${c.reason}`).toBe(true);
      expect(c.reason, c.id).not.toMatch(/\d/);
    }
    const byCut = Object.fromEntries(cut.checks.map((c) => [c.id, c]));
    expect(byCut["connector.stripe.sync"]).toEqual({ id: "connector.stripe.sync", status: "fail", reason: "last sync failed" });
    expect(byCut["connector.stripe.dead_letters"]).toEqual({ id: "connector.stripe.dead_letters", status: "fail", reason: "dead letters at or over the limit" });
    expect(byCut["connector.stripe.settings"]).toEqual({ id: "connector.stripe.settings", status: "warn", reason: "is syncing, but a setting is missing or not in the expected form" });
    expect(byCut["connector.square.settings"]).toEqual({ id: "connector.square.settings", status: "fail", reason: "isn't syncing" });
    expect(byCut["connector.shopify.sync"]).toEqual({ id: "connector.shopify.sync", status: "warn", reason: "no recent sync" });
    expect(byCut["department.inventory"]).toEqual({ id: "department.inventory", status: "fail", reason: "has none of the data its rules need" });
    expect(byCut.backups).toEqual({ id: "backups", status: "fail", reason: "no backup is recorded" });
    // The full report's reasons and steps carry what the support key must not see; the cut carries none of it.
    const full = JSON.stringify(report);
    const text = JSON.stringify(cut);
    for (const marker of ["example.test", "https://", "STRIPE_SECRET_KEY", "SQUARE_APPLICATION_ID", "invalid_payload", "npm run", "hours ago", "nextStep", "ageHours"]) {
      expect(full, marker).toContain(marker);
      expect(text, marker).not.toContain(marker);
    }
  });

  it("has a phrase of its own for every kind of check and status a report makes", async () => {
    const { memory, options } = await readyInstance();
    const reports = [
      await halfConnected(),
      await readReadiness(sources(memory, options)),
      await readReadiness(sources(new InMemoryStore(), { setup: { settings: null, webhooks: {} }, departmentsExplicit: false, departments: ["sales", "repairs"], supportKey: false, reasoning: null })),
      await readReadiness(sources(memory, { ...options, backupMaxAgeHours: 1 })),
    ];
    for (const report of reports) {
      for (const c of supportReadiness(report).checks) expect(["passes", "needs a look", "fails", "doesn't apply"], `${c.id} ${c.status}`).not.toContain(c.reason);
    }
  });

  it("shows a subject that isn't a plain id as other, and a kind it doesn't know with a plain phrase", () => {
    const report = summarizeReadiness(
      [
        { id: "connector.Weird Co.sync", area: "connector", subject: "Weird Co", status: "pass", reason: "Weird Co synced", nextStep: null },
        { id: "department.Weird Co", area: "department", subject: "Weird Co", status: "warn", reason: "x", nextStep: null },
        { id: "something_new", area: "settings", subject: null, status: "fail", reason: "x", nextStep: "y" },
        { id: "Odd Check", area: "settings", subject: null, status: "not_applicable", reason: "x", nextStep: null },
        { id: "retention", area: "retention", subject: null, status: "warn", reason: "x", nextStep: null },
        // A subject that isn't the id's second part leaves the id as it is.
        { id: "settings", area: "settings", subject: "shopify", status: "pass", reason: "x", nextStep: null },
      ],
      NOW.toISOString(),
    );
    expect(supportReadiness(report).checks).toEqual([
      { id: "connector.other.sync", status: "pass", reason: "synced recently" },
      { id: "department.other", status: "warn", reason: "lacks data, or the rules haven't run over it yet" },
      { id: "something_new", status: "fail", reason: "fails" },
      { id: "other", status: "not_applicable", reason: "doesn't apply" },
      { id: "retention", status: "warn", reason: "needs a look" },
      { id: "settings", status: "pass", reason: "the instance's own settings are set" },
    ]);
  });
});

// GET /v1/readiness over HTTP.
const newKey = (prefix: string) => `${prefix}${randomBytes(32).toString("hex")}`;
const INSTANCE_KEY = newKey("i");
const SUPPORT_KEY = newKey("s");
let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function serve(withReadiness = true, withSupport = true, supportKey = true) {
  const { memory, verifyRuns, options } = await readyInstance();
  const pipeline = new BrainPipeline({ memory, normalizers: [], extractors: [], reasoners: [], documentation: new StaticDocumentationSource([]) });
  const support: SupportStatusOptions = {
    instanceName: "Example Jewelers",
    version: "0.1.0",
    startedAt: new Date(hoursAgo(48)),
    retentionDays: 30,
    departments: ["sales", "inventory"],
    enabledIntegrations: ["shopify"],
    skipped: [],
    syncStatus: () => [synced("shopify", hoursAgo(1))],
    reasoning: () => reasoningRan(hoursAgo(0.5)),
    diagnostics: inMemoryDiagnostics(memory),
    now: () => NOW,
  };
  const recentSignals = memory.recentSignals.bind(memory);
  const reads: string[] = [];
  memory.recentSignals = async (org, limit, kinds) => (reads.push(org), recentSignals(org, limit, kinds));
  server = createServer(
    createBrainApp({
      pipeline,
      memory,
      organizationId: ORG,
      apiKey: INSTANCE_KEY,
      ...(supportKey ? { supportApiKey: SUPPORT_KEY } : {}),
      integrations: INTEGRATIONS,
      brief: { timeZone: TZ, now: () => NOW },
      thresholds: options.thresholds!,
      ...(withSupport ? { support } : {}),
      ...(withReadiness ? { readiness: { setup: options.setup!, departmentsExplicit: true, syncIntervalMinutes: 60, selfHosted: false, verifyRuns } } : {}),
    }),
  );
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return {
    memory,
    reads,
    get: (key: string) => fetch(`${base}/v1/readiness`, { headers: { authorization: `Bearer ${key}` } }),
    status: (key: string, query = "?readiness=1") => fetch(`${base}/v1/support/status${query}`, { headers: { authorization: `Bearer ${key}` } }),
  };
}

describe("GET /v1/readiness", () => {
  it("answers the instance key with the report, worked out from the instance's own settings and clock", async () => {
    const { get } = await serve();
    const res = await get(INSTANCE_KEY);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { readiness } = (await res.json()) as { readiness: ReadinessReport };
    expect(readiness).toMatchObject({ generatedAt: NOW.toISOString(), verdict: "ready", nextSteps: [] });
    expect(byId(readiness).monitoring).toMatchObject({ status: "pass" });
  });

  it("warns about monitoring when the instance has no support key", async () => {
    const { get } = await serve(true, true, false);
    const { readiness } = (await (await get(INSTANCE_KEY)).json()) as { readiness: ReadinessReport };
    expect(readiness.verdict).toBe("ready_with_warnings");
    expect(byId(readiness).monitoring).toMatchObject({ status: "warn" });
  });

  it("turns the support key down before reading anything", async () => {
    const { get, reads } = await serve();
    const res = await get(SUPPORT_KEY);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toEqual([]);
    expect((await get(newKey("x"))).status).toBe(401);
  });

  it("answers 503 when it isn't set up", async () => {
    for (const [readiness, support] of [[false, true], [true, false]] as const) {
      const { get } = await serve(readiness, support);
      const res = await get(INSTANCE_KEY);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "the readiness report isn't set up on this instance" });
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = undefined;
    }
  });
});

describe("GET /v1/support/status?readiness=1", () => {
  it("gives the support key the readiness summary, cut from the same report the instance key reads", async () => {
    const { get, status } = await serve();
    const res = await status(SUPPORT_KEY);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { readiness: SupportReadiness; instance: unknown };
    expect(body.instance).toMatchObject({ name: "Example Jewelers" });
    const { readiness: full } = (await (await get(INSTANCE_KEY)).json()) as { readiness: ReadinessReport };
    expect(body.readiness).toEqual(supportReadiness(full));
    expect(body.readiness).toMatchObject({ generatedAt: NOW.toISOString(), verdict: "ready" });
    expect(body.readiness.checks).toContainEqual({ id: "connector.shopify.sync", status: "pass", reason: "synced recently" });
    // The instance key reads the same section.
    expect(((await (await status(INSTANCE_KEY)).json()) as { readiness: unknown }).readiness).toEqual(body.readiness);
  });

  it("leaves the section out unless asked, and takes only 1", async () => {
    const { status, reads } = await serve();
    const plain = (await (await status(SUPPORT_KEY, "")).json()) as Record<string, unknown>;
    expect("readiness" in plain).toBe(false);
    // Without the flag, nothing readiness reads (stored records) is read.
    expect(reads).toEqual([]);
    for (const bad of ["?readiness=0", "?readiness=true", "?readiness=", "?days=1&readiness=yes"]) {
      const res = await status(SUPPORT_KEY, bad);
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: "readiness must be 1 when given" });
    }
    expect((await status(SUPPORT_KEY, "?days=1&readiness=1")).status).toBe(200);
  });

  it("answers null when readiness isn't set up, and names the error class when it can't be worked out", async () => {
    const off = await serve(false);
    expect(((await (await off.status(SUPPORT_KEY)).json()) as { readiness: unknown }).readiness).toBeNull();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    const broken = await serve();
    broken.memory.getCheckpoint = async () => {
      throw new TypeError("checkpoint for zephyrine@example.test unreadable");
    };
    const res = await broken.status(SUPPORT_KEY);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { readiness: unknown; integrations: unknown[] };
    expect(body.readiness).toEqual({ error: "the readiness report couldn't be worked out (typeerror)" });
    expect(body.integrations.length).toBe(1);
  });
});
