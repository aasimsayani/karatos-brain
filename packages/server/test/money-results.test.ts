import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MoneyResultRecord } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, storeHours } from "@karatos/retail";
import { createBrainApp, createMoneyList, createMoneyResults, moneyResultsContext, readThresholdSuggestions, StaticDocumentationSource } from "../src/index.js";

/**
 * Money list results on a running instance: a store's checkouts, orders, invoices and repairs sent as the connectors
 * write them, entries marked done through the API, the clock moved on, the outcomes sent, and the results checked
 * against figures worked out by hand: what came after the mark is credited once, the entry never marked is the
 * baseline, and a restart (a new service on the same stores) reads the same. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number, from = NOW) => new Date(Date.parse(from) - days * DAY).toISOString();

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

type Options = { results?: false; coverage?: "none" | "store"; stores?: { memory: InMemoryStore; actions: InMemoryMoneyListStore; results: InMemoryMoneyResultStore }; clock?: { now: Date } };

async function start(options: Options = {}) {
  const memory = options.stores?.memory ?? new InMemoryStore();
  const clock = options.clock ?? { now: new Date(NOW) };
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const actions = options.stores?.actions ?? new InMemoryMoneyListStore();
  const resultStore = options.stores?.results ?? new InMemoryMoneyResultStore();
  const moneyResults = createMoneyResults({ memory, store: resultStore, actions, organizationId: ORG, timeZone: TZ, now: () => clock.now });
  const moneyList = createMoneyList({ memory, store: actions, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.results === false ? {} : { results: moneyResults }) });
  const coverage =
    options.coverage === undefined
      ? undefined
      : async () =>
          instanceCoverage({
            now: clock.now.toISOString(),
            enabled: options.coverage === "store" ? ["shopify"] : [],
            scheduled: options.coverage === "store" ? ["shopify"] : [],
            skipped: [],
            webhooks: [],
            runs: options.coverage === "store" ? [{ id: "shopify", outcome: "succeeded", finishedAt: clock.now.toISOString() }] : [],
            imported: { shopify: options.coverage === "store" ? clock.now.toISOString() : null },
          });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    marketing: { storeHours: storeHours(TZ) },
    moneyList,
    ...(options.results === false ? {} : { moneyResults }),
    thresholds: { storeHours: storeHours(TZ), moneyResultDays: 14 },
    ...(coverage ? { coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}_${Date.parse(occurredAt)}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}:${occurredAt}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, moneyList, moneyResults, memory, actions, resultStore };
}

type T = Awaited<ReturnType<typeof start>>;
const sale = (t: T, id: string, at: string, cents: number, customer: string, sku = "SKU-RING") =>
  t.send("shopify", "sale.completed", { saleId: `shopify:order:${id}`, customerId: customer, channel: "online", lines: [{ sku, quantity: 1, unitPriceCents: cents, discountCents: 0 }], totalCents: cents, payments: [{ method: "card", amountCents: cents }] }, at);

/** Day 0: Ana's $4,000 checkout, Ben's $1,800 order waiting on payment, Eli's $1,200 invoice and Cara's ready repair. */
async function seed(t: T) {
  await t.send("shopify", "checkout.abandoned", { checkoutId: "shopify:checkout:1", createdAt: ago(1), customerId: "shopify:customer:ana", totalCents: 400_000, currency: "USD", lines: [{ sku: "SKU-BAND", quantity: 2, unitPriceCents: 200_000 }] }, ago(1));
  await t.send("shopify", "order.updated", { orderId: "shopify:order:77", name: "#1077", createdAt: ago(1), customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PENDING", channel: "online" }, ago(1));
  await t.send("quickbooks", "accounting.invoice_updated", { invoiceId: "quickbooks:Invoice:1", number: "1001", customerId: "quickbooks:Customer:eli", dueDate: "2026-12-10", totalCents: 150_000, balanceCents: 120_000, currency: "USD" }, ago(20));
  await t.send("inventory_pos", "repair.received", { ticketId: "R-100", customerId: "pos_customer:cara", itemDescription: "Gold chain", work: "Solder clasp", promisedBy: "2026-11-08", estimateCents: 24_000 }, ago(45));
  await t.send("inventory_pos", "repair.status_changed", { ticketId: "R-100", status: "ready" }, ago(38));
}

const opp = (list: any, source: string) => list.items.flatMap((i: any) => i.opportunities).find((o: any) => o.source === source);

async function scenario(t: T) {
  await seed(t);
  const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
  for (const source of ["abandoned_checkout", "unpaid_order", "invoice_due"]) {
    const res = await t.call("POST", `/v1/money-list/${opp(list, source).id}/done`, { actor: "Sam" });
    expect(res.status, source).toBe(200);
  }
  // Two days on: Ana buys for $3,500, Ben's order is paid, Eli pays $1,000 of the $1,200, Cara picks up her repair.
  t.clock.now = new Date(Date.parse(NOW) + 2 * DAY);
  const day2 = t.clock.now.toISOString();
  await sale(t, "a9", ago(0.5, day2), 350_000, "shopify:customer:ana");
  await t.send("shopify", "order.updated", { orderId: "shopify:order:77", name: "#1077", createdAt: ago(3, day2), customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PAID", channel: "online" }, ago(0.4, day2));
  await t.send("quickbooks", "accounting.invoice_updated", { invoiceId: "quickbooks:Invoice:1", number: "1001", customerId: "quickbooks:Customer:eli", dueDate: "2026-12-10", totalCents: 150_000, balanceCents: 20_000, currency: "USD" }, ago(0.3, day2));
  await t.send("inventory_pos", "repair.status_changed", { ticketId: "R-100", status: "picked_up" }, ago(0.2, day2));
  return list;
}

describe("GET /v1/money-list/results", () => {
  it("credits what the entries marked done brought in, against the one never marked, worked out by hand", async () => {
    const t = await start();
    await scenario(t);
    const res = await t.call("GET", "/v1/money-list/results");
    expect(res.status).toBe(200);
    const r = res.body.results;
    expect(r.status).toBe("ok");
    // Marked: the checkout ($3,500 sale), the order ($1,800 paid) and the invoice ($1,000 of it paid): 3 of 3, $6,300.
    expect(r.last30.current).toMatchObject({ done: 3, settled: 3, pending: 0, converted: 3, conversionRate: 1, collectedCents: 630_000, bookedCents: 0 });
    // The repair was shown and never marked: the baseline, converted, but 1 is too few to judge.
    expect(r.last30.current.baseline).toEqual({ shown: 1, settled: 1, converted: 1, rate: null, enough: false });
    const rows = r.last30.current.bySource.map((s: any) => [s.source, s.done, s.converted, s.collectedCents, s.baseline.shown]);
    expect(rows).toEqual([
      ["abandoned_checkout", 1, 1, 350_000, 0],
      ["unpaid_order", 1, 1, 180_000, 0],
      ["invoice_due", 1, 1, 100_000, 0],
      ["repair_ready", 0, 0, 0, 1],
    ]);
    expect(r.credited.map((c: any) => [c.source, c.outcome.kind, c.outcome.cents])).toEqual([
      ["invoice_due", "invoice_paid", 100_000],
      ["unpaid_order", "order_paid", 180_000],
      ["abandoned_checkout", "sale", 350_000],
    ]);
    expect(r.settings).toEqual({ resultDays: 14, minimumBaseline: 5, minimumSettled: 10, rateRange: { min: 0.01, max: 0.95 } });

    // The same after a restart: a new service on the same stores reads what was kept.
    const again = await start({ stores: { memory: t.memory, actions: t.actions, results: t.resultStore }, clock: t.clock });
    const after = (await again.call("GET", "/v1/money-list/results")).body.results;
    expect(after.last30).toEqual(r.last30);
    expect(after.credited).toEqual(r.credited);

    // The money list's line in the value report.
    const value = await t.call("GET", "/v1/value?from=2026-12-01&to=2026-12-31");
    expect(value.status).toBe(200);
    expect(value.body.moneyList).toMatchObject({ done: 3, settled: 3, converted: 3, collectedCents: 630_000, bookedCents: 0, resultDays: 14 });
    expect(value.body.moneyList.text).toContain("$6,300.00 collected, measured");
    expect(value.body.report.returned.cents.total).toBe(0);
    const month = await t.call("GET", "/v1/value");
    expect(month.status).toBe(200);
    expect(month.body.moneyList).toBeDefined();

    // Ask, and the Slack agents' context.
    const ask = await t.call("POST", "/v1/ask", { question: "What did the money list bring in?" });
    expect(ask.body.answer).toMatchObject({ intent: "money_results", status: "answered" });
    expect(ask.body.answer.facts.find((f: any) => f.label.startsWith("collected")).value).toBe(630_000);
    const working = await t.call("GET", "/v1/ask?q=is+KaratOS+working%3F");
    expect(working.body.answer.intent).toBe("money_results");
    const context = await moneyResultsContext(t.moneyResults)("is karatos working?");
    expect(context).toContain("Money list results as of");
    expect(context).toContain("$6,300.00 collected");
    expect(await moneyResultsContext(t.moneyResults)("what sold today?")).toBeNull();
  });

  it("credits nothing that came before the mark, and nothing twice", async () => {
    const t = await start();
    await seed(t);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    // Eli paid $1,000 of the invoice before it was marked done; $200 is still owed, so it is still on the list.
    t.clock.now = new Date(Date.parse(NOW) + DAY / 2);
    await t.send("quickbooks", "accounting.invoice_updated", { invoiceId: "quickbooks:Invoice:1", number: "1001", customerId: "quickbooks:Customer:eli", dueDate: "2026-12-10", totalCents: 150_000, balanceCents: 20_000, currency: "USD" }, ago(0.1, t.clock.now.toISOString()));
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    expect((await t.call("POST", `/v1/money-list/${opp(list, "invoice_due").id}/done`, { actor: "Sam" })).status).toBe(200);
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(r.last30.current).toMatchObject({ done: 1, settled: 0, pending: 1, converted: 0, collectedCents: 0 });
    // Past the window with nothing after the mark: settled with no outcome.
    t.clock.now = new Date(Date.parse(NOW) + 16 * DAY);
    const later = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(later.last30.current).toMatchObject({ done: 1, settled: 1, converted: 0, conversionRate: 0, collectedCents: 0 });
  });

  it("needs the instance key, and only GET", async () => {
    const t = await start();
    expect((await t.call("GET", "/v1/money-list/results", undefined, null)).status).toBe(401);
    const support = await t.call("GET", "/v1/money-list/results", undefined, SUPPORT);
    expect(support.status).toBe(403);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await t.call(method, "/v1/money-list/results", {})).status, method).toBe(405);
    const none = await start({ results: false });
    expect((await none.call("GET", "/v1/money-list/results")).body).toEqual({ error: "money list results aren't set up on this instance" });
    // Without results, the value report is the ledger alone.
    expect((await none.call("GET", "/v1/value")).body.moneyList).toBeUndefined();
  });

  it("says no_data before anything was shown", async () => {
    const t = await start();
    const r = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(r).toMatchObject({ status: "no_data", credited: [] });
  });

  it("withholds every figure when nothing that feeds the money list is connected, never 0", async () => {
    const t = await start({ coverage: "none" });
    await scenario(t);
    const res = (await t.call("GET", "/v1/money-list/results")).body;
    expect(res.coverage.state).toBe("not_connected");
    expect(res.results.last30.current.done).toBeNull();
    expect(res.results.last30.current.collectedCents).toBeNull();
    expect(res.results.settings.resultDays).toBe(14);
    expect(res.results.text).toContain("not connected");
    const value = (await t.call("GET", "/v1/value")).body.moneyList;
    expect(value).toMatchObject({ done: null, collectedCents: null, resultDays: 14 });
    expect(value.text).toContain("not connected");
  });

  it("names the sources nothing connected could measure, beside the ones that stand", async () => {
    const t = await start({ coverage: "store" });
    await scenario(t);
    const res = (await t.call("GET", "/v1/money-list/results")).body.results;
    expect(res.last30.current.collectedCents).toBe(630_000);
    const names = res.notConnected.map((n: any) => n.source);
    // Review sites aren't connected, so review replies can't be measured; the books' invoice was marked, so it stands.
    expect(names).toContain("review_reply");
    expect(names).not.toContain("invoice_due");
    expect(names).not.toContain("abandoned_checkout");
  });

  it("shows a weekly section in the brief on the store's first open day", async () => {
    const t = await start();
    await scenario(t);
    // Monday 2026-12-21: the first open day of the week (Monday to Saturday by default).
    t.clock.now = new Date("2026-12-21T15:00:00.000Z");
    const monday = (await t.call("GET", "/v1/brief?date=2026-12-21")).body.brief;
    expect(monday.moneyResults.week).toMatchObject({ done: 3, converted: 3, collectedCents: 630_000 });
    expect(monday.text).toContain("What the money list brought in\nMarked done in the last 7 days: 3 entries marked done, $6,300.00 collected; 100% converted (3 of 3)");
    const saturday = (await t.call("GET", "/v1/brief?date=2026-12-19")).body.brief;
    expect(saturday.moneyResults).toBeUndefined();
  });

  it("suggests MONEY_RESULT_DAYS from how long the store's own outcomes took", async () => {
    const t = await start();
    await scenario(t);
    const s = (await t.call("GET", "/v1/thresholds/suggestions")).body.thresholds.suggestions.find((x: any) => x.setting === "MONEY_RESULT_DAYS");
    // Three marks with outcomes 1.5 to 1.7 days later: too few to suggest from, with the current value.
    expect(s).toMatchObject({ current: 14, suggested: null, sample: 3 });
    expect(s.distribution.max).toBe(1.7);
  });
});

describe("feeding results back into the money list", () => {
  it("values a source with ten settled results by the store's measured conversion, and says so in the formula", async () => {
    const t = await start();
    await seed(t);
    const settled: MoneyResultRecord[] = Array.from({ length: 10 }, (_, i) => ({
      organizationId: ORG,
      opportunityId: `mop_${i.toString(16).padStart(16, "0")}`,
      itemId: `ml_${i.toString(16).padStart(16, "0")}`,
      source: "abandoned_checkout",
      recordKind: "checkout",
      recordId: `old:${i}`,
      recordSystem: "shopify",
      customerRef: `shopify:customer:old${i}`,
      baseCents: 100_000,
      valueCents: 15_000,
      firstShownAt: ago(40),
      lastShownAt: ago(40),
      doneAt: ago(39),
      status: i < 4 ? "converted" : "no_outcome",
      outcome: i < 4 ? { kind: "sale", ref: `order:old${i}`, at: ago(38), cents: 100_000, money: "collected" } : null,
      settledAt: ago(25),
    }));
    await t.resultStore.saveResults(ORG, settled);
    const checkout = opp((await t.call("GET", "/v1/money-list")).body.moneyList, "abandoned_checkout");
    // $4,000 × 40% (4 of 10) = $1,600, in place of × 15%.
    expect(checkout).toMatchObject({ rate: 0.4, rateFrom: "store", valueCents: 160_000 });
    expect(checkout.formula).toContain("this store's measured conversion: 4 of 10 abandoned_checkout entries marked done brought a sale within 14 days, in place of the 15% planning rate");
    // Nine settled: the planning rate stands.
    const nine = await start();
    await seed(nine);
    await nine.resultStore.saveResults(ORG, settled.slice(1));
    expect(opp((await nine.call("GET", "/v1/money-list")).body.moneyList, "abandoned_checkout")).toMatchObject({ rate: 0.15, rateFrom: "default", valueCents: 60_000 });
  });

  it("keeps every opportunity shown, beyond the page asked for", async () => {
    const t = await start();
    await seed(t);
    const page = (await t.call("GET", "/v1/money-list?limit=1")).body.moneyList;
    expect(page.items).toHaveLength(1);
    expect(page.count).toBe(4);
    expect(page.text).toContain("and 3 more actions.");
    const kept = await t.resultStore.listResults(ORG, ago(365));
    expect(kept.map((k) => k.source).sort()).toEqual(["abandoned_checkout", "invoice_due", "repair_ready", "unpaid_order"]);
  });
});

describe("money list results: what is kept and read", () => {
  it("keeps each result as it settled, so the store holds it", async () => {
    const t = await start();
    await scenario(t);
    expect((await t.resultStore.listResults(ORG, ago(365))).every((r) => r.status === "open")).toBe(true);
    await t.call("GET", "/v1/money-list/results");
    const kept = await t.resultStore.listResults(ORG, ago(365));
    expect(kept.map((r) => [r.source, r.status]).sort()).toEqual([
      ["abandoned_checkout", "converted"],
      ["invoice_due", "converted"],
      ["repair_ready", "converted"],
      ["unpaid_order", "converted"],
    ]);
  });

  it("counts in the value report only what was marked done in its period", async () => {
    const t = await start();
    await scenario(t);
    const before = (await t.call("GET", "/v1/value?from=2026-11-01&to=2026-12-01")).body.moneyList;
    expect(before).toMatchObject({ done: 0, settled: 0, converted: 0, collectedCents: 0 });
    const after = (await t.call("GET", "/v1/value?from=2026-12-19&to=2026-12-31")).body.moneyList;
    expect(after).toMatchObject({ done: 0, collectedCents: 0 });
  });

  it("keeps an entry marked done that was never listed through this service", async () => {
    const t = await start();
    await seed(t);
    // Another reader of the same marks, without results, finds the id; marking it through the service keeps it.
    const plain = createMoneyList({ memory: t.memory, store: t.actions, organizationId: ORG, timeZone: TZ, now: () => t.clock.now });
    const id = opp(await plain.list(), "invoice_due").id;
    expect(await t.resultStore.listResults(ORG, ago(365))).toEqual([]);
    await t.moneyList.mark(id, "done", { actor: "Sam" });
    const kept = await t.resultStore.listResults(ORG, ago(365));
    expect(kept.find((r) => r.opportunityId === id)).toMatchObject({ source: "invoice_due", firstShownAt: NOW });
  });

  it("calibrates MONEY_RESULT_DAYS from the lags, at the setting the instance runs", async () => {
    const memory = new InMemoryStore();
    // 20 outcomes: 1 to 20 days, so the 90th percentile is 18 days.
    const lags = Array.from({ length: 20 }, (_, i) => i + 1);
    let asked: [string, string] | null = null;
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: storeHours(TZ), moneyResultDays: 21, moneyResultLags: async (from, to) => ((asked = [from, to]), lags) }, NOW, 90);
    const s = report.suggestions.find((x) => x.setting === "MONEY_RESULT_DAYS")!;
    expect(s).toMatchObject({ current: 21, sample: 20, suggested: 18 });
    expect(asked).not.toBeNull();
    const fractional = await readThresholdSuggestions(memory, ORG, { storeHours: storeHours(TZ), moneyResultLags: async () => lags.map((n) => n - 0.5) }, NOW, 90);
    expect(fractional.suggestions.find((x) => x.setting === "MONEY_RESULT_DAYS")).toMatchObject({ current: 14, suggested: 18 });
  });
});
