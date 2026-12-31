import { describe, expect, it } from "vitest";
import { sha256Json, type StoredEvent } from "@karatos/core";
import {
  answerQuestion,
  ASK_INTENT_FEEDS,
  buildDailyBrief,
  buildLeadScorecard,
  feedCoverage,
  instanceCoverage,
  routeQuestion,
  summarizeLeads,
  type AskData,
  type CoverageFacts,
  type DailyBriefInput,
  type FeedId,
} from "../src/index.js";

/**
 * The brief and ask in each coverage state: not connected (no figure, never 0), connected but not synced, and
 * connected and synced (a real 0). Every id is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const DATE = "2026-11-17";
const NOW = new Date("2026-11-18T15:00:00.000Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const ALL = ["shopify", "custom_forms", "openphone", "calendly", "meta", "google_analytics", "google_ads", "klaviyo", "quickbooks", "hubspot", "docusign", "google_business_profile"];
const STATES: Record<"not_connected" | "not_synced" | "synced", CoverageFacts> = {
  not_connected: { now: NOW.toISOString(), enabled: [], scheduled: [], skipped: [], webhooks: [], runs: [], imported: {} },
  not_synced: { now: NOW.toISOString(), enabled: ALL, scheduled: ALL, skipped: [], webhooks: [], runs: [], imported: {} },
  synced: {
    now: NOW.toISOString(),
    enabled: ALL,
    scheduled: ALL,
    skipped: [],
    webhooks: [],
    runs: ALL.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: hoursAgo(1) })),
    imported: Object.fromEntries(ALL.map((id) => [id, hoursAgo(2)])),
  },
};

function stored(id: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent {
  return { id, organizationId: ORG, source: "shopify", type, occurredAt, receivedAt: occurredAt, idempotencyKey: `shopify:${id}`, payload, sourceRef: { system: "shopify", recordId: id }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
}

const emptyLeads = summarizeLeads([], NOW.toISOString());
const section = (text: string) => ({ text, weekly: false, date: DATE, totalValueCents: 0 }) as never;

function briefInput(over: Partial<DailyBriefInput> = {}): DailyBriefInput {
  return {
    organizationId: ORG,
    date: DATE,
    timeZone: TZ,
    generatedAt: NOW.toISOString(),
    day: { events: [], truncated: false },
    lastWeek: { events: [], truncated: false },
    lastSaleBefore: null,
    recommendations: [],
    feedback: [],
    leads: emptyLeads,
    ...over,
  };
}

describe("the brief by coverage", () => {
  it("not connected: each section is null and says what isn't connected, never 0", () => {
    const coverage = instanceCoverage(STATES.not_connected);
    const brief = buildDailyBrief(briefInput({ coverage, moneyList: section("m"), customFunnel: section("c"), reviewDesk: section("r"), marketing: section("k"), products: section("p") }));
    expect(brief.sales).toEqual({ status: "not_connected", note: coverage.feeds.sales.text });
    expect([brief.leads, brief.moneyList, brief.customFunnel, brief.reviewDesk, brief.marketing, brief.products]).toEqual([null, null, null, null, null, null]);
    expect(brief.text).toContain("Reviews\nReviews: not connected: review sites.");
    expect(brief.coverage).toEqual(coverage.feeds);
    expect(brief.text).toContain("Sales\nOrders and sales: not connected: Shopify, point of sale.");
    expect(brief.text).toContain("Leads\nLeads: not connected: lead forms, Quo, booking, messages.");
    expect(brief.text).toContain("Money list\nMoney list: not connected:");
    expect(brief.text).toContain("Custom deals\nCustom deals: not connected:");
    expect(brief.text).toContain("Marketing return\nMarketing return: not connected:");
    expect(brief.text).toContain("Online products\nOnline products: not connected:");
    expect(brief.text).toContain("What is connected\n- Orders and sales: not connected");
    expect(brief.text).not.toMatch(/\b0 (orders|leads|sales)\b/);
    expect(brief.text).not.toContain("No leads");
  });

  it("connected, not synced: the sections are null and say so", () => {
    const coverage = instanceCoverage(STATES.not_synced);
    const brief = buildDailyBrief(briefInput({ coverage, leadScorecard: section("s") }));
    expect(brief.sales).toMatchObject({ status: "not_synced" });
    expect(brief.leads).toBeNull();
    expect(brief.leadScorecard).toBeNull();
    expect(brief.text).toContain("Orders and sales: connected, not synced yet: Shopify is connected, but hasn't finished a sync yet");
    expect(brief.text).toContain("Leads: connected, not synced yet:");
  });

  it("connected and synced: the figures stand, and no sales is a real 0", () => {
    const coverage = instanceCoverage(STATES.synced);
    const brief = buildDailyBrief(briefInput({ coverage, moneyList: section("money text") }));
    expect(brief.sales.status).toBe("ok");
    if ("day" in brief.sales) expect(brief.sales.day.totals.sales).toBe(0);
    expect(brief.leads).toEqual(emptyLeads);
    expect(brief.moneyList).toMatchObject({ text: "money text" });
    expect(brief.text).toContain(`${DATE}: no sales; no refunds.`);
    expect(brief.text).toContain("Leads\nNo leads:");
    expect(brief.text).toContain("- Orders and sales: connected and synced (Shopify), so a 0 is a real 0.");
  });

  it("with sales, synced, the counts are the real ones", () => {
    const coverage = instanceCoverage(STATES.synced);
    const brief = buildDailyBrief(briefInput({ coverage, day: { events: [stored("s1", "sale.completed", "2026-11-17T16:00:00.000Z", { saleId: "s1", channel: "online", totalCents: 5000, lines: [], payments: [] })], truncated: false } }));
    expect("day" in brief.sales && brief.sales.day.totals.sales).toBe(1);
  });

  it("without coverage, as before", () => {
    const brief = buildDailyBrief(briefInput({ moneyList: section("m") }));
    expect(brief.coverage).toBeUndefined();
    expect(brief.sales.status).toBe("no_data");
    expect(brief.moneyList).toMatchObject({ text: "m" });
    expect(brief.text).not.toContain("What is connected");
  });
});

const ask = (question: string, feed: FeedId | null, state: keyof typeof STATES, extra: Partial<AskData> = {}) => {
  const route = routeQuestion(question, { now: NOW, timeZone: TZ });
  const coverage = feed ? feedCoverage(feed, STATES[state]) : undefined;
  return answerQuestion(question, route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW.toISOString(), ...(coverage ? { coverage } : {}), ...extra });
};

const reports: Partial<AskData> = {
  leads: emptyLeads,
  leadScorecard: buildLeadScorecard([], NOW.toISOString()),
  pace: { status: "no_data", text: "p" } as never,
  moneyList: { status: "no_data", date: "2026-11-18", text: "m" } as never,
  customFunnel: { status: "no_data", text: "c" } as never,
  reviewDesk: { status: "no_data", text: "r" } as never,
  marketing: { status: "no_data", text: "k" } as never,
  products: { status: "no_data", text: "p" } as never,
  latestSynced: null,
  lastSaleBefore: null,
  recommendations: [],
  feedback: [],
};

const QUESTIONS: [string, string][] = [
  ["what sold this week?", "sales"],
  ["how are online sales today?", "pace"],
  ["what leads are waiting?", "leads"],
  ["how are we doing on leads?", "lead_scorecard"],
  ["who is waiting on a reply?", "awaiting_reply"],
  ["what should we do today to make money?", "money_list"],
  ["is our advertising working?", "marketing_return"],
  ["how are custom deals converting?", "custom_funnel"],
  ["how are our reviews?", "review_desk"],
  ["which products should we push?", "product_performance"],
];

describe("ask by coverage", () => {
  it("routes each question to its feed", () => {
    for (const [q, intent] of QUESTIONS) {
      const r = routeQuestion(q, { now: NOW, timeZone: TZ });
      expect(r.kind === "intent" && r.intent, q).toBe(intent);
      expect(ASK_INTENT_FEEDS[intent as keyof typeof ASK_INTENT_FEEDS], q).toBeDefined();
    }
  });

  it("not connected: no figure, the systems named, never 0", () => {
    for (const [q, intent] of QUESTIONS) {
      const feed = ASK_INTENT_FEEDS[intent as keyof typeof ASK_INTENT_FEEDS]!;
      const a = ask(q, feed, "not_connected", reports);
      expect(a.status, q).toBe("not_connected");
      expect(a.facts, q).toEqual([]);
      expect(a.text, q).toContain("not connected:");
      expect(a.text, q).not.toMatch(/(?<!not )\b0\b/);
      expect(a.coverage?.feed, q).toBe(feed);
    }
    expect(ask("what leads are waiting?", "leads", "not_connected", reports).text).toBe("Leads: not connected: lead forms, Quo, booking, messages. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(ask("what sold this week?", "sales", "not_connected", reports).period?.label).toBeDefined();
  });

  it("connected, not synced: no figure yet, in words", () => {
    for (const [q, intent] of QUESTIONS) {
      const a = ask(q, ASK_INTENT_FEEDS[intent as keyof typeof ASK_INTENT_FEEDS]!, "not_synced", reports);
      expect(a.status, q).toBe("not_synced");
      expect(a.text, q).toContain("connected, not synced yet");
      expect(a.facts, q).toEqual([]);
    }
  });

  it("connected and synced: nothing in it is a real 0", () => {
    const words: Record<string, string> = {
      sales: "This week (2026-11-16 to 2026-11-18): 0 sales and 0 refunds.",
      pace: "0 sales so far, so there is no normal day to compare with yet.",
      leads: "0 leads: no new inquiries have come in.",
      lead_scorecard: "0 leads in the last 28 days, so there is nothing to score yet.",
      awaiting_reply: "0 customers waiting on a reply: no messages or calls have come in.",
      money_list: "0 actions on the money list: nothing to chase right now.",
      marketing_return: "0 ad spend, 0 traced online orders and 0 email campaigns in the last 56 days.",
      custom_funnel: "0 custom inquiries, quotes or custom orders in the last 90 days.",
      review_desk: "0 reviews in the last year.",
      product_performance: "0 product views and 0 online sales in the last 28 days.",
    };
    for (const [q, intent] of QUESTIONS) {
      const a = ask(q, ASK_INTENT_FEEDS[intent as keyof typeof ASK_INTENT_FEEDS]!, "synced", reports);
      expect(a.status, q).toBe("answered");
      expect(a.text.split("\n")[0], q).toBe(words[intent]);
      expect(a.text, q).toContain("connected and synced");
    }
    const sales = ask("what sold this week?", "sales", "synced", reports);
    expect(sales.facts.map((f) => [f.label, f.value, f.citation.systems])).toEqual([["sales", 0, ["shopify"]], ["refunds", 0, ["shopify"]]]);
    expect(ask("what leads are waiting?", "leads", "synced", reports).facts.map((f) => [f.label, f.value])).toEqual([["leads", 0]]);
    expect(ask("how are we doing on leads?", "leads", "synced", reports).facts.map((f) => [f.label, f.value])).toEqual([["leads in, last 28 days", 0]]);
  });

  it("connected and synced with sales: the real counts, and no coverage note when all is well", () => {
    const events = [stored("s1", "sale.completed", "2026-11-17T16:00:00.000Z", { saleId: "s1", channel: "online", totalCents: 5000, lines: [], payments: [] })];
    const a = ask("what sold this week?", "sales", "synced", { ...reports, sales: { events, truncated: false } });
    expect(a.status).toBe("answered");
    expect(a.facts.find((f) => f.label === "sales")?.value).toBe(1);
    expect(a.text).not.toContain("connected and synced");
    expect(a.coverage?.state).toBe("synced");
  });

  it("names a source that is failing beside a synced one", () => {
    const facts: CoverageFacts = { ...STATES.synced, enabled: ["shopify", "square"], scheduled: ["shopify", "square"], runs: [...STATES.synced.runs, { id: "square", outcome: "failed", finishedAt: hoursAgo(1) }] };
    const events = [stored("s1", "sale.completed", "2026-11-17T16:00:00.000Z", { saleId: "s1", channel: "online", totalCents: 5000, lines: [], payments: [] })];
    const a = answerQuestion("what sold this week?", routeQuestion("what sold this week?", { now: NOW, timeZone: TZ }), { organizationId: ORG, timeZone: TZ, generatedAt: NOW.toISOString(), coverage: feedCoverage("sales", facts), sales: { events, truncated: false }, lastSaleBefore: null, latestSynced: events[0]! });
    expect(a.notes.at(-1)).toContain("Square is connected, but its first sync failed");
    expect(a.text).toContain("Square is connected, but its first sync failed");
  });

  it("before the store's history is not turned into a 0", () => {
    const later = stored("s9", "sale.completed", "2026-11-18T14:00:00.000Z", { saleId: "s9", channel: "online", totalCents: 100, lines: [], payments: [] });
    const a = ask("what sold on 2026-11-01?", "sales", "synced", { ...reports, latestSynced: later, lastSaleBefore: null });
    expect(a.status).toBe("no_data");
    expect(a.text).toContain("the sales this instance has all come after it");
  });

  it("leaves questions that count nothing a connector feeds alone, and works as before without coverage", () => {
    const a = ask("is everything syncing?", "sales", "not_connected", reports);
    expect(a.intent).toBe("sync_health");
    expect(a.status).not.toBe("not_connected");
    expect(a.coverage).toBeUndefined();
    expect(ask("what leads are waiting?", null, "synced", reports).status).toBe("no_data");
    // A desk that isn't set up stays "isn't set up", not a 0.
    expect(ask("what leads are waiting?", "leads", "synced", (({ leads: _leads, ...rest }) => rest)(reports)).text).toContain("isn't set up");
  });
});

describe("the brief's Today's appointments by coverage", () => {
  const appointments = {
    date: "2026-11-18",
    status: "ok" as const,
    count: 1,
    today: [],
    line: "Consults, last 30 days: …",
    actions: [],
    actionCount: 0,
    actionValueCents: 0,
    text: "1 appointment on 2026-11-18:\n- 2026-11-18 2:00 PM: bridal appointment on Calendly with a new contact.",
  };

  it("leaves the section out when no booking system is connected, and when, without coverage, none has ever come in", () => {
    const none = buildDailyBrief(briefInput({ appointments, coverage: instanceCoverage(STATES.not_connected) }));
    expect(none.appointments).toBeUndefined();
    expect(none.text).not.toContain("Today's appointments");
    const bare = buildDailyBrief(briefInput({ appointments: { ...appointments, status: "no_data", count: 0, text: "No appointments booked for 2026-11-18." } }));
    expect(bare.appointments).toBeUndefined();
    expect(buildDailyBrief(briefInput()).appointments).toBeUndefined();
  });

  it("says it can't count yet when a booking system is connected but hasn't synced, never 0", () => {
    const brief = buildDailyBrief(briefInput({ appointments, coverage: instanceCoverage(STATES.not_synced) }));
    expect(brief.appointments).toBeNull();
    expect(brief.text).toContain("Today's appointments\nAppointments: connected, not synced yet:");
  });

  it("shows the section once a booking system has synced, even with none booked: a real 0", () => {
    const brief = buildDailyBrief(briefInput({ appointments, coverage: instanceCoverage(STATES.synced) }));
    expect(brief.appointments).toEqual(appointments);
    expect(brief.text).toContain(`Today's appointments\n${appointments.text}`);
    const empty = { ...appointments, status: "no_data" as const, count: 0, text: "No appointments booked for 2026-11-18." };
    expect(buildDailyBrief(briefInput({ appointments: empty, coverage: instanceCoverage(STATES.synced) })).text).toContain("Today's appointments\nNo appointments booked for 2026-11-18.");
    expect(feedCoverage("appointments", STATES.synced).text).toBe("Appointments: connected and synced (Calendly), so a 0 is a real 0.");
  });
});
