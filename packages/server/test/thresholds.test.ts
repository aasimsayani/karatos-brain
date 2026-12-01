import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryStore, type Signal } from "@karatos/core";
import { dayBounds, storeHours } from "@karatos/retail";
import {
  BENCH_KINDS,
  confidenceFor,
  createBrainApp,
  createInstancePipeline,
  percentile,
  benchStints,
  metalLosses,
  readThresholdSuggestions,
  replyWaits,
  REPLY_KINDS,
  suggestThresholds,
  SUPPORT_KEY_REFUSAL,
  THRESHOLD_MIN_SAMPLE,
  THRESHOLD_SIGNAL_LIMIT,
  thresholdPeriod,
  type ThresholdReport,
  type ThresholdSettings,
  type ThresholdSuggestion,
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
    expect(empty.suggestions).toHaveLength(8);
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
    const shuffle = (list: Signal[]) => list.map((s, i) => [((i * 7919) % 101) + i / 1e6, s] as const).sort((a, b) => a[0] - b[0]).map(([, s]) => s);
    const forward = suggestThresholds({ replySignals: reply, benchSignals: bench, settings: SETTINGS, now: NOW, days: 180 });
    expect(suggestThresholds({ replySignals: shuffle(reply), benchSignals: [...bench].reverse(), settings: SETTINGS, now: NOW, days: 180 })).toEqual(forward);

    // Either rule's history reaching the limit says so.
    for (const kinds of [REPLY_KINDS, BENCH_KINDS]) {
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
