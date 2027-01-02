import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { catalogDocuments } from "@karatos/core";
import { PostgresBackupRunStore } from "@karatos/store-postgres";
import { recordBackup, type ScheduledConnector, type SupportStatus } from "../src/index.js";

// The real entry point, with pg backed by an in-process PGlite and one scheduled connector that can't reach its vendor.
const db = vi.hoisted(() => ({ current: undefined as PGlite | undefined }));

vi.mock("pg", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  db.current = new PGlite();
  // Real pg answers each query over a socket, so the event loop turns between queries. PGlite answers in this process
  // without ever turning it, so the startup documentation index sync (hundreds of queries) would hold off every HTTP
  // request, and every timer, for seconds. Letting the loop turn first keeps requests interleaved as they are in production.
  const query = async (text: string, params?: unknown[]) => {
    await new Promise((turn) => setImmediate(turn));
    if (params === undefined || params.length === 0) return { rows: (await db.current!.exec(text)).at(-1)?.rows ?? [] };
    return { rows: (await db.current!.query(text, params)).rows };
  };
  class Client {
    async connect() {}
    query = query;
    async end() {}
  }
  class Pool {
    query = query;
    on() {
      return this;
    }
    async end() {}
  }
  return { default: { Client, Pool } };
});

vi.mock("../src/sync.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/sync.js")>();
  const unreachable: ScheduledConnector = {
    id: "stripe",
    make: async () => {
      throw new Error("vendor unreachable");
    },
  };
  return { ...real, scheduledConnectors: () => ({ connectors: [unreachable], skipped: [{ id: "shopify", reason: "missing SHOPIFY_SHOP_DOMAIN" }] }) };
});

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer().once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

// The instance indexes one small document beside the catalog, not the repository's docs/: those are indexed in
// doc-search.test.ts, and the generated docs/integrations.md alone is one insert of several megabytes, which PGlite
// runs on this test's own thread, holding up the requests below for as long as it takes.
const docsDir = mkdtempSync(join(tmpdir(), "karatos-main-docs-"));
writeFileSync(join(docsDir, "opening.md"), "# Opening the store\n\nTurn off the alarm, then count the cases.\n");

const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
afterAll(async () => {
  process.emit("SIGTERM");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  exit.mockRestore();
  await db.current?.close();
  rmSync(docsDir, { recursive: true, force: true });
});

describe("main: the running instance", () => {
  it("serves its settings and the sync runner's latest runs on GET /v1/support/status", async () => {
    const port = await freePort();
    const supportKey = `s${randomBytes(32).toString("hex")}`;
    const instanceKey = `i${randomBytes(32).toString("hex")}`;
    vi.spyOn(console, "log").mockImplementation(() => {});
    Object.assign(process.env, {
      INSTANCE_NAME: "Example Jewelers",
      ORGANIZATION_ID: "example-jewelers",
      INSTANCE_API_KEY: instanceKey,
      SUPPORT_API_KEY: supportKey,
      SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres",
      PORT: String(port),
      DOCS_DIR: docsDir,
      ENABLED_INTEGRATIONS: "stripe, shopify",
      ENABLED_DEPARTMENTS: "repairs, sales, clienteling, bench",
      RAW_RETENTION_DAYS: "45",
      STORE_TIME_ZONE: "America/Phoenix",
      // Open around the clock, so the wait below is the same whenever the test runs.
      STORE_HOURS: "mon-sun 00:00-12:00, 12:00-24:00",
      STORE_CLOSED_DATES: "2026-01-01",
      AWAITING_REPLY_HOURS: "3",
      BENCH_STAGE_LIMIT_DAYS: "casting=1",
      BENCH_METAL_LOSS_PERCENT: "5",
      OTB_MONTHS: "4",
      OTB_STOCK_TO_SALES: "2.5",
      MEMO_TERM_DAYS: "45",
      CUSTOMER_VALUE_MIN_COHORT: "12",
      COVERAGE_LOOKBACK_DAYS: "120",
      REPAIR_LATE_GRACE_DAYS: "2",
      GOLD_HOLD_DAYS: "14",

      PO_LATE_GRACE_DAYS: "5",

      FILE_SEARCH_EXCLUDE: "dropbox, google_workspace:HR",
      BACKUP_MAX_AGE_HOURS: "48",
      // The store's own detail metafields, and shipping weights let in: the support status says so.
      SHOPIFY_DETAIL_METAFIELDS: "specs.metal=metal,specs.gold_weight=weightGrams",
      PRICE_USE_SHIPPING_WEIGHT: "on",
      // Stripe's webhooks are taken at PUBLIC_BASE_URL/v1/webhooks/stripe; Shopify's aren't set up.
      STRIPE_SECRET_KEY: ["rk", "test", "0".repeat(24)].join("_"),
      STRIPE_WEBHOOK_SECRET: ["whsec", "main", "0".repeat(24)].join("_"),
      PUBLIC_BASE_URL: "https://brain.example.test",
    });
    await import("../src/main.js");

    const status = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/support/status`, { headers: { authorization: `Bearer ${supportKey}` } });
      expect(res.status).toBe(200);
      return (await res.json()) as SupportStatus;
    };
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const first = await status();
    expect(first.instance).toMatchObject({ name: "Example Jewelers", organizationId: "example-jewelers", version });
    expect(first.retention).toEqual({ rawRetentionDays: 45 });
    // The store hours as the instance read them from its settings.
    expect(first.settings).toEqual({
      storeHours: {
        timeZone: "America/Phoenix",
        hours: "mon-sun 00:00-12:00, 12:00-24:00",
        week: Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, ["00:00-12:00", "12:00-24:00"]])),
        closedDates: ["2026-01-01"],
      },
      awaitingReplyHours: 3,
      productDetails: {
        shopifyDetailMetafields: { metal: ["specs.metal"], karat: [], weightGrams: ["specs.gold_weight"], stone: [], stoneCarat: [], size: [], finish: [] },
        isDefault: false,
        priceUseShippingWeight: true,
      },
    });
    expect([...first.departments].sort()).toEqual(["bench", "clienteling", "repairs", "sales"]);
    expect(first.migrations.count).toBeGreaterThan(0);
    // Scheduled reasoning is on by default. The only connector brings nothing, so the one run there can be is the
    // daily brief's own, when the instance starts after BRIEF_HOUR on the store's clock.
    expect(first.reasoning).toMatchObject({ scheduled: true, intervalMinutes: 60, consecutiveFailures: 0 });
    if (first.reasoning!.lastRun) expect(first.reasoning!.lastRun).toMatchObject({ trigger: "brief", outcome: "succeeded", error: null });
    expect(first.integrations.find((i) => i.id === "shopify")).toMatchObject({ syncing: false, notSyncingReason: "missing SHOPIFY_SHOP_DOMAIN" });
    // The pipeline counts those hours: a text 3.5 hours old is raised at AWAITING_REPLY_HOURS=3. The default hours and
    // 4-hour wait never would, since no 3.5 hours hold 4 open ones.
    const sentAt = new Date(Date.now() - 210 * 60_000).toISOString();
    const instance = { authorization: `Bearer ${instanceKey}`, "content-type": "application/json" };
    const ingested = await fetch(`http://127.0.0.1:${port}/v1/events`, {
      method: "POST",
      headers: instance,
      body: JSON.stringify({
        id: "evt_quo_main",
        source: "quo",
        type: "communication.message_logged",
        occurredAt: sentAt,
        receivedAt: sentAt,
        idempotencyKey: "quo:main:1",
        payload: { system: "Quo", channel: "sms", messageId: "quo:message:main", direction: "inbound", customerRefs: ["form_customer:mainphone"] },
      }),
    });
    expect(ingested.status).toBe(202);
    const reasoned = await fetch(`http://127.0.0.1:${port}/v1/reason`, { method: "POST", headers: instance });
    const { recommendations } = (await reasoned.json()) as { recommendations: { id: string; summary: string }[] };
    const waiting = recommendations.find((r) => r.id.startsWith("rec_clienteling_awaiting_reply_others_"));
    expect(waiting?.summary).toContain("waited 3 or more business hours");
    // The lead desk, kept in Postgres: that text is a lead, past due at the default 2-hour target on these hours.
    const leads = (await (await fetch(`http://127.0.0.1:${port}/v1/leads`, { headers: instance })).json()) as { leads: { status: string; pastDue: boolean; source: string; pastDueSignaledAt: string | null }[]; settings: Record<string, number> };
    expect(leads.settings).toEqual({ replyTargetHours: 2, quietDays: 3, lookbackDays: 60 });
    expect(leads.leads).toEqual([expect.objectContaining({ status: "waiting", pastDue: true, source: "Quo", pastDueSignaledAt: expect.any(String) })]);
    const pastDue = (await (await fetch(`http://127.0.0.1:${port}/v1/signals?kind=lead.past_due`, { headers: instance })).json()) as { signals: unknown[] };
    expect(pastDue.signals).toHaveLength(1);
    // The bench rules read the instance's own limits: a job two days in casting is past BENCH_STAGE_LIMIT_DAYS=casting=1,
    // and 0.40 g lost of 10 g is inside BENCH_METAL_LOSS_PERCENT=5 though past the default 3%.
    const castAt = new Date(Date.now() - 2.5 * 86_400_000).toISOString();
    const staged = await fetch(`http://127.0.0.1:${port}/v1/events`, {
      method: "POST",
      headers: instance,
      body: JSON.stringify({
        id: "evt_bench_main",
        source: "inventory_pos",
        type: "bench_job.stage_recorded",
        occurredAt: castAt,
        receivedAt: castAt,
        idempotencyKey: "pos:main:bench:1",
        payload: { jobId: "J-MAIN", stage: "casting", jeweler: "Ana", metalInGrams: 10, metalOutGrams: 9.6 },
      }),
    });
    expect(staged.status).toBe(202);
    const benchRun = (await (await fetch(`http://127.0.0.1:${port}/v1/reason`, { method: "POST", headers: instance })).json()) as { recommendations: { id: string; summary: string }[] };
    const benchRecs = benchRun.recommendations.filter((r) => r.id.startsWith("rec_bench_"));
    expect(benchRecs.map((r) => r.summary)).toEqual(["Bench job J-MAIN has been in casting for 2 days with Ana, past the 1-day limit. Find out what's holding it up."]);
    await vi.waitFor(async () => {
      const stripe = (await status()).integrations.find((i) => i.id === "stripe");
      expect(stripe?.lastSync).toMatchObject({ mode: "historical", outcome: "failed", error: "Error: vendor unreachable" });
    });
    // Documentation search indexed DOCS_DIR and the catalog at startup. That is one save per document, 250 and more,
    // which takes PGlite over a second here, so this wait allows for the whole sync rather than the default second.
    await vi.waitFor(
      async () => {
        expect((await status()).docSearch).toMatchObject({ syncing: false, lastSync: { outcome: "succeeded", result: { documents: catalogDocuments().length + 1 } } });
      },
      { timeout: 10_000 },
    );
    // Business file search synced at startup, with the exclusions from FILE_SEARCH_EXCLUDE; no file connector has brought anything in.
    await vi.waitFor(async () => {
      expect((await status()).fileSearch).toMatchObject({ embedder: "local-hash-v1", exclusions: 2, lastSync: { outcome: "succeeded", counts: { files: 0, events: 0 } } });
    });
    const files = await fetch(`http://127.0.0.1:${port}/v1/docs/search?q=handbook&corpus=files`, { headers: instance });
    expect(await files.json()).toEqual({ query: "handbook", corpus: "files", embedder: "local-hash-v1", results: [] });
    // Threshold suggestions read the instance's own settings and calendar, and are the instance key's alone.
    const suggestions = await fetch(`http://127.0.0.1:${port}/v1/thresholds/suggestions?days=30`, { headers: instance });
    const { thresholds } = (await suggestions.json()) as { thresholds: { period: { timeZone: string; days: number }; suggestions: { setting: string; stage?: string; current: number }[] } };
    expect(thresholds.period).toMatchObject({ timeZone: "America/Phoenix", days: 30 });
    const current = Object.fromEntries(thresholds.suggestions.map((s) => [s.stage ? `${s.setting}:${s.stage}` : s.setting, s.current]));
    expect(current).toMatchObject({ AWAITING_REPLY_HOURS: 3, "BENCH_STAGE_LIMIT_DAYS:casting": 1, "BENCH_STAGE_LIMIT_DAYS:design": 7, BENCH_METAL_LOSS_PERCENT: 5, OTB_MONTHS: 4, OTB_STOCK_TO_SALES: 2.5, MEMO_TERM_DAYS: 45, CUSTOMER_VALUE_MIN_COHORT: 12, REPAIR_LATE_GRACE_DAYS: 2, GOLD_HOLD_DAYS: 14, PO_LATE_GRACE_DAYS: 5 });
    // The vendor desk runs with PO_LATE_GRACE_DAYS; with nothing that reads purchase orders or supplier invoices connected it
    // says so, and it is the instance key's alone.
    const vendors = (await (await fetch(`http://127.0.0.1:${port}/v1/vendors`, { headers: instance })).json()) as { vendors: { settings: { lateGraceDays: number } }; coverage: { state: string } };
    expect(vendors.vendors.settings.lateGraceDays).toBe(5);
    expect(vendors.coverage.state).toBe("not_connected");
    // The repair desk runs with REPAIR_LATE_GRACE_DAYS; with nothing that sends repair tickets connected it says so.
    const repairs = (await (await fetch(`http://127.0.0.1:${port}/v1/repairs`, { headers: instance })).json()) as { repairs: { settings: { lateGraceDays: number } }; coverage: { state: string } };
    expect(repairs.repairs.settings.lateGraceDays).toBe(2);
    expect(repairs.coverage.state).toBe("not_connected");
    // The gold buying desk runs with GOLD_HOLD_DAYS; with nothing that feeds it connected it says so.
    const gold = (await (await fetch(`http://127.0.0.1:${port}/v1/gold-buying`, { headers: instance })).json()) as { goldBuying: { settings: { holdDays: number } }; coverage: { state: string } };
    expect(gold.goldBuying.settings.holdDays).toBe(14);
    expect(gold.coverage.state).toBe("not_connected");
    // Customer value runs with CUSTOMER_VALUE_MIN_COHORT; with no store or point of sale connected it says so, with no
    // figure, and it is the instance key's alone.
    const cv = (await (await fetch(`http://127.0.0.1:${port}/v1/customers/value`, { headers: instance })).json()) as { customerValue: { status: string; settings: { minCohort: number } }; coverage: { state: string } };
    expect(cv.customerValue).toMatchObject({ status: "not_connected", settings: { minCohort: 12 } });
    expect(cv.coverage.state).toBe("not_connected");
    // Coverage runs with COVERAGE_LOOKBACK_DAYS, and the not-connected line says it.
    expect((cv.coverage as unknown as { lookbackDays: number; text: string }).lookbackDays).toBe(120);
    expect((cv.coverage as unknown as { text: string }).text).toContain("A system that has sent nothing for it in the last 120 days counts as not connected.");
    expect((await fetch(`http://127.0.0.1:${port}/v1/customers/value`, { headers: { authorization: `Bearer ${supportKey}` } })).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${port}/v1/customers/value`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${port}/v1/customers/value`, { method: "POST", headers: instance })).status).toBe(405);
    // Open to buy runs with OTB_MONTHS and OTB_STOCK_TO_SALES; with no store or point of sale connected it says so, with
    // no figure, and it is the instance key's alone.
    const otb = (await (await fetch(`http://127.0.0.1:${port}/v1/open-to-buy`, { headers: instance })).json()) as { openToBuy: { status: string; settings: { months: number; stockToSales: number }; categories: unknown }; coverage: { state: string } };
    expect(otb.openToBuy).toMatchObject({ status: "not_connected", settings: { months: 4, stockToSales: 2.5 } });
    expect(otb.coverage.state).toBe("not_connected");
    expect((await fetch(`http://127.0.0.1:${port}/v1/open-to-buy`, { headers: { authorization: `Bearer ${supportKey}` } })).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${port}/v1/thresholds/suggestions`, { headers: { authorization: `Bearer ${supportKey}` } })).status).toBe(403);
    // The year review runs; with nothing connected each section says so, with no figure, and it is the instance key's alone.
    const review = (await (await fetch(`http://127.0.0.1:${port}/v1/review?period=2025`, { headers: instance })).json()) as { review: { period: { id: string; timeZone?: string }; timeZone: string; sales: { status: string; current: { revenueCents: number | null } }; service: { reviews: { status: string } }; customers: { status: string; customerValue: { route: string; text: string } | null } } };
    expect(review.review).toMatchObject({ period: { id: "2025" }, timeZone: "America/Phoenix", sales: { status: "not_connected", current: { revenueCents: null } }, service: { reviews: { status: "not_connected" } } });
    // Its customers section links the customer value report, which the instance serves, without repeating its figures.
    expect(review.review.customers.customerValue).toEqual({ route: "GET /v1/customers/value", text: "Each customer's value, by channel and segment, is in GET /v1/customers/value; it isn't repeated here." });
    const printed = await fetch(`http://127.0.0.1:${port}/v1/review?period=2025&format=md`, { headers: instance });
    expect(printed.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await printed.text()).toContain("# Review of 2025");
    expect((await fetch(`http://127.0.0.1:${port}/v1/review`, { headers: { authorization: `Bearer ${supportKey}` } })).status).toBe(403);
    // Sales pace reads the store's calendar; with no store or point of sale connected it says so, with no figure, and it
    // is the instance key's alone.
    const pace = (await (await fetch(`http://127.0.0.1:${port}/v1/sales/pace`, { headers: instance })).json()) as { pace: { status: string; timeZone: string; settings: { alertShare: number }; text: string }; coverage: { state: string } };
    // SALES_PACE_ALERT_PERCENT=40 is set by a block below while the file is collected.
    expect(pace.pace).toMatchObject({ status: "not_connected", timeZone: "America/Phoenix", settings: { alertShare: 0.4 } });
    expect(pace.coverage.state).toBe("not_connected");
    expect(pace.pace.text).toContain("not connected: Shopify, point of sale");
    expect((await fetch(`http://127.0.0.1:${port}/v1/sales/pace`, { headers: { authorization: `Bearer ${supportKey}` } })).status).toBe(403);
  });
});

// The retail rules' day limits, read by the same running instance. Kept apart from the test above so each can change on
// its own: these settings are set while the file is collected, before that test starts the instance, and this test runs
// after it, on the port and key it set.
describe("main: the retail rules' day limits", () => {
  Object.assign(process.env, { INVENTORY_AGED_DAYS: "90", REPAIR_PICKUP_REMINDER_DAYS: "5", REPAIR_UNCLAIMED_DAYS: "60", CUSTOM_ORDER_STALLED_DAYS: "7", SALES_PACE_ALERT_PERCENT: "40" });

  it("runs the repairs rule with them, and threshold suggestions report them", async () => {
    await import("../src/main.js");
    const base = `http://127.0.0.1:${process.env.PORT}`;
    const instance = { authorization: `Bearer ${process.env.INSTANCE_API_KEY}`, "content-type": "application/json" };
    const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    const send = async (n: number, type: string, payload: Record<string, unknown>, occurredAt: string) => {
      const res = await fetch(`${base}/v1/events`, {
        method: "POST",
        headers: instance,
        body: JSON.stringify({ id: `evt_limits_${n}`, source: "inventory_pos", type, occurredAt, receivedAt: occurredAt, idempotencyKey: `pos:limits:${n}`, payload }),
      });
      expect(res.status).toBe(202);
    };
    // Ready 6 days: past REPAIR_PICKUP_REMINDER_DAYS=5, where the default 30 would wait.
    await send(1, "repair.received", { ticketId: "R-LIMITS", customerId: "pos:customer:limits", itemDescription: "Ring", work: "Sizing", promisedBy: "2099-01-01", estimateCents: 4_000 }, at(20));
    await send(2, "repair.status_changed", { ticketId: "R-LIMITS", status: "ready" }, at(6));
    const run = (await (await fetch(`${base}/v1/reason`, { method: "POST", headers: instance })).json()) as { recommendations: { id: string; summary: string }[] };
    expect(run.recommendations.filter((r) => r.id.startsWith("rec_repairs_")).map((r) => r.summary)).toEqual([
      "Repair R-LIMITS (Ring) has been ready for 6 days. Remind the customer to pick it up.",
    ]);

    const suggestions = await fetch(`${base}/v1/thresholds/suggestions?days=30`, { headers: instance });
    const { thresholds } = (await suggestions.json()) as { thresholds: { suggestions: { setting: string; current: number }[] } };
    const current = Object.fromEntries(thresholds.suggestions.map((s) => [s.setting, s.current]));
    expect(current).toMatchObject({ INVENTORY_AGED_DAYS: 90, REPAIR_PICKUP_REMINDER_DAYS: 5, CUSTOM_ORDER_STALLED_DAYS: 7 });
  });
});

// Clienteling's, buying's and finance's day limits, read by the same running instance, and every tunable rule setting
// on the support status. Kept apart like the block above: these settings are set while the file is collected, and this
// test runs after both above, on the port and keys they set.
describe("main: clienteling, buying and finance day limits", () => {
  Object.assign(process.env, { MISSED_CALL_DAYS: "14", VIP_LAPSED_DAYS: "200", OCCASION_LEAD_DAYS: "30", MEMO_WARNING_DAYS: "21", INVOICE_OVERDUE_DAYS: "45", CASH_DEPOSIT_LAG_DAYS: "5", FUNNEL_DROP_ALERT_PERCENT: "30", STORE_GOALS: "web_sales_per_day=1..5; online_revenue_per_month=25000", QUALITY_LEAD_MIN_CENTS: "500000" });

  it("runs the missed-calls rule with its window, lists every limit for support, and threshold suggestions report them", async () => {
    await import("../src/main.js");
    const base = `http://127.0.0.1:${process.env.PORT}`;
    const instance = { authorization: `Bearer ${process.env.INSTANCE_API_KEY}`, "content-type": "application/json" };
    // Missed 10 days ago and never returned: inside MISSED_CALL_DAYS=14, where the default 7 would have dropped it.
    const occurredAt = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const res = await fetch(`${base}/v1/events`, {
      method: "POST",
      headers: instance,
      body: JSON.stringify({
        id: "evt_more_limits_1",
        source: "twilio",
        type: "communication.call_logged",
        occurredAt,
        receivedAt: occurredAt,
        idempotencyKey: "twilio:more-limits:1",
        payload: { callId: "CA-more-limits", contactRef: "twilio:contact:more-limits", direction: "inbound", status: "no-answer", missed: true },
      }),
    });
    expect(res.status).toBe(202);
    const run = (await (await fetch(`${base}/v1/reason`, { method: "POST", headers: instance })).json()) as { recommendations: { id: string; summary: string }[] };
    expect(run.recommendations.filter((r) => r.id.startsWith("rec_clienteling_missed_calls")).map((r) => r.summary)).toEqual([
      expect.stringMatching(/^1 caller rang the store once in the last 14 days without getting through.*The oldest missed call was 10 days ago\./),
    ]);

    // The support key sees each tunable rule setting's value and whether it is the default: settings, nothing more.
    const status = (await (await fetch(`${base}/v1/support/status`, { headers: { authorization: `Bearer ${process.env.SUPPORT_API_KEY}` } })).json()) as SupportStatus;
    expect(Object.keys(status).sort()).toEqual(
      ["deadLetters", "departments", "docSearch", "events", "fileSearch", "instance", "integrations", "limits", "migrations", "reasoning", "retention", "settings", "webhooks"].sort(),
    );
    const tuned = (value: number, fallback: number) => ({ value, default: fallback, isDefault: value === fallback });
    expect(status.limits).toEqual({
      AWAITING_REPLY_HOURS: tuned(3, 4),
      BENCH_STAGE_LIMIT_DAYS: {
        value: { design: 7, casting: 1, setting: 4, finishing: 3, qc: 2, on_hold: 14 },
        default: { design: 7, casting: 4, setting: 4, finishing: 3, qc: 2, on_hold: 14 },
        isDefault: false,
      },
      BENCH_METAL_LOSS_PERCENT: tuned(5, 3),
      BENCH_LABOR_RATE: { ...tuned(45, 45), jewelers: 0 },
      BENCH_DAILY_HOURS: { ...tuned(6, 6), jewelers: 0 },
      SALES_PACE_ALERT_PERCENT: tuned(40, 50),
      LEAD_REPLY_TARGET_HOURS: tuned(2, 2),
      LEAD_QUIET_DAYS: tuned(3, 3),
      MARKETING_NO_SALES_DAYS: tuned(7, 7),
      REVIEW_ASK_DAYS: tuned(7, 7),
      PRODUCT_COVER_DAYS: tuned(14, 14),
      CATALOG_GAP_MIN_CENTS: tuned(50_000, 50_000),
      APPOINTMENT_CONVERSION_DAYS: tuned(14, 14),
      AUDIENCE_COOLDOWN_DAYS: tuned(14, 14),
      SEASON_LEAD_DAYS: tuned(45, 45),
      SEASON_SHIP_DAYS: tuned(5, 5),
      PAIRING_MIN_ORDERS: tuned(5, 5),
      PAIRING_WINDOW_DAYS: tuned(365, 365),
      FUNNEL_DROP_ALERT_PERCENT: tuned(30, 25),
      STORE_GOALS: { value: { web_sales_per_day: 1, "web_sales_per_day.high": 5, online_revenue_per_month: 2_500_000 }, default: {}, isDefault: false },
      QUALITY_LEAD_MIN_CENTS: tuned(500_000, 300_000),
      PRICE_TARGET_MARGIN_PERCENT: tuned(50, 50),
      MONEY_RESULT_DAYS: tuned(14, 14),
      RETURN_RATE_ALERT_PERCENT: tuned(100, 100),
      GIFT_CARD_NUDGE_DAYS: tuned(30, 30),
      OTB_MONTHS: tuned(4, 3),
      OTB_STOCK_TO_SALES: tuned(2.5, 3),
      MEMO_TERM_DAYS: tuned(45, 60),
      CUSTOMER_VALUE_MIN_COHORT: tuned(12, 10),
      COVERAGE_LOOKBACK_DAYS: tuned(120, 90),
      REPAIR_LATE_GRACE_DAYS: tuned(2, 0),
      GOLD_HOLD_DAYS: tuned(14, 10),

      PO_LATE_GRACE_DAYS: tuned(5, 3),

      INVENTORY_AGED_DAYS: tuned(90, 270),
      REPAIR_PICKUP_REMINDER_DAYS: tuned(5, 30),
      REPAIR_UNCLAIMED_DAYS: tuned(60, 180),
      CUSTOM_ORDER_STALLED_DAYS: tuned(7, 14),
      MISSED_CALL_DAYS: tuned(14, 7),
      VIP_LAPSED_DAYS: tuned(200, 365),
      OCCASION_LEAD_DAYS: tuned(30, 21),
      MEMO_WARNING_DAYS: tuned(21, 14),
      INVOICE_OVERDUE_DAYS: tuned(45, 30),
      CASH_DEPOSIT_LAG_DAYS: tuned(5, 3),
      // Set by the block below, while the file is collected.
      CASH_DEPOSIT_WINDOW_DAYS: tuned(45, 30),
      CUSTOM_ORDER_AT_RISK_DAYS: tuned(10, 7),
      APPRAISAL_UPDATE_YEARS: tuned(2, 3),
      CAMPAIGN_MEASURE_DAYS: tuned(14, 14),
      STRUCTURING_REVIEW_DAYS: tuned(60, 30),
      WARRANTY_REVIEW_DAYS: tuned(90, 90),
      REORDER_SALES_DAYS: tuned(90, 60),
      CUSTOM_QUOTE_FOLLOWUP_DAYS: tuned(5, 3),
    });

    const suggestions = await fetch(`${base}/v1/thresholds/suggestions?days=30`, { headers: instance });
    const { thresholds } = (await suggestions.json()) as { thresholds: { suggestions: { setting: string; current: number }[] } };
    const current = Object.fromEntries(thresholds.suggestions.map((s) => [s.setting, s.current]));
    expect(current).toMatchObject({ VIP_LAPSED_DAYS: 200, INVOICE_OVERDUE_DAYS: 45, CASH_DEPOSIT_LAG_DAYS: 5, SALES_PACE_ALERT_PERCENT: 40, FUNNEL_DROP_ALERT_PERCENT: 30, QUALITY_LEAD_MIN_CENTS: 500_000 });
  });
});

// Custom orders', appraisals', marketing's, finance's, compliance's and inventory's limits, read by the same running
// instance. Kept apart like the blocks above: these settings are set while the file is collected, and this test runs
// after them, on the port and keys they set. None of these departments is enabled there, so the rules themselves are
// covered in brain.test.ts; here the instance reads the settings, lists them for support and calibrates against them.
describe("main: the remaining retail day limits", () => {
  Object.assign(process.env, {
    CASH_DEPOSIT_WINDOW_DAYS: "45",
    CUSTOM_ORDER_AT_RISK_DAYS: "10",
    APPRAISAL_UPDATE_YEARS: "2",
    CAMPAIGN_MEASURE_DAYS: "14",
    STRUCTURING_REVIEW_DAYS: "60",
    REORDER_SALES_DAYS: "90",
    CUSTOM_QUOTE_FOLLOWUP_DAYS: "5",
  });

  it("lists each one for support as set, or as the default when written at it or left out, and calibrates against its own", async () => {
    await import("../src/main.js");
    const base = `http://127.0.0.1:${process.env.PORT}`;
    const status = (await (await fetch(`${base}/v1/support/status`, { headers: { authorization: `Bearer ${process.env.SUPPORT_API_KEY}` } })).json()) as SupportStatus;
    expect(status.limits).toMatchObject({
      CASH_DEPOSIT_WINDOW_DAYS: { value: 45, default: 30, isDefault: false },
      CUSTOM_ORDER_AT_RISK_DAYS: { value: 10, default: 7, isDefault: false },
      APPRAISAL_UPDATE_YEARS: { value: 2, default: 3, isDefault: false },
      CAMPAIGN_MEASURE_DAYS: { value: 14, default: 14, isDefault: true },
      STRUCTURING_REVIEW_DAYS: { value: 60, default: 30, isDefault: false },
      WARRANTY_REVIEW_DAYS: { value: 90, default: 90, isDefault: true },
      REORDER_SALES_DAYS: { value: 90, default: 60, isDefault: false },
      CUSTOM_QUOTE_FOLLOWUP_DAYS: { value: 5, default: 3, isDefault: false },
    });

    const instance = { authorization: `Bearer ${process.env.INSTANCE_API_KEY}` };
    const { thresholds } = (await (await fetch(`${base}/v1/thresholds/suggestions?days=30`, { headers: instance })).json()) as {
      thresholds: { suggestions: { setting: string; current: number }[] };
    };
    expect(thresholds.suggestions.find((s) => s.setting === "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ current: 10 });
    expect(thresholds.suggestions.find((s) => s.setting === "CUSTOM_QUOTE_FOLLOWUP_DAYS")).toMatchObject({ current: 5 });
  });
});

// Go-live readiness on the same running instance. Kept apart like the blocks above: it runs after them, on the port and
// keys the first one set, and reads what the instance has by then.
describe("main: go-live readiness", () => {
  it("reports what's missing to the instance key only, and reads the last verification from the database", async () => {
    await import("../src/main.js");
    const base = `http://127.0.0.1:${process.env.PORT}`;
    const instance = { authorization: `Bearer ${process.env.INSTANCE_API_KEY}`, "content-type": "application/json" };
    type Report = { readiness: { verdict: string; nextSteps: string[]; checks: { id: string; status: string; reason: string }[] } };
    const readiness = async () => {
      const res = await fetch(`${base}/v1/readiness`, { headers: instance });
      expect(res.status).toBe(200);
      const { readiness } = (await res.json()) as Report;
      return { ...readiness, check: (id: string) => readiness.checks.find((c) => c.id === id) };
    };
    const first = await readiness();
    expect(first.verdict).toBe("not_ready");
    expect(first.check("connector.shopify.settings")).toMatchObject({ status: "fail", reason: "Shopify isn't syncing: missing SHOPIFY_SHOP_DOMAIN" });
    expect(first.check("connector.stripe.import")?.status).toBe("fail");
    expect(first.check("connector.stripe.webhooks")).toMatchObject({ status: "pass", reason: "Stripe's webhooks are taken at /v1/webhooks/stripe, each checked against its signature; none has arrived yet" });
    expect(first.check("connector.shopify.webhooks")).toMatchObject({ status: "not_applicable" });
    expect(first.check("connector.shopify.webhooks")?.reason).toContain("SHOPIFY_WEBHOOK_SECRET");

    // The webhook route, wired to the same pipeline and Postgres: a signed Stripe delivery is stored once; Shopify's path,
    // not set up, answers 404 like any unknown one; a bad signature 401.
    const t = Math.floor(Date.now() / 1000);
    const event = JSON.stringify({ id: "evt_main1", object: "event", type: "customer.created", created: t, data: { object: { id: "cus_main1", object: "customer", created: t } } });
    const signature = `t=${t},v1=${createHmac("sha256", process.env.STRIPE_WEBHOOK_SECRET!).update(`${t}.${event}`).digest("hex")}`;
    const deliver = (path: string, headers: Record<string, string>) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: event });
    expect((await deliver("/v1/webhooks/stripe", { "stripe-signature": signature })).status).toBe(200);
    expect((await deliver("/v1/webhooks/stripe", { "stripe-signature": signature })).status).toBe(200);
    expect((await deliver("/v1/webhooks/stripe", { "stripe-signature": signature.replace("v1=", "v1=0") })).status).toBe(401);
    expect((await deliver("/v1/webhooks/shopify", {})).status).toBe(404);
    const stored = await db.current!.query<{ n: number }>("select count(*)::int as n from events where organization_id = $1 and source = 'stripe'", [process.env.ORGANIZATION_ID]);
    expect(stored.rows[0]!.n).toBe(1);
    // Each answer is counted in the database's delivery health, after the answer: two accepted, one unauthorized.
    await vi.waitFor(async () => {
      const health = await db.current!.query<{ integration: string; last_rejected_reason: string; accepted: number; rejected: number }>(
        `select w.integration, w.last_rejected_reason, sum(h.accepted)::int as accepted, sum(h.rejected)::int as rejected
           from webhook_health w join webhook_health_hours h using (organization_id, integration) where w.organization_id = $1 group by 1, 2`,
        [process.env.ORGANIZATION_ID],
      );
      expect(health.rows).toEqual([{ integration: "stripe", last_rejected_reason: "unauthorized", accepted: 2, rejected: 1 }]);
    });
    const delivered = await readiness();
    expect(delivered.check("connector.stripe.webhooks")).toMatchObject({ status: "pass", reason: "Stripe's webhooks are taken at /v1/webhooks/stripe, each checked against its signature; the last was accepted just now" });
    const support = (await (await fetch(`${base}/v1/support/status`, { headers: { authorization: `Bearer ${process.env.SUPPORT_API_KEY}` } })).json()) as SupportStatus;
    expect(support.webhooks).toEqual([
      { id: "stripe", receivingSince: expect.any(String), lastAcceptedAt: expect.any(String), lastRejectedAt: expect.any(String), lastRejectedReason: "unauthorized", last24h: { accepted: 2, rejected: 1, pings: 0, earlySyncs: 0, replays: 0 } },
    ]);
    expect(first.check("verify")).toMatchObject({ status: "warn" });
    expect(first.check("monitoring")?.status).toBe("pass");
    // A Supabase database whose operator hasn't said the host takes backups, and has recorded none.
    expect(first.check("backups")).toMatchObject({ status: "fail", reason: "no backup has been recorded, so nothing shows the business's data could be restored" });
    expect(first.check("retention")?.reason).toContain("after 45 days");
    expect(first.nextSteps.length).toBeGreaterThan(0);
    expect((await fetch(`${base}/v1/readiness`, { headers: { authorization: `Bearer ${process.env.SUPPORT_API_KEY}` } })).status).toBe(403);

    // A verification of Stripe, which can't reach its vendor here, is kept in Postgres and read back by readiness.
    const yesterday = new Date(Date.now() - 86_400_000 * 2).toISOString().slice(0, 10);
    const verified = await fetch(`${base}/v1/verify`, { method: "POST", headers: instance, body: JSON.stringify({ system: "stripe", from: yesterday, to: yesterday }) });
    expect(verified.status).toBe(200);
    const after = await readiness();
    expect(after.check("verify")).toMatchObject({ status: "warn" });
    expect(after.check("verify")?.reason).toMatch(new RegExp(`^the last sync verification \\(.+, ${yesterday} to ${yesterday}\\) couldn't check stripe$`));

    // The backup job records a backup in the same database (npm run backup:record): 30 hours old, inside BACKUP_MAX_AGE_HOURS=48.
    const client = { query: async <T>(text: string, params?: unknown[]) => ({ rows: (await db.current!.query<T>(text, params)).rows }) };
    const thirtyHoursAgo = new Date(Date.now() - 30 * 3_600_000).toISOString();
    await recordBackup({ argv: ["--where", "off_machine", "--verified", "--size", "52428800", "--sha256", "c".repeat(64), "--at", thirtyHoursAgo], env: process.env, store: new PostgresBackupRunStore(client), now: new Date() });
    const backedUp = await readiness();
    expect(backedUp.check("backups")).toMatchObject({ status: "pass", reason: "the last recorded backup (30 hours ago, 52.4 MB) was read back and is kept off the database's machine" });
  });
});
