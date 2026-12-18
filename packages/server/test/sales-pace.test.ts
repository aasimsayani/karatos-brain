import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryStore, type Signal } from "@karatos/core";
import { addDays, zonedInstant, type DailyBrief, type SalesPaceReport } from "@karatos/retail";
import {
  createBrainApp,
  createInstancePipeline,
  PACE_SIGNAL_KIND,
  paceDay,
  readSalesPace,
  readThresholdSuggestions,
  salesPaceReasoner,
  StaticDocumentationSource,
  instancePaceSettings,
  loadInstanceConfig,
} from "../src/index.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Thursday 2026-12-17, 14:00 in New York. */
const DATE = "2026-12-17";
const at = (day: string, hh: number, mm = 0) => new Date(zonedInstant(day, hh, TZ) + mm * 60_000).toISOString();
const NOW = at(DATE, 14);
const KEY = `i${randomBytes(32).toString("hex")}`;

/** An instance with the sales department and the online pace rule, and a way to send it events. */
function instance(now = NOW) {
  const memory = new InMemoryStore();
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: ["sales", "clienteling"], salesPace: { timeZone: TZ, settings: { alertShare: 0.5 } }, now: () => new Date(now) });
  let n = 0;
  const send = (type: string, payload: Record<string, unknown>, occurredAt: string, source = "shopify") => {
    n++;
    return pipeline.ingest({ id: `evt_${source}_${n}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
  };
  const sale = (occurredAt: string, cents: number, extra: { channel?: string; customer?: string; sku?: string; source?: string } = {}) =>
    send(
      "sale.completed",
      {
        saleId: `${extra.source ?? "shopify"}:order:${n + 1}`,
        channel: extra.channel ?? "online",
        ...(extra.customer ? { customerId: extra.customer } : {}),
        lines: [{ sku: extra.sku ?? "SKU-RING", quantity: 1, unitPriceCents: cents }],
        totalCents: cents,
        payments: [{ method: "card", amountCents: cents }],
      },
      occurredAt,
      extra.source,
    );
  /** Eight Thursdays before DATE with six $250 online orders by 14:00 and two after. */
  const baseline = async () => {
    for (let k = 1; k <= 8; k++) {
      for (const [hh, mm] of [[9, 0], [10, 0], [11, 0], [12, 0], [13, 0], [13, 30], [16, 0], [18, 0]] as const) await sale(at(addDays(DATE, -7 * k), hh, mm), 25_000);
    }
  };
  const sources = { memory, organizationId: ORG, timeZone: TZ, now: () => new Date(now) };
  return { memory, pipeline, send, sale, baseline, sources };
}

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function serve(b: ReturnType<typeof instance>, now = NOW, pace?: Parameters<typeof createBrainApp>[0]["brief"]) {
  server = createServer(createBrainApp({ pipeline: b.pipeline, memory: b.memory, organizationId: ORG, apiKey: KEY, brief: pace ?? { timeZone: TZ, now: () => new Date(now) } }));
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  return (path: string, key: string | null = KEY) => fetch(base + path, { headers: key ? { authorization: `Bearer ${key}` } : {} });
}

describe("GET /v1/sales/pace", () => {
  it("answers how today is pacing against normal, from what has synced, read-only", async () => {
    const b = instance();
    await b.baseline();
    await b.sale(at(DATE, 9), 10_000, { customer: "shopify:customer:2" });
    await b.sale(at(DATE, 11), 20_000);
    const before = b.memory.events.length;
    const call = await serve(b);
    const res = await call("/v1/sales/pace");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { pace } = (await res.json()) as { pace: SalesPaceReport };
    expect(pace).toMatchObject({ date: DATE, asOf: NOW, dayComplete: false, status: "ok" });
    const online = pace.channels.find((c) => c.channel === "online")!;
    expect(online.today).toMatchObject({ current: { orders: 2, grossCents: 30_000, guestOrders: 1, newCustomerOrders: 1 }, normal: { weeks: 8, grossCents: 150_000, orders: 6 }, share: 0.2, status: "well_below" });
    expect(pace.alert).toMatchObject({ share: 0.2 });
    // Nothing was written: no event, signal or recommendation.
    expect(b.memory.events.length).toBe(before);
    expect(b.memory.recommendations).toEqual([]);

    // A day that is over, in whole.
    const past = (await (await call(`/v1/sales/pace?date=${addDays(DATE, -7)}`)).json()) as { pace: SalesPaceReport };
    expect(past.pace).toMatchObject({ dayComplete: true, date: addDays(DATE, -7) });
    expect(past.pace.channels[1]!.today).toMatchObject({ current: { orders: 8, grossCents: 200_000 }, normal: { weeks: 7, grossCents: 200_000 }, status: "on_pace" });
  });

  it("turns down a day it can't read or one still to come, and callers without the instance key", async () => {
    const call = await serve(instance());
    expect(((await (await call("/v1/sales/pace?date=yesterday")).json()) as { error: string }).error).toBe("date must be a day, such as 2026-11-18");
    expect((await call(`/v1/sales/pace?date=${addDays(DATE, 1)}`)).status).toBe(400);
    expect((await call("/v1/sales/pace", null)).status).toBe(401);
    expect(() => paceDay("2026-02-30", new Date(NOW), TZ)).toThrow("date must be a day");
    expect(paceDay(null, new Date(NOW), TZ)).toBe(DATE);
    // An instance with no sales says so.
    const { pace } = (await (await call("/v1/sales/pace")).json()) as { pace: SalesPaceReport };
    expect(pace.status).toBe("no_data");
  });

  it("matches customers across systems through identity links, and reads last year and history apart", async () => {
    const b = instance();
    await b.baseline();
    // The same person in Square, a year and a week back, linked to their Shopify record by the same keyed email.
    await b.sale(at(addDays(DATE, -364), 10), 40_000, { customer: "square:customer:9", channel: "store", source: "square" });
    await b.sale(at("2025-06-02", 10), 700_000, { customer: "shopify:customer:50" });
    const link: Signal = {
      id: "sig_link",
      organizationId: ORG,
      kind: "customer.identity",
      subject: { kind: "customer", id: "shopify:customer:7" },
      value: { refs: ["shopify:customer:7", "square:customer:9"] },
      confidence: 1,
      derivedFromEventIds: [],
      observedAt: at("2025-01-01", 0),
    };
    await b.memory.appendSignals([link]);
    await b.sale(at(DATE, 9), 10_000, { customer: "shopify:customer:7" });
    const report = await readSalesPace(b.sources, DATE);
    const all = report.channels[0]!;
    expect(all.today.current).toMatchObject({ orders: 1, returningCustomerOrders: 1, newCustomerOrders: 0 });
    expect(all.today.lastYear).toMatchObject({ orders: 1, grossCents: 40_000 });
    expect(report.recoverable.lapsedBestCustomers.items.map((c) => c.customerId)).toEqual(["shopify:customer:50"]);
  });
});

describe("the online pace rule", () => {
  it("records a signal and raises a finding once a day when online sales are well below normal, and nothing when they aren't", async () => {
    const b = instance();
    await b.baseline();
    await b.sale(at(DATE, 9), 10_000);
    const first = await b.pipeline.reason(ORG);
    const pace = first.filter((r) => r.id.startsWith("rec_sales_pace_"));
    expect(pace).toHaveLength(1);
    expect(pace[0]).toMatchObject({ id: `rec_sales_pace_online_${DATE}`, rule: "sales.online-pace" });
    expect(pace[0]!.summary).toContain("at 7% of a normal Thursday");
    const signals = b.memory.signals.filter((s) => s.kind === PACE_SIGNAL_KIND);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ id: `sig_${PACE_SIGNAL_KIND}_channel_online_${DATE}`, subject: { kind: "channel", id: "online" }, value: { date: DATE, share: 0.067, weeks: 8 } });
    expect(pace[0]!.provenance.signalIds).toEqual([signals[0]!.id]);
    expect(pace[0]!.provenance.eventIds).toEqual(signals[0]!.derivedFromEventIds);
    expect(signals[0]!.derivedFromEventIds).toHaveLength(1);
    // A second run the same day records no second signal.
    await b.pipeline.reason(ORG);
    expect(b.memory.signals.filter((s) => s.kind === PACE_SIGNAL_KIND)).toHaveLength(1);

    // On pace: nothing.
    const ok = instance();
    await ok.baseline();
    for (let i = 0; i < 6; i++) await ok.sale(at(DATE, 9, i), 25_000);
    expect((await ok.pipeline.reason(ORG)).filter((r) => r.id.startsWith("rec_sales_pace_"))).toEqual([]);
    expect(ok.memory.signals.filter((s) => s.kind === PACE_SIGNAL_KIND)).toEqual([]);
  });

  it("runs only with the sales department turned on and when asked for", () => {
    const memory = new InMemoryStore();
    const names = (o: Partial<Parameters<typeof createInstancePipeline>[0]>) =>
      (createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: ["sales"], ...o }) as unknown as { options: { reasoners: { name: string }[] } }).options.reasoners.map((r) => r.name);
    expect(names({ salesPace: { timeZone: TZ } })).toContain("sales.online-pace");
    expect(names({})).not.toContain("sales.online-pace");
    expect(names({ departments: ["repairs"], salesPace: { timeZone: TZ } })).not.toContain("sales.online-pace");
    expect(salesPaceReasoner({ memory, timeZone: TZ }).name).toBe("sales.online-pace");
  });

  it("takes its settings from the instance's configuration", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(instancePaceSettings(loadInstanceConfig(base))).toEqual({ alertShare: 0.5, agedDays: 270, vipLapsedDays: 365 });
    expect(instancePaceSettings(loadInstanceConfig({ ...base, SALES_PACE_ALERT_PERCENT: "35", INVENTORY_AGED_DAYS: "120", VIP_LAPSED_DAYS: "200" }))).toEqual({ alertShare: 0.35, agedDays: 120, vipLapsedDays: 200 });
    expect(() => loadInstanceConfig({ ...base, SALES_PACE_ALERT_PERCENT: "95" })).toThrow("SALES_PACE_ALERT_PERCENT");
    expect(() => loadInstanceConfig({ ...base, SALES_PACE_ALERT_PERCENT: "5" })).toThrow("SALES_PACE_ALERT_PERCENT");
  });
});

describe("pace in the brief and in answers", () => {
  it("puts the day's pace in the brief and lists the rule's finding as unusual", async () => {
    const b = instance(at(addDays(DATE, 1), 8));
    await b.baseline();
    await b.sale(at(DATE, 9), 10_000);
    // The rule ran during the day.
    const during = createInstancePipeline({ memory: b.memory, documentation: new StaticDocumentationSource([]), departments: ["sales"], salesPace: { timeZone: TZ }, now: () => new Date(NOW) });
    await during.reason(ORG);
    const call = await serve(b, at(addDays(DATE, 1), 8));
    const { brief } = (await (await call(`/v1/brief?date=${DATE}`)).json()) as { brief: DailyBrief };
    expect(brief.pace?.report).toMatchObject({ date: DATE, dayComplete: true });
    expect(brief.pace?.report.channels[1]!.today).toMatchObject({ current: { grossCents: 10_000 }, normal: { grossCents: 200_000 }, share: 0.05, status: "well_below" });
    expect(brief.text).toContain("Sales pace\nOnline sales on 2026-12-17 were at 5% of a normal Thursday");
    expect(brief.unusual.map((f) => f.rule)).toContain("sales.online-pace");
  });

  it("answers \"how are online sales today?\" with the report, using the instance's settings", async () => {
    const b = instance();
    await b.baseline();
    for (let i = 0; i < 2; i++) await b.sale(at(DATE, 9, i), 25_000);
    const call = await serve(b, NOW, { timeZone: TZ, now: () => new Date(NOW), pace: { alertShare: 0.4 } });
    const { answer } = (await (await call(`/v1/ask?q=${encodeURIComponent("How are online sales today?")}`)).json()) as { answer: { intent: string; text: string; pace: SalesPaceReport } };
    expect(answer.intent).toBe("pace");
    // $500 of a normal $1,500 is 33%: below the 40% asked for.
    expect(answer.pace.settings.alertShare).toBe(0.4);
    expect(answer.text).toContain("Online sales today so far: 2 orders, $500.00");
    expect(answer.text).toContain("33% of normal");
    const pace = (await (await call("/v1/sales/pace")).json()) as { pace: SalesPaceReport };
    expect(pace.pace.alert?.share).toBe(0.333);
    const { answer: yesterday } = (await (await call(`/v1/ask?q=${encodeURIComponent("how were online sales yesterday")}`)).json()) as { answer: { pace: SalesPaceReport } };
    expect(yesterday.pace).toMatchObject({ date: addDays(DATE, -1), dayComplete: true });
  });
});

describe("calibrating SALES_PACE_ALERT_PERCENT", () => {
  it("suggests the tenth percentile of the store's own online days against normal", async () => {
    const b = instance();
    // Ten weeks of six $100 online orders every day, then 30 days where day i has i/30 of that.
    const start = addDays(DATE, -100);
    for (let d = 0; d < 70; d++) for (let i = 0; i < 6; i++) await b.sale(at(addDays(start, d), 10, i), 10_000);
    for (let d = 70; d < 100; d++) {
      const day = addDays(start, d);
      await b.sale(at(day, 10), Math.round((60_000 * (d - 69)) / 30));
    }
    const report = await readThresholdSuggestions(b.memory, ORG, { storeHours: { timeZone: TZ, week: {} as never, closedDates: [] }, salesPaceAlertPercent: 50 }, NOW, 30);
    const pace = report.suggestions.find((s) => s.setting === "SALES_PACE_ALERT_PERCENT")!;
    // 29 whole days in the period, 2026-11-18 to 2026-12-16; each day's normal is the same weekday over the eight weeks
    // before it, which for the later days takes in some of the slow days too.
    expect(pace.sample).toBe(29);
    expect(pace.unit).toBe("percent");
    expect(pace.current).toBe(50);
    expect(pace.suggested).not.toBeNull();
    expect(pace.distribution!.p10).toBeDefined();
    expect(pace.suggested).toBe(Math.max(10, Math.floor(pace.distribution!.p10!)));
    expect(pace.wouldRaise.of).toBe(29);
    // An instance with no sales: nothing to suggest from, and why.
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: { timeZone: TZ, week: {} as never, closedDates: [] } }, NOW, 30);
    expect(empty.suggestions.find((s) => s.setting === "SALES_PACE_ALERT_PERCENT")).toMatchObject({ suggested: null, sample: 0, current: 50 });
    // A store without event reads still gets the other suggestions.
    const signalsOnly = await readThresholdSuggestions({ recentSignals: b.memory.recentSignals.bind(b.memory) }, ORG, { storeHours: { timeZone: TZ, week: {} as never, closedDates: [] } }, NOW, 30);
    expect(signalsOnly.suggestions.find((s) => s.setting === "SALES_PACE_ALERT_PERCENT")!.sample).toBe(0);
  });
});
