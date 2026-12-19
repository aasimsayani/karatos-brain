import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryLeadStore, InMemoryStore, InMemoryWriteAuditLog, WriteGate, WritesDisabledError, writePolicy, type MemoryStore, type StoredEvent } from "@karatos/core";
import { GOOGLE_ADS_WRITES, META_ADS_WRITES, TIKTOK_ADS_WRITES } from "@karatos/connectors";
import { STORE_HOURS } from "@karatos/retail";
import {
  combinedContext,
  createBrainApp,
  createInstancePipeline,
  createLeadDesk,
  loadInstanceConfig,
  MARKETING_NO_SALES_RULE,
  MARKETING_NO_SALES_SIGNAL,
  marketingReturnContext,
  marketingReturnReasoner,
  readBriefMarketing,
  readMarketingReturn,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";
import { adDay, days, fixtureAds, fixtureAnalytics, fixtureEmail, fixtureSales, GOOGLE, sale } from "../../retail/test/marketing-fixture.js";

/**
 * Marketing return on a running instance: eight weeks of ad spend, orders with where each visit came from, GA4 and
 * an email campaign sent to POST /v1/events as the connectors write them, read back through the route, the brief, ask
 * and the rule, with the figures worked out by hand in the retail tests (marketing-return.test.ts). Every reference
 * is made up.
 */

const ORG = "marketing-test";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
// Saturday 2026-12-19, 14:00 in New York.
const NOW = "2026-12-19T19:00:00.000Z";

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

/** Every fixture event, as the connectors hand them to the pipeline. */
const everything = () => [...fixtureAds(), ...fixtureSales(), ...fixtureAnalytics(), ...fixtureEmail()];
const envelope = (e: StoredEvent) => ({ id: e.id, source: e.source, type: e.type, occurredAt: e.occurredAt, receivedAt: e.receivedAt, idempotencyKey: e.idempotencyKey, payload: e.payload });

async function start(options: { memory?: MemoryStore; departments?: string[]; noSalesDays?: number } = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = createInstancePipeline({
    memory,
    documentation: new StaticDocumentationSource([]),
    departments: options.departments ?? [],
    marketingReturn: { timeZone: TZ, ...(options.noSalesDays !== undefined ? { noSalesDays: options.noSalesDays } : {}) },
    now: () => clock.now,
  });
  const desk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    leads: desk,
    marketing: { ...(options.noSalesDays !== undefined ? { noSalesDays: options.noSalesDays } : {}), storeHours: { ...STORE_HOURS, timeZone: TZ } },
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const send = async (events: StoredEvent[]) => {
    for (const e of events) {
      const res = await call("POST", "/v1/events", envelope(e));
      // TikTok's unreadable row is stored like the connector's: the report counts it as left out.
      expect([202, 200], JSON.stringify(res.body)).toContain(res.status);
    }
  };
  return { call, send, clock, memory, desk };
}

describe("GET /v1/marketing/return", () => {
  it("reports the store's figures beside the platforms' claims, worked out from the events as sent", async () => {
    const t = await start();
    await t.send(everything());
    // An Instagram message makes one lead in the last 28 days.
    await t.call("POST", "/v1/events", { id: "evt_ig_1", source: "instagram", type: "communication.message_logged", occurredAt: "2026-12-14T15:00:00.000Z", receivedAt: "2026-12-14T15:00:00.000Z", idempotencyKey: "instagram:ig:1", payload: { system: "Instagram", channel: "instagram", messageId: "meta:message:1", direction: "inbound", customerRefs: ["meta_customer:ivy"] } });
    const res = await t.call("GET", "/v1/marketing/return");
    expect(res.status).toBe(200);
    const r = res.body.marketing;
    expect(r.status).toBe("ok");
    expect(r.last28.current.totals).toMatchObject({ spendCents: 244_000, onlineOrders: 22, onlineRevenueCents: 725_000, recordedOrders: 20, paidOrders: 14, paidRevenueCents: 580_000, paidRoas: 2.38, costPerPaidOrderCents: 17_429, leads: 1, leadsWon: 0 });
    const g = r.last28.current.channels.find((c: { channel: string }) => c.channel === "google_ads");
    expect(g.store).toEqual({ orders: 8, revenueCents: 400_000, roas: 2.86, costPerOrderCents: 17_500, smallSample: false });
    expect(g.platforms[0]).toMatchObject({ source: "google_ads", conversions: 14, valueCents: 560_000, roas: 4 });
    const m = r.last28.current.channels.find((c: { channel: string }) => c.channel === "meta_ads");
    expect(m.leads).toEqual({ sources: ["Instagram"], leads: 1, won: 0, winRate: null, spendPerLeadCents: 84_000 });
    expect(r.last28.current.leadSources).toEqual([{ source: "Instagram", channel: "meta_ads", leads: 1, won: 0, winRate: null, wonCents: 0 }]);
    expect(r.callouts.best.channel).toBe("google_ads");
    expect(r.callouts.sharpDrops.map((d: { channel: string }) => d.channel)).toEqual(["meta_ads"]);
    expect(r.noSales.map((n: { channel: string; days: number }) => [n.channel, n.days])).toEqual([["tiktok_ads", 10]]);
    expect(r.last7.current.totals).toMatchObject({ spendCents: 70_000, paidOrders: 3, paidRevenueCents: 130_000 });
  });

  it("is turned down for the support key, before anything is read", async () => {
    const memory = new InMemoryStore();
    let reads = 0;
    const counting = new Proxy(memory, {
      get(target, prop, receiver) {
        if (prop === "eventsBetween") reads++;
        const v = Reflect.get(target, prop, receiver);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const t = await start({ memory: counting });
    const res = await t.call("GET", "/v1/marketing/return", undefined, SUPPORT);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect(reads).toBe(0);
    expect((await t.call("GET", "/v1/marketing/return", undefined, "wrong")).status).toBe(401);
  });

  it("says there is nothing to go on for an empty store", async () => {
    const t = await start();
    const res = await t.call("GET", "/v1/marketing/return");
    expect(res.body.marketing.status).toBe("no_data");
    expect(res.body.marketing.text.split("\n")[0]).toBe("Marketing return: nothing to go on yet.");
  });
});

describe("marketing return in ask, the brief and Slack agents' context", () => {
  it("answers \"is our advertising working?\" from the report, cited", async () => {
    const t = await start();
    await t.send(everything());
    const res = await t.call("POST", "/v1/ask", { question: "Is our advertising working?" });
    expect(res.status).toBe(200);
    const a = res.body.answer;
    expect(a.intent).toBe("marketing_return");
    expect(a.status).toBe("answered");
    expect(a.facts.map((f: { label: string; value: number }) => [f.label, f.value])).toEqual([
      ["ad spend, last 28 days", 244_000],
      ["online orders traced to ads, last 28 days", 14],
      ["revenue from orders traced to ads, last 28 days", 580_000],
    ]);
    expect(a.text).toContain("Best return: Google Ads, 2.9x on $1,400.00");
    const which = await t.call("POST", "/v1/ask", { question: "Which ads bring sales?" });
    expect(which.body.answer.intent).toBe("marketing_return");
    const empty = await (await start()).call("POST", "/v1/ask", { question: "Is our advertising working?" });
    expect(empty.body.answer.status).toBe("no_data");
  });

  it("puts the weekly section in Monday's brief and one line in Tuesday's", async () => {
    const t = await start();
    await t.send(everything());
    t.clock.now = new Date("2026-12-21T19:00:00.000Z");
    const monday = await t.call("GET", "/v1/brief?date=2026-12-21");
    expect(monday.body.brief.marketing.weekly).toBe(true);
    expect(monday.body.brief.text).toContain("\nMarketing return, weekly\nLast 7 days (2026-12-14 to 2026-12-20)");
    t.clock.now = new Date("2026-12-22T19:00:00.000Z");
    const tuesday = await t.call("GET", "/v1/brief?date=2026-12-22");
    expect(tuesday.body.brief.marketing.weekly).toBe(false);
    expect(tuesday.body.brief.marketing.text.startsWith("Marketing, last 7 days: ")).toBe(true);
  });

  it("leaves the brief's section out for a store with orders but no ads or email", async () => {
    const t = await start();
    await t.send(fixtureSales());
    const brief = await t.call("GET", "/v1/brief?date=2026-12-18");
    expect(brief.body.brief.marketing).toBeUndefined();
    expect(await readBriefMarketing({ memory: t.memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }, "2026-12-18")).toBeNull();
    // Email alone is enough, and the default hours are used without the store's own.
    await t.send(fixtureEmail());
    expect(await readBriefMarketing({ memory: t.memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }, "2026-12-21")).toMatchObject({ weekly: true });
  });

  it("gives Slack agents the report for a question about ads, and nothing for anything else", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    await t.send(everything());
    const context = marketingReturnContext(() => readMarketingReturn({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }));
    expect(await context("what time does the store open?")).toBeNull();
    const text = (await context("Which of our campaigns are paying off?"))!;
    expect(text.startsWith(`Marketing return as of ${NOW} (store-observed orders beside what each platform reports; platform claims overlap and are never added up). Marketing, last 7 days: $700.00 on ads`)).toBe(true);
    expect(text).toContain("Marketing return, last 28 days (2026-11-21 to 2026-12-18");
    const both = combinedContext(
      async (r) => (r.includes("lead") ? "the lead desk" : null),
      async () => {
        throw new Error("down");
      },
      async () => "",
      context,
    );
    expect((await both("cost per lead from our ads"))!.startsWith("the lead desk\n\nMarketing return as of")).toBe(true);
    expect(await both("what time does the store open?")).toBeNull();
  });
});

describe("the spend-without-sales rule", () => {
  it("signals TikTok's ten dry days once a day, with a finding that says where to change the spend", async () => {
    const t = await start();
    await t.send(everything());
    const first = await t.call("POST", "/v1/reason");
    expect(first.status).toBe(200);
    const recs = (await t.call("GET", "/v1/recommendations?limit=100")).body.recommendations as { id: string; summary: string; impact?: { kind: string; cents: number }; provenance: { signalIds: string[]; eventIds: string[] } }[];
    const rec = recs.find((r) => r.id === "rec_marketing_spend_without_sales_tiktok_ads_2026-12-19")!;
    expect(rec.summary).toBe("TikTok Ads has spent $200.00 over the last 10 days (2026-12-09 to 2026-12-18) with no order the store can trace to it. KaratOS changes no spend: pausing or adjusting it is done in TikTok Ads.");
    expect(rec.impact).toMatchObject({ kind: "saves", cents: 20_000, lowCents: 20_000, highCents: 20_000 });
    expect(rec.provenance.signalIds).toEqual([`sig_${MARKETING_NO_SALES_SIGNAL}_channel_tiktok_ads_2026-12-19`]);
    expect(rec.provenance.eventIds).toHaveLength(10);
    const signals = (await t.call("GET", `/v1/signals?kind=${MARKETING_NO_SALES_SIGNAL}`)).body.signals;
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ subject: { kind: "channel", id: "tiktok_ads" }, value: { days: 10, fromDay: "2026-12-09", toDay: "2026-12-18", spendCents: 20_000, noSalesDays: 7 }, confidence: 0.7 });
    // A second run the same day records nothing new.
    await t.call("POST", "/v1/reason");
    expect((await t.call("GET", `/v1/signals?kind=${MARKETING_NO_SALES_SIGNAL}`)).body.signals).toHaveLength(1);
    // The brief calls it out as unusual, once the finding has been raised.
    t.clock.now = new Date("2026-12-19T20:00:00.000Z");
    const brief = await t.call("GET", "/v1/brief?date=2026-12-19");
    expect(brief.body.brief.unusual.map((f: { rule: string }) => f.rule)).toContain(MARKETING_NO_SALES_RULE);
  });

  it("takes MARKETING_NO_SALES_DAYS, and is off without the marketing department", async () => {
    const tuned = await start({ noSalesDays: 2 });
    await tuned.send(everything());
    await tuned.call("POST", "/v1/reason");
    const ids = ((await tuned.call("GET", `/v1/signals?kind=${MARKETING_NO_SALES_SIGNAL}`)).body.signals as { subject: { id: string } }[]).map((s) => s.subject.id).sort();
    expect(ids).toEqual(["google_ads", "tiktok_ads"]);
    const off = await start({ departments: ["sales"] });
    await off.send(everything());
    await off.call("POST", "/v1/reason");
    expect((await off.call("GET", `/v1/signals?kind=${MARKETING_NO_SALES_SIGNAL}`)).body.signals).toEqual([]);
    expect(marketingReturnReasoner({ memory: new InMemoryStore(), timeZone: TZ }).name).toBe("marketing.spend-without-sales");
    // Nothing to signal: no recommendation, no signal.
    const quiet = new InMemoryStore();
    expect(await marketingReturnReasoner({ memory: quiet, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never)).toEqual([]);
  });

  it("raises a finding with no estimate when the spend is under a dollar", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    await t.send([sale("2026-12-01", 10_000, GOOGLE), ...days("2026-12-09", "2026-12-18").map((d) => adDay("tiktok_ads", "1", "Cheap", d, 5, 0, 0))]);
    const recs = await marketingReturnReasoner({ memory, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.impact).toBeUndefined();
  });
});

describe("read-only toward the ad platforms", () => {
  it("leaves every ad write turned down by the instance's default write policy, and reading the report writes nothing", async () => {
    const config = loadInstanceConfig({ INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" });
    expect(config.ENABLED_WRITES).toEqual([]);
    expect(config.MARKETING_NO_SALES_DAYS).toBe(7);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: ORG, policy: writePolicy(config.ENABLED_WRITES), audit });
    const writes = [...GOOGLE_ADS_WRITES, ...META_ADS_WRITES, ...TIKTOK_ADS_WRITES];
    expect(writes.length).toBeGreaterThan(0);
    let performed = 0;
    for (const action of writes) {
      await expect(gate.run(action, "marketing-return", async () => void performed++)).rejects.toBeInstanceOf(WritesDisabledError);
    }
    expect(performed).toBe(0);
    // Each attempt is audited as turned down, never performed or tried.
    expect(new Set(audit.entries.map((e) => e.outcome)).size).toBe(1);
    expect(audit.entries.some((e) => e.outcome === "performed" || e.outcome === "failed")).toBe(false);
    expect(audit.entries.map((e) => `${e.integration}:${e.action}`)).toEqual(writes.map((w) => `${w.integration}:${w.name}`));
    // Reading the report and running the rule touch no vendor: fetch is never called.
    const memory = new InMemoryStore();
    const t = await start({ memory });
    await t.send(everything());
    const realFetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (async () => {
      fetched++;
      throw new Error("no vendor call expected");
    }) as typeof fetch;
    try {
      await readMarketingReturn({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
      await marketingReturnReasoner({ memory, timeZone: TZ }).reason({ organizationId: ORG, now: NOW, signals: [], documents: [] } as never);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetched).toBe(0);
  });
});

describe("threshold calibration for MARKETING_NO_SALES_DAYS", () => {
  it("suggests one day past the store's usual dry spell that still ended in a sale", async () => {
    const memory = new InMemoryStore();
    const t = await start({ memory });
    // Google Ads spends every day from 2026-08-01, and an order is traced to it every third day: 20 dry spells of 2 days.
    const spend = days("2026-08-01", "2026-12-18").map((d) => adDay("google_ads", "111", "Bridal Search", d, 1000, 0, 0));
    const orders = days("2026-08-03", "2026-10-01").filter((_, i) => i % 3 === 0).map((d) => sale(d, 10_000, GOOGLE));
    await t.send([...spend, ...orders]);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: { ...STORE_HOURS, timeZone: TZ }, marketingNoSalesDays: 7 }, NOW);
    const s = report.suggestions.find((x) => x.setting === "MARKETING_NO_SALES_DAYS")!;
    expect(s.sample).toBe(20);
    expect(s.distribution).toEqual({ median: 2, p90: 2, max: 2 });
    expect(s.suggested).toBe(3);
    expect(s.change).toBe("lower");
    expect(s.current).toBe(7);
    // The last order was 2026-09-28, so the spend since has been one long dry spell the rule raises at either value.
    expect(s.wouldRaise).toMatchObject({ current: 1, suggested: 1, what: "runs of paid ad spend days with no order traced to the channel" });
    const none = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: { ...STORE_HOURS, timeZone: TZ } }, NOW);
    const empty = none.suggestions.find((x) => x.setting === "MARKETING_NO_SALES_DAYS")!;
    expect(empty).toMatchObject({ current: 7, suggested: null, sample: 0, reason: "there are no dry spells of ad spend that ended with a traced order in the period, so there is nothing to suggest from" });
  });
});
