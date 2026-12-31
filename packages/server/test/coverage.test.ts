import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryReviewAskStore, InMemoryCustomDealStore, InMemoryLeadStore, InMemoryMoneyListStore, InMemoryStore, type EventEnvelope, type WebhookHealthRecord } from "@karatos/core";
import { combineDepartments, instanceCoverage, RETAIL_DEPARTMENTS, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  combinedContext,
  COVERAGE_ZERO_TEXT,
  coverageContext,
  coveredContext,
  coverMoneySources,
  coverReport,
  createBrainApp,
  createCoverageReader,
  createCustomFunnel,
  createLeadDesk,
  createMoneyList,
  createReviewDesk,
  customFunnelContext,
  feedOf,
  HISTORICAL_COMPLETE,
  leadDeskContext,
  moneyListContext,
  readAnswer,
  readDailyBrief,
  StaticDocumentationSource,
  type SyncStatus,
} from "../src/index.js";

/**
 * Coverage on a running instance: the reader, the reports' routes, the brief, ask and the agents' context in each
 * state (not connected, connected but not synced, connected and synced), and the incident it was built for: an
 * instance with no store, lead or messaging connector said "0 orders" and "0 leads". Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
// Wednesday 2026-11-18, 10:00 in New York.
const NOW = new Date("2026-11-18T15:00:00.000Z");
const iso = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

type State = "not_connected" | "not_synced" | "synced" | "incident";

/** An instance in one coverage state: its connectors, last runs and import checkpoints. */
async function instance(state: State, events: EventEnvelope[] = []) {
  const memory = new InMemoryStore();
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => NOW });
  for (const e of events) await pipeline.ingest(e);
  // The incident: the books sync, nothing that sells, takes leads or carries messages is connected.
  const connected = state === "not_connected" ? [] : state === "incident" ? ["quickbooks"] : ["shopify", "custom_forms", "openphone", "google_business_profile"];
  const scheduled = connected.filter((id) => id !== "custom_forms");
  const runs: SyncStatus[] = state === "synced" || state === "incident" ? scheduled.map((id) => ({ id, mode: "historical", outcome: "succeeded", startedAt: iso(30), finishedAt: iso(20) })) : [];
  if (state === "synced" || state === "incident") for (const id of scheduled) await memory.saveCheckpoint(ORG, id, HISTORICAL_COMPLETE, iso(20));
  const health = state === "synced" ? [{ integration: "custom_forms", lastAcceptedAt: iso(60) }] : state === "not_synced" ? [{ integration: "custom_forms", lastAcceptedAt: null }] : [];
  const coverage = createCoverageReader({
    memory,
    organizationId: ORG,
    enabled: connected,
    scheduled,
    webhooks: connected.includes("custom_forms") ? ["custom_forms"] : [],
    syncStatus: () => runs,
    webhookHealth: { readWebhookHealth: async () => health as WebhookHealthRecord[] },
    syncIntervalMinutes: 15,
    now: () => NOW,
  });
  const leads = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => NOW, log: () => {} });
  const customFunnel = createCustomFunnel({ memory, store: new InMemoryCustomDealStore(), organizationId: ORG, timeZone: TZ, now: () => NOW, leads: () => leads.refresh() });
  const reviews = createReviewDesk({ memory, store: new InMemoryReviewAskStore(), organizationId: ORG, timeZone: TZ, now: () => NOW });
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => NOW, leads: () => leads.refresh(), customFunnel: () => customFunnel.forMoneyList(), reviewDesk: () => reviews.forMoneyList() });
  const sync = () => ({ scheduled, statuses: runs, skipped: [] });
  const app = createBrainApp({ pipeline, memory, organizationId: ORG, apiKey: KEY, brief: { timeZone: TZ, now: () => NOW, sync }, leads, moneyList, customFunnel, reviews, coverage });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (path: string) => (await (await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${KEY}` } })).json()) as Record<string, any>;
  const ask = async (question: string) => ((await (await fetch(`${base}/v1/ask`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ question }) })).json()) as { answer: Record<string, any> }).answer;
  // The agents' context as main.ts builds it.
  const context = combinedContext(coverageContext(coverage), coveredContext("leads", coverage, leadDeskContext(leads)), coveredContext("money_list", coverage, moneyListContext(moneyList)), coveredContext("custom_deals", coverage, customFunnelContext(customFunnel)));
  return { memory, coverage, get, ask, context, leads, moneyList, customFunnel };
}

let n = 0;
const event = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>): EventEnvelope => ({ id: `evt_${++n}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
const sale = (minutesAgo: number, cents: number) => event("shopify", "sale.completed", iso(minutesAgo), { saleId: `S${++n}`, channel: "online", totalCents: cents, lines: [{ sku: "RING-1", quantity: 1, unitPriceCents: cents }], payments: [{ method: "card", amountCents: cents }] });
const form = (minutesAgo: number) => event("custom_forms", "forms.submission_received", iso(minutesAgo), { submissionId: `F${++n}`, provider: "webhook", formId: "site", kind: "custom_order_request", customerRef: `form_customer:buyer${n}`, contactRefs: [`form_customer:buyer${n}`] });

/** The figures every report shows, as the routes serve them. */
async function reports(i: Awaited<ReturnType<typeof instance>>) {
  return {
    leads: await i.get("/v1/leads"),
    scorecard: await i.get("/v1/leads/scorecard"),
    pace: await i.get("/v1/sales/pace"),
    money: await i.get("/v1/money-list"),
    marketing: await i.get("/v1/marketing/return"),
    funnel: await i.get("/v1/custom/funnel"),
    products: await i.get("/v1/products/performance"),
    reviews: await i.get("/v1/reviews"),
    brief: (await i.get("/v1/brief")).brief,
  };
}

describe("the coverage reader", () => {
  it("reads checkpoints, the runner's last runs, webhook health and records sent in", async () => {
    const memory = new InMemoryStore();
    await memory.saveCheckpoint(ORG, "shopify", HISTORICAL_COMPLETE, iso(500));
    const runs: SyncStatus[] = [{ id: "square", mode: "historical", outcome: "failed", startedAt: iso(10), finishedAt: iso(5), error: "HttpError: 401" }];
    const read = createCoverageReader({ memory, organizationId: ORG, enabled: ["shopify", "square", "custom_forms", "calendly"], scheduled: ["shopify", "square"], skipped: [{ id: "calendly", reason: "missing CALENDLY_TOKEN" }], webhooks: ["custom_forms"], syncStatus: () => runs, now: () => NOW });
    const c = await read();
    expect(c.feeds.sales.connected.map((s) => [s.id, s.state, s.everSynced])).toEqual([["shopify", "synced", true], ["square", "sync_failed", false]]);
    expect(c.feeds.sales.connected[1]?.detail).toContain("HttpError: 401");
    // Webhook health not kept here: a webhook-only source counts as receiving.
    expect(c.feeds.leads.connected.map((s) => [s.id, s.via])).toEqual([["custom_forms", "webhooks"]]);
    // Turned on but skipped: not connected.
    expect(c.feeds.leads.notConnected.map((g) => g.group)).toEqual(["phone", "booking", "messages"]);
    // A record sent to POST /v1/events counts as connected for what it feeds.
    const p = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]) });
    await p.ingest(event("manual", "ads.campaign_reported", iso(60), { campaignId: "c1", day: "2026-11-17", spendCents: 100 }));
    expect((await read()).feeds.marketing.connected.map((s) => [s.id, s.via])).toEqual([["manual", "events"], ["shopify", "sync"]]);
    // Webhook health that can't be read leaves webhook-only sources receiving.
    const broken = createCoverageReader({ memory, organizationId: ORG, enabled: ["custom_forms"], scheduled: [], webhooks: ["custom_forms"], webhookHealth: { readWebhookHealth: () => Promise.reject(new Error("down")) }, now: () => NOW });
    expect((await broken()).feeds.leads.state).toBe("synced");
  });

  it("serves a report as before when coverage can't be read", async () => {
    expect(await feedOf(undefined, "leads")).toBeUndefined();
    expect(await feedOf(() => Promise.reject(new Error("down")), "leads")).toBeUndefined();
    const report = { status: "no_data", count: 0, text: "t" };
    expect(coverReport(report, undefined)).toBe(report);
    const list = { sources: [{ source: "lead_reply", opportunities: 0, valueCents: 0 }], text: "t" };
    expect(coverMoneySources(list, undefined)).toBe(list);
  });
});

describe("the money list's sources", () => {
  // Shopify synced; no point of sale, lead form, phone, review site or anything else.
  const facts: CoverageFacts = { now: NOW.toISOString(), enabled: ["shopify"], scheduled: ["shopify"], skipped: [], webhooks: [], runs: [{ id: "shopify", outcome: "succeeded", finishedAt: iso(10) }], imported: {} };
  const coverage = instanceCoverage(facts).feeds.money_list;
  const row = (source: string, opportunities: number) => ({ source, opportunities, valueCents: opportunities * 100 });

  it("are null, with what isn't connected, only when none of their systems is connected and they found nothing", () => {
    const list = { sources: [row("lapsed_customer", 0), row("review_reply", 0), row("lead_reply", 0), row("occasion", 0), row("review_ask", 0)], text: "t" };
    const out = coverMoneySources(list, coverage).sources as Record<string, unknown>[];
    // The store feeds lapsed customers and review asks, so their 0 is real, though no point of sale is connected.
    expect(out[0]).toEqual(row("lapsed_customer", 0));
    expect(out[4]).toEqual(row("review_ask", 0));
    expect(out[1]).toEqual({ source: "review_reply", opportunities: null, valueCents: null, notConnected: ["review sites"] });
    expect(out[2]).toEqual({ source: "lead_reply", opportunities: null, valueCents: null, notConnected: ["lead forms", "Quo", "booking", "messages"] });
    // Fed by records sent to the instance: as worked out.
    expect(out[3]).toEqual(row("occasion", 0));
  });

  it("stand when they found something, whatever is connected", () => {
    const list = { sources: [row("review_reply", 2)], text: "t" };
    expect(coverMoneySources(list, coverage).sources[0]).toEqual(row("review_reply", 2));
  });

  it("are left to the whole list when nothing it reads is shown", () => {
    const none = instanceCoverage({ ...facts, enabled: [], scheduled: [], runs: [] }).feeds.money_list;
    expect(none.shown).toBe(false);
    const list = { sources: [row("review_reply", 0)], text: "t" };
    expect(coverMoneySources(list, none)).toBe(list);
  });
});

describe("ask, not connected", () => {
  it("answers from coverage alone, without reading the store's records", async () => {
    const memory = new InMemoryStore();
    const read: string[] = [];
    for (const name of ["eventsBetween", "latestEventBefore", "getEvent"] as const) {
      const real = memory[name].bind(memory) as (...args: unknown[]) => unknown;
      (memory as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        read.push(name);
        return real(...args);
      };
    }
    const coverage = async () => instanceCoverage({ now: NOW.toISOString(), enabled: [], scheduled: [], skipped: [], webhooks: [], runs: [], imported: {} });
    const answer = await readAnswer({ memory, organizationId: ORG, timeZone: TZ, now: () => NOW, coverage }, "How many sales yesterday?");
    expect(answer.status).toBe("not_connected");
    expect(answer.text).toContain("not connected: Shopify, point of sale");
    expect(read).toEqual([]);
  });
});

describe("every report, not connected: null, with what isn't connected, never 0", () => {
  it("leads, the scorecard, sales pace, the money list, marketing, the funnel, products and the brief", async () => {
    const i = await instance("not_connected");
    const r = await reports(i);
    expect(r.leads.coverage).toMatchObject({ feed: "leads", state: "not_connected", shown: false });
    expect(r.leads.summary.counts).toEqual({ waiting: null, replied: null, gone_quiet: null, won: null, closed: null });
    expect(r.leads.summary.pastDueCount).toBeNull();
    expect(r.leads.summary.text).toBe("Leads: not connected: lead forms, Quo, booking, messages. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(r.leads.summary.replyTargetHours).toBe(2);
    expect(r.scorecard.scorecard.trailing.current.overall.leads).toBeNull();
    expect(r.scorecard.scorecard.weeks.every((w: any) => w.overall.leads === null)).toBe(true);
    expect(r.scorecard.scorecard.text).toContain("Leads: not connected");
    expect(r.pace.pace).toMatchObject({ status: "not_connected" });
    expect(r.pace.pace.channels[0].today.current.orders).toBeNull();
    expect(r.pace.pace.recoverable.abandonedCheckouts.count).toBeNull();
    expect(r.pace.pace.settings.alertShare).toBe(0.5);
    expect(r.pace.pace.text).toContain("not connected: Shopify, point of sale");
    expect(r.money.moneyList).toMatchObject({ status: "not_connected", count: null, totalValueCents: null });
    expect(r.money.moneyList.sources.every((s: any) => s.opportunities === null && s.valueCents === null)).toBe(true);
    expect(r.marketing.marketing).toMatchObject({ status: "not_connected" });
    expect(r.marketing.marketing.missing).toEqual(r.marketing.coverage.missing);
    expect(r.marketing.marketing.missing[0]).toBe("Not connected: ad platforms, Shopify, Google Analytics, email marketing: connect one to see its figures here; until then they are unknown, not 0.");
    expect(r.funnel.funnel).toMatchObject({ status: "not_connected", followUpValueCents: null });
    expect(r.funnel.funnel.last30.current.deals).toBeNull();
    expect(r.products.products).toMatchObject({ status: "not_connected" });
    expect(r.products.products.text).toContain("Online products: not connected: Google Analytics, Shopify");
    expect(r.reviews.reviews).toMatchObject({ status: "not_connected" });
    expect(r.reviews.coverage.state).toBe("not_connected");
    expect(r.reviews.reviews.text).toBe("Reviews: not connected: review sites. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(r.brief.sales.status).toBe("not_connected");
    expect(r.brief.leads).toBeNull();
    expect(r.brief.coverage.leads.state).toBe("not_connected");
    for (const text of [r.leads.summary.text, r.scorecard.scorecard.text, r.pace.pace.text, r.money.moneyList.text, r.marketing.marketing.text, r.funnel.funnel.text, r.products.products.text, r.reviews.reviews.text, r.brief.text]) {
      expect(text).toContain("not connected:");
      expect(text).not.toMatch(/(?<!not )\b0\b/);
    }
  });

  it("ask and the agents' context", async () => {
    const i = await instance("not_connected");
    for (const q of ["how many orders this week?", "what leads are waiting?", "how are we doing on leads?", "how are online sales today?", "what should we do today to make money?", "is our advertising working?", "how are custom deals converting?", "which products should we push?", "how are our reviews?"]) {
      const a = await i.ask(q);
      expect(a.status, q).toBe("not_connected");
      expect(a.facts, q).toEqual([]);
      expect(a.text, q).toContain("not connected:");
    }
    const ctx = (await i.context("what leads are waiting?"))!;
    expect(ctx.split("\n")[0]).toContain("a figure that is not connected is unknown, never 0");
    expect(ctx).toContain("- Leads: not connected: lead forms, Quo, booking, messages.");
    expect(ctx).not.toContain("No leads");
    // A request about nothing in particular still gets the snapshot.
    expect(await i.context("hello")).toContain("- Orders and sales: not connected: Shopify, point of sale.");
  });
});

describe("every report, connected but not synced: null, and said so", () => {
  it("in the routes, the brief, ask and the agents' context", async () => {
    const i = await instance("not_synced");
    const r = await reports(i);
    expect(r.leads.coverage).toMatchObject({ state: "not_synced", shown: false });
    expect(r.leads.summary.counts.waiting).toBeNull();
    expect(r.leads.summary.text).toContain("Leads: connected, not synced yet:");
    expect(r.leads.summary.text).toContain("Quo (formerly OpenPhone) is connected, but hasn't finished a sync yet");
    expect(r.leads.summary.text).toContain("no delivery from it has been accepted yet");
    expect(r.scorecard.scorecard.trailing.current.overall.leads).toBeNull();
    expect(r.pace.pace).toMatchObject({ status: "not_synced" });
    expect(r.money.moneyList).toMatchObject({ status: "not_synced", count: null });
    expect(r.marketing.marketing.status).toBe("not_synced");
    expect(r.funnel.funnel.status).toBe("not_synced");
    expect(r.products.products.status).toBe("not_synced");
    expect(r.reviews.reviews.status).toBe("not_synced");
    expect((await i.ask("how are our reviews?")).status).toBe("not_synced");
    expect(r.brief.sales.status).toBe("not_synced");
    expect(r.brief.text).toContain("Orders and sales: connected, not synced yet: Shopify is connected, but hasn't finished a sync yet");
    expect((await i.ask("how many orders this week?")).status).toBe("not_synced");
    expect((await i.ask("what leads are waiting?")).text).toContain("connected, not synced yet");
    expect(await i.context("what leads are waiting?")).toContain("- Leads: connected, not synced yet:");
  });
});

describe("every report, connected and synced: a real 0, then the real counts", () => {
  it("with nothing in it, 0", async () => {
    const i = await instance("synced");
    const r = await reports(i);
    expect(r.leads.coverage).toMatchObject({ state: "synced", shown: true });
    expect(r.leads.summary.counts).toEqual({ waiting: 0, replied: 0, gone_quiet: 0, won: 0, closed: 0 });
    expect(r.scorecard.scorecard.trailing.current.overall.leads).toBe(0);
    expect(r.pace.pace.status).toBe("no_data");
    expect(r.pace.pace.channels[0].today.current.orders).toBe(0);
    expect(r.pace.pace.text).toBe(`${COVERAGE_ZERO_TEXT.pace}\n${r.pace.coverage.text}`);
    expect(r.money.moneyList.count).toBe(0);
    expect(r.money.moneyList.text.split("\n")[0]).toBe(COVERAGE_ZERO_TEXT.moneyList);
    // The books aren't connected, so what they would feed is null, not 0; what Shopify feeds is a 0.
    const source = (id: string) => r.money.moneyList.sources.find((s: any) => s.source === id);
    expect(source("invoice_due")).toMatchObject({ opportunities: null, valueCents: null, notConnected: ["the books"] });
    expect(source("abandoned_checkout")).toMatchObject({ opportunities: 0, valueCents: 0 });
    expect(source("occasion")).toMatchObject({ opportunities: 0 });
    expect(r.marketing.marketing.text.split("\n")[0]).toBe(COVERAGE_ZERO_TEXT.marketing);
    expect(r.marketing.marketing.missing[0]).toBe("Not connected: ad platforms, Google Analytics, email marketing: connect one to see its figures here; until then they are unknown, not 0.");
    expect(r.funnel.funnel.text.split("\n")[0]).toBe(COVERAGE_ZERO_TEXT.customFunnel);
    expect(r.products.products.text.split("\n")[0]).toBe(COVERAGE_ZERO_TEXT.products);
    expect(r.reviews.reviews.text.split("\n")[0]).toBe(COVERAGE_ZERO_TEXT.reviews);
    expect((await i.ask("how are our reviews?")).text.split("\n")[0]).toBe("0 reviews in the last year.");
    expect(r.brief.sales.status).toBe("ok");
    expect(r.brief.sales.day.totals.sales).toBe(0);
    expect(r.brief.leads.counts.waiting).toBe(0);
    expect(r.brief.text).toContain("- Orders and sales: connected and synced (Shopify), so a 0 is a real 0. Also not connected: point of sale.");
    const orders = await i.ask("how many orders this week?");
    expect([orders.status, orders.facts.map((f: any) => [f.label, f.value])]).toEqual(["answered", [["sales", 0], ["refunds", 0]]]);
    expect(orders.text).toContain("0 sales and 0 refunds.");
    expect((await i.ask("what leads are waiting?")).text.split("\n")[0]).toBe("0 leads: no new inquiries have come in.");
    expect(await i.context("what leads are waiting?")).toContain("The lead desk as of");
  });

  it("with orders and leads, the real counts", async () => {
    const review = event("google_business_profile", "review.updated", iso(240), { reviewId: "google_business_profile:review:r1", publisher: "Google", rating: 5, publishedAt: iso(240), awaitingReply: true, excerpt: "Lovely service", anonymous: false });
    const i = await instance("synced", [sale(60, 50_000), sale(120, 25_000), form(90), review]);
    const r = await reports(i);
    expect(r.leads.summary.counts.waiting).toBe(1);
    expect([r.reviews.reviews.status, r.reviews.reviews.overall.last30.current.reviews, r.reviews.coverage.state]).toEqual(["ok", 1, "synced"]);
    expect(r.pace.pace.channels.find((c: any) => c.channel === "online").today.current.orders).toBe(2);
    expect(r.brief.coverage.sales.state).toBe("synced");
    const orders = await i.ask("how many orders today?");
    expect(orders.facts.find((f: any) => f.label === "sales")?.value).toBe(2);
    expect(orders.status).toBe("answered");
    const waiting = await i.ask("what leads are waiting?");
    expect(waiting.text).not.toContain("not connected");
  });
});

describe("the incident: no store, lead or messaging connector", () => {
  it("says not connected in the agents' snapshot, the brief and ask, never 0 orders or 0 leads", async () => {
    // The books sync, so the instance has a successful sync and figures of its own; nothing else is connected.
    const i = await instance("incident", [event("quickbooks", "accounting.invoice_updated", iso(300), { invoiceId: "INV-1", totalCents: 10_000, balanceCents: 10_000, dueDate: "2026-11-30", customerRef: "qb:1" })]);
    const zero = /\b0 (orders?|leads?|sales|inquiries)\b|\bno (new )?(leads|orders|inquiries)\b|none in/i;
    const ctx = (await i.context("Why are we getting no leads? How many orders and leads did we get this week?"))!;
    expect(ctx).toContain("- Orders and sales: not connected: Shopify, point of sale.");
    expect(ctx).toContain("- Leads: not connected: lead forms, Quo, booking, messages.");
    expect(ctx).toContain("don't treat it as a problem with the store's sales or leads");
    expect(ctx).not.toMatch(zero);
    const brief = (await i.get("/v1/brief")).brief;
    expect(brief.hasData).toBe(true);
    expect(brief.sales).toEqual({ status: "not_connected", note: brief.coverage.sales.text });
    expect(brief.leads).toBeNull();
    expect(brief.text).toContain("Leads\nLeads: not connected: lead forms, Quo, booking, messages.");
    expect(brief.text).toContain("Sales\nOrders and sales: not connected: Shopify, point of sale.");
    expect(brief.text).not.toMatch(zero);
    for (const q of ["how many orders this week?", "how many leads did we get this week?", "what leads are waiting?", "how are we doing on leads?", "how are online sales today?"]) {
      const a = await i.ask(q);
      expect(a.status, q).toBe("not_connected");
      expect(a.text, q).not.toMatch(zero);
      expect(a.facts, q).toEqual([]);
    }
    // The money list still stands on what the books feed, with lead and storefront sources null.
    const money = (await i.get("/v1/money-list")).moneyList;
    expect(money.status).not.toBe("not_connected");
    expect(money.sources.find((s: any) => s.source === "lead_reply")).toMatchObject({ opportunities: null });
    expect(money.sources.find((s: any) => s.source === "invoice_due").opportunities).not.toBeNull();
    // The scheduled brief, built by the server's own reader, says the same.
    const built = await readDailyBrief({ memory: i.memory, organizationId: ORG, timeZone: TZ, now: () => NOW, leads: () => i.leads.summary(), coverage: i.coverage }, "2026-11-17");
    expect(built.text).toContain("Leads: not connected");
    expect(built.text).not.toMatch(zero);
  });

  it("the brief goes ahead without coverage when it can't be read", async () => {
    const memory = new InMemoryStore();
    const brief = await readDailyBrief({ memory, organizationId: ORG, timeZone: TZ, now: () => NOW, coverage: () => Promise.reject(new Error("down")) }, "2026-11-17");
    expect(brief.coverage).toBeUndefined();
  });

  it("the agents' report context follows the report when a source is behind", async () => {
    const stale: InstanceCoverage = await createCoverageReader({ memory: new InMemoryStore(), organizationId: ORG, enabled: ["openphone"], scheduled: ["openphone"], syncStatus: () => [{ id: "openphone", mode: "incremental", outcome: "failed", startedAt: iso(70), finishedAt: iso(60) }], now: () => NOW })();
    const read = async () => stale;
    // A failed first sync: the report is replaced by the line.
    expect(await coveredContext("leads", read, async () => "desk text")("leads?")).toBe(stale.feeds.leads.text);
    const imported = await (async () => {
      const memory = new InMemoryStore();
      await memory.saveCheckpoint(ORG, "openphone", HISTORICAL_COMPLETE, iso(900));
      return createCoverageReader({ memory, organizationId: ORG, enabled: ["openphone"], scheduled: ["openphone"], syncStatus: () => [{ id: "openphone", mode: "incremental", outcome: "failed", startedAt: iso(70), finishedAt: iso(60) }], now: () => NOW })();
    })();
    expect(await coveredContext("leads", async () => imported, async () => "desk text")("leads?")).toBe(`desk text\n${imported.feeds.leads.text}`);
    expect(await coveredContext("leads", async () => imported, async () => null)("hello")).toBeNull();
    expect(await coveredContext("leads", () => Promise.reject(new Error("down")), async () => "desk text")("leads?")).toBe("desk text");
    expect(await coverageContext(() => Promise.reject(new Error("down")))("x")).toBeNull();
  });
});
