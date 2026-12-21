import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryCustomDealStore, InMemoryLeadStore, InMemoryMoneyListStore, InMemoryStore, type CustomDealStore } from "@karatos/core";
import { CUSTOM_QUOTE_COLD_SIGNAL, CUSTOM_QUOTE_FOLLOW_UP_RULE, combineDepartments, RETAIL_DEPARTMENTS, storeHours } from "@karatos/retail";
import {
  createBrainApp,
  createCustomFunnel,
  createLeadDesk,
  createMoneyList,
  customFunnelContext,
  quoteColdSignal,
  readThresholdSuggestions,
  SUPPORT_KEY_REFUSAL,
  StaticDocumentationSource,
} from "../src/index.js";

/**
 * The custom deal funnel on a running instance: a store's custom inquiries, quotes, custom orders and deposits sent as
 * the connectors write them, the funnel, its follow-ups, the money list, the brief and ask checked against values
 * worked out by hand. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { funnel?: false; store?: CustomDealStore; followUpDays?: number } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const desk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const store = options.store ?? new InMemoryCustomDealStore();
  const lines: string[] = [];
  let leadReads = 0;
  const funnel = createCustomFunnel({
    memory,
    store,
    organizationId: ORG,
    timeZone: TZ,
    now: () => clock.now,
    leads: () => {
      leadReads++;
      return desk.refresh();
    },
    log: (line) => lines.push(line),
    ...(options.followUpDays ? { settings: { followUpDays: options.followUpDays } } : {}),
  });
  const moneyList = createMoneyList({
    memory,
    store: new InMemoryMoneyListStore(),
    organizationId: ORG,
    timeZone: TZ,
    now: () => clock.now,
    leads: () => desk.refresh(),
    ...(options.funnel === false ? {} : { customFunnel: () => funnel.forMoneyList() }),
  });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    leads: desk,
    moneyList,
    ...(options.funnel === false ? {} : { customFunnel: funnel }),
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
  return { call, send, clock, funnel, memory, store, desk, lines, pipeline, reads: () => leadReads };
}

type T = Awaited<ReturnType<typeof start>>;

/**
 * Ana asked for a custom ring on the web form ten days ago and was quoted $4,000 nine days ago, with no answer. Ben
 * was quoted $5,000, accepted, signed a custom order naming the quote and paid a $1,500 deposit. Cy accepted a
 * $2,000 quote four days ago and has paid nothing.
 */
async function seed(t: T) {
  await t.send("custom_forms", "forms.submission_received", { submissionId: "webhook:site:ana", provider: "webhook", formId: "site", kind: "custom_order_request", customerRef: "form_customer:ana", contactRefs: ["form_customer:ana"] }, ago(10));
  await t.send("manual", "custom_quote.sent", { quoteId: "Q-1", customerId: "form_customer:ana", amountCents: 400_000, sentAt: ago(9), description: "Oval halo" }, ago(9));
  await t.send("manual", "custom_quote.sent", { quoteId: "Q-2", customerId: "pos_customer:ben", amountCents: 500_000, sentAt: ago(8) }, ago(8));
  await t.send("manual", "custom_quote.status_changed", { quoteId: "Q-2", status: "accepted" }, ago(6));
  await t.send("manual", "custom_order.created", { orderId: "CO-2", customerId: "pos_customer:ben", description: "Emerald band", quotedCents: 500_000, dueBy: "2027-01-20", quoteId: "Q-2" }, ago(5));
  await t.send("manual", "custom_order.payment_received", { orderId: "CO-2", amountCents: 150_000 }, ago(5));
  await t.send("manual", "custom_quote.sent", { quoteId: "Q-3", customerId: "pos_customer:cy", amountCents: 200_000, sentAt: ago(6) }, ago(6));
  await t.send("manual", "custom_quote.status_changed", { quoteId: "Q-3", status: "accepted" }, ago(4));
}

describe("GET /v1/custom/funnel", () => {
  it("follows each deal from inquiry to deposit, with the follow-ups worked out by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/custom/funnel");
    expect(res.status).toBe(200);
    const f = res.body.funnel;
    expect(f).toMatchObject({ organizationId: ORG, generatedAt: NOW, timeZone: TZ, status: "ok", minimumSample: 5, open: { quoted: 1, accepted: 1 }, followUpValueCents: 300_000 });
    expect(f.last30.current.steps.map((s: { count: number }) => s.count)).toEqual([3, 3, 2, 1, 0]);
    expect(f.last30.current).toMatchObject({ deals: 3, won: 1, wonCents: 500_000, averageQuoteCents: null, depositShare: null });
    // Ana's $4,000 quote at 35%, and Cy's $2,000 accepted quote at 80%.
    expect(f.followUps.map((x: { kind: string; quoteId: string; valueCents: number }) => [x.kind, x.quoteId, x.valueCents])).toEqual([
      ["accepted_no_deposit", "Q-3", 160_000],
      ["quote_no_answer", "Q-1", 140_000],
    ]);
    expect(f.followUps[1].leadId).toMatch(/^lead_[0-9a-f]{16}$/);
    expect(f.followUps[1].source).toBe("web form");
    expect(f.text).toContain("2 custom deal follow-ups worth about $3,000.00 in expected value:");
    // The rule raises the same quote for the dashboard and Slack.
    const recs = (await t.pipeline.reason(ORG)).filter((r) => r.rule === CUSTOM_QUOTE_FOLLOW_UP_RULE);
    expect(recs.map((r) => r.id)).toEqual(["rec_custom_orders_quote_cold_Q-1_2026-12-18"]);
    expect(recs[0]!.impact).toMatchObject({ kind: "makes", cents: 140_000 });
  });

  it("is for the instance key only, and says when the funnel isn't set up", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/custom/funnel", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/custom/funnel", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/custom/funnel", undefined, "wrong")).status).toBe(401);
    // Read-only: there is nothing to post to it.
    expect((await t.call("POST", "/v1/custom/funnel", {})).status).toBe(405);
    const empty = (await t.call("GET", "/v1/custom/funnel")).body.funnel;
    expect(empty).toMatchObject({ status: "no_data", followUps: [] });
    const none = await start({ funnel: false });
    expect(await none.call("GET", "/v1/custom/funnel")).toEqual({ status: 503, body: { error: "the custom deal funnel isn't set up on this instance" } });
  });
});

describe("the funnel service", () => {
  it("saves each deal, and raises a quote gone cold once", async () => {
    const t = await start();
    await seed(t);
    const deals = await t.funnel.refresh();
    expect(deals.map((d) => d.stage).sort()).toEqual(["accepted", "deposited", "quoted"]);
    expect((await t.store.listDeals(ORG, {}, 10)).map((d) => d.id).sort()).toEqual(deals.map((d) => d.id).sort());
    const cold = await t.memory.recentSignals(ORG, 10, [CUSTOM_QUOTE_COLD_SIGNAL]);
    expect(cold).toHaveLength(1);
    expect(cold[0]).toMatchObject({ id: "sig_custom.quote_cold_custom_quote_Q-1", subject: { kind: "custom_quote", id: "Q-1" }, observedAt: ago(6), value: { quoteId: "Q-1", amountCents: 400_000, daysWaiting: 9, source: "web form" } });
    expect(t.lines).toEqual(["custom funnel: 1 quote went cold"]);
    const ana = deals.find((d) => d.stage === "quoted")!;
    expect(ana.coldSignaledAt).toBe(NOW);
    // A day later, nothing new: the deal keeps when it was raised.
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    const again = await t.funnel.refresh();
    expect(again.find((d) => d.id === ana.id)!.coldSignaledAt).toBe(NOW);
    expect(await t.memory.recentSignals(ORG, 10, [CUSTOM_QUOTE_COLD_SIGNAL])).toHaveLength(1);
    expect(t.lines).toHaveLength(1);
    // A deal that hasn't changed isn't written again.
    const saved = await t.store.getDeal(ORG, deals.find((d) => d.stage === "deposited")!.id);
    expect(saved!.updatedAt).toBe(NOW);
  });

  it("keeps when a quote was raised across a restart, from the saved deals", async () => {
    const store = new InMemoryCustomDealStore();
    const first = await start({ store });
    await seed(first);
    await first.funnel.refresh();
    const second = await start({ store });
    await seed(second);
    // The signal was already kept by the first instance's memory; the saved deal says it was raised.
    await second.funnel.refresh();
    expect(await second.memory.recentSignals(ORG, 10, [CUSTOM_QUOTE_COLD_SIGNAL])).toHaveLength(0);
    expect(second.lines).toEqual([]);
  });

  it("waits the instance's own CUSTOM_QUOTE_FOLLOWUP_DAYS, joins a refresh in progress, and builds the cold signal from the deal", async () => {
    const t = await start({ followUpDays: 10 });
    await seed(t);
    const [a, b] = await Promise.all([t.funnel.report(), t.funnel.report()]);
    // One read for both.
    expect(t.reads()).toBe(1);
    expect(a).toEqual(b);
    expect(a.settings.followUpDays).toBe(10);
    expect(a.followUps.map((f) => f.kind)).toEqual(["accepted_no_deposit"]);
    expect(await t.memory.recentSignals(ORG, 10, [CUSTOM_QUOTE_COLD_SIGNAL])).toEqual([]);
    const deal = (await t.funnel.deals()).find((d) => d.stage === "quoted")!;
    const follow = { ...a.followUps[0]!, kind: "quote_no_answer" as const, quoteId: "Q-1", baseCents: 400_000, daysWaiting: 9 };
    expect(quoteColdSignal(deal, follow, 10).observedAt).toBe(new Date(Date.parse(ago(9)) + 10 * DAY).toISOString());
    expect(() => createCustomFunnel({ memory: t.memory, store: t.store, organizationId: ORG, timeZone: TZ, settings: { followUpDays: 0 } })).toThrow("followUpDays");
  });
});

describe("the funnel across the instance", () => {
  it("puts the follow-ups on the money list, each once, and the lead desk's follow-up gives way to the quote's", async () => {
    const t = await start();
    await seed(t);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const all = list.items.flatMap((i: { opportunities: unknown[] }) => i.opportunities) as { source: string; valueCents: number; nextStep: string }[];
    const custom = all.filter((o) => ["quote_follow_up", "quote_expiring", "deposit_due", "custom_lead_no_quote"].includes(o.source));
    expect(custom.map((o) => [o.source, o.valueCents]).sort()).toEqual([
      ["deposit_due", 160_000],
      ["quote_follow_up", 140_000],
    ]);
    expect(all.some((o) => o.source === "lead_follow_up")).toBe(false);
    // Ana's lead has a quote.
    const handed = await t.funnel.forMoneyList();
    expect(handed.quotedLeadIds).toEqual([handed.followUps.find((f) => f.quoteId === "Q-1")!.leadId]);
    const sources = Object.fromEntries(list.sources.map((s: { source: string }) => [s.source, s]));
    expect(sources.quote_follow_up).toMatchObject({ available: true, opportunities: 1, valueCents: 140_000 });
    expect(sources.custom_lead_no_quote).toMatchObject({ available: true, opportunities: 0 });
    const without = await start({ funnel: false });
    const bare = (await without.call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "deposit_due")).toMatchObject({ available: false });
  });

  it("has its own section in the brief, answers ask, and gives Slack the funnel", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-17")).body.brief;
    expect(brief.customFunnel).toMatchObject({ followUpCount: 2, followUpValueCents: 300_000 });
    expect(brief.text).toContain("\nCustom deals\nCustom deals, last 30 days: 3 inquiries, 3 quoted, 1 won for $5,000.00 (too few to judge); 2 follow-ups worth about $3,000.00.");

    const converting = (await t.call("POST", "/v1/ask", { question: "How are custom deals converting?" })).body.answer;
    expect(converting).toMatchObject({ intent: "custom_funnel", status: "answered" });
    expect(converting.text).toBe((await t.call("GET", "/v1/custom/funnel")).body.funnel.text);
    expect(converting.facts.map((f: { label: string; value: number }) => [f.label, f.value])).toEqual([
      ["custom inquiries, last 30 days", 3],
      ["custom deals won (deposited), last 30 days", 1],
      ["custom deals won value, last 30 days", 500_000],
      ["custom deal follow-ups", 2],
      ["expected value of custom deal follow-ups", 300_000],
    ]);
    expect(converting.facts[0].citation.systems).toEqual(["no inquiry on record", "web form"]);
    const follow = (await t.call("POST", "/v1/ask", { question: "Which quotes need a follow-up?" })).body.answer;
    expect(follow.text.split("\n")[0]).toBe("2 custom deal follow-ups worth about $3,000.00 in expected value:");

    const context = customFunnelContext(t.funnel);
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    const said = (await context("<@U0BOT> which quotes need a follow-up?"))!;
    expect(said.split("\n")[1]).toBe("2 custom deal follow-ups worth about $3,000.00 in expected value:");
    expect(said.split("\n")[0]).toBe(`The custom deal funnel as of ${NOW} (expected values; every next step is a suggestion, nothing is sent):`);
    expect(said).toContain("Quote Q-1 for Oval halo, $4,000.00");
    expect((await context("how are custom deals converting?"))!.split("\n")[1]).toMatch(/^Custom deals, last 30 days \(2026-11-19 to 2026-12-18\): 3 inquiries/);
  });

  it("leaves the brief section out when there are no custom deals", async () => {
    const t = await start();
    await t.send("custom_forms", "forms.submission_received", { submissionId: "webhook:site:rae", provider: "webhook", formId: "site", kind: "repair_request", customerRef: "form_customer:rae", contactRefs: ["form_customer:rae"] }, ago(1));
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-17")).body.brief;
    expect(brief.customFunnel).toBeUndefined();
    expect(brief.text).not.toContain("Custom deals");
    const answer = (await t.call("POST", "/v1/ask", { question: "How are custom deals converting?" })).body.answer;
    expect(answer).toMatchObject({ intent: "custom_funnel", status: "no_data" });
  });

  it("suggests CUSTOM_QUOTE_FOLLOWUP_DAYS from the store's answered quotes", async () => {
    const t = await start();
    // Thirty quotes answered after 1 to 6 days: 5 each.
    for (let i = 0; i < 30; i++) {
      const sent = ago(60 - i);
      await t.send("manual", "custom_quote.sent", { quoteId: `T-${i}`, customerId: `pos_customer:t${i}`, amountCents: 100_000, sentAt: sent }, sent);
      await t.send("manual", "custom_quote.status_changed", { quoteId: `T-${i}`, status: i % 2 ? "accepted" : "declined" }, new Date(Date.parse(sent) + ((i % 6) + 1) * DAY).toISOString());
    }
    // Not answered: one still open, one that ran out. And one answered sent before the period.
    await t.send("manual", "custom_quote.sent", { quoteId: "T-open", customerId: "pos_customer:to", amountCents: 100_000, sentAt: ago(20) }, ago(20));
    await t.send("manual", "custom_quote.sent", { quoteId: "T-ran", customerId: "pos_customer:tr", amountCents: 100_000, sentAt: ago(40), expiresOn: "2026-11-20" }, ago(40));
    await t.send("manual", "custom_quote.sent", { quoteId: "T-old", customerId: "pos_customer:tx", amountCents: 100_000, sentAt: ago(120) }, ago(120));
    await t.send("manual", "custom_quote.status_changed", { quoteId: "T-old", status: "accepted" }, ago(100));
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), retailLimits: { customQuoteFollowUpDays: 4 } }, NOW, 90);
    const quote = report.suggestions.find((s) => s.setting === "CUSTOM_QUOTE_FOLLOWUP_DAYS")!;
    expect(quote).toMatchObject({ current: 4, sample: 30, suggested: 6, distribution: { median: 3, p90: 6, max: 6 } });
    expect(quote.basis).toContain("accepting or declining it");
  });

  it("never sends anything, and the funnel's code reaches no vendor", () => {
    const source = readFileSync(new URL("../src/custom-funnel.ts", import.meta.url), "utf8");
    for (const word of ["fetch(", "WriteGate", "writeGate", "http.request", "sendMessage"]) expect(source.includes(word), word).toBe(false);
  });
});

describe("quotes synced from a CRM beside the store's own", () => {
  it("lists a HubSpot deal and its synced quote once, and a hand-posted twin of the quote not at all", async () => {
    const t = await start();
    // Kai's HubSpot deal closes in two days; its quote was published eight days ago, and the store also posted it by hand.
    await t.send("hubspot", "crm.deal_updated", { dealId: "hubspot:deal:9", name: "Custom bracelet", stage: "contractsent", amountCents: 420_000, currency: "USD", closeDate: "2026-12-20", contactIds: ["hubspot:contact:kai"] }, ago(3));
    await t.send("hubspot", "custom_quote.sent", { quoteId: "hubspot:quote:77", customerId: "hubspot:contact:kai", dealRef: "hubspot:deal:9", amountCents: 420_000, sentAt: ago(8), description: "HubSpot quote Q-77" }, ago(8));
    await t.send("hubspot", "custom_quote.status_changed", { quoteId: "hubspot:quote:77", status: "revised", amountCents: 420_000 }, ago(8));
    await t.send("manual", "custom_quote.sent", { quoteId: "Q-KAI", customerId: "hubspot:contact:kai", amountCents: 400_000, sentAt: ago(9) }, ago(9));
    const deals = await t.funnel.deals();
    expect(deals.map((d) => d.quotes.map((q) => [q.quoteId, q.amountCents, q.revisions, q.dealRef, q.mirrors]))).toEqual([[["hubspot:quote:77", 420_000, 0, "hubspot:deal:9", ["Q-KAI"]]]]);
    const handed = await t.funnel.forMoneyList();
    expect(handed.quotedDealRefs).toEqual(["hubspot:deal:9"]);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const all = list.items.flatMap((i: { opportunities: unknown[] }) => i.opportunities) as { source: string; valueCents: number; record: { id: string } }[];
    // $4,200 at the 35% close rate, once.
    expect(all.filter((o) => ["quote_follow_up", "deal_closing"].includes(o.source)).map((o) => [o.source, o.record.id, o.valueCents])).toEqual([["quote_follow_up", "hubspot:quote:77", 147_000]]);
    // The rule raises the quote once too.
    const recs = (await t.pipeline.reason(ORG)).filter((r) => r.id.includes("quote_cold_"));
    expect(recs.map((r) => r.id)).toEqual(["rec_custom_orders_quote_cold_hubspot:quote:77_2026-12-18"]);
  });

  it("still lists a HubSpot deal whose quote has nothing left to follow up", async () => {
    const t = await start();
    // Lee's quote was declined, so the funnel has no follow-up for it; the deal stays open in HubSpot and is still listed.
    await t.send("hubspot", "crm.deal_updated", { dealId: "hubspot:deal:10", name: "Custom pendant", stage: "contractsent", amountCents: 250_000, currency: "USD", closeDate: "2026-12-20", contactIds: ["hubspot:contact:lee"] }, ago(3));
    await t.send("hubspot", "custom_quote.sent", { quoteId: "hubspot:quote:78", customerId: "hubspot:contact:lee", dealRef: "hubspot:deal:10", amountCents: 250_000, sentAt: ago(8) }, ago(8));
    await t.send("hubspot", "custom_quote.status_changed", { quoteId: "hubspot:quote:78", status: "declined" }, ago(4));
    expect((await t.funnel.forMoneyList()).quotedDealRefs).toEqual([]);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const all = list.items.flatMap((i: { opportunities: unknown[] }) => i.opportunities) as { source: string; record: { id: string } }[];
    expect(all.filter((o) => o.source === "deal_closing").map((o) => o.record.id)).toEqual(["hubspot:deal:10"]);
  });
});
