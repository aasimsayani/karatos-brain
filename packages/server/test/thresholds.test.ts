import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryStore, type Signal } from "@karatos/core";
import { dayBounds, storeHours } from "@karatos/retail";
import {
  BENCH_KINDS,
  cashDepositLags,
  confidenceFor,
  CUSTOMER_KINDS,
  FINANCE_KINDS,
  invoiceLateness,
  createBrainApp,
  customOrderSlack,
  customOrderSpells,
  createInstancePipeline,
  percentile,
  benchStints,
  metalLosses,
  readThresholdSuggestions,
  readySpells,
  replyWaits,
  REPLY_KINDS,
  STOCK_KINDS,
  stockSittings,
  suggestThresholds,
  SUPPORT_KEY_REFUSAL,
  THRESHOLD_LOW_PERCENTILE,
  THRESHOLD_MIN_SAMPLE,
  THRESHOLD_SIGNAL_LIMIT,
  thresholdPeriod,
  type ThresholdReport,
  type ThresholdSettings,
  type ThresholdSuggestion,
  vipGaps,
} from "../src/index.js";

/**
 * Threshold calibration from synthetic history: every customer, job and
 * reference here is made up.
 */

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const TZ = "America/Chicago";
// Tuesday 2026-12-01, 16:00 in Chicago (UTC-6).
const NOW = "2026-12-01T22:00:00.000Z";
const HOURS = storeHours(TZ, "mon-fri 10:00-18:00; sat,sun closed");
const SETTINGS: ThresholdSettings = { storeHours: HOURS, awaitingReplyHours: 6, bench: { stageLimitDays: { casting: 5 }, metalLossShare: 0.05 } };
const newKey = (prefix: string) => `${prefix}${randomBytes(32).toString("hex")}`;
const INSTANCE_KEY = newKey("i");
const SUPPORT_KEY = newKey("s");

const HOUR = 3_600_000;
const DAY = 86_400_000;
const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
/** Weekdays in November 2026 at 10:00 in Chicago, when the store opens. */
const WEEKDAY_OPENINGS = Array.from({ length: 30 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}T16:00:00.000Z`).filter((iso) => {
  const day = new Date(iso).getUTCDay();
  return day !== 0 && day !== 6;
});

function brain() {
  const memory = new InMemoryStore();
  const pipeline = createInstancePipeline({ memory, documentation: { current: () => ({ documentIds: [], stale: false }) }, departments: [] });
  let n = 0;
  const send = (organizationId: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    return pipeline.ingest({ id: `evt_${n}`, organizationId, source: "manual", type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${organizationId}:${n}`, payload });
  };
  return { memory, send };
}

type Send = ReturnType<typeof brain>["send"];

/** A customer writes in at `asked`, and the store answers `waitHours` later, or never. */
async function wait(send: Send, org: string, who: string, asked: string, waitHours: number | null) {
  const refs = { contactRef: `twilio:contact:${who}` };
  await send(org, "communication.message_logged", { system: "twilio", channel: "sms", messageId: `${who}:in`, direction: "inbound", ...refs }, asked);
  if (waitHours !== null) await send(org, "communication.message_logged", { system: "twilio", channel: "sms", messageId: `${who}:out`, direction: "outbound", ...refs }, plus(asked, waitHours * HOUR));
}

/** A bench job through design (1 day), casting (`castingDays`), setting (1 day), maybe finishing, then ready. */
async function job(send: Send, org: string, id: string, start: string, castingDays: number, lossGrams: number, finishing = false) {
  const stage = (stage: string, at: string, extra: Record<string, unknown> = {}) => send(org, "bench_job.stage_recorded", { jobId: id, stage, ...extra }, at);
  await send(org, "bench_job.opened", { jobId: id, metal: "gold", karat: 14 }, start);
  await stage("design", start);
  const casting = plus(start, DAY);
  await stage("casting", casting, { metalInGrams: 10, metalOutGrams: 10 - lossGrams });
  const setting = plus(casting, castingDays * DAY);
  await stage("setting", setting);
  let next = plus(setting, DAY);
  if (finishing) {
    await stage("finishing", next);
    next = plus(next, DAY);
  }
  await stage("ready", next);
}

/**
 * The store's history: 30 answered waits (20 of 1 open hour, 7 of 3, 3 of 7)
 * and one still open since 10:00 today; 25 finished jobs (casting 20 x 2 days,
 * 3 x 3, 2 x 9; metal lost 20 x 1%, 3 x 2%, 2 x 6%), 5 of them through
 * finishing; and one job in casting for 4 days now.
 */
async function history(send: Send, org: string) {
  const waits = [...Array(20).fill(1), ...Array(7).fill(3), ...Array(3).fill(7)] as number[];
  for (const [i, h] of waits.entries()) await wait(send, org, `c${i}`, WEEKDAY_OPENINGS[i % WEEKDAY_OPENINGS.length]!, h);
  await wait(send, org, "copen", "2026-12-01T16:00:00.000Z", null);
  const casting = [...Array(20).fill(2), ...Array(3).fill(3), ...Array(2).fill(9)] as number[];
  const losses = [...Array(20).fill(0.1), ...Array(3).fill(0.2), ...Array(2).fill(0.6)] as number[];
  for (let i = 0; i < 25; i++) await job(send, org, `J${i}`, plus("2026-09-01T15:00:00.000Z", i * 2 * DAY), casting[i]!, losses[i]!, i < 5);
  await send(org, "bench_job.opened", { jobId: "JOPEN" }, "2026-11-26T22:00:00.000Z");
  await send(org, "bench_job.stage_recorded", { jobId: "JOPEN", stage: "casting" }, "2026-11-27T22:00:00.000Z");
}

const find = (report: ThresholdReport, setting: string, stage?: string): ThresholdSuggestion =>
  report.suggestions.find((s) => s.setting === setting && s.stage === stage)!;

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

describe("percentiles and confidence", () => {
  it("takes the nearest rank, and grows confidence with the sample", () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5)).toBe(5);
    expect(percentile([4], 0.9)).toBe(4);
    expect(percentile([1, 2], 0)).toBe(1);
    expect(percentile([1, 2, 3], 0.5)).toBe(2);
    expect(() => percentile([], 0.9)).toThrow(RangeError);
    expect([confidenceFor(20), confidenceFor(49), confidenceFor(50), confidenceFor(199), confidenceFor(200)]).toEqual(["low", "low", "medium", "medium", "high"]);
  });

  it("runs the period over whole days on the store's own calendar", () => {
    // 03:00 UTC on December 1st is still November 30th in Chicago.
    expect(thresholdPeriod("2026-12-01T03:00:00.000Z", 30, TZ)).toEqual({
      startDay: "2026-11-01",
      endDay: "2026-11-30",
      timeZone: TZ,
      from: "2026-11-01T05:00:00.000Z",
      to: "2026-12-01T03:00:00.000Z",
      days: 30,
    });
    expect(thresholdPeriod("2026-12-01T03:00:00.000Z", 7, "UTC")).toMatchObject({ startDay: "2026-11-25", endDay: "2026-12-01", from: "2026-11-25T00:00:00.000Z" });
  });
});

describe("threshold suggestions from the store's history", () => {
  it("suggests each setting from its own percentile, with the evidence", async () => {
    const { memory, send } = brain();
    await history(send, ORG);
    const report = await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 180);

    expect(report.period).toMatchObject({ startDay: "2026-06-05", endDay: "2026-12-01", timeZone: TZ, to: NOW, days: 180 });
    expect(report.truncated).toBe(false);
    expect(report.minimumSample).toBe(THRESHOLD_MIN_SAMPLE);
    expect(report.note).toMatch(/nothing here changes a setting/);

    expect(find(report, "AWAITING_REPLY_HOURS")).toEqual({
      setting: "AWAITING_REPLY_HOURS",
      unit: "business hours",
      current: 6,
      suggested: 3,
      change: "lower",
      sample: 30,
      minimumSample: 20,
      confidence: "low",
      distribution: { median: 1, p90: 3, max: 7 },
      // At 6 hours: the three 7-hour waits and the one open for 6 hours now. At 3: the 3-hour waits too.
      wouldRaise: { current: 4, suggested: 11, of: 31, what: "customer waits for a reply" },
      basis: expect.stringMatching(/90th percentile, rounded up to a whole hour/),
    });

    expect(find(report, "BENCH_STAGE_LIMIT_DAYS", "casting")).toMatchObject({
      current: 5,
      suggested: 3,
      change: "lower",
      sample: 25,
      confidence: "low",
      distribution: { median: 2, p90: 3, max: 9 },
      // The job in casting for 4 days now is past 3 but not past 5.
      wouldRaise: { current: 2, suggested: 3, of: 26 },
    });
    expect(find(report, "BENCH_STAGE_LIMIT_DAYS", "design")).toMatchObject({ current: 7, suggested: 1, change: "lower", sample: 25, wouldRaise: { current: 0, suggested: 0, of: 25 } });
    expect(find(report, "BENCH_STAGE_LIMIT_DAYS", "setting")).toMatchObject({ current: 4, suggested: 1, sample: 25 });

    expect(find(report, "BENCH_METAL_LOSS_PERCENT")).toMatchObject({
      unit: "percent",
      current: 5,
      suggested: 2,
      change: "lower",
      sample: 25,
      distribution: { median: 1, p90: 2, max: 6 },
      wouldRaise: { current: 2, suggested: 2, of: 25, what: "bench jobs weighed" },
    });
  });

  it("never suggests from too little data, and says why", async () => {
    const { memory, send } = brain();
    await history(send, ORG);
    const report = await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 180);

    const finishing = find(report, "BENCH_STAGE_LIMIT_DAYS", "finishing");
    expect(finishing).toMatchObject({ current: 3, suggested: null, change: null, confidence: null, sample: 5, distribution: { median: 1, p90: 1, max: 1 } });
    expect(finishing.reason).toBe(`only 5 finished spells in finishing and polish in the period; at least ${THRESHOLD_MIN_SAMPLE} are needed before a suggestion means anything`);
    expect(finishing.wouldRaise).toEqual({ current: 0, suggested: null, of: 5, what: "spells in finishing and polish" });

    const hold = find(report, "BENCH_STAGE_LIMIT_DAYS", "on_hold");
    expect(hold).toMatchObject({ suggested: null, sample: 0, distribution: null });
    expect(hold.reason).toBe("there are no finished spells on hold in the period, so there is nothing to suggest from");

    // An empty store: no suggestion anywhere, every one with a reason.
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, SETTINGS, NOW, 180);
    expect(empty.suggestions).toHaveLength(37);
    for (const s of empty.suggestions) {
      expect(s.suggested, s.setting).toBeNull();
      expect(s.reason, s.setting).toMatch(/^there are no /);
      expect(s.wouldRaise).toMatchObject({ current: 0, suggested: null, of: 0 });
    }
  });

  it("leaves out history from before the period", async () => {
    const { memory, send } = brain();
    await history(send, ORG);
    // The last 10 days: only the waits from November 20th on, and no finished job.
    const report = await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 10);
    expect(report.period.startDay).toBe("2026-11-22");
    const reply = find(report, "AWAITING_REPLY_HOURS");
    expect(reply.suggested).toBeNull();
    expect(reply.sample).toBeLessThan(THRESHOLD_MIN_SAMPLE);
    expect(reply.sample).toBeGreaterThan(0);
    expect(find(report, "BENCH_METAL_LOSS_PERCENT").sample).toBe(0);
    // The job in casting since November 27th still counts as one the rule judges.
    expect(find(report, "BENCH_STAGE_LIMIT_DAYS", "casting").wouldRaise).toMatchObject({ current: 0, suggested: null, of: 1 });
  });

  it("reads only the organization's own history", async () => {
    const { memory, send } = brain();
    await history(send, ORG);
    // Another store with slow replies, long casting and heavy loss, in the same database.
    // 30 hours on the clock from 10:00 is 14 open hours, or 8 from a Friday.
    for (let i = 0; i < 40; i++) await wait(send, OTHER, `o${i}`, WEEKDAY_OPENINGS[i % WEEKDAY_OPENINGS.length]!, 30);
    for (let i = 0; i < 30; i++) await job(send, OTHER, `K${i}`, plus("2026-09-01T15:00:00.000Z", i * DAY), 20, 2);

    const ours = await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 180);
    const alone = brain();
    await history(alone.send, ORG);
    expect(ours).toEqual(await readThresholdSuggestions(alone.memory, ORG, SETTINGS, NOW, 180));

    const theirs = await readThresholdSuggestions(memory, OTHER, SETTINGS, NOW, 180);
    expect(find(theirs, "AWAITING_REPLY_HOURS")).toMatchObject({ sample: 40, suggested: 14, change: "raise" });
    expect(find(theirs, "BENCH_STAGE_LIMIT_DAYS", "casting")).toMatchObject({ sample: 30, suggested: 20, change: "raise" });
    expect(find(theirs, "BENCH_METAL_LOSS_PERCENT")).toMatchObject({ sample: 30, suggested: 20, change: "raise" });

    // A store that hands back another organization's signals anyway has them dropped.
    const leaky = { recentSignals: async (_org: string, limit: number, kinds?: readonly string[]) => memory.recentSignals(OTHER, limit, kinds).then(async (o) => [...o, ...(await memory.recentSignals(ORG, limit, kinds))]) };
    expect(await readThresholdSuggestions(leaky, ORG, SETTINGS, NOW, 180)).toEqual(ours);
  });

  it("gives the same report whatever order the signals come in, and says when history was cut short", async () => {
    const { memory, send } = brain();
    await history(send, ORG);
    const reply = await memory.recentSignals(ORG, 10_000, REPLY_KINDS);
    const bench = await memory.recentSignals(ORG, 10_000, BENCH_KINDS);
    const stock = await memory.recentSignals(ORG, 10_000, STOCK_KINDS);
    const shuffle = (list: Signal[]) => list.map((s, i) => [((i * 7919) % 101) + i / 1e6, s] as const).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
    const forward = suggestThresholds({ replySignals: reply, benchSignals: bench, stockSignals: stock, settings: SETTINGS, now: NOW, days: 180 });
    expect(suggestThresholds({ replySignals: shuffle(reply), benchSignals: [...bench].reverse(), stockSignals: shuffle(stock), settings: SETTINGS, now: NOW, days: 180 })).toEqual(forward);

    // Either rule's history reaching the limit says so.
    for (const kinds of [REPLY_KINDS, BENCH_KINDS, STOCK_KINDS, CUSTOMER_KINDS, FINANCE_KINDS]) {
      const full = { recentSignals: async (_org: string, limit: number, asked?: readonly string[]) => (asked === kinds ? Array.from({ length: limit }, () => reply[0]!) : []) };
      expect((await readThresholdSuggestions(full, ORG, SETTINGS, NOW, 180)).truncated).toBe(true);
    }
    expect((await readThresholdSuggestions({ recentSignals: async () => [] }, ORG, SETTINGS, NOW, 180)).truncated).toBe(false);
    expect(THRESHOLD_SIGNAL_LIMIT).toBe(100_000);
  });

  it("uses the defaults when the instance sets nothing, and counts waits in the store's open hours", async () => {
    const { memory, send } = brain();
    // Asked Friday 17:00 in Chicago and answered Monday 11:00: 2 open hours, not 66.
    for (let i = 0; i < 20; i++) await wait(send, ORG, `w${i}`, "2026-11-20T23:00:00.000Z", 66);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 30);
    expect(find(report, "AWAITING_REPLY_HOURS")).toMatchObject({ current: 4, sample: 20, suggested: 2, distribution: { median: 2, p90: 2, max: 2 }, wouldRaise: { current: 0, suggested: 20, of: 20 } });
    expect(find(report, "BENCH_STAGE_LIMIT_DAYS", "qc").current).toBe(2);
    expect(find(report, "BENCH_METAL_LOSS_PERCENT").current).toBe(3);

    // A wait goes on being measured only as long as the rule looks back, 14 days.
    const { memory: m2, send: s2 } = brain();
    for (let i = 0; i < 20; i++) await wait(s2, ORG, `w${i}`, "2026-11-02T16:00:00.000Z", 24 * 20);
    const capped = find(await readThresholdSuggestions(m2, ORG, { storeHours: HOURS }, NOW, 60), "AWAITING_REPLY_HOURS");
    // Answered after 20 days, past the rule's 14: not a finished wait for the sample, but one the rule would have raised.
    expect(capped).toMatchObject({ sample: 0, suggested: null, wouldRaise: { of: 20, current: 20 } });
  });
});

describe("GET /v1/thresholds/suggestions", () => {
  async function start(thresholds: ThresholdSettings | null = SETTINGS) {
    const { memory, send } = brain();
    await history(send, ORG);
    const pipeline = createInstancePipeline({ memory, documentation: { current: () => ({ documentIds: [], stale: false }) }, departments: [] });
    server = createServer(
      createBrainApp({
        pipeline,
        memory,
        organizationId: ORG,
        apiKey: INSTANCE_KEY,
        supportApiKey: SUPPORT_KEY,
        brief: { timeZone: TZ, now: () => new Date(NOW) },
        ...(thresholds ? { thresholds } : {}),
      }),
    );
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    const call = (path: string, key = INSTANCE_KEY, method = "GET") => fetch(base + path, { method, headers: { authorization: `Bearer ${key}` } });
    return { memory, call };
  }

  it("answers the instance key with the report, and changes nothing", async () => {
    const { memory, call } = await start();
    const before = { events: memory.events.length, signals: memory.signals.length };
    const res = await call("/v1/thresholds/suggestions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { thresholds: ThresholdReport };
    expect(body.thresholds).toEqual(await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 180));
    expect(find(body.thresholds, "AWAITING_REPLY_HOURS").suggested).toBe(3);
    expect(((await (await call("/v1/thresholds/suggestions?days=30")).json()) as { thresholds: ThresholdReport }).thresholds.period).toMatchObject({ startDay: "2026-11-02", days: 30 });
    expect({ events: memory.events.length, signals: memory.signals.length }).toEqual(before);
    expect(memory.recommendations).toEqual([]);
    expect(memory.reasoningRuns).toEqual([]);
  });

  it("turns down a period it can't read", async () => {
    const { call } = await start();
    for (const days of ["0", "6", "731", "1.5", "-7", "abc", "", "99999"]) {
      const res = await call(`/v1/thresholds/suggestions?days=${days}`);
      expect(res.status, days).toBe(400);
      expect(await res.json(), days).toEqual({ error: "days must be a whole number from 7 to 730" });
    }
    expect((await call("/v1/thresholds/suggestions?days=7")).status).toBe(200);
    expect((await call("/v1/thresholds/suggestions?days=730")).status).toBe(200);
  });

  it("is the instance key's alone, and answers 503 until it is set up", async () => {
    const { call } = await start();
    const res = await call("/v1/thresholds/suggestions", SUPPORT_KEY);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect((await call("/v1/thresholds/suggestions", "nope")).status).toBe(401);
    expect((await call("/v1/thresholds/suggestions", INSTANCE_KEY, "POST")).status).toBe(405);
    server!.close();
    const off = await start(null);
    const unset = await off.call("/v1/thresholds/suggestions");
    expect(unset.status).toBe(503);
    expect(await unset.json()).toEqual({ error: "threshold calibration isn't set up on this instance" });
  });
});

describe("measured the way each rule measures", () => {
  const ALWAYS = storeHours(TZ, "mon-sun 00:00-12:00, 12:00-24:00");
  const read = async (memory: InMemoryStore, org = ORG) => ({
    reply: await memory.recentSignals(org, 10_000, REPLY_KINDS),
    bench: await memory.recentSignals(org, 10_000, BENCH_KINDS),
  });

  it("rounds waits up to a whole hour, keeps the setting's bounds, and shows the distribution to a tenth", async () => {
    // 11 answered at once, 9 after 1.25 hours, 1 after 2.5 hours.
    const { memory, send } = brain();
    const hours = [...Array(11).fill(0), ...Array(9).fill(1.25), 2.5] as number[];
    for (const [i, h] of hours.entries()) await wait(send, ORG, `d${i}`, WEEKDAY_OPENINGS[i % WEEKDAY_OPENINGS.length]!, h);
    const reply = find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, awaitingReplyHours: 2 }, NOW, 60), "AWAITING_REPLY_HOURS");
    expect(reply).toMatchObject({ sample: 21, suggested: 2, change: "keep", distribution: { median: 0, p90: 1.3, max: 2.5 } });
    expect(find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, awaitingReplyHours: 1 }, NOW, 60), "AWAITING_REPLY_HOURS").change).toBe("raise");

    // Answered at once every time: never below 1 hour.
    const fast = brain();
    for (let i = 0; i < 20; i++) await wait(fast.send, ORG, `f${i}`, WEEKDAY_OPENINGS[i]!, 0);
    expect(find(await readThresholdSuggestions(fast.memory, ORG, { storeHours: HOURS }, NOW, 60), "AWAITING_REPLY_HOURS")).toMatchObject({ suggested: 1, distribution: { max: 0 } });

    // Answered after 100 open hours: never above 72.
    const slow = brain();
    for (let i = 0; i < 20; i++) await wait(slow.send, ORG, `s${i}`, plus("2026-11-01T16:00:00.000Z", i * HOUR), 100);
    expect(find(await readThresholdSuggestions(slow.memory, ORG, { storeHours: ALWAYS }, NOW, 60), "AWAITING_REPLY_HOURS")).toMatchObject({ suggested: 72, distribution: { p90: 100 } });
  });

  it("follows each customer's wait from their first unanswered message to a real answer, in time order", async () => {
    const { memory, send } = brain();
    const refs = (who: string) => ({ system: "twilio", channel: "sms", contactRef: `twilio:contact:${who}` });
    const at = (h: number) => plus("2026-11-24T16:00:00.000Z", h * HOUR);
    // Wrote twice before the answer: the wait runs from the first message.
    await send(ORG, "communication.message_logged", { ...refs("two"), messageId: "two:1", direction: "inbound" }, at(0));
    await send(ORG, "communication.message_logged", { ...refs("two"), messageId: "two:2", direction: "inbound" }, at(2));
    await send(ORG, "communication.message_logged", { ...refs("two"), messageId: "two:3", direction: "outbound" }, at(4));
    // A failed send is no answer.
    await send(ORG, "communication.message_logged", { ...refs("fail"), messageId: "fail:1", direction: "inbound" }, at(0));
    await send(ORG, "communication.message_logged", { ...refs("fail"), messageId: "fail:2", direction: "outbound", status: "failed" }, at(1));
    await send(ORG, "communication.message_logged", { ...refs("fail"), messageId: "fail:3", direction: "outbound" }, at(3));
    // Record ids that sort the answer first: time order still decides.
    await send(ORG, "communication.message_logged", { ...refs("order"), messageId: "order:a", direction: "outbound" }, at(5));
    await send(ORG, "communication.message_logged", { ...refs("order"), messageId: "order:b", direction: "inbound" }, at(0));
    // Email alone isn't a customer, unless another record says so.
    await send(ORG, "communication.message_logged", { system: "gmail", channel: "email", contactRef: "gmail:contact:news", messageId: "news:1", direction: "inbound" }, at(0));
    await send(ORG, "communication.message_logged", { system: "gmail", channel: "email", contactRef: "gmail:contact:known", messageId: "known:1", direction: "inbound" }, at(0));
    await send(ORG, "communication.message_logged", { system: "gmail", channel: "email", contactRef: "gmail:contact:known", messageId: "known:2", direction: "outbound" }, at(6));
    await send(ORG, "customer.profile_updated", { customerId: "gmail:contact:known", name: "Known Customer", marketingConsent: false }, at(-48));

    const { reply } = await read(memory);
    const waits = replyWaits(reply, "2026-11-01T00:00:00.000Z", NOW, HOURS).map((w) => w.hours).sort((a, b) => a - b);
    expect(waits).toEqual([3, 4, 5, 6]);
    // The customer known from their profile comes through the instance's own read, too.
    const counted = find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, awaitingReplyHours: 6 }, NOW, 30), "AWAITING_REPLY_HOURS");
    expect(counted).toMatchObject({ sample: 4, wouldRaise: { current: 1, of: 4 } });
  });

  it("measures a wait for 14 days at most, and only up to now", async () => {
    const { memory, send } = brain();
    await wait(send, ORG, "late", "2026-11-02T16:00:00.000Z", 24 * 20);
    // Asked before now, answered after it: still waiting now.
    await wait(send, ORG, "now", "2026-12-01T16:00:00.000Z", 7);
    // Asked after now: not yet.
    await wait(send, ORG, "next", "2026-12-02T16:00:00.000Z", 1);
    const { reply } = await read(memory);
    // Ten weekdays of 8 open hours from Monday November 2nd.
    expect(replyWaits(reply, "2026-11-01T00:00:00.000Z", NOW, HOURS)).toEqual([
      { hours: 80, answered: false },
      { hours: 6, answered: false },
    ]);
  });

  it("starts the period at the store's midnight, and leaves nothing out at the boundary", async () => {
    const { memory, send } = brain();
    const from = dayBounds("2026-11-02", TZ).from;
    await wait(send, ORG, "edge", from, 1);
    await wait(send, ORG, "before", plus(from, -60_000), 1);
    await job(send, ORG, "JEDGE", plus(from, -DAY), 2, 0.1);
    const { reply, bench } = await read(memory);
    expect(replyWaits(reply, from, NOW, ALWAYS)).toEqual([{ hours: 1, answered: true }]);
    // Design began the day before the period; casting began on its first instant.
    expect(benchStints(bench, from, NOW).map((s) => s.stage)).toEqual(["casting", "setting"]);
  });

  it("counts a run of records in one stage as one spell, and spells only in stages with a limit", async () => {
    const { memory, send } = brain();
    const stage = (job: string, stage: string, at: string, extra: Record<string, unknown> = {}) => send(ORG, "bench_job.stage_recorded", { jobId: job, stage, ...extra }, at);
    await send(ORG, "bench_job.opened", { jobId: "RUN" }, "2026-11-02T15:00:00.000Z");
    await stage("RUN", "casting", "2026-11-02T15:00:00.000Z");
    await stage("RUN", "casting", "2026-11-03T15:00:00.000Z", { metalInGrams: 5, metalOutGrams: 5 });
    await stage("RUN", "setting", "2026-11-05T15:00:00.000Z", { metalInGrams: 10, metalOutGrams: 9 });
    // Ready, then back for more work: ready has no limit.
    await stage("RUN", "ready", "2026-11-06T15:00:00.000Z");
    await stage("RUN", "finishing", "2026-11-09T15:00:00.000Z");
    // Recorded after now: not yet.
    await stage("RUN", "qc", "2026-12-03T15:00:00.000Z", { metalInGrams: 10, metalOutGrams: 1 });
    const { bench } = await read(memory);
    expect(benchStints(bench, "2026-11-01T00:00:00.000Z", NOW)).toEqual([
      { stage: "casting", days: 3, ended: true },
      { stage: "setting", days: 1, ended: true },
      { stage: "finishing", days: 22, ended: false },
    ]);
    // Weighed twice: the loss is over the most issued, not the first.
    expect(metalLosses(bench, "2026-11-01T00:00:00.000Z", NOW)).toEqual([{ loss: 1, issued: 10, final: false }]);
  });

  it("leaves out a spell still open on a job its repair has closed", async () => {
    const { memory, send } = brain();
    await send(ORG, "repair.received", { ticketId: "R1", customerId: "shopify:customer:7001", itemDescription: "Ring", work: "Sizing", promisedBy: "2026-11-20", estimateCents: 5000 }, "2026-11-10T15:00:00.000Z");
    await send(ORG, "bench_job.opened", { jobId: "RJ", repairTicketId: "R1" }, "2026-11-10T15:00:00.000Z");
    await send(ORG, "bench_job.stage_recorded", { jobId: "RJ", stage: "setting" }, "2026-11-11T15:00:00.000Z");
    await send(ORG, "repair.status_changed", { ticketId: "R1", status: "picked_up" }, "2026-11-12T15:00:00.000Z");
    expect(find(await readThresholdSuggestions(memory, ORG, SETTINGS, NOW, 60), "BENCH_STAGE_LIMIT_DAYS", "setting").wouldRaise.of).toBe(0);
    const { bench } = await read(memory);
    expect(benchStints(bench, "2026-11-01T00:00:00.000Z", NOW)).toEqual([]);
  });

  it("takes metal loss to the milligram, and suggests only from finished jobs", async () => {
    const { memory, send } = brain();
    // 0.27 g of 9 g is 3.0000000000000004% in floating point: right at a 3% tolerance, and a suggestion of 3, not 3.1.
    for (let i = 0; i < 20; i++) {
      const at = plus("2026-11-02T15:00:00.000Z", i * HOUR);
      await send(ORG, "bench_job.stage_recorded", { jobId: `M${i}`, stage: "casting", metalInGrams: 9, metalOutGrams: 8.73 }, at);
      await send(ORG, "bench_job.stage_recorded", { jobId: `M${i}`, stage: "ready" }, plus(at, DAY));
    }
    // Still at the bench, with most of its metal gone: judged, but not in the sample.
    await send(ORG, "bench_job.stage_recorded", { jobId: "OPEN", stage: "casting", metalInGrams: 3, metalOutGrams: 2.9 }, "2026-11-20T15:00:00.000Z");
    const metal = find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 60), "BENCH_METAL_LOSS_PERCENT");
    expect(metal).toMatchObject({ current: 3, suggested: 3, change: "keep", sample: 20, wouldRaise: { current: 1, suggested: 1, of: 21 } });
    // Shown to a hundredth of a percent, without the floating-point tail.
    expect(metal.distribution).toEqual({ median: 3, p90: 3, max: 3 });
    const { bench } = await read(memory);
    expect(metalLosses(bench, "2026-11-15T00:00:00.000Z", NOW)).toEqual([{ loss: 0.1, issued: 3, final: false }]);
  });
});

// ---------------------------------------------------------------------------
// Inventory, repairs and custom orders: the retail rules' day limits.

const RETAIL_SETTINGS: ThresholdSettings = {
  storeHours: HOURS,
  retailLimits: { inventoryAgedDays: 270, repairPickupReminderDays: 30, repairUnclaimedDays: 180, customOrderStalledDays: 14 },
};

/** A SKU received at `at`, `quantity` of it, sold one at a time `soldAfter` days after the last sale or the receipt. */
async function piece(send: Send, org: string, sku: string, at: string, soldAfter: number[], extra: Record<string, unknown> = {}) {
  const quantity = Math.max(1, soldAfter.length + (extra.quantity === undefined ? 0 : Number(extra.quantity)));
  await send(org, "inventory.received", { sku, title: `Piece ${sku}`, category: "ring", costCents: 20_000, retailPriceCents: 50_000, ...extra, quantity }, at);
  let last = at;
  for (const [i, days] of soldAfter.entries()) {
    last = plus(last, days * DAY);
    await send(org, "sale.completed", { saleId: `${sku}-S${i}`, channel: "store", lines: [{ sku, quantity: 1, unitPriceCents: 50_000 }], totalCents: 50_000, payments: [{ method: "card", amountCents: 50_000 }] }, last);
  }
}

/** A repair taken in at `at`, ready the next day, and picked up `pickedUpAfter` days later, or not yet. */
async function repair(send: Send, org: string, id: string, at: string, pickedUpAfter: number | null) {
  await send(org, "repair.received", { ticketId: id, customerId: `shopify:customer:${id}`, itemDescription: "Ring", work: "Sizing", promisedBy: "2027-06-01", estimateCents: 6_000 }, at);
  const ready = plus(at, DAY);
  await send(org, "repair.status_changed", { ticketId: id, status: "ready" }, ready);
  if (pickedUpAfter !== null) await send(org, "repair.status_changed", { ticketId: id, status: "picked_up" }, plus(ready, pickedUpAfter * DAY));
}

/** A custom order created at `at` (in design), moved to casting `designDays` later, then ready a day after that, or left in design. */
async function customOrder(send: Send, org: string, id: string, at: string, designDays: number | null) {
  await send(org, "custom_order.created", { orderId: id, customerId: `shopify:customer:${id}`, description: "Pendant", quotedCents: 120_000, dueBy: "2027-06-01" }, at);
  if (designDays === null) return;
  const casting = plus(at, designDays * DAY);
  await send(org, "custom_order.stage_changed", { orderId: id, stage: "casting" }, casting);
  await send(org, "custom_order.stage_changed", { orderId: id, stage: "ready" }, plus(casting, DAY));
}

/**
 * 25 pieces sold once (20 after 30 days in stock, 3 after 60, 2 after 150) and one on hand since a year ago;
 * 25 repairs picked up (20 after 5 days ready, 3 after 12, 2 after 40) and one ready for 11 days now;
 * 25 custom orders through design (20 in 3 days, 3 in 10, 2 in 30) and a day of casting, and one in design for 7 days now.
 */
async function retailHistory(send: Send, org: string) {
  const sold = [...Array(20).fill(30), ...Array(3).fill(60), ...Array(2).fill(150)] as number[];
  for (const [i, days] of sold.entries()) await piece(send, org, `P${i}`, plus("2026-06-10T15:00:00.000Z", i * HOUR), [days]);
  await piece(send, org, "STILL", "2025-12-01T22:00:00.000Z", []);
  const pickups = [...Array(20).fill(5), ...Array(3).fill(12), ...Array(2).fill(40)] as number[];
  for (const [i, days] of pickups.entries()) await repair(send, org, `R${i}`, plus("2026-09-01T15:00:00.000Z", i * DAY), days);
  await repair(send, org, "ROPEN", "2026-11-19T22:00:00.000Z", null);
  const design = [...Array(20).fill(3), ...Array(3).fill(10), ...Array(2).fill(30)] as number[];
  for (const [i, days] of design.entries()) await customOrder(send, org, `CO${i}`, plus("2026-09-01T15:00:00.000Z", i * DAY), days);
  await customOrder(send, org, "COOPEN", "2026-11-24T22:00:00.000Z", null);
}

describe("threshold suggestions for the retail rules' day limits", () => {
  it("suggests aged stock, pickup reminders and stalled custom orders from their own percentiles, with the evidence", async () => {
    const { memory, send } = brain();
    await retailHistory(send, ORG);
    const report = await readThresholdSuggestions(memory, ORG, RETAIL_SETTINGS, NOW, 180);

    expect(find(report, "INVENTORY_AGED_DAYS")).toEqual({
      setting: "INVENTORY_AGED_DAYS",
      unit: "days",
      current: 270,
      suggested: 60,
      change: "lower",
      sample: 25,
      minimumSample: 20,
      confidence: "low",
      distribution: { median: 30, p90: 60, max: 150 },
      // At 270 days: only the piece on hand for a year. At 60: the 5 that sat 60 days or more before they sold too.
      wouldRaise: { current: 1, suggested: 6, of: 26, what: "pieces sold in the period or on hand now" },
      basis: expect.stringMatching(/^Whole days a piece had sat in stock, since it was first received or last sold, at the moment it sold.*90th percentile, at least 1 day\.$/),
    });

    expect(find(report, "REPAIR_PICKUP_REMINDER_DAYS")).toEqual({
      setting: "REPAIR_PICKUP_REMINDER_DAYS",
      unit: "days",
      current: 30,
      suggested: 12,
      change: "lower",
      sample: 25,
      minimumSample: 20,
      confidence: "low",
      distribution: { median: 5, p90: 12, max: 40 },
      // The repair ready 11 days now isn't past 12 yet.
      wouldRaise: { current: 2, suggested: 5, of: 26, what: "finished repairs waiting for pickup" },
      basis: expect.stringMatching(/from being marked ready to being picked up.*less than REPAIR_UNCLAIMED_DAYS\.$/),
    });

    expect(find(report, "CUSTOM_ORDER_STALLED_DAYS")).toEqual({
      setting: "CUSTOM_ORDER_STALLED_DAYS",
      unit: "days",
      current: 14,
      suggested: 3,
      change: "lower",
      // Each order's design and its day of casting; ready is finished and isn't judged.
      sample: 50,
      minimumSample: 20,
      confidence: "medium",
      distribution: { median: 1, p90: 3, max: 30 },
      // At 3 days: the designs of 3 days or more, and the one in design for 7 days now.
      wouldRaise: { current: 2, suggested: 26, of: 51, what: "custom order stages" },
      basis: expect.stringMatching(/at an unfinished stage before its next stage was recorded.*90th percentile, at least 1 day\.$/),
    });
  });

  it("uses the defaults when the instance sets nothing, and never suggests from too little", async () => {
    const { memory, send } = brain();
    for (let i = 0; i < 19; i++) await piece(send, ORG, `F${i}`, "2026-10-01T15:00:00.000Z", [10]);
    for (let i = 0; i < 19; i++) await repair(send, ORG, `FR${i}`, "2026-10-01T15:00:00.000Z", 2);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(report, "INVENTORY_AGED_DAYS")).toMatchObject({ current: 270, suggested: null, change: null, confidence: null, sample: 19, distribution: { median: 10, p90: 10, max: 10 } });
    expect(find(report, "INVENTORY_AGED_DAYS").reason).toBe(`only 19 sales of stock received before them in the period; at least ${THRESHOLD_MIN_SAMPLE} are needed before a suggestion means anything`);
    expect(find(report, "REPAIR_PICKUP_REMINDER_DAYS")).toMatchObject({ current: 30, suggested: null, sample: 19 });
    expect(find(report, "REPAIR_PICKUP_REMINDER_DAYS").reason).toMatch(/^only 19 repairs picked up after being marked ready in the period/);
    expect(find(report, "CUSTOM_ORDER_STALLED_DAYS")).toMatchObject({ current: 14, suggested: null, sample: 0, distribution: null, wouldRaise: { current: 0, suggested: null, of: 0 } });
    expect(find(report, "CUSTOM_ORDER_STALLED_DAYS").reason).toBe("there are no finished custom order stages in the period, so there is nothing to suggest from");

    // One more of each is enough.
    await piece(send, ORG, "F19", "2026-10-01T15:00:00.000Z", [10]);
    await repair(send, ORG, "FR19", "2026-10-01T15:00:00.000Z", 2);
    const enough = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(enough, "INVENTORY_AGED_DAYS")).toMatchObject({ suggested: 10, change: "lower", confidence: "low" });
    expect(find(enough, "REPAIR_PICKUP_REMINDER_DAYS")).toMatchObject({ suggested: 2, change: "lower", confidence: "low" });
  });

  it("suggests the repair desk's late grace one day under the short tail of its late repairs, and never from too few", async () => {
    const { memory } = brain();
    const late = [20, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 8, 9, 10, 12];
    const asked: string[][] = [];
    const lateness = async (from: string, to: string) => (asked.push([from, to]), late);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, repairLateness: lateness }, NOW, 180);
    expect(asked).toEqual([[report.period.from, report.period.to]]);
    // Sorted: 2, 3, 3, ...; the 10th percentile is the 2nd of 20, 3 days, so the suggestion is 2. At grace 0 all 20 are
    // flagged; at 2, the one 2 days late isn't.
    expect(find(report, "REPAIR_LATE_GRACE_DAYS")).toMatchObject({
      unit: "days",
      current: 0,
      suggested: 2,
      change: "raise",
      sample: 20,
      confidence: "low",
      distribution: { median: 5, p90: 10, max: 20, p10: 3 },
      wouldRaise: { current: 20, suggested: 19, of: 20 },
    });
    // The instance's own grace is the current value; a tail under 1 day suggests 0.
    const tight = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, repairLateGraceDays: 5, repairLateness: async () => Array.from({ length: 20 }, (_, i) => (i < 5 ? 1 : 9)) }, NOW, 180);
    expect(find(tight, "REPAIR_LATE_GRACE_DAYS")).toMatchObject({ current: 5, suggested: 0, change: "lower", wouldRaise: { current: 15, suggested: 20, of: 20 } });
    // Nineteen is too few, and no reader at all is none.
    const few = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, repairLateness: async () => late.slice(1) }, NOW, 180);
    expect(find(few, "REPAIR_LATE_GRACE_DAYS")).toMatchObject({ suggested: null, change: null, sample: 19 });
    expect(find(few, "REPAIR_LATE_GRACE_DAYS").reason).toMatch(/^only 19 repairs finished after their promised day in the period/);
    const none = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(none, "REPAIR_LATE_GRACE_DAYS")).toMatchObject({ current: 0, suggested: null, sample: 0, distribution: null });
  });

  it("keeps each suggestion inside its setting's bounds, and a pickup reminder before the final notice", async () => {
    const { memory, send } = brain();
    // Picked up after 50 days, every time: past a final notice at 40.
    for (let i = 0; i < 20; i++) await repair(send, ORG, `L${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), 50);
    expect(find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, retailLimits: { repairPickupReminderDays: 7, repairUnclaimedDays: 40 } }, NOW, 180), "REPAIR_PICKUP_REMINDER_DAYS")).toMatchObject({
      current: 7,
      suggested: 39,
      change: "raise",
      distribution: { p90: 50 },
    });
    expect(find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180), "REPAIR_PICKUP_REMINDER_DAYS")).toMatchObject({ current: 30, suggested: 50, change: "raise" });

    // Sold the moment it came in, every time: never below 1 day.
    const fast = brain();
    for (let i = 0; i < 20; i++) await piece(fast.send, ORG, `Q${i}`, plus("2026-11-02T15:00:00.000Z", i * HOUR), [0]);
    for (let i = 0; i < 20; i++) await customOrder(fast.send, ORG, `Q${i}`, plus("2026-11-02T15:00:00.000Z", i * HOUR), 0);
    const quick = await readThresholdSuggestions(fast.memory, ORG, { storeHours: HOURS }, NOW, 60);
    expect(find(quick, "INVENTORY_AGED_DAYS")).toMatchObject({ suggested: 1, distribution: { max: 0 } });
    expect(find(quick, "CUSTOM_ORDER_STALLED_DAYS")).toMatchObject({ suggested: 1, sample: 40 });

    // Picked up the moment it was ready: never below 1 day.
    const collected = brain();
    for (let i = 0; i < 20; i++) await repair(collected.send, ORG, `Y${i}`, plus("2026-11-02T15:00:00.000Z", i * HOUR), 0);
    expect(find(await readThresholdSuggestions(collected.memory, ORG, { storeHours: HOURS }, NOW, 60), "REPAIR_PICKUP_REMINDER_DAYS")).toMatchObject({ suggested: 1, distribution: { max: 0 } });

    // A year and more in design: never above 365 days.
    const stuck = brain();
    for (let i = 0; i < 20; i++) await customOrder(stuck.send, ORG, `Y${i}`, plus("2025-06-02T15:00:00.000Z", i * HOUR), 500);
    expect(find(await readThresholdSuggestions(stuck.memory, ORG, { storeHours: HOURS }, NOW, 730), "CUSTOM_ORDER_STALLED_DAYS")).toMatchObject({ suggested: 365, distribution: { p90: 500 } });

    // Sat four years before selling: never above 1095 days.
    const slow = brain();
    for (let i = 0; i < 20; i++) await piece(slow.send, ORG, `Z${i}`, plus("2022-11-02T15:00:00.000Z", i * HOUR), [1460]);
    expect(find(await readThresholdSuggestions(slow.memory, ORG, { storeHours: HOURS }, NOW, 60), "INVENTORY_AGED_DAYS")).toMatchObject({ suggested: 1095, distribution: { p90: 1460 } });
  });

  it("reads only the organization's own history", async () => {
    const { memory, send } = brain();
    await retailHistory(send, ORG);
    // Another store whose stock sits 200 days, whose customers take 25 days to collect, and whose designs take 20, in the same database.
    for (let i = 0; i < 30; i++) await piece(send, OTHER, `O${i}`, plus("2026-04-01T15:00:00.000Z", i * HOUR), [200]);
    for (let i = 0; i < 30; i++) await repair(send, OTHER, `OR${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), 25);
    for (let i = 0; i < 30; i++) await customOrder(send, OTHER, `OC${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), 20);

    const ours = await readThresholdSuggestions(memory, ORG, RETAIL_SETTINGS, NOW, 180);
    const alone = brain();
    await retailHistory(alone.send, ORG);
    expect(ours).toEqual(await readThresholdSuggestions(alone.memory, ORG, RETAIL_SETTINGS, NOW, 180));

    const theirs = await readThresholdSuggestions(memory, OTHER, RETAIL_SETTINGS, NOW, 180);
    expect(find(theirs, "INVENTORY_AGED_DAYS")).toMatchObject({ sample: 30, suggested: 200 });
    expect(find(theirs, "REPAIR_PICKUP_REMINDER_DAYS")).toMatchObject({ sample: 30, suggested: 25 });
    expect(find(theirs, "CUSTOM_ORDER_STALLED_DAYS")).toMatchObject({ sample: 60, suggested: 20 });

    // A store that hands back another organization's signals anyway has them dropped.
    // Its events too: the margins sold at (PRICE_TARGET_MARGIN_PERCENT) are the organization's own.
    const leaky = {
      recentSignals: async (_org: string, limit: number, kinds?: readonly string[]) => memory.recentSignals(OTHER, limit, kinds).then(async (o) => [...o, ...(await memory.recentSignals(ORG, limit, kinds))]),
      eventsBetween: async (_org: string, types: readonly string[], from: string, to: string, limit: number) => [...(await memory.eventsBetween(OTHER, types, from, to, limit)), ...(await memory.eventsBetween(ORG, types, from, to, limit))],
    };
    expect(find(ours, "PRICE_TARGET_MARGIN_PERCENT")).toMatchObject({ sample: 25, suggested: 60, change: "raise" });
    expect(await readThresholdSuggestions(leaky, ORG, RETAIL_SETTINGS, NOW, 180)).toEqual(ours);
  });

  it("gives the same report whatever order the signals come in", async () => {
    const { memory, send } = brain();
    await retailHistory(send, ORG);
    // Two lines of one SKU in one sale, and a ticket marked ready twice at the same moment: ties broken the same way every time.
    await piece(send, ORG, "TIE", "2026-10-01T15:00:00.000Z", []);
    await send(ORG, "sale.completed", { saleId: "TIE-S", channel: "store", lines: [{ sku: "TIE", quantity: 1, unitPriceCents: 1 }, { sku: "TIE", quantity: 1, unitPriceCents: 1 }], totalCents: 2, payments: [{ method: "card", amountCents: 2 }] }, "2026-10-05T15:00:00.000Z");
    await repair(send, ORG, "RTIE", "2026-10-01T15:00:00.000Z", null);
    await send(ORG, "repair.status_changed", { ticketId: "RTIE", status: "picked_up" }, "2026-10-02T15:00:00.000Z");
    const reply = await memory.recentSignals(ORG, 10_000, REPLY_KINDS);
    const bench = await memory.recentSignals(ORG, 10_000, BENCH_KINDS);
    const stock = await memory.recentSignals(ORG, 10_000, STOCK_KINDS);
    const shuffle = (list: Signal[]) => list.map((s, i) => [((i * 7919) % 101) + i / 1e6, s] as const).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
    const forward = suggestThresholds({ replySignals: reply, benchSignals: bench, stockSignals: stock, settings: RETAIL_SETTINGS, now: NOW, days: 180 });
    expect(suggestThresholds({ replySignals: reply, benchSignals: shuffle(bench), stockSignals: [...stock].reverse(), settings: RETAIL_SETTINGS, now: NOW, days: 180 })).toEqual(forward);
    expect(suggestThresholds({ replySignals: reply, benchSignals: [...bench].reverse(), stockSignals: shuffle(stock), settings: RETAIL_SETTINGS, now: NOW, days: 180 })).toEqual(forward);
    expect(find(forward, "INVENTORY_AGED_DAYS").sample).toBe(26);
  });
});

describe("measured the way the retail rules measure", () => {
  const FROM = "2026-11-01T00:00:00.000Z";
  const stockOf = (memory: InMemoryStore) => memory.recentSignals(ORG, 10_000, STOCK_KINDS);
  const benchOf = (memory: InMemoryStore) => memory.recentSignals(ORG, 10_000, BENCH_KINDS);
  const sell = (send: Send, sku: string, at: string, quantity = 1) =>
    send(ORG, "sale.completed", { saleId: `${sku}-${at}`, channel: "store", lines: [{ sku, quantity, unitPriceCents: 1 }], totalCents: quantity, payments: [{ method: "card", amountCents: quantity }] }, at);

  it("counts a piece's days in stock from its last sale, or its receipt, to the moment it sells", async () => {
    const { memory, send } = brain();
    // Received October 2nd, sold November 1st (30 days), again November 11th (10 days), and 2 left on hand.
    await piece(send, ORG, "A", "2026-10-02T15:00:00.000Z", [], { quantity: 3 });
    await sell(send, "A", "2026-11-01T15:00:00.000Z");
    await sell(send, "A", "2026-11-11T15:00:00.000Z");
    // Restocked after it sold: the clock still runs from the first receipt and the last sale, as the rule's does.
    await send(ORG, "inventory.received", { sku: "A", title: "Piece A", category: "ring", costCents: 1, retailPriceCents: 1, quantity: 1 }, "2026-11-20T15:00:00.000Z");
    // Sold before the period, then again in it: measured from that earlier sale, which isn't in the sample itself.
    await piece(send, ORG, "B", "2026-08-01T15:00:00.000Z", [], { quantity: 2 });
    await sell(send, "B", "2026-10-01T15:00:00.000Z");
    await sell(send, "B", "2026-11-05T15:00:00.000Z");
    // Sold out: nothing on hand to judge now.
    expect(stockSittings(await stockOf(memory), FROM, NOW)).toEqual([
      { days: 30, sold: true },
      { days: 10, sold: true },
      // A, on hand now: 20 days since it last sold.
      { days: 20, sold: false },
      { days: 35, sold: true },
    ]);
  });

  it("leaves out memo goods and stock it never saw come in, and counts one sale once however many lines it had", async () => {
    const { memory, send } = brain();
    // On memo: sold in the period and some still on hand, but never judged.
    await piece(send, ORG, "MEMO", "2026-10-02T15:00:00.000Z", [40], { onMemo: true, quantity: 2 });
    // Sold before any receipt KaratOS knows of: the rule has no age for it then. Received later, it counts from that sale.
    await sell(send, "LATE", "2026-11-02T15:00:00.000Z");
    await piece(send, ORG, "LATE", "2026-11-03T15:00:00.000Z", [], { quantity: 2 });
    await sell(send, "LATE", "2026-11-10T15:00:00.000Z");
    // Two lines of one SKU in one sale.
    await piece(send, ORG, "PAIR", "2026-11-02T15:00:00.000Z", [], { quantity: 2 });
    await send(ORG, "sale.completed", { saleId: "PAIR-S", channel: "store", lines: [{ sku: "PAIR", quantity: 1, unitPriceCents: 1 }, { sku: "PAIR", quantity: 1, unitPriceCents: 1 }], totalCents: 2, payments: [{ method: "card", amountCents: 2 }] }, "2026-11-06T15:00:00.000Z");
    // Returned after it sold: back on hand, and judged from that sale.
    await piece(send, ORG, "BACK", "2026-11-02T15:00:00.000Z", [3]);
    await send(ORG, "sale.returned", { saleId: "BACK-S0", returnId: "BACK-X", lines: [{ sku: "BACK", quantity: 1, refundCents: 1 }] }, "2026-11-08T15:00:00.000Z");
    // Counted down to nothing: not on hand.
    await piece(send, ORG, "GONE", "2026-11-02T15:00:00.000Z", []);
    await send(ORG, "inventory.adjusted", { sku: "GONE", delta: -1, reason: "damage" }, "2026-11-03T15:00:00.000Z");
    // Received after now: not yet.
    await piece(send, ORG, "NEXT", "2026-12-02T15:00:00.000Z", []);
    expect(stockSittings(await stockOf(memory), FROM, NOW)).toEqual([
      // BACK sold after 3 days, and is back on hand: 26 days since it sold.
      { days: 3, sold: true },
      { days: 26, sold: false },
      // LATE: 7 days since its first receipt, which is less than the 8 since the sale before it. Both sales leave none on hand.
      { days: 7, sold: true },
      { days: 4, sold: true },
    ]);
  });

  it("follows a ready repair to its pickup, and judges a spell that ended otherwise without sampling it", async () => {
    const { memory, send } = brain();
    const status = (id: string, s: string, at: string) => send(ORG, "repair.status_changed", { ticketId: id, status: s }, at);
    await repair(send, ORG, "BACK", "2026-11-01T15:00:00.000Z", null);
    // Ready November 2nd, back to the bench on the 6th, ready again on the 10th, picked up on the 13th.
    await status("BACK", "at_bench", "2026-11-06T15:00:00.000Z");
    await status("BACK", "ready", "2026-11-10T15:00:00.000Z");
    await status("BACK", "picked_up", "2026-11-13T15:00:00.000Z");
    // Marked ready twice: the rule's clock starts again at the second.
    await repair(send, ORG, "TWICE", "2026-11-01T15:00:00.000Z", null);
    await status("TWICE", "ready", "2026-11-12T15:00:00.000Z");
    // Ready before the period: not counted.
    await repair(send, ORG, "OLD", "2026-10-01T15:00:00.000Z", 40);
    // A status with no ticket: the rule never sees it.
    await status("STRAY", "ready", "2026-11-02T15:00:00.000Z");
    // Picked up after now: still waiting now.
    await repair(send, ORG, "SOON", "2026-11-20T15:00:00.000Z", 15);
    expect(readySpells(await benchOf(memory), FROM, NOW)).toEqual([
      { days: 4, pickedUp: false },
      { days: 3, pickedUp: true },
      { days: 10, pickedUp: false },
      { days: 10, pickedUp: false },
      { days: 19, pickedUp: false },
    ]);
  });

  it("follows a custom order through its unfinished stages, ending a spell at the next record of any stage", async () => {
    const { memory, send } = brain();
    const stage = (id: string, s: string, at: string) => send(ORG, "custom_order.stage_changed", { orderId: id, stage: s }, at);
    await customOrder(send, ORG, "A", "2026-11-02T15:00:00.000Z", null);
    await stage("A", "cad", "2026-11-04T15:00:00.000Z");
    // Recorded at cad again: the rule's clock starts again.
    await stage("A", "cad", "2026-11-09T15:00:00.000Z");
    await stage("A", "delivered", "2026-11-10T15:00:00.000Z");
    // Ready, then back for changes: ready isn't judged, the stage after it is.
    await customOrder(send, ORG, "B", "2026-11-02T15:00:00.000Z", null);
    await stage("B", "ready", "2026-11-03T15:00:00.000Z");
    await stage("B", "finishing", "2026-11-20T15:00:00.000Z");
    // Recorded after now: not yet, so finishing is still open.
    await stage("B", "ready", "2026-12-03T15:00:00.000Z");
    // A stage with no order: the rule never sees it.
    await stage("STRAY", "casting", "2026-11-02T15:00:00.000Z");
    // Created before the period: its first stage isn't counted.
    await customOrder(send, ORG, "C", "2026-10-25T15:00:00.000Z", 10);
    expect(customOrderSpells(await benchOf(memory), FROM, NOW)).toEqual([
      { days: 2, ended: true },
      { days: 5, ended: true },
      { days: 1, ended: true },
      { days: 1, ended: true },
      { days: 11, ended: false },
      { days: 1, ended: true },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Clienteling's and finance's day limits

const LIMIT_SETTINGS: ThresholdSettings = { storeHours: HOURS, retailLimits: { vipLapsedDays: 365, invoiceOverdueDays: 30, cashDepositLagDays: 3 } };

/** A customer's profile, saying whether they consented to marketing. */
const profileOf = (send: Send, org: string, id: string, consent = true) => send(org, "customer.profile_updated", { customerId: id, name: `Customer ${id}`, marketingConsent: consent }, "2024-01-01T15:00:00.000Z");
/** A card purchase by a customer. */
const buy = (send: Send, org: string, id: string, saleId: string, at: string, totalCents = 300_000) =>
  send(org, "sale.completed", { saleId, customerId: id, channel: "store", lines: [{ sku: `SKU-${saleId}`, quantity: 1, unitPriceCents: totalCents }], totalCents, payments: [{ method: "card", amountCents: totalCents }] }, at);
/** A consenting VIP who bought at `last`, and `gapDays` before that. */
async function vip(send: Send, org: string, id: string, last: string, gapDays: number) {
  await profileOf(send, org, id);
  await buy(send, org, id, `${id}-1`, plus(last, -gapDays * DAY));
  await buy(send, org, id, `${id}-2`, last);
}
/** An invoice the books show owed, due on `due`, then paid `lateDays` after it, or not yet. */
async function bill(send: Send, org: string, id: string, due: string, lateDays: number | null, extra: Record<string, unknown> = {}) {
  const base = { invoiceId: id, dueDate: due, totalCents: 90_000, currency: "USD", ...extra };
  await send(org, "accounting.invoice_updated", { ...base, balanceCents: 90_000, status: "open" }, plus(`${due}T15:00:00.000Z`, -20 * DAY));
  if (lateDays !== null) await send(org, "accounting.invoice_updated", { ...base, balanceCents: 0, status: "paid" }, plus(`${due}T15:00:00.000Z`, lateDays * DAY));
}
/** A cash sale at `at`, and the cash deposit the bank recorded `lagDays` later, or none yet. */
async function cash(send: Send, org: string, id: string, at: string, lagDays: number | null) {
  await send(org, "sale.completed", { saleId: id, channel: "store", lines: [{ sku: `SKU-${id}`, quantity: 1, unitPriceCents: 40_000 }], totalCents: 40_000, payments: [{ method: "cash", amountCents: 40_000 }] }, at);
  if (lagDays !== null) await send(org, "bank.transaction_imported", { transactionId: `dep-${id}`, accountId: "acct-ops", amountCents: 40_000, description: "Cash deposit", category: "cash_deposit" }, plus(at, lagDays * DAY));
}
const iso = (day: string) => `${day}T15:00:00.000Z`;
const addDay = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/**
 * 25 consenting VIPs whose last two purchases were 60 days apart (20 of them), 120 (3) and 300 (2), the later one
 * from September 1st; 25 invoices paid 5 days late (20), 20 (3) and 60 (2), and one owed since October 1st;
 * 25 cash sales deposited after 1 day (20), 2 (3) and 5 (2), and one 2 days ago not deposited yet.
 */
async function limitHistory(send: Send, org: string) {
  const gaps = [...Array(20).fill(60), ...Array(3).fill(120), ...Array(2).fill(300)] as number[];
  for (const [i, days] of gaps.entries()) await vip(send, org, `V${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), days);
  const late = [...Array(20).fill(5), ...Array(3).fill(20), ...Array(2).fill(60)] as number[];
  for (const [i, days] of late.entries()) await bill(send, org, `I${i}`, addDay("2026-07-01", i * 3), days);
  await bill(send, org, "IOPEN", "2026-10-01", null);
  const lags = [...Array(20).fill(1), ...Array(3).fill(2), ...Array(2).fill(5)] as number[];
  for (const [i, days] of lags.entries()) await cash(send, org, `C${i}`, plus("2026-06-10T15:00:00.000Z", i * 6 * DAY), days);
  await cash(send, org, "COPEN", "2026-11-29T22:00:00.000Z", null);
}

describe("threshold suggestions for clienteling's and finance's day limits", () => {
  it("suggests the lapsed-VIP, overdue and deposit-lag limits from their own percentiles, with the evidence", async () => {
    const { memory, send } = brain();
    await limitHistory(send, ORG);
    const report = await readThresholdSuggestions(memory, ORG, LIMIT_SETTINGS, NOW, 180);

    expect(find(report, "VIP_LAPSED_DAYS")).toEqual({
      setting: "VIP_LAPSED_DAYS",
      unit: "days",
      current: 365,
      suggested: 120,
      change: "lower",
      sample: 25,
      minimumSample: 20,
      confidence: "low",
      distribution: { median: 60, p90: 120, max: 300 },
      // At 365 days: none. At 120: the 5 gaps of 120 days or more; each VIP's 91 days since September 1st is under both.
      wouldRaise: { current: 0, suggested: 5, of: 50, what: "gaps between VIP purchases, and VIPs' days since their last" },
      basis: expect.stringMatching(/^Whole days between one purchase and the next by a customer the lapsed-VIP rule treats as a VIP.*from 30 to 1825 days\.$/),
    });

    expect(find(report, "INVOICE_OVERDUE_DAYS")).toEqual({
      setting: "INVOICE_OVERDUE_DAYS",
      unit: "days",
      current: 30,
      suggested: 20,
      change: "lower",
      sample: 25,
      minimumSample: 20,
      confidence: "low",
      distribution: { median: 5, p90: 20, max: 60 },
      // At 30: the 2 paid 60 days late and the one owed 61 days now. At 20: the 3 paid 20 days late too.
      wouldRaise: { current: 3, suggested: 6, of: 26, what: "US dollar invoices due in the period" },
      basis: expect.stringMatching(/^Whole calendar days past its due date a US dollar invoice was paid, 0 when paid by then.*at least 1 day\.$/),
    });

    expect(find(report, "CASH_DEPOSIT_LAG_DAYS")).toEqual({
      setting: "CASH_DEPOSIT_LAG_DAYS",
      unit: "days",
      current: 3,
      suggested: 2,
      change: "lower",
      sample: 25,
      minimumSample: 20,
      confidence: "low",
      distribution: { median: 1, p90: 2, max: 5 },
      // At 3: the 2 deposited after 5 days. At 2: the 3 after 2 days, and the sale 2 days ago not deposited yet.
      wouldRaise: { current: 2, suggested: 6, of: 26, what: "cash sales in the period" },
      basis: expect.stringMatching(/^Whole days from a cash sale to the first cash deposit the bank recorded after it.*from 1 to 14 days\.$/),
    });
  });

  it("judges against the instance's own limits, not the defaults", async () => {
    const { memory, send } = brain();
    await limitHistory(send, ORG);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, retailLimits: { vipLapsedDays: 90, invoiceOverdueDays: 10, cashDepositLagDays: 1 } }, NOW, 180);
    // At 90 days: the 5 long gaps and all 25 VIPs 91 days since September 1st. At 10: the 5 paid 20 or 60 late, and the one owed.
    expect(find(report, "VIP_LAPSED_DAYS")).toMatchObject({ current: 90, suggested: 120, change: "raise", wouldRaise: { current: 30, suggested: 5 } });
    expect(find(report, "INVOICE_OVERDUE_DAYS")).toMatchObject({ current: 10, suggested: 20, change: "raise", wouldRaise: { current: 6, suggested: 6 } });
    // At 1 day: every sale deposited after a day or more, and the one 2 days ago.
    expect(find(report, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ current: 1, suggested: 2, change: "raise", wouldRaise: { current: 26, suggested: 6 } });
  });

  it("makes no suggestion for the limits that are a choice", async () => {
    const { memory, send } = brain();
    await limitHistory(send, ORG);
    const settings = (await readThresholdSuggestions(memory, ORG, LIMIT_SETTINGS, NOW, 180)).suggestions.map((s) => s.setting);
    for (const choice of ["MISSED_CALL_DAYS", "OCCASION_LEAD_DAYS", "MEMO_WARNING_DAYS", "REPAIR_UNCLAIMED_DAYS"]) expect(settings).not.toContain(choice);
  });

  it("uses the defaults when the instance sets nothing, and never suggests from too little", async () => {
    const { memory, send } = brain();
    for (let i = 0; i < 19; i++) await vip(send, ORG, `F${i}`, plus("2026-10-01T15:00:00.000Z", i * HOUR), 40);
    for (let i = 0; i < 19; i++) await bill(send, ORG, `FI${i}`, "2026-10-01", 4);
    // Four days apart, so each sale's own deposit is the first after it.
    for (let i = 0; i < 19; i++) await cash(send, ORG, `FC${i}`, plus("2026-07-01T15:00:00.000Z", i * 4 * DAY), 3);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(report, "VIP_LAPSED_DAYS")).toMatchObject({ current: 365, suggested: null, change: null, confidence: null, sample: 19, distribution: { median: 40, p90: 40, max: 40 } });
    expect(find(report, "VIP_LAPSED_DAYS").reason).toBe(`only 19 gaps between VIP purchases in the period; at least ${THRESHOLD_MIN_SAMPLE} are needed before a suggestion means anything`);
    expect(find(report, "INVOICE_OVERDUE_DAYS")).toMatchObject({ current: 30, suggested: null, sample: 19 });
    expect(find(report, "INVOICE_OVERDUE_DAYS").reason).toMatch(/^only 19 invoices paid after the books showed them owed in the period/);
    expect(find(report, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ current: 3, suggested: null, sample: 19 });
    expect(find(report, "CASH_DEPOSIT_LAG_DAYS").reason).toMatch(/^only 19 cash sales followed by a cash deposit in the period/);

    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(empty, "VIP_LAPSED_DAYS").reason).toBe("there are no gaps between VIP purchases in the period, so there is nothing to suggest from");
    expect(find(empty, "INVOICE_OVERDUE_DAYS")).toMatchObject({ current: 30, sample: 0, distribution: null, wouldRaise: { current: 0, suggested: null, of: 0 } });
    expect(find(empty, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ current: 3, sample: 0, distribution: null });

    // One more of each is enough.
    await vip(send, ORG, "F19", plus("2026-10-01T15:00:00.000Z", 19 * HOUR), 40);
    await bill(send, ORG, "FI19", "2026-10-01", 4);
    await cash(send, ORG, "FC19", plus("2026-07-01T15:00:00.000Z", 19 * 4 * DAY), 3);
    const enough = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(enough, "VIP_LAPSED_DAYS")).toMatchObject({ suggested: 40, change: "lower", confidence: "low" });
    expect(find(enough, "INVOICE_OVERDUE_DAYS")).toMatchObject({ suggested: 4, change: "lower", confidence: "low" });
    expect(find(enough, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ suggested: 3, change: "keep", confidence: "low" });
  });

  it("keeps each suggestion inside its setting's bounds", async () => {
    // Back the next day, paid early, deposited the same day: never below the settings' minimums.
    const fast = brain();
    for (let i = 0; i < 20; i++) await vip(fast.send, ORG, `Q${i}`, plus("2026-11-02T15:00:00.000Z", i * HOUR), 1);
    for (let i = 0; i < 20; i++) await bill(fast.send, ORG, `QI${i}`, "2026-11-10", -5);
    for (let i = 0; i < 20; i++) await cash(fast.send, ORG, `QC${i}`, plus("2026-11-02T15:00:00.000Z", i * HOUR), 0.1);
    const quick = await readThresholdSuggestions(fast.memory, ORG, { storeHours: HOURS }, NOW, 60);
    expect(find(quick, "VIP_LAPSED_DAYS")).toMatchObject({ suggested: 30, distribution: { max: 1 } });
    expect(find(quick, "INVOICE_OVERDUE_DAYS")).toMatchObject({ suggested: 1, distribution: { max: 0 } });
    expect(find(quick, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ suggested: 1, distribution: { max: 0 } });

    // Six years between purchases, a year and more to pay, three weeks to the bank: never above the maximums.
    const slow = brain();
    for (let i = 0; i < 20; i++) await vip(slow.send, ORG, `Z${i}`, plus("2026-11-02T15:00:00.000Z", i * HOUR), 2190);
    for (let i = 0; i < 20; i++) await bill(slow.send, ORG, `ZI${i}`, "2025-10-01", 400);
    for (let i = 0; i < 20; i++) await cash(slow.send, ORG, `ZC${i}`, plus("2025-06-01T15:00:00.000Z", i * 22 * DAY), 21);
    const long = await readThresholdSuggestions(slow.memory, ORG, { storeHours: HOURS }, NOW, 730);
    expect(find(long, "VIP_LAPSED_DAYS")).toMatchObject({ suggested: 1825, distribution: { p90: 2190 } });
    expect(find(long, "INVOICE_OVERDUE_DAYS")).toMatchObject({ suggested: 365, distribution: { p90: 400 } });
    expect(find(long, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ suggested: 14, distribution: { p90: 21 } });
  });

  it("reads only the organization's own history", async () => {
    const { memory, send } = brain();
    await limitHistory(send, ORG);
    // Another store whose VIPs come back every 200 days, whose customers pay 45 days late and whose cash takes 4 days to the bank.
    for (let i = 0; i < 30; i++) await vip(send, OTHER, `O${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), 200);
    for (let i = 0; i < 30; i++) await bill(send, OTHER, `OI${i}`, "2026-08-01", 45);
    for (let i = 0; i < 30; i++) await cash(send, OTHER, `OC${i}`, plus("2026-06-10T15:00:00.000Z", i * 5 * DAY), 4);

    const ours = await readThresholdSuggestions(memory, ORG, LIMIT_SETTINGS, NOW, 180);
    const alone = brain();
    await limitHistory(alone.send, ORG);
    expect(ours).toEqual(await readThresholdSuggestions(alone.memory, ORG, LIMIT_SETTINGS, NOW, 180));

    const theirs = await readThresholdSuggestions(memory, OTHER, LIMIT_SETTINGS, NOW, 180);
    expect(find(theirs, "VIP_LAPSED_DAYS")).toMatchObject({ sample: 30, suggested: 200 });
    expect(find(theirs, "INVOICE_OVERDUE_DAYS")).toMatchObject({ sample: 30, suggested: 45 });
    expect(find(theirs, "CASH_DEPOSIT_LAG_DAYS")).toMatchObject({ sample: 30, suggested: 4 });

    // A store that hands back another organization's signals anyway has them dropped.
    // Events are read from the store itself (pairings read the customers' sales from them).
    const leaky = { eventsBetween: memory.eventsBetween.bind(memory), recentSignals: async (_org: string, limit: number, kinds?: readonly string[]) => memory.recentSignals(OTHER, limit, kinds).then(async (o) => [...o, ...(await memory.recentSignals(ORG, limit, kinds))]) };
    expect(await readThresholdSuggestions(leaky, ORG, LIMIT_SETTINGS, NOW, 180)).toEqual(ours);
  });

  it("gives the same report whatever order the signals come in", async () => {
    const { memory, send } = brain();
    await limitHistory(send, ORG);
    const read = (kinds: readonly string[]) => memory.recentSignals(ORG, 10_000, kinds);
    const [reply, bench, stock, customers, finance] = await Promise.all([read(REPLY_KINDS), read(BENCH_KINDS), read(STOCK_KINDS), read(CUSTOMER_KINDS), read(FINANCE_KINDS)]);
    const shuffle = (list: Signal[]) => list.map((s, i) => [((i * 7919) % 101) + i / 1e6, s] as const).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
    const input = { replySignals: reply, benchSignals: bench, stockSignals: stock, settings: LIMIT_SETTINGS, now: NOW, days: 180 };
    const forward = suggestThresholds({ ...input, customerSignals: customers, financeSignals: finance });
    expect(suggestThresholds({ ...input, customerSignals: shuffle(customers), financeSignals: [...finance].reverse() })).toEqual(forward);
    expect(suggestThresholds({ ...input, customerSignals: [...customers].reverse(), financeSignals: shuffle(finance) })).toEqual(forward);
    expect(find(forward, "VIP_LAPSED_DAYS").sample).toBe(25);
  });
});

describe("measured the way the clienteling and finance rules measure", () => {
  const FROM = "2026-11-01T00:00:00.000Z";
  const PERIOD = { startDay: "2026-11-01", endDay: "2026-12-01" };
  const customersOf = (memory: InMemoryStore) => memory.recentSignals(ORG, 10_000, CUSTOMER_KINDS);
  const financeOf = (memory: InMemoryStore) => memory.recentSignals(ORG, 10_000, FINANCE_KINDS);

  it("follows only the VIPs the rule would judge, one gap per purchase moment, by the period of the purchase that ends it", async () => {
    const { memory, send } = brain();
    // A VIP across three purchases: the first gap ended before the period, the second in it.
    await profileOf(send, ORG, "A");
    await buy(send, ORG, "A", "A1", "2026-08-01T15:00:00.000Z");
    await buy(send, ORG, "A", "A2", "2026-10-01T15:00:00.000Z");
    await buy(send, ORG, "A", "A3", "2026-11-11T15:00:00.000Z");
    // Two sales at one moment are one purchase moment, and together make a VIP of a $2,500-a-sale customer.
    await profileOf(send, ORG, "B");
    await buy(send, ORG, "B", "B1", "2026-11-05T15:00:00.000Z", 250_000);
    await buy(send, ORG, "B", "B2", "2026-11-05T15:00:00.000Z", 250_000);
    // Under $5,000 in all, or no consent: the rule never raises them, so they aren't measured.
    await profileOf(send, ORG, "SMALL");
    await buy(send, ORG, "SMALL", "S1", "2026-10-01T15:00:00.000Z", 200_000);
    await buy(send, ORG, "SMALL", "S2", "2026-11-11T15:00:00.000Z", 200_000);
    await profileOf(send, ORG, "NOPE", false);
    await buy(send, ORG, "NOPE", "N1", "2026-10-01T15:00:00.000Z");
    await buy(send, ORG, "NOPE", "N2", "2026-11-11T15:00:00.000Z");
    // A customer who withdrew consent later is left out too, as the rule reads the latest profile.
    await profileOf(send, ORG, "WITHDREW");
    await send(ORG, "customer.profile_updated", { customerId: "WITHDREW", name: "Customer WITHDREW", marketingConsent: false }, "2026-06-01T15:00:00.000Z");
    await buy(send, ORG, "WITHDREW", "W1", "2026-10-01T15:00:00.000Z");
    await buy(send, ORG, "WITHDREW", "W2", "2026-11-11T15:00:00.000Z");
    // A purchase after now isn't seen yet.
    await buy(send, ORG, "A", "A4", "2026-12-05T15:00:00.000Z");
    expect(vipGaps(await customersOf(memory), FROM, NOW)).toEqual([
      { days: 41, ended: true },
      { days: 20, ended: false },
      { days: 26, ended: false },
    ]);
  });

  it("follows an invoice from owed to paid, and leaves out what the rule leaves out", async () => {
    const { memory, send } = brain();
    const update = (id: string, at: string, fields: Record<string, unknown>) => send(ORG, "accounting.invoice_updated", { invoiceId: id, totalCents: 90_000, currency: "USD", ...fields }, at);
    // Paid 12 days late, by a nil balance with no status.
    await update("NIL", iso("2026-10-20"), { dueDate: "2026-11-05", balanceCents: 90_000 });
    await update("NIL", iso("2026-11-17"), { dueDate: "2026-11-05", balanceCents: 0 });
    // Paid early: 0 days.
    await bill(send, ORG, "EARLY", "2026-11-20", -3);
    // Paid in part, then in full: from its due date to the record that showed it paid.
    await update("PART", iso("2026-10-20"), { dueDate: "2026-11-02", balanceCents: 90_000 });
    await update("PART", iso("2026-11-09"), { dueDate: "2026-11-02", balanceCents: 30_000 });
    await update("PART", iso("2026-11-16"), { dueDate: "2026-11-02", balanceCents: 0, status: "paid" });
    // Still owed: counted to now.
    await bill(send, ORG, "OWED", "2026-11-10", null);
    // First seen paid: when it was paid isn't known.
    await update("CASHSALE", iso("2026-11-10"), { dueDate: "2026-11-10", balanceCents: 0, status: "paid" });
    // Voided, deleted, in another currency, or with a due date that doesn't read: the rule never raises them.
    await bill(send, ORG, "VOID", "2026-11-03", null);
    await update("VOID", iso("2026-11-20"), { dueDate: "2026-11-03", balanceCents: 90_000, status: "voided" });
    await bill(send, ORG, "GONE", "2026-11-03", null);
    await send(ORG, "accounting.record_deleted", { recordId: "GONE", entity: "invoice" }, iso("2026-11-20"));
    await bill(send, ORG, "EURO", "2026-11-03", 50, { currency: "EUR" });
    await update("ODD", iso("2026-10-20"), { dueDate: "soon", balanceCents: 90_000 });
    await update("ODD", iso("2026-11-20"), { dueDate: "soon", balanceCents: 0 });
    // Due before the period, or paid after now.
    await bill(send, ORG, "BEFORE", "2026-10-20", 20);
    await update("LATER", iso("2026-10-20"), { dueDate: "2026-11-25", balanceCents: 90_000 });
    await update("LATER", iso("2026-12-04"), { dueDate: "2026-11-25", balanceCents: 0 });
    // Owed, but the latest record has no balance: the rule doesn't count it as owed.
    await update("BLANK", iso("2026-10-20"), { dueDate: "2026-11-04", balanceCents: 90_000 });
    await update("BLANK", iso("2026-11-06"), { dueDate: "2026-11-04", balanceCents: null });
    expect(invoiceLateness(await financeOf(memory), NOW, PERIOD)).toEqual([
      { days: 0, paid: true },
      { days: 6, paid: false },
      { days: 12, paid: true },
      { days: 21, paid: false },
      { days: 14, paid: true },
    ]);
  });

  it("takes invoices due on the period's first and last days, and leaves out one deleted before it was paid or due on no real day", async () => {
    const { memory, send } = brain();
    const update = (id: string, at: string, fields: Record<string, unknown>) => send(ORG, "accounting.invoice_updated", { invoiceId: id, totalCents: 90_000, currency: "USD", ...fields }, at);
    await bill(send, ORG, "FIRST", "2026-11-01", 3);
    await bill(send, ORG, "LAST", "2026-12-01", null);
    // Deleted from the books, then seen again as paid: the rule dropped it when it was deleted, so it isn't a payment.
    await bill(send, ORG, "REVIVED", "2026-11-05", null);
    await send(ORG, "accounting.record_deleted", { recordId: "REVIVED", entity: "invoice" }, iso("2026-11-08"));
    await update("REVIVED", iso("2026-11-20"), { dueDate: "2026-11-05", balanceCents: 0, status: "paid" });
    // A due date that only looks like a day in the period.
    await update("ODDER", iso("2026-10-20"), { dueDate: "2026-11-15th", balanceCents: 90_000 });
    await update("ODDER", iso("2026-11-20"), { dueDate: "2026-11-15th", balanceCents: 0 });
    expect(invoiceLateness(await financeOf(memory), NOW, PERIOD)).toEqual([
      { days: 3, paid: true },
      { days: 0, paid: false },
    ]);
  });

  it("counts a deposit recorded at the very moment of the sale as the same day", async () => {
    const { memory, send } = brain();
    await cash(send, ORG, "SAME", "2026-11-10T15:00:00.000Z", 0);
    expect(cashDepositLags(await financeOf(memory), FROM, NOW)).toEqual([{ days: 0, deposited: true }]);
  });

  it("follows each cash sale to the next cash deposit, and only cash deposits", async () => {
    const { memory, send } = brain();
    const bank = (id: string, at: string, amountCents: number, category: string) =>
      send(ORG, "bank.transaction_imported", { transactionId: id, accountId: "acct-ops", amountCents, description: "Bank", category }, at);
    await bank("EARLIER", "2026-11-02T12:00:00.000Z", 40_000, "cash_deposit");
    await cash(send, ORG, "A", "2026-11-02T15:00:00.000Z", null);
    await cash(send, ORG, "B", "2026-11-03T15:00:00.000Z", null);
    // A card settlement and a withdrawal labelled as a cash deposit aren't the cash reaching the bank.
    await bank("CARD", "2026-11-04T15:00:00.000Z", 40_000, "card_settlement");
    await bank("BACK", "2026-11-05T15:00:00.000Z", -40_000, "cash_deposit");
    await bank("DEP", "2026-11-06T16:00:00.000Z", 80_000, "cash_deposit");
    // Not deposited yet; and one before the period.
    await cash(send, ORG, "C", "2026-11-28T15:00:00.000Z", null);
    await cash(send, ORG, "OLD", "2026-10-28T15:00:00.000Z", 2);
    // A deposit after now isn't seen yet.
    await bank("LATER", "2026-12-03T15:00:00.000Z", 40_000, "cash_deposit");
    expect(cashDepositLags(await financeOf(memory), FROM, NOW)).toEqual([
      { days: 4, deposited: true },
      { days: 3, deposited: true },
      { days: 3, deposited: false },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Custom orders' at-risk lead

const DAY_MS = 86_400_000;
const dayOf = (iso: string) => iso.slice(0, 10);
/**
 * A custom order taken at `at`, due 40 days later, that went to setting the next day and reached finishing `left`
 * calendar days before its due date (negative after it), then ready the day after; or stayed in setting (null).
 */
async function dueOrder(send: Send, org: string, id: string, at: string, left: number | null, due = dayOf(plus(at, 40 * DAY_MS))) {
  await send(org, "custom_order.created", { orderId: id, customerId: `pos:customer:${id}`, description: "Pendant", quotedCents: 120_000, dueBy: due }, at);
  await send(org, "custom_order.stage_changed", { orderId: id, stage: "setting" }, plus(at, DAY_MS));
  if (left === null) return;
  const finishing = plus(`${due}T15:00:00.000Z`, -left * DAY_MS);
  await send(org, "custom_order.stage_changed", { orderId: id, stage: "finishing" }, finishing);
  await send(org, "custom_order.stage_changed", { orderId: id, stage: "ready" }, plus(finishing, DAY_MS));
}

/**
 * 25 orders that reached finishing (20 of them 10 days before their due date, 3 of them 4 days before, 2 of them 2 days
 * after), one in setting now with 5 days left, and one cancelled.
 */
async function dueHistory(send: Send, org: string) {
  const left = [...Array(20).fill(10), ...Array(3).fill(4), ...Array(2).fill(-2)] as number[];
  for (const [i, l] of left.entries()) await dueOrder(send, org, `D${i}`, plus("2026-09-01T15:00:00.000Z", i * DAY_MS), l);
  await dueOrder(send, org, "DOPEN", "2026-11-20T15:00:00.000Z", null, "2026-12-06");
  await dueOrder(send, org, "DGONE", "2026-11-20T15:00:00.000Z", null, "2026-12-03");
  await send(org, "custom_order.stage_changed", { orderId: "DGONE", stage: "cancelled" }, "2026-11-25T15:00:00.000Z");
}

describe("threshold suggestions for custom orders' at-risk lead", () => {
  const AT_RISK: ThresholdSettings = { storeHours: HOURS, retailLimits: { customOrderAtRiskDays: 7 } };

  it("suggests the lead from the orders that reached finishing latest, with the evidence", async () => {
    const { memory, send } = brain();
    await dueHistory(send, ORG);
    const report = await readThresholdSuggestions(memory, ORG, AT_RISK, NOW, 180);
    expect(THRESHOLD_LOW_PERCENTILE).toBe(0.1);
    expect(find(report, "CUSTOM_ORDER_AT_RISK_DAYS")).toEqual({
      setting: "CUSTOM_ORDER_AT_RISK_DAYS",
      unit: "days",
      current: 7,
      suggested: 4,
      change: "lower",
      sample: 25,
      minimumSample: 20,
      confidence: "low",
      // The 10th percentile is the third-latest of 25: 4 days before the due date.
      distribution: { median: 10, p90: 10, max: 10, p10: 4 },
      // At 7 days: the 5 that reached finishing 4 days before or after their due date, and the open order with 5 days left.
      // At 4: the same 5, but not the open order yet.
      wouldRaise: { current: 6, suggested: 5, of: 26, what: "custom orders taken in the period" },
      basis: expect.stringMatching(/^Calendar days before its due date that a custom order first reached finishing, ready or delivered.*10th percentile.*from 1 to 90 days\.$/),
    });
    // The other settings' distributions carry no 10th percentile.
    expect(find(report, "CUSTOM_ORDER_STALLED_DAYS").distribution).not.toHaveProperty("p10");
  });

  it("judges against the instance's own lead, and the default without one", async () => {
    const { memory, send } = brain();
    await dueHistory(send, ORG);
    const wide = find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, retailLimits: { customOrderAtRiskDays: 10 } }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS");
    expect(wide).toMatchObject({ current: 10, suggested: 4, change: "lower", wouldRaise: { current: 26, suggested: 5, of: 26 } });
    const plain = find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS");
    expect(plain).toMatchObject({ current: 7, wouldRaise: { current: 6 } });
    const tight = find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS, retailLimits: { customOrderAtRiskDays: 3 } }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS");
    expect(tight).toMatchObject({ current: 3, suggested: 4, change: "raise", wouldRaise: { current: 2, suggested: 5 } });
  });

  it("never suggests from too little, and says why", async () => {
    const { memory, send } = brain();
    for (let i = 0; i < 19; i++) await dueOrder(send, ORG, `F${i}`, plus("2026-09-01T15:00:00.000Z", i * DAY_MS), 6);
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180);
    expect(find(report, "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ current: 7, suggested: null, change: null, confidence: null, sample: 19, distribution: { median: 6, p10: 6 } });
    expect(find(report, "CUSTOM_ORDER_AT_RISK_DAYS").reason).toBe(
      `only 19 custom orders that reached finishing in the period; at least ${THRESHOLD_MIN_SAMPLE} are needed before a suggestion means anything`,
    );
    const empty = find(await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: HOURS }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS");
    expect(empty).toMatchObject({ suggested: null, sample: 0, distribution: null, wouldRaise: { current: 0, suggested: null, of: 0 } });
    expect(empty.reason).toBe("there are no custom orders that reached finishing in the period, so there is nothing to suggest from");

    await dueOrder(send, ORG, "F19", "2026-09-01T15:00:00.000Z", 6);
    expect(find(await readThresholdSuggestions(memory, ORG, { storeHours: HOURS }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ suggested: 6, change: "lower", confidence: "low" });
  });

  it("keeps the suggestion inside the setting's 1 to 90 days", async () => {
    const early = brain();
    for (let i = 0; i < 20; i++) await dueOrder(early.send, ORG, `E${i}`, plus("2026-06-10T15:00:00.000Z", i * HOUR), 120, "2026-11-20");
    expect(find(await readThresholdSuggestions(early.memory, ORG, { storeHours: HOURS }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ suggested: 90, change: "raise", distribution: { p10: 120 } });
    const late = brain();
    for (let i = 0; i < 20; i++) await dueOrder(late.send, ORG, `L${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), -5);
    expect(find(await readThresholdSuggestions(late.memory, ORG, { storeHours: HOURS }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ suggested: 1, change: "lower", distribution: { p10: -5 } });
    const sameDay = brain();
    for (let i = 0; i < 20; i++) await dueOrder(sameDay.send, ORG, `S${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), 0);
    expect(find(await readThresholdSuggestions(sameDay.memory, ORG, { storeHours: HOURS }, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ suggested: 1, distribution: { p10: 0 } });
  });

  it("reads only the organization's own history", async () => {
    const { memory, send } = brain();
    await dueHistory(send, ORG);
    // Another store whose orders all reach finishing 20 days ahead, in the same database.
    for (let i = 0; i < 30; i++) await dueOrder(send, OTHER, `O${i}`, plus("2026-09-01T15:00:00.000Z", i * HOUR), 20);
    const ours = await readThresholdSuggestions(memory, ORG, AT_RISK, NOW, 180);
    const alone = brain();
    await dueHistory(alone.send, ORG);
    expect(ours).toEqual(await readThresholdSuggestions(alone.memory, ORG, AT_RISK, NOW, 180));
    expect(find(await readThresholdSuggestions(memory, OTHER, AT_RISK, NOW, 180), "CUSTOM_ORDER_AT_RISK_DAYS")).toMatchObject({ sample: 30, suggested: 20, change: "raise" });
    const leaky = { recentSignals: async (_org: string, limit: number, kinds?: readonly string[]) => memory.recentSignals(OTHER, limit, kinds).then(async (o) => [...o, ...(await memory.recentSignals(ORG, limit, kinds))]) };
    expect(await readThresholdSuggestions(leaky, ORG, AT_RISK, NOW, 180)).toEqual(ours);
  });

  it("gives the same report whatever order the signals come in", async () => {
    const { memory, send } = brain();
    await dueHistory(send, ORG);
    const bench = await memory.recentSignals(ORG, 10_000, BENCH_KINDS);
    const shuffle = (list: Signal[]) => list.map((s, i) => [((i * 7919) % 101) + i / 1e6, s] as const).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
    const input = { replySignals: [], stockSignals: [], settings: AT_RISK, now: NOW, days: 180 };
    const forward = suggestThresholds({ ...input, benchSignals: bench });
    expect(suggestThresholds({ ...input, benchSignals: shuffle(bench) })).toEqual(forward);
    expect(suggestThresholds({ ...input, benchSignals: [...bench].reverse() })).toEqual(forward);
    expect(find(forward, "CUSTOM_ORDER_AT_RISK_DAYS").sample).toBe(25);
  });
});

describe("measured the way the at-risk rule measures", () => {
  const FROM = "2026-11-01T00:00:00.000Z";
  const benchOf = (memory: InMemoryStore) => memory.recentSignals(ORG, 10_000, BENCH_KINDS);

  it("counts calendar days left on the day an order first reached finishing, ready or delivered, or left now", async () => {
    const { memory, send } = brain();
    const stage = (id: string, s: string, at: string) => send(ORG, "custom_order.stage_changed", { orderId: id, stage: s }, at);
    const create = (id: string, at: string, dueBy: string) => send(ORG, "custom_order.created", { orderId: id, customerId: `pos:customer:${id}`, description: "Ring", quotedCents: 90_000, dueBy }, at);
    // Reached finishing late in the evening, 3 calendar days before its due date, then went back to setting: the first time counts.
    await create("A", "2026-11-02T15:00:00.000Z", "2026-11-20");
    await stage("A", "finishing", "2026-11-17T23:30:00.000Z");
    await stage("A", "setting", "2026-11-18T15:00:00.000Z");
    // Straight to ready, 2 days after its due date.
    await create("B", "2026-11-02T15:00:00.000Z", "2026-11-10");
    await stage("B", "ready", "2026-11-12T15:00:00.000Z");
    // Delivered without a ready record, on its due date.
    await create("C", "2026-11-02T15:00:00.000Z", "2026-11-15");
    await stage("C", "delivered", "2026-11-15T15:00:00.000Z");
    // Its due date moved: the latest is the one the rule reads. Still in design, with 9 days left today.
    await create("D", "2026-11-03T15:00:00.000Z", "2026-11-28");
    await create("D", "2026-11-05T15:00:00.000Z", "2026-12-10");
    // Past due and still in casting: -6 days.
    await create("E", "2026-11-03T15:00:00.000Z", "2026-11-25");
    await stage("E", "casting", "2026-11-04T15:00:00.000Z");
    // Reaches finishing only after now: still open, 4 days left.
    await create("F", "2026-11-03T15:00:00.000Z", "2026-12-05");
    await stage("F", "finishing", "2026-12-02T15:00:00.000Z");
    // Cancelled: the rule no longer judges it, so it is left out, even after reaching finishing.
    await create("G", "2026-11-03T15:00:00.000Z", "2026-11-20");
    await stage("G", "finishing", "2026-11-10T15:00:00.000Z");
    await stage("G", "cancelled", "2026-11-12T15:00:00.000Z");
    // Taken before the period, or after now: not in it.
    await create("H", "2026-10-30T15:00:00.000Z", "2026-11-20");
    await create("I", "2026-12-02T15:00:00.000Z", "2026-12-20");
    // A stage with no order: the rule never sees it.
    await stage("STRAY", "finishing", "2026-11-05T15:00:00.000Z");
    // Taken before the period, with its due date changed in it: still taken before.
    await create("J", "2026-10-28T15:00:00.000Z", "2026-11-20");
    await create("J", "2026-11-06T15:00:00.000Z", "2026-11-22");
    // Cancelled, then taken up again in casting: cancelling isn't reaching finishing, so it is judged by its 2 days left.
    await create("K", "2026-11-03T15:00:00.000Z", "2026-12-03");
    await stage("K", "cancelled", "2026-11-06T15:00:00.000Z");
    await stage("K", "casting", "2026-11-08T15:00:00.000Z");
    expect(customOrderSlack(await benchOf(memory), FROM, NOW)).toEqual([
      { days: 3, reached: true },
      { days: -2, reached: true },
      { days: 0, reached: true },
      { days: 9, reached: false },
      { days: -6, reached: false },
      { days: 4, reached: false },
      { days: 2, reached: false },
    ]);
  });

  it("leaves out an order whose due date it can't read, or with no stage", () => {
    const signal = (id: string, kind: string, value: Record<string, unknown>, observedAt: string): Signal =>
      ({ id, organizationId: ORG, kind, subject: { kind: "custom_order", id: "X" }, value, confidence: 1, derivedFromEventIds: [id], observedAt }) as Signal;
    const stage = signal("s1", "custom.stage", { stage: "design" }, "2026-11-02T15:00:00.000Z");
    expect(customOrderSlack([signal("o1", "custom.order", { orderId: "X" }, "2026-11-02T15:00:00.000Z"), stage], FROM, NOW)).toEqual([]);
    expect(customOrderSlack([signal("o1", "custom.order", { orderId: "X", dueBy: "soon" }, "2026-11-02T15:00:00.000Z"), stage], FROM, NOW)).toEqual([]);
    expect(customOrderSlack([signal("o1", "custom.order", { orderId: "X", dueBy: "2026-12-04" }, "2026-11-02T15:00:00.000Z"), stage], FROM, NOW)).toEqual([{ days: 3, reached: false }]);
    // An order record with no stage record: the rule never judges it.
    expect(customOrderSlack([signal("o1", "custom.order", { orderId: "X", dueBy: "2026-12-04" }, "2026-11-02T15:00:00.000Z")], FROM, NOW)).toEqual([]);
  });
});
