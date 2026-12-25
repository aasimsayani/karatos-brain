import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryStore } from "@karatos/core";
import { instanceCoverage, storeHours, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  createBrainApp,
  createInstancePipeline,
  createMoneyList,
  createReturnsDesk,
  loadInstanceConfig,
  readThresholdSuggestions,
  returnsDeskContext,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";

/**
 * The returns desk on a running instance: orders, returns with reasons as the connectors write them (a code, or a
 * Square return whose refund says why), an exchange, a resize brought in for repair and an open return with no
 * reason, all posted to POST /v1/events. Then the route, coverage, the brief, ask, the money list, Slack and the
 * threshold suggestion, checked against figures worked out by hand. Every reference is made up.
 *
 * Friday 2026-12-18, 10:00 in New York.
 * - RING-A (Stacking ring, rings, $300): 6 online, one each to a1..a6, 20 to 15 days ago.
 * - PEND-A (Bar pendant, necklaces, $200): 6 at the counter, one each to p1..p6, 20 days ago.
 * - RING-B (Halo ring, rings, $400): 1 online to a2, 3 days ago: ra2's exchange.
 * Last 30 days: 13 units sold.
 * - ra1: RING-A from a1, 10 days ago, size. Open: a free resize, $300 × 50% = $150.
 * - ra2: RING-A from a2, 5 days ago, didn't like. a2 buys RING-B: exchanged, $300 kept (the most the refund was).
 * - ra3: RING-A from a3, 8 days ago, size. a3 brings it in to resize 6 days ago: resized, $300 kept.
 * - rp1: PEND-A from p1, 4 days ago, Square, its refund says damaged. Open: a repair, $200 × 60% = $120.
 * - ra4: RING-A from a4, 2 days ago, no reason. Open: an exchange (reason not given), $300 × 20% = $60.
 * Open: ra1, rp1, ra4: 3, $800 at risk, $330 to save. 5 of 13 units back; 2 saved, $600 kept.
 * RING-A: 4 of 6 against the store's 5 of 13: (4/6)/(5/13) = 26/15, 73.3% above: a hotspot at a 50% line, not at
 * the default 100%. Reasons size 2, didn't like 1, none 1: size. $1,200 refunded × 25% = $300.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => {
  const facts: CoverageFacts = { now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) };
  return async () => instanceCoverage(facts);
};

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { returns?: false; alertPercent?: number; coverage?: () => Promise<InstanceCoverage> } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => clock.now });
  const returns = createReturnsDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.alertPercent !== undefined ? { alertPercent: options.alertPercent } : {}) });
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.returns === false ? {} : { returns: () => returns.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    moneyList,
    ...(options.returns === false ? {} : { returns }),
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
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, memory, returns };
}

type T = Awaited<ReturnType<typeof start>>;

const shop = (id: string) => `shopify:order:${id}`;
const sale = (t: T, source: string, saleId: string, customer: string, channel: string, sku: string, cents: number, at: string) =>
  t.send(source, "sale.completed", { saleId, customerId: customer, channel, totalCents: cents, lines: [{ sku, quantity: 1, unitPriceCents: cents, discountCents: 0 }], payments: [{ method: "card", amountCents: cents }] }, at);

async function seed(t: T) {
  const product = (sku: string, title: string, productType: string, priceCents: number) =>
    t.send("shopify", "product.updated", { productId: `shopify:product:${sku}`, title, status: "ACTIVE", productType, variants: [{ sku, priceCents, inventoryQuantity: 3 }] }, ago(200));
  await product("RING-A", "Stacking ring", "Rings", 30_000);
  await product("PEND-A", "Bar pendant", "Necklaces", 20_000);
  await product("RING-B", "Halo ring", "Rings", 40_000);
  for (let i = 1; i <= 6; i++) await sale(t, "shopify", shop(`a${i}`), `shopify:customer:a${i}`, "online", "RING-A", 30_000, ago(21 - i));
  for (let i = 1; i <= 6; i++) await sale(t, "square", `square:order:p${i}`, `square:customer:p${i}`, "store", "PEND-A", 20_000, ago(20));
  const ring = [{ sku: "RING-A", quantity: 1, refundCents: 30_000 }];
  await t.send("shopify", "sale.returned", { saleId: shop("a1"), returnId: "shopify:refund:ra1", lines: ring, reason: "size" }, ago(10));
  await t.send("shopify", "sale.returned", { saleId: shop("a2"), returnId: "shopify:refund:ra2", lines: ring, reason: "didnt_like" }, ago(5));
  await sale(t, "shopify", shop("b2"), "shopify:customer:a2", "online", "RING-B", 40_000, ago(3));
  await t.send("shopify", "sale.returned", { saleId: shop("a3"), returnId: "shopify:refund:ra3", lines: ring, reason: "size" }, ago(8));
  await t.send("pos", "repair.received", { ticketId: "T-1", customerId: "shopify:customer:a3", itemDescription: "Stacking ring", work: "Resize to 6", promisedBy: "2026-12-22", estimateCents: 0 }, ago(6));
  // Square: the return names its own order, and the refund on that order says why.
  await t.send("square", "sale.returned", { saleId: "square:order:p1", returnId: "square:return:rp1:u1", orderId: "square:order:rp1", lines: [{ sku: "PEND-A", quantity: 1, refundCents: 20_000 }] }, ago(4));
  await t.send("square", "payment.refund_updated", { refundId: "square:refund:rp1", chargeId: "square:payment:rp1", orderId: "square:order:rp1", amountCents: 20_000, currency: "usd", status: "completed", reason: "damaged" }, ago(4));
  await t.send("shopify", "sale.returned", { saleId: shop("a4"), returnId: "shopify:refund:ra4", lines: ring }, ago(2));
}

describe("GET /v1/returns", () => {
  it("lists the open returns with their best save, the patterns, the hotspot and what came of the rest", async () => {
    const t = await start({ alertPercent: 50 });
    await seed(t);
    const r = (await t.call("GET", "/v1/returns")).body.returns;
    expect(r.status).toBe("ok");
    expect(r.open).toMatchObject({ count: 3, valueAtRiskCents: 80_000, valueCents: 33_000 });
    expect(r.open.items.map((o: Record<string, unknown>) => [o.returnId, o.reason, o.save, o.rateName, o.valueAtRiskCents, o.valueCents])).toEqual([
      ["shopify:refund:ra1", "size", "resize", "returnResize", 30_000, 15_000],
      ["square:return:rp1:u1", "damaged", "repair", "returnRepair", 20_000, 12_000],
      ["shopify:refund:ra4", null, "exchange", "returnUnknown", 30_000, 6_000],
    ]);
    expect(r.open.items[0].formula).toBe("$300.00 refund at risk × 50% (of size returns offered a free resize keep the piece) = $150.00");
    expect(r.open.items[1].reasonFrom).toBe("refund");
    expect(r.open.items[2].reasonWords).toBe("reason not given");
    expect(r.patterns.last30.store).toMatchObject({ sold: 13, returned: 5 });
    expect(r.outcomes.last30.counts).toMatchObject({ open: 3, exchanged: 1, resized: 1, credited: 0, repaired: 0, refunded: 0 });
    expect(r.outcomes.last30.keptCents).toBe(60_000);
    expect(r.hotspots).toHaveLength(1);
    expect(r.hotspots[0]).toMatchObject({ sku: "RING-A", title: "Stacking ring", sold: 6, returned: 4, abovePercent: 73.3, refundCents: 120_000, valueCents: 30_000 });
    expect(r.hotspots[0].cause).toContain("size");
    // At the default line, 100% above the store's own rate, RING-A is not a hotspot.
    const plain = await start();
    await seed(plain);
    expect((await plain.call("GET", "/v1/returns")).body.returns.hotspots).toEqual([]);
  });

  it("is for the instance key only, GET only, and says when it isn't set up or nothing has come in", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/returns", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/returns", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/returns", undefined, "wrong")).status).toBe(401);
    expect((await t.call("POST", "/v1/returns", {})).status).toBe(405);
    const empty = (await t.call("GET", "/v1/returns")).body.returns;
    expect(empty).toMatchObject({ status: "no_data" });
    const none = await start({ returns: false });
    expect(await none.call("GET", "/v1/returns")).toEqual({ status: 503, body: { error: "the returns desk isn't set up on this instance" } });
  });

  it("says not connected, never 0, when no store or point of sale is connected, and a real 0 when one is", async () => {
    const nothing = await start({ coverage: covered([]) });
    const off = (await nothing.call("GET", "/v1/returns")).body;
    expect(off.returns.status).toBe("not_connected");
    expect(off.returns.open.count).toBeNull();
    expect(off.returns.open.valueCents).toBeNull();
    expect(off.returns.text).toMatch(/connect/i);
    expect(off.returns.text).not.toMatch(/\b0 returns/);
    const pos = await start({ coverage: covered(["square"]) });
    const zero = (await pos.call("GET", "/v1/returns")).body.returns;
    expect(zero.text).toContain("Returns desk: 0 returns and 0 units sold in the last 90 days.");
  });
});

describe("the returns desk in the brief, ask, the money list and Slack", () => {
  it("gives the brief a Returns section while a return is open, and none once nothing is", async () => {
    const t = await start({ alertPercent: 50 });
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-17")).body.brief;
    expect(brief.returns).toMatchObject({ open: 3, valueAtRiskCents: 80_000, valueCents: 33_000, hotspots: 1, worstSku: "RING-A" });
    expect(brief.text).toContain("\nReturns\n");
    const quiet = await start();
    const none = (await quiet.call("GET", "/v1/brief?date=2026-12-17")).body.brief;
    expect(none.returns).toBeUndefined();
    expect(none.text).not.toContain("\nReturns\n");
  });

  it("answers how returns are and why a ring comes back in /v1/ask, with no customer in it", async () => {
    const t = await start({ alertPercent: 50 });
    await seed(t);
    const how = (await t.call("POST", "/v1/ask", { question: "How are returns?" })).body.answer;
    expect(how).toMatchObject({ intent: "returns", status: "answered" });
    expect(how.facts).toContainEqual(expect.objectContaining({ label: "expected value of saving the open returns", value: 33_000, unit: "cents" }));
    const why = (await t.call("POST", "/v1/ask", { question: "Why is this ring coming back?" })).body.answer;
    expect(why.intent).toBe("returns");
    expect(why.text).toContain("RING-A");
    for (const a of [how, why]) expect(JSON.stringify(a)).not.toMatch(/shopify:customer|square:customer/);
    // Marketing's return is not the returns desk.
    expect((await t.call("POST", "/v1/ask", { question: "What's the return on our Google ads?" })).body.answer.intent).not.toBe("returns");
  });

  it("puts each open return and the hotspot on the money list, with a stable id", async () => {
    const t = await start({ alertPercent: 50 });
    await seed(t);
    const ops = async () => (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: Record<string, any>[] }) => i.opportunities);
    const first = await ops();
    const saves = first.filter((o: { source: string }) => o.source === "return_save");
    expect(saves.map((o: Record<string, any>) => [o.record.id, o.valueCents]).sort()).toEqual([
      ["shopify:refund:ra1", 15_000],
      ["shopify:refund:ra4", 6_000],
      ["square:return:rp1:u1", 12_000],
    ]);
    const hot = first.find((o: { source: string }) => o.source === "return_hotspot");
    expect(hot).toMatchObject({ valueCents: 30_000, record: { id: "RING-A" } });
    t.clock.now = new Date(Date.parse(NOW) + 3_600_000);
    const again = (await ops()).filter((o: { source: string }) => o.source === "return_save").map((o: { id: string }) => o.id).sort();
    expect(again).toEqual(saves.map((o: { id: string }) => o.id).sort());
    const bare = (await (await start({ returns: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "return_save")).toMatchObject({ available: false });
  });

  it("gives Slack counts and dollars only, and only for a returns question", async () => {
    const t = await start({ alertPercent: 50 });
    await seed(t);
    const context = returnsDeskContext(() => t.returns.report());
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    const said = (await context("<@U0BOT> how are returns going?"))!;
    expect(said).toContain("3 open");
    expect(said).toContain("$330");
    expect(said).not.toMatch(/shopify:customer|square:customer|shopify:refund|square:return/);
    // The hotspots come last for how returns are, and first when it asks why something comes back.
    expect(said.split("\n")[1]).toMatch(/^Returns: 3 open returns/);
    expect(said).toContain("\nHotspots:\n- ");
    expect(said).toContain("Open returns by reason: size 1, damaged 1, reason not given 1.");
    const why = (await context("<@U0BOT> why is the stacking ring coming back?"))!;
    expect(why.split("\n")[1]).toBe("Hotspots:");
    expect(why.split("\n")[2]).toContain("RING-A");
  });
});

describe("RETURN_RATE_ALERT_PERCENT", () => {
  it("is bounded, 100 by default", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).RETURN_RATE_ALERT_PERCENT).toBe(100);
    expect(loadInstanceConfig({ ...base, RETURN_RATE_ALERT_PERCENT: "25" }).RETURN_RATE_ALERT_PERCENT).toBe(25);
    expect(loadInstanceConfig({ ...base, RETURN_RATE_ALERT_PERCENT: "400" }).RETURN_RATE_ALERT_PERCENT).toBe(400);
    for (const bad of ["24", "401", "2.5", "half"]) expect(() => loadInstanceConfig({ ...base, RETURN_RATE_ALERT_PERCENT: bad }), bad).toThrow(/RETURN_RATE_ALERT_PERCENT/);
    const manifest = JSON.parse(readFileSync(new URL("../../../secrets/manifest/instance.json", import.meta.url), "utf8")) as { entries: { name: string; pattern?: string }[] };
    const entry = manifest.entries.find((e) => e.name === "RETURN_RATE_ALERT_PERCENT")!;
    const pattern = new RegExp(entry.pattern!);
    for (const ok of ["25", "100", "400"]) expect(pattern.test(ok), ok).toBe(true);
    for (const bad of ["24", "401", "0", "1000"]) expect(pattern.test(bad), bad).toBe(false);
  });

  it("is suggested from how far above the store's rate its pieces run, and never from too little", async () => {
    const t = await start();
    await seed(t);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), returnRateAlertPercent: 100 }, NOW, 90);
    const s = report.suggestions.find((x) => x.setting === "RETURN_RATE_ALERT_PERCENT")!;
    // RING-A is the one piece with enough volume: one sample, far short of a suggestion.
    expect(s).toMatchObject({ current: 100, suggested: null, sample: 1, wouldRaise: { current: 0, of: 1 } });
    // At a 50% line, RING-A at 73.3% above is one the rule flags.
    const at50 = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), returnRateAlertPercent: 50 }, NOW, 90);
    expect(at50.suggestions.find((x) => x.setting === "RETURN_RATE_ALERT_PERCENT")!.wouldRaise).toMatchObject({ current: 1, of: 1 });
    expect(s.reason).toMatch(/at least 20/);
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 90);
    expect(empty.suggestions.find((x) => x.setting === "RETURN_RATE_ALERT_PERCENT")).toMatchObject({ current: 100, suggested: null, sample: 0 });
  });

  it("suggests the 90th percentile once enough pieces have come back", async () => {
    const memory = new InMemoryStore();
    const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => new Date(NOW) });
    let n = 0;
    const post = (type: string, payload: Record<string, unknown>, at: string) =>
      pipeline.ingest({ id: `evt_${++n}`, organizationId: ORG, source: "shopify", type, occurredAt: at, receivedAt: at, idempotencyKey: `k${n}`, payload });
    // 30 pieces of 10 sold each, piece i with i % 5 + 1 returned, and 70 pieces of 10 with none: the store's rate is
    // 90 / 1000 = 9%, so the pieces run (k / 10) / 0.09 - 1 above it for k = 1..5: 11.1%, 122.2%, 233.3%, 344.4%, 455.6%.
    for (let i = 0; i < 100; i++) {
      for (let s = 0; s < 10; s++) await post("sale.completed", { saleId: `shopify:order:${i}-${s}`, customerId: `shopify:customer:${i}-${s}`, channel: "online", totalCents: 10_000, lines: [{ sku: `SKU-${i}`, quantity: 1, unitPriceCents: 10_000, discountCents: 0 }], payments: [{ method: "card", amountCents: 10_000 }] }, ago(40));
      const back = i < 30 ? (i % 5) + 1 : 0;
      for (let r = 0; r < back; r++) await post("sale.returned", { saleId: `shopify:order:${i}-${r}`, returnId: `shopify:refund:${i}-${r}`, lines: [{ sku: `SKU-${i}`, quantity: 1, refundCents: 10_000 }], reason: "size" }, ago(30));
    }
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: storeHours(TZ) }, NOW, 90);
    const s = report.suggestions.find((x) => x.setting === "RETURN_RATE_ALERT_PERCENT")!;
    // Every piece with returns runs above the store's rate: 30, six at each k. The 90th percentile is 455.6% (the
    // top six are the 25th to 30th), above the bound: 400.
    expect(s.sample).toBe(30);
    expect(s.suggested).toBe(400);
    expect(s.change).toBe("raise");
  }, 60_000);

  it("never refunds, exchanges or messages anyone: the returns desk code reaches no vendor", () => {
    for (const file of ["../src/returns-desk.ts", "../../retail/src/returns-desk.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "writeGate", "http.request", "sendMessage", "perform("]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
