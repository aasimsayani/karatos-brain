import { describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryMoneyResultStore, InMemoryStore, type MemoryStore, type MoneyResultRecord, type StoredEvent } from "@karatos/core";
import { buildSiteFunnel, instanceCoverage, storeHours, type FunnelMeasurer } from "@karatos/retail";
import { createMoneyResults, createSiteFunnel, readThresholdSuggestions } from "../src/index.js";
import { coverSiteFunnel } from "../src/site-funnel.js";
import { abandoned, fixture, NOW, ORG, TZ } from "../../retail/test/site-funnel-fixture.js";

/** The website funnel's edges on the server: what it reads and when, what coverage hides, and when results ask the funnel. Every reference is made up. */

type Call = { types: string[]; from: string; to: string; limit: number };
function stubMemory(provide: (types: readonly string[]) => StoredEvent[] = () => []) {
  const calls: Call[] = [];
  const memory = {
    eventsBetween: async (_org: string, types: readonly string[], from: string, to: string, limit: number) => {
      calls.push({ types: [...types], from, to, limit });
      return provide(types);
    },
  } as unknown as MemoryStore;
  return { memory, calls };
}
const callFor = (calls: Call[], type: string) => calls.find((c) => c.types.includes(type))!;

describe("the website funnel's reads", () => {
  it("reads GA4's rows a day either side of the window, the store's within it, at most FUNNEL_MAX_EVENTS + 1 each", async () => {
    const { memory, calls } = stubMemory();
    const s = createSiteFunnel({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    await s.report();
    // The window: 182 days before now, to just after now.
    expect(callFor(calls, "analytics.funnel_reported")).toMatchObject({ from: "2026-07-26T15:00:00.000Z", to: "2027-01-26T15:00:00.001Z", limit: 200_001 });
    expect(callFor(calls, "analytics.product_views_reported")).toMatchObject({ from: "2026-07-26T15:00:00.000Z", to: "2027-01-26T15:00:00.001Z", limit: 200_001 });
    expect(callFor(calls, "checkout.abandoned")).toMatchObject({ from: "2026-07-27T15:00:00.000Z", to: "2027-01-25T15:00:00.001Z", limit: 200_001 });
    expect(callFor(calls, "sale.completed")).toMatchObject({ from: "2026-07-27T15:00:00.000Z", to: "2027-01-25T15:00:00.001Z" });
  });

  it("reads to just after now for money results, and a week before calibration's period", async () => {
    const { memory, calls } = stubMemory();
    const s = createSiteFunnel({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) });
    await s.measurer("2026-12-01T05:00:00.000Z");
    expect(callFor(calls, "checkout.abandoned")).toMatchObject({ from: "2026-12-01T05:00:00.000Z", to: "2027-01-25T15:00:00.001Z" });
    calls.length = 0;
    await s.weeklyDrops("2026-12-01", "2027-01-24", "2026-12-01T05:00:00.000Z", "2027-01-25T05:00:00.000Z");
    expect(callFor(calls, "checkout.abandoned")).toMatchObject({ from: "2026-11-24T05:00:00.000Z", to: "2027-01-25T05:00:00.000Z" });
  });

  it("is partial only when more than FUNNEL_MAX_EVENTS came back", async () => {
    const one = abandoned("2027-01-20", 0);
    const partial = async (n: number) => {
      const { memory } = stubMemory((types) => (types.includes("checkout.abandoned") ? new Array<StoredEvent>(n).fill(one) : []));
      return (await createSiteFunnel({ memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }).report()).partial;
    };
    expect(await partial(200_000)).toBe(false);
    expect(await partial(200_001)).toBe(true);
  });
});

describe("the website funnel's coverage", () => {
  const coverage = (enabled: string[], synced: string[]) =>
    instanceCoverage({ now: NOW, enabled, scheduled: enabled, skipped: [], webhooks: [], runs: synced.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(synced.map((id) => [id, NOW])) }).feeds.funnel;

  it("hides every GA4 figure with GA4 not connected, the checkouts and purchases it counted too", () => {
    const f = fixture();
    const ga4Only = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, funnel: { events: f.funnel, truncated: false }, sales: { events: [], truncated: false }, checkouts: { events: [], truncated: false }, products: { events: [], truncated: false }, catalog: { events: [], truncated: false } });
    expect(ga4Only.sources).toMatchObject({ checkout: "google_analytics", purchase: "google_analytics" });
    const served = coverSiteFunnel(ga4Only, coverage(["shopify"], ["shopify"]));
    const p28 = served.periods.find((p) => p.days === 28)!;
    expect(p28.steps.map((s) => [s.count, s.rate, s.judged])).toEqual(Array.from({ length: 5 }, () => [null, null, false]));
  });

  it("hides GA4's figures while it is connected and has never synced, saying so", () => {
    const report = buildSiteFunnel({ organizationId: ORG, now: NOW, timeZone: TZ, ...Object.fromEntries(Object.entries(fixture()).map(([k, v]) => [k, { events: v, truncated: false }])) } as Parameters<typeof buildSiteFunnel>[0]);
    const served = coverSiteFunnel(report, coverage(["google_analytics", "shopify"], ["shopify"]));
    const p28 = served.periods.find((p) => p.days === 28)!;
    expect(p28.steps.map((s) => s.count)).toEqual([null, null, null, 168, 56]);
    expect(p28.steps[0]!.missing).toMatch(/^Google Analytics: /);
    expect(served.splits).toBeNull();
  });
});

describe("money results and the website funnel", () => {
  const record = (over: Partial<MoneyResultRecord> = {}): MoneyResultRecord => ({
    organizationId: ORG,
    opportunityId: "mop_0123456789abcdef",
    itemId: "ml_0123456789abcdef",
    source: "funnel_fix",
    recordKind: "funnel_step",
    recordId: "purchase|all:all",
    recordSystem: null,
    customerRef: null,
    baseCents: 100_000,
    valueCents: 100_000,
    firstShownAt: "2027-01-10T15:00:00.000Z",
    lastShownAt: "2027-01-10T15:00:00.000Z",
    doneAt: "2027-01-15T15:00:00.000Z",
    status: "open",
    outcome: null,
    settledAt: null,
    ...over,
  });
  const asked = async (records: MoneyResultRecord[], funnel = true) => {
    const store = new InMemoryMoneyResultStore();
    await store.saveResults(ORG, records);
    const from: string[] = [];
    const measurer: FunnelMeasurer = () => null;
    const mr = createMoneyResults({ memory: new InMemoryStore(), store, actions: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => new Date(NOW), ...(funnel ? { funnel: async (f: string) => (from.push(f), measurer) } : {}) });
    await mr.report();
    return from;
  };

  it("asks the funnel from the window before the earliest record's, for an open funnel fix or one never marked done", async () => {
    // The earliest time: 90 days before now (calibration), then 14 + 2 days more.
    expect(await asked([record()])).toEqual(["2026-10-11T15:00:00.000Z"]);
    expect(await asked([record({ status: "no_outcome", doneAt: null, settledAt: NOW })])).toHaveLength(1);
  });

  it("doesn't ask for settled funnel fixes or other sources, and works without a funnel", async () => {
    expect(await asked([record({ status: "converted", settledAt: NOW })])).toEqual([]);
    expect(await asked([record({ source: "lead_reply", recordKind: "lead", recordId: "lead:1" })])).toEqual([]);
    await expect(asked([record()], false)).resolves.toEqual([]);
  });
});

describe("FUNNEL_DROP_ALERT_PERCENT's calibration", () => {
  it("reads weekly drops to yesterday, counts a drop at the setting as raised, and shows tenths", async () => {
    const args: string[][] = [];
    const drops = [31.26, 25, ...new Array<number>(18).fill(0)];
    const report = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ), funnelDropAlertPercent: 25, funnelWeeklyDrops: async (...a: string[]) => (args.push(a), drops) }, NOW, 180);
    expect(args.map((a) => a.slice(0, 2))).toEqual([["2026-07-30", "2027-01-24"]]);
    const s = report.suggestions.find((x) => x.setting === "FUNNEL_DROP_ALERT_PERCENT")!;
    expect(s.wouldRaise).toMatchObject({ current: 2, of: 20 });
    expect(s.distribution).toMatchObject({ max: 31.3 });
  });
});
