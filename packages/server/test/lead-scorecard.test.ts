import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryLeadStore, InMemoryStore, type MemoryStore } from "@karatos/core";
import { combineDepartments, RETAIL_DEPARTMENTS, storeHours } from "@karatos/retail";
import { createBrainApp, createLeadDesk, leadDeskContext, leadReplyWaits, readDailyBrief, readThresholdSuggestions, SUPPORT_KEY_REFUSAL, StaticDocumentationSource } from "../src/index.js";

/**
 * The lead scorecard on a running instance: ten leads over three weeks sent
 * as the connectors write them, every figure checked against one worked out
 * by hand. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
// Saturday 2026-12-19, 14:00 in New York; the store keeps the default hours, Monday to Saturday 10:00 to 18:00.
const NOW = "2026-12-19T19:00:00.000Z";
/** 10:00 in New York on a day, plus minutes. */
const ny = (day: string, minutes = 0) => new Date(Date.parse(`${day}T15:00:00.000Z`) + minutes * 60_000).toISOString();
const form = (name: string) => `form_customer:${name}`;

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { desk?: false; memory?: MemoryStore } = {}) {
  const memory = options.memory ?? new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const desk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    ...(options.desk === false ? {} : { leads: desk }),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, desk, memory };
}

type T = Awaited<ReturnType<typeof start>>;
const formIn = (t: T, name: string, kind: string, at: string) => t.send("custom_forms", "forms.submission_received", { submissionId: `webhook:site:${name}`, provider: "webhook", formId: "site", kind, customerRef: form(name), contactRefs: [form(name)] }, at);
const message = (t: T, system: string, channel: string, ref: string, direction: "inbound" | "outbound", at: string) =>
  t.send(system.toLowerCase(), "communication.message_logged", { system, channel, messageId: `${system}:${ref}:${at}`, direction, customerRefs: [ref] }, at);
const bought = async (t: T, name: string, cents: number, at: string) => {
  await t.send("shopify", "customer.profile_updated", { customerId: `shopify:customer:${name}`, name: "Synthetic", marketingConsent: false, contactRefs: [form(name)] }, at);
  await t.send("shopify", "order.updated", { orderId: `shopify:order:${name}`, financialStatus: "PAID", totalCents: cents, customerId: `shopify:customer:${name}` }, at);
};

/** Ten leads: the week before last (2), last week (6) and this week (2). */
async function threeWeeks(t: T) {
  // The week of 2026-11-30. Ivy's form answered in 2.5 open hours; Jo's Instagram message in 1.
  await formIn(t, "ivy", "custom_order_request", ny("2026-12-01"));
  await message(t, "Quo", "sms", form("ivy"), "outbound", ny("2026-12-01", 150));
  await message(t, "Instagram", "instagram", "meta_customer:jo", "inbound", ny("2026-12-02"));
  await message(t, "Instagram", "instagram", "meta_customer:jo", "outbound", ny("2026-12-02", 60));
  // Last week. Ana's form, answered in half an hour, won three days later by a $2,500 order.
  await formIn(t, "ana", "custom_order_request", ny("2026-12-07"));
  await message(t, "Quo", "sms", form("ana"), "outbound", ny("2026-12-07", 30));
  await bought(t, "ana", 250_000, ny("2026-12-10", 60));
  // Ben on Instagram, answered in 3 open hours, then nothing: gone quiet.
  await message(t, "Instagram", "instagram", "meta_customer:ben", "inbound", ny("2026-12-08"));
  await message(t, "Instagram", "instagram", "meta_customer:ben", "outbound", ny("2026-12-08", 180));
  // Cy's missed call at 17:30, answered at 10:30 the next morning: one open hour.
  await t.send("twilio", "communication.call_logged", { system: "Twilio", callId: "twilio:call:cy", direction: "inbound", status: "no-answer", missed: true, customerRefs: ["twilio_customer:cy"] }, ny("2026-12-09", 450));
  await message(t, "Twilio", "sms", "twilio_customer:cy", "outbound", ny("2026-12-10", 30));
  // Dee's repair form, never answered: past due.
  await formIn(t, "dee", "repair_intake", ny("2026-12-10"));
  // Eve on Instagram, answered in 45 minutes, and she wrote back: still replied, not quiet.
  await message(t, "Instagram", "instagram", "meta_customer:eve", "inbound", ny("2026-12-11"));
  await message(t, "Instagram", "instagram", "meta_customer:eve", "outbound", ny("2026-12-11", 45));
  await message(t, "Instagram", "instagram", "meta_customer:eve", "inbound", ny("2026-12-11", 60));
  // Fay's form, answered in an hour, then nothing: gone quiet.
  await formIn(t, "fay", "custom_order_request", ny("2026-12-12"));
  await message(t, "Quo", "sms", form("fay"), "outbound", ny("2026-12-12", 60));
  // This week. Gus on Instagram, answered in 5 open hours: gone quiet. Hal's form, answered in 15 minutes, won two days later.
  await message(t, "Instagram", "instagram", "meta_customer:gus", "inbound", ny("2026-12-14"));
  await message(t, "Instagram", "instagram", "meta_customer:gus", "outbound", ny("2026-12-14", 300));
  await formIn(t, "hal", "custom_order_request", ny("2026-12-15"));
  await message(t, "Quo", "sms", form("hal"), "outbound", ny("2026-12-15", 15));
  await bought(t, "hal", 120_000, ny("2026-12-17"));
}

describe("GET /v1/leads/scorecard", () => {
  it("scores the leads by week and over the last 28 days, as worked out by hand", async () => {
    const t = await start();
    await threeWeeks(t);
    const res = await t.call("GET", "/v1/leads/scorecard");
    expect(res.status).toBe(200);
    const card = res.body.scorecard;
    expect(card).toMatchObject({ generatedAt: NOW, timeZone: TZ, replyTargetHours: 2, quietDays: 3, minimumSample: 5, minimumMedianSample: 3 });
    expect(card.weeks.map((w: { label: string; overall: { leads: number } }) => [w.label, w.overall.leads])).toEqual([
      ["2026-12-14 to 2026-12-20, so far", 2],
      ["2026-12-07 to 2026-12-13", 6],
      ["2026-11-30 to 2026-12-06", 2],
      ["2026-11-23 to 2026-11-29", 0],
    ]);
    // Last week: ana 0.5, ben 3, cy 1, eve 0.75, fay 1 answered; dee past due. Sorted 0.5 0.75 1 1 3: median 1, 90th 3.
    // On time: ana, cy, eve, fay, 4 of 6. Quiet: ben, cy and fay never wrote again after the store's answer, 3 of 5
    // (eve did, and ana bought). Won: ana, 1 of 6.
    expect(card.lastWeek.current.overall).toEqual({
      leads: 6,
      reply: { needed: 6, answered: 5, medianHours: 1, p90Hours: 3, judged: 6, withinTarget: 4, withinTargetShare: 0.667 },
      quiet: { answered: 5, goneQuiet: 3, share: 0.6 },
      won: { count: 1, rate: 0.167, cents: 250_000, withoutAmount: 0, medianDaysToWin: null },
    });
    // All ten: answered 0.25 0.5 0.75 1 1 1 2.5 3 5: median the 5th, 1; 90th the 9th, 5. On time 6 of 10. Quiet: ivy, jo, ben, cy, fay, gus, 6 of 9.
    // Won: ana $2,500 and hal $1,200, 2 of 10.
    expect(card.trailing.current.overall).toEqual({
      leads: 10,
      reply: { needed: 10, answered: 9, medianHours: 1, p90Hours: 5, judged: 10, withinTarget: 6, withinTargetShare: 0.6 },
      quiet: { answered: 9, goneQuiet: 6, share: 0.667 },
      won: { count: 2, rate: 0.2, cents: 370_000, withoutAmount: 0, medianDaysToWin: null },
    });
    expect(card.trailing.current.bySource.map((g: { key: string; score: { leads: number; won: { count: number } } }) => [g.key, g.score.leads, g.score.won.count])).toEqual([
      ["web form", 5, 2],
      ["Instagram", 4, 0],
      ["Twilio", 1, 0],
    ]);
    expect(card.trailing.current.byKind.map((g: { key: string; score: { leads: number } }) => [g.key, g.score.leads])).toEqual([
      ["custom_design", 4],
      ["repair", 1],
      ["other", 5],
    ]);
    expect(card.trailing.previous.overall.leads).toBe(0);
    expect(card.trailing.trend.leads).toEqual({ current: 10, previous: 0, change: 10 });
    expect(card.lastWeek.trend.leads).toEqual({ current: 6, previous: 2, change: 4 });
    expect(card.callouts.text).toEqual([
      "Too few answered leads by channel to say which is slowest: two channels each need 5.",
      "Too few leads by source to say which converts best: two sources each need 5.",
    ]);
    expect(card.text.split("\n")[0]).toBe(
      "Lead scorecard, last 28 days (2026-11-22 to 2026-12-19): 10 leads, median first reply 1 open hour (90th percentile 5 open hours), 60% answered within 2 open hours, 66.7% of those answered went quiet, 2 won (20%) for $3,700.00.",
    );
    expect((await t.call("GET", "/v1/leads/scorecard?weeks=8")).body.scorecard.weeks).toHaveLength(8);
    expect((await t.call("GET", "/v1/leads/scorecard?weeks=1")).body.scorecard.weeks).toHaveLength(1);
  });

  it("turns down a bad weeks, the support key and an instance with no lead desk", async () => {
    const t = await start();
    for (const weeks of ["0", "9", "1.5", "two", "", "-1"]) {
      const res = await t.call("GET", `/v1/leads/scorecard?weeks=${weeks}`);
      expect(res.status, weeks).toBe(400);
      expect(res.body.error).toBe("weeks must be a whole number from 1 to 8");
    }
    expect(await t.call("GET", "/v1/leads/scorecard", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    const none = await start({ desk: false });
    expect(await none.call("GET", "/v1/leads/scorecard")).toEqual({ status: 503, body: { error: "the lead desk isn't set up on this instance" } });
    // The lead routes still read a lead by id.
    expect((await t.call("GET", "/v1/leads/lead_0000")).status).toBe(404);
  });

  it("is weekly in the brief on the week's first open day, a line on other days, and answers ask and Slack", async () => {
    const t = await start();
    await threeWeeks(t);
    const monday = (await t.call("GET", "/v1/brief?date=2026-12-14")).body.brief;
    expect(monday.leadScorecard.weekly).toBe(true);
    expect(monday.leadScorecard.lastWeek.leads).toBe(6);
    expect(monday.text).toContain("Lead scorecard, weekly\nLast week (2026-12-07 to 2026-12-13): 6 leads, median first reply 1 open hour (90th percentile 3 open hours), 66.7% answered within 2 open hours");
    expect(monday.text).toContain("Against the week before: leads in up 4, from 2 to 6; won revenue up $2,500.00, from $0.00 to $2,500.00.");
    const tuesday = (await t.call("GET", "/v1/brief?date=2026-12-15")).body.brief;
    expect(tuesday.leadScorecard.weekly).toBe(false);
    expect(tuesday.text).toContain("Lead scorecard\nLeads, last 28 days: 10 leads, median first reply 1 open hour");

    const ask = (await t.call("POST", "/v1/ask", { question: "How are we doing on leads?" })).body.answer;
    expect(ask).toMatchObject({ intent: "lead_scorecard", status: "answered" });
    expect(ask.text).toBe((await t.call("GET", "/v1/leads/scorecard")).body.scorecard.text);
    expect(ask.facts.map((f: { label: string; value: number }) => [f.label, f.value])).toEqual([
      ["leads in, last 28 days", 10],
      ["leads won, last 28 days", 2],
      ["won revenue, last 28 days", 370_000],
    ]);
    expect(ask.facts[0].citation.systems).toEqual(["Instagram", "Twilio", "web form"]);
    // The desk's own question still lists the desk.
    expect((await t.call("POST", "/v1/ask", { question: "What leads are waiting?" })).body.answer.intent).toBe("leads");

    const context = leadDeskContext(t.desk);
    const scorecard = (await context("<@U0BOT> how are we doing on leads?"))!;
    expect(scorecard.startsWith(`The lead scorecard as of ${NOW}:\nLead scorecard, last 28 days`)).toBe(true);
    expect(scorecard).toContain(`\n\nThe lead desk as of ${NOW}`);
    const waiting = (await context("<@U0BOT> what leads are waiting?"))!;
    expect(waiting.startsWith(`The lead desk as of ${NOW}`)).toBe(true);
    expect(waiting).toContain(`\n\nThe lead scorecard as of ${NOW}: Leads, last 28 days: 10 leads`);
    expect(await context("which bracelets sold?")).toBeNull();
    // A desk without a scorecard, as older callers hand in, gives its summary alone.
    expect(await leadDeskContext({ summary: t.desk.summary })("what leads are waiting?")).toMatch(/^The lead desk as of [^\n]+\n[^\n]*open lead/);
  });

  it("leaves the scorecard out of a brief when there were no leads, or when it can't be worked out", async () => {
    const t = await start();
    const empty = (await t.call("GET", "/v1/brief?date=2026-12-14")).body.brief;
    expect(empty.leadScorecard).toBeUndefined();
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => void errors.push(line);
    try {
      const brief = await readDailyBrief(
        {
          memory: new InMemoryStore(),
          organizationId: ORG,
          timeZone: TZ,
          now: () => new Date(NOW),
          leadScorecard: async () => {
            throw new TypeError("no store");
          },
        },
        "2026-12-14",
      );
      expect(brief.leadScorecard).toBeUndefined();
      expect(errors).toEqual(["brief 2026-12-14: the lead scorecard couldn't be worked out (TypeError), so it is left out"]);
      await readDailyBrief({ memory: new InMemoryStore(), organizationId: ORG, timeZone: TZ, now: () => new Date(NOW), leadScorecard: async () => Promise.reject("odd") }, "2026-12-14");
      expect(errors[1]).toBe("brief 2026-12-14: the lead scorecard couldn't be worked out (unknown error), so it is left out");
    } finally {
      console.error = original;
    }
  });

  it("answers no lead desk when the instance has none", async () => {
    const none = await start({ desk: false });
    const ask = (await none.call("POST", "/v1/ask", { question: "How are we doing on leads?" })).body.answer;
    expect(ask).toMatchObject({ intent: "lead_scorecard", status: "no_data", text: "The lead desk isn't set up on this instance, so there is no lead scorecard." });
  });
});

describe("calibrating LEAD_REPLY_TARGET_HOURS", () => {
  const HOURS = storeHours(TZ);

  it("measures each new lead's wait for a first reply as the lead desk does, and says why there is too little to suggest from", async () => {
    const t = await start();
    await threeWeeks(t);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: HOURS, leadReplyTargetHours: 2 }, NOW, 30);
    const lead = report.suggestions.find((s) => s.setting === "LEAD_REPLY_TARGET_HOURS")!;
    // Dee has waited 8 open hours a day from Thursday 10:00 to now, eight full days and four hours today: 68.
    expect(lead).toMatchObject({
      unit: "business hours",
      current: 2,
      suggested: null,
      sample: 9,
      distribution: { median: 1, p90: 5, max: 5 },
      // Over 2 hours: ben 3, ivy 2.5, gus 5 and dee.
      wouldRaise: { current: 4, suggested: null, of: 10, what: "new leads that needed a first reply" },
      reason: "only 9 answered leads in the period; at least 20 are needed before a suggestion means anything",
    });
    const waits = leadReplyWaits(await t.memory.recentSignals(ORG, 10_000), report.period.from, report.period.to, HOURS);
    expect(waits.map((w) => [w.hours, w.answered])).toEqual([
      [2.5, true],
      [1, true],
      [0.5, true],
      [3, true],
      [1, true],
      [68, false],
      [0.75, true],
      [1, true],
      [5, true],
      [0.25, true],
    ]);
    // Leads first seen before the period aren't measured.
    expect(leadReplyWaits(await t.memory.recentSignals(ORG, 10_000), ny("2026-12-14"), NOW, HOURS)).toEqual([
      { hours: 5, answered: true },
      { hours: 0.25, answered: true },
    ]);
  });

  it("suggests the 90th percentile of the store's own reply times, rounded up to a whole hour", async () => {
    const t = await start();
    // Twenty forms on Monday morning, answered 15, 30, … 300 minutes later: 0.25 to 5 open hours.
    for (let i = 1; i <= 20; i++) {
      await formIn(t, `c${i}`, "custom_order_request", ny("2026-12-14"));
      await message(t, "Quo", "sms", form(`c${i}`), "outbound", ny("2026-12-14", 15 * i));
    }
    // One that booked a time itself needs no reply and isn't measured.
    await t.send("calendly", "appointment.booked", { appointmentId: "cal:1", system: "Calendly", kind: "custom_design", customerRefs: [form("booker")] }, ny("2026-12-15"));
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: HOURS }, NOW, 30);
    const lead = report.suggestions.find((s) => s.setting === "LEAD_REPLY_TARGET_HOURS")!;
    // The 18th of 20 (ceil 18): 4.5 hours, rounded up to 5.
    expect(lead).toMatchObject({ current: 2, suggested: 5, change: "raise", sample: 20, confidence: "low", distribution: { median: 2.5, p90: 4.5, max: 5 } });
    // Over 2 hours: 2.25 to 5, 12 of 20; over 5: none.
    expect(lead.wouldRaise).toEqual({ current: 12, suggested: 0, of: 20, what: "new leads that needed a first reply" });
    expect(lead.basis).toContain("90th percentile, rounded up to a whole hour, from 1 to 72");
    const lower = await readThresholdSuggestions(t.memory, ORG, { storeHours: HOURS, leadReplyTargetHours: 8 }, NOW, 30);
    expect(lower.suggestions.find((s) => s.setting === "LEAD_REPLY_TARGET_HOURS")).toMatchObject({ current: 8, suggested: 5, change: "lower" });
  });
});
