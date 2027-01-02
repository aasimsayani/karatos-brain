import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type StoredEvent } from "@karatos/core";
import { instanceCoverage, storeHours, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  createBrainApp,
  createInstancePipeline,
  createMoneyList,
  createMoneyResults,
  createVendorDesk,
  loadInstanceConfig,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
  vendorDeskContext,
  vendorDeskProbe,
} from "../src/index.js";
import { at, invoiceEvents, memo, NOW, openToBuy, orderEvents, ORG, products, saleEvents, TZ } from "../../retail/test/vendor-desk-fixture.js";

/**
 * The vendor desk on a running instance: the hand-worked fixture (packages/retail/test/vendor-desk-fixture.ts, where
 * every figure is worked out) posted to POST /v1/events through the instance's own pipeline, with its payload checks:
 * purchase orders and their receipts, supplier invoice lines as the supplier invoices connector writes them, NetSuite's
 * purchase order and sales. Then the route, coverage, the brief, ask, the money list and its results, Slack, readiness
 * and the threshold suggestion.
 */

const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const DAY = 86_400_000;

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => {
  const facts: CoverageFacts = { now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) };
  return async () => instanceCoverage(facts);
};

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

type Stores = { memory: InMemoryStore; actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore };
const stores = (): Stores => ({ memory: new InMemoryStore(), actions: new InMemoryMoneyListStore(), results: new InMemoryMoneyResultStore() });

async function start(options: { vendors?: false; graceDays?: number; coverage?: () => Promise<InstanceCoverage>; stores?: Stores; clock?: { now: Date } } = {}) {
  const { memory, actions, results } = options.stores ?? stores();
  const clock = options.clock ?? { now: new Date(NOW) };
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => clock.now });
  const vendors = createVendorDesk({
    memory,
    organizationId: ORG,
    timeZone: TZ,
    now: () => clock.now,
    products: async () => products(),
    memo: async () => memo(),
    openToBuy: async () => openToBuy(),
    ...(options.graceDays !== undefined ? { settings: { lateGraceDays: options.graceDays } } : {}),
  });
  const moneyResults = createMoneyResults({ memory, store: results, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, results: moneyResults, ...(options.vendors === false ? {} : { vendors: () => vendors.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    moneyList,
    moneyResults,
    ...(options.vendors === false ? {} : { vendors }),
    ...(options.coverage ? { coverage: options.coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const post = async (e: Pick<StoredEvent, "source" | "type" | "occurredAt" | "payload">) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${e.source}_${n}_${clock.now.getTime()}`, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.occurredAt, idempotencyKey: `${e.source}:${n}:${clock.now.getTime()}`, payload: e.payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, post, clock, memory, vendors, stores: { memory, actions, results } };
}

type T = Awaited<ReturnType<typeof start>>;

async function seed(t: T) {
  for (const e of [...orderEvents(), ...invoiceEvents(), ...saleEvents()]) await t.post(e);
}

const opportunities = async (t: T) => (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: Record<string, any>[] }) => i.opportunities) as Record<string, any>[];
const CONTACT = /@|555-01|phone|email/i;

describe("GET /v1/vendors", () => {
  it("gives each vendor's orders, lead time, fill, invoice accuracy, warranty gaps, sell-through, spend and rank, worked out by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/vendors");
    expect(res.status).toBe(200);
    const v = res.body.vendors;
    expect(v).toMatchObject({ status: "ok", settings: { lateGraceDays: 3 } });
    expect(v.totals).toEqual({ vendors: 3, openOrders: 3, openValueCents: 105_000, openValueUnknown: 0, lateOrders: 2, lateValueCents: 75_000, overBilledLines: 1, overBilledCents: 3_000, warrantyGaps: 1, spend365Cents: 142_500 });
    const gem = v.vendors.find((r: { vendor: string }) => r.vendor === "Example Gem House");
    expect(gem).toMatchObject({
      leadTime: { received: 2, medianDays: 15, p90Days: 20 },
      onTime: { rate: 0.5 },
      fill: { rate: 0.9, closedShort: 1 },
      invoices: { accuracy: 0.5, overBilledCents: 3_000 },
      warrantyGaps: 1,
      sellThrough: { d90: { rate: 0.333 }, d365: { rate: 0.429 } },
      memoSellThrough: { d90: { rate: 0.2 } },
      spend: { d90: { cents: 62_500 }, d365: { cents: 122_500 } },
      reliability: { score: 62, rank: 2 },
    });
    expect(v.ranking.map((r: { vendor: string; score: number }) => [r.vendor, r.score])).toEqual([["Example Chain Co", 100], ["Example Gem House", 62]]);
    expect(v.actions.map((a: { kind: string; valueCents: number | null }) => [a.kind, a.valueCents])).toEqual([["chase", 25_000], ["chase", 50_000], ["dispute", 3_000], ["reorder", 30_000], ["warranty", null]]);
    expect(JSON.stringify(v)).not.toMatch(CONTACT);
  });

  it("reads the same after a restart on the same store, and a grace of 12 days leaves only NetSuite's order late", async () => {
    const shared = stores();
    const first = await start({ stores: shared });
    await seed(first);
    const before = (await first.call("GET", "/v1/vendors")).body.vendors;
    const again = (await (await start({ stores: shared })).call("GET", "/v1/vendors")).body.vendors;
    expect(again).toEqual(before);
    const graced = (await (await start({ stores: shared, graceDays: 12 })).call("GET", "/v1/vendors")).body.vendors;
    expect(graced.settings.lateGraceDays).toBe(12);
    expect(graced.totals).toMatchObject({ lateOrders: 1, lateValueCents: 25_000 });
  });

  it("is for the instance key only, GET only, and says when it isn't set up", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/vendors", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/vendors", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/vendors", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await t.call(method, "/v1/vendors", {})).status, method).toBe(405);
    expect((await t.call("GET", "/v1/vendors")).body.vendors.status).toBe("no_data");
    const none = await start({ vendors: false });
    expect(await none.call("GET", "/v1/vendors")).toEqual({ status: 503, body: { error: "the vendor desk isn't set up on this instance" } });
  });

  it("says not connected, never 0, with nothing that reads purchase orders or invoices connected, and a real 0 when one is", async () => {
    const off = (await (await start({ coverage: covered([]) })).call("GET", "/v1/vendors")).body;
    expect(off.vendors.status).toBe("not_connected");
    expect(off.vendors.totals.openOrders).toBeNull();
    expect(off.vendors.totals.lateValueCents).toBeNull();
    expect(off.vendors.text).toMatch(/connect/i);
    expect(off.vendors.text).not.toMatch(/\b0 (open|purchase|vendor)/);
    const zero = (await (await start({ coverage: covered(["supplier_invoices"]) })).call("GET", "/v1/vendors")).body.vendors;
    expect(zero.text).toContain("Vendor desk: 0 purchase orders and 0 supplier invoice lines have come in, so there is no vendor to judge yet.");
  });
});

describe("the vendor desk in the brief, ask, the money list and Slack", () => {
  it("gives the brief a Vendors section while orders are late, lines over-billed or statements missing, and none without", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(brief.vendors).toMatchObject({ lateOrders: 2, lateValueCents: 75_000, overBilledLines: 1, overBilledCents: 3_000, warrantyGaps: 1 });
    expect(brief.text).toContain("\nVendors\n2 orders late ($750.00 at cost)");
    const none = (await (await start()).call("GET", "/v1/brief?date=2026-12-31")).body.brief;
    expect(none.vendors).toBeUndefined();
    expect(none.text).not.toContain("\nVendors\n");
  });

  it("answers which purchase orders are late and which vendor is best in /v1/ask, and leaves the rest where they were", async () => {
    const t = await start();
    await seed(t);
    const late = (await t.call("POST", "/v1/ask", { question: "Which purchase orders are late?" })).body.answer;
    expect(late).toMatchObject({ intent: "vendors", status: "answered" });
    expect(late.text).toContain("PO-3");
    expect(late.facts).toContainEqual(expect.objectContaining({ label: "late purchase orders at cost", value: 75_000, unit: "cents" }));
    const best = (await t.call("POST", "/v1/ask", { question: "Which vendor is most reliable?" })).body.answer;
    expect(best.intent).toBe("vendors");
    expect(best.text).toContain("1. Example Chain Co");
    expect((await t.call("POST", "/v1/ask", { question: "What memo is due back?" })).body.answer.intent).toBe("memo");
    expect((await t.call("POST", "/v1/ask", { question: "How much should we buy for February?" })).body.answer.intent).toBe("open_to_buy");
    expect((await t.call("POST", "/v1/ask", { question: "Which supplier invoices are missing a warranty statement?" })).body.answer.intent).not.toBe("vendors");
  });

  it("lists late orders to chase and over-billed lines to dispute, with stable ids, and credits what came of them", async () => {
    const clock = { now: new Date(NOW) };
    const t = await start({ clock });
    await seed(t);
    const first = (await opportunities(t)).filter((o) => o.source === "vendor_action");
    expect(first.map((o) => [o.record.kind, o.valueCents])).toEqual([
      ["purchase_order", 5_000],
      ["purchase_order", 2_500],
      ["supplier_invoice_line", 2_400],
    ]);
    expect(first.every((o) => o.customerRef === null)).toBe(true);
    clock.now = new Date(Date.parse(NOW) + 3_600_000);
    const again = (await opportunities(t)).filter((o) => o.source === "vendor_action");
    expect(again.map((o) => o.id).sort()).toEqual(first.map((o) => o.id).sort());
    // Marked done; then PO-3 comes in and Example Gem House credits the over-billing on R-1.
    for (const o of [first[0]!, first[2]!]) expect((await t.call("POST", `/v1/money-list/${o.id}/done`, { actor: "Sam" })).status).toBe(200);
    clock.now = new Date(Date.parse(NOW) + 2 * DAY);
    await t.post({ source: "karatos", type: "purchase_order.received", occurredAt: at("2027-01-02"), payload: { poId: "PO-3" } });
    await t.post({ source: "supplier_invoices", type: "supplier_invoice.line_imported", occurredAt: at("2027-01-02"), payload: { lineId: "supplier:example_gem_house:invoice:CR-1:0", supplier: "example_gem_house", documentType: "invoice", documentNumber: "CR-1", documentDate: "2027-01-02", sku: "R-1", quantity: 3, amountCents: -3_000, diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD" } });
    const results = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(results.last30.current).toMatchObject({ done: 2, converted: 2, collectedCents: 0 });
    const bySource = Object.fromEntries(results.last30.current.bySource.map((s: Record<string, any>) => [s.source, s]));
    expect(bySource.vendor_action).toMatchObject({ outcome: "the order received, or a credit from the vendor for the piece", converted: 2, collectedCents: 0 });
    // PO-3 received is no longer open, late or listed.
    const after = (await t.call("GET", "/v1/vendors")).body.vendors;
    expect(after.openOrders.map((o: { id: string }) => o.id)).not.toContain("PO-3");
    // Without the desk, the source says so.
    const bare = (await (await start({ vendors: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "vendor_action")).toMatchObject({ available: false });
  });

  it("gives Slack vendors, orders and dollars only, and only for a vendor question", async () => {
    const t = await start();
    await seed(t);
    const context = vendorDeskContext(t.vendors);
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    expect(await context("<@U0BOT> which supplier invoices lack a warranty statement?")).toBeNull();
    const said = (await context("<@U0BOT> how are our vendors doing?"))!;
    expect(said).toContain("3 vendors: 3 open orders at $1,050.00 at cost, 2 late ($750.00)");
    expect(said).not.toMatch(CONTACT);
  });

  it("gives report readiness its inputs and the money at stake", async () => {
    const t = await start();
    await seed(t);
    const probe = vendorDeskProbe(await t.vendors.report(), undefined);
    // Late $750 + over-billed $30.
    expect(probe.valueCents).toBe(78_000);
    expect(probe.inputs.map((i) => [i.id, i.status, i.knownShare])).toEqual([
      ["coverage", "not_applicable", null],
      // 2 of 3 open orders have their own date.
      ["expected_dates", "warn", 0.667],
      // 4 of 4 received in 365 days give their lines.
      ["order_lines", "pass", 1],
      // 5 of 5 invoice lines match.
      ["invoice_match", "pass", 1],
    ]);
    const empty = vendorDeskProbe({ openOrders: [], vendors: [], totals: { lateValueCents: 0, overBilledCents: 0 } }, undefined);
    expect(empty.inputs.slice(1).map((i) => i.status)).toEqual(["not_applicable", "not_applicable", "not_applicable"]);
  });
});

describe("PO_LATE_GRACE_DAYS", () => {
  it("is bounded 0 to 30, 3 by default, stops the instance naming itself when out of range, and the manifest agrees", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).PO_LATE_GRACE_DAYS).toBe(3);
    for (const ok of [0, 7, 30]) expect(loadInstanceConfig({ ...base, PO_LATE_GRACE_DAYS: String(ok) }).PO_LATE_GRACE_DAYS).toBe(ok);
    for (const bad of ["-1", "31", "2.5", "week"]) expect(() => loadInstanceConfig({ ...base, PO_LATE_GRACE_DAYS: bad }), bad).toThrow(/PO_LATE_GRACE_DAYS/);
    const manifest = JSON.parse(readFileSync(new URL("../../../secrets/manifest/instance.json", import.meta.url), "utf8")) as { entries: { name: string; pattern?: string }[] };
    const pattern = new RegExp(manifest.entries.find((e) => e.name === "PO_LATE_GRACE_DAYS")!.pattern!);
    for (const ok of ["0", "3", "10", "29", "30"]) expect(pattern.test(ok), ok).toBe(true);
    for (const bad of ["-1", "31", "40", "300", "3x"]) expect(pattern.test(bad), bad).toBe(false);
    expect(readFileSync(new URL("../../../.env.example", import.meta.url), "utf8")).toContain("\nPO_LATE_GRACE_DAYS=\n");
  });

  it("is suggested from the desk's own late orders, and never from too few", async () => {
    const t = await start();
    await seed(t);
    const sample = await t.vendors.lateness("2026-01-01T05:00:00.000Z", "2027-01-01T05:00:00.000Z");
    expect(sample).toEqual([6]);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), poLateness: (from, to) => t.vendors.lateness(from, to) }, NOW, 180);
    expect(report.suggestions.find((s) => s.setting === "PO_LATE_GRACE_DAYS")).toMatchObject({ current: 3, suggested: null, sample: 1, wouldRaise: { current: 1, of: 1 } });
    const many = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), poLateGraceDays: 5, poLateness: async () => [2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 8, 9, 10, 12, 20] }, NOW, 180);
    // Sorted, the 10th percentile is the 2nd of 20, 3 days: one under, 2.
    expect(many.suggestions.find((s) => s.setting === "PO_LATE_GRACE_DAYS")).toMatchObject({ current: 5, suggested: 2, change: "lower", sample: 20 });
  });

  it("never orders, disputes or messages anyone: the vendor desk code reaches no vendor and declares no write", () => {
    for (const file of ["../src/vendor-desk.ts", "../../retail/src/vendor-desk.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "writeGate", "WriteGate", "http.request", "sendMessage", "perform(", "declareWrite"]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
