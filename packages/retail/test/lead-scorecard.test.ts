import type { Lead, LeadKind, LeadStatus } from "@karatos/core";
import { describe, expect, it } from "vitest";
import {
  answerQuestion,
  ASK_QUESTIONS,
  asksLeadScorecard,
  briefLeadScorecard,
  buildDailyBrief,
  buildLeadScorecard,
  isFirstOpenDayOfWeek,
  leadCallouts,
  leadTrend,
  nearestRank,
  replyJudgement,
  routeQuestion,
  SCORECARD_DEFAULT_WEEKS,
  SCORECARD_MAX_WEEKS,
  SCORECARD_MIN_MEDIAN_SAMPLE,
  SCORECARD_MIN_SAMPLE,
  scorecardLine,
  scoreLeads,
  scoreText,
  storeHours,
  storeOpensOn,
  wentQuiet,
  weekStart,
  STORE_HOURS,
  type LeadScorecardPeriod,
} from "../src/index.js";

/**
 * The lead scorecard over hand-built leads, with every figure worked out by
 * hand in the comments. Every reference is made up.
 */

const ORG = "scorecard-test";
// Saturday 2026-12-19, 14:00 in New York (UTC-5).
const NOW = "2026-12-19T19:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
/** 10:00 in New York on a day. */
const ten = (day: string) => `${day}T15:00:00.000Z`;

interface Spec {
  id: string;
  day?: string;
  firstSeenAt?: string;
  source: string;
  kind?: LeadKind;
  /** Open hours to the first reply; the reply clock in these leads runs straight through, so the due time is first seen + 2 hours. */
  reply?: number;
  status?: LeadStatus;
  /** Days after first seen to a win, and what it came to. */
  win?: { days: number; cents: number | null };
  closedBy?: string;
  selfBooked?: boolean;
  /** When the customer last wrote, if not when first seen. */
  lastCustomerAt?: string;
}

function lead(s: Spec): Lead {
  const first = s.firstSeenAt ?? ten(s.day!);
  const replyAt = s.reply === undefined ? null : plus(first, s.reply * HOUR);
  const won = s.win ? { kind: "sale" as const, recordId: `sale:${s.id}`, cents: s.win.cents, at: plus(first, s.win.days * DAY) } : null;
  const status: LeadStatus = s.status ?? (won ? "won" : replyAt ? "replied" : "waiting");
  return {
    id: `lead_${s.id}`,
    organizationId: ORG,
    customerRef: `form_customer:${s.id}`,
    knownCustomer: true,
    priorSpendCents: 0,
    source: s.source,
    channel: null,
    sources: [s.source],
    kind: s.kind ?? "other",
    kindReason: "test",
    status,
    statusReason: "test",
    firstSeenAt: first,
    inquiries: 1,
    replyDueAt: s.selfBooked ? null : plus(first, 2 * HOUR),
    firstReplyAt: replyAt,
    firstReplyBusinessHours: s.reply ?? null,
    pastDue: status === "waiting" && NOW_MS >= Date.parse(first) + 2 * HOUR,
    waitingBusinessHours: 0,
    lastCustomerAt: s.lastCustomerAt ?? first,
    lastStoreAt: replyAt,
    awaitingAnswerSince: null,
    followUp: null,
    won,
    closedAt: status === "closed" ? plus(first, 30 * DAY) : null,
    closedBy: status === "closed" ? (s.closedBy ?? "auto") : null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: [`evt_${s.id}`],
    updatedAt: NOW,
  };
}

/** The last 28 days (2026-11-22 to 2026-12-19), by source. */
const TRAILING: Spec[] = [
  // Web form, 6 leads. Replies 0.5, 1, 1.5, 3, 0.25 hours and one past due unanswered.
  { id: "w1", day: "2026-12-08", source: "web form", kind: "custom_design", reply: 0.5, win: { days: 3, cents: 200_000 } },
  { id: "w2", day: "2026-12-09", source: "web form", kind: "custom_design", reply: 1, win: { days: 7, cents: 150_000 } },
  { id: "w3", day: "2026-12-10", source: "web form", kind: "custom_design", reply: 1.5, status: "gone_quiet" },
  { id: "w4", day: "2026-12-01", source: "web form", kind: "custom_design", reply: 3 },
  { id: "w5", day: "2026-12-02", source: "web form", kind: "repair", reply: 0.25, win: { days: 1, cents: null } },
  { id: "w6", day: "2026-12-17", source: "web form", kind: "custom_design" },
  // Instagram, 5 leads. Replies 4, 6, 2 (exactly on time), 5 and 8 hours.
  { id: "i1", day: "2026-12-07", source: "Instagram", reply: 4 },
  { id: "i2", day: "2026-12-13", source: "Instagram", reply: 6, status: "gone_quiet" },
  { id: "i3", day: "2026-12-03", source: "Instagram", reply: 2 },
  { id: "i4", day: "2026-11-24", source: "Instagram", reply: 5, status: "closed" },
  { id: "i5", day: "2026-11-25", source: "Instagram", reply: 8, win: { days: 10, cents: 50_000 } },
  // Quo, 2 leads: one answered in an hour, one in this afternoon and not yet due.
  { id: "q1", day: "2026-12-18", source: "Quo", reply: 1 },
  { id: "q2", firstSeenAt: plus(NOW, -30 * 60_000), source: "Quo" },
  // A self-booked appointment: no reply clock.
  { id: "b1", day: "2026-11-23", source: "Calendly", kind: "appraisal", selfBooked: true, status: "replied" },
];

/** The 28 days before (2026-10-25 to 2026-11-21): 7 web form leads. */
const PREVIOUS: Spec[] = [
  { id: "p1", day: "2026-10-27", source: "web form", reply: 3, win: { days: 5, cents: 100_000 } },
  { id: "p2", day: "2026-10-28", source: "web form", reply: 3 },
  { id: "p3", day: "2026-11-02", source: "web form", reply: 4 },
  { id: "p4", day: "2026-11-05", source: "web form", reply: 1 },
  { id: "p5", day: "2026-11-10", source: "web form", reply: 2 },
  { id: "p6", day: "2026-11-12", source: "web form", status: "closed", closedBy: "Sam" },
  { id: "p7", day: "2026-11-20", source: "web form", status: "closed", closedBy: "Sam" },
];

const LEADS = [...TRAILING, ...PREVIOUS].map(lead);
const card = () => buildLeadScorecard(LEADS, NOW);

describe("the scorecard's edges", () => {
  it("counts a week complete from the instant it ends", () => {
    // Monday 2026-12-14 00:00 in New York: last week has just ended.
    const c = buildLeadScorecard(LEADS, "2026-12-14T05:00:00.000Z");
    expect(c.weeks[1]).toMatchObject({ label: "2026-12-07 to 2026-12-13", complete: true, to: "2026-12-14T05:00:00.000Z" });
    expect(c.weeks[0]).toMatchObject({ complete: false, to: "2026-12-14T05:00:00.000Z" });
  });

  it("lists sources with the most leads first, whatever order they came in", () => {
    const few = [lead({ id: "a", day: "2026-12-15", source: "Quo" }), ...["b", "c"].map((id) => lead({ id, day: "2026-12-15", source: "Instagram" }))];
    expect(buildLeadScorecard(few, NOW).trailing.current.bySource.map((g) => g.key)).toEqual(["Instagram", "Quo"]);
  });

  it("makes the brief one with data when the lead desk has a single lead", () => {
    const leads = { at: NOW, replyTargetHours: 2, quietDays: 3, counts: { waiting: 1, replied: 0, gone_quiet: 0, won: 0, closed: 0 }, pastDueCount: 0, pastDue: [], dueSoon: [], goneQuiet: [], more: 0, text: "1 open lead" };
    const brief = buildDailyBrief({ organizationId: ORG, date: "2026-12-15", timeZone: "America/New_York", generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], leads });
    expect(brief.hasData).toBe(true);
  });
});

describe("scoring a set of leads", () => {
  it("works out every figure, as computed by hand", () => {
    const trailing = card().trailing.current;
    expect(trailing).toMatchObject({ fromDay: "2026-11-22", toDay: "2026-12-19", from: "2026-11-22T05:00:00.000Z", to: NOW, complete: false, label: "2026-11-22 to 2026-12-19" });
    expect(trailing.overall).toEqual({
      leads: 14,
      reply: {
        // Every lead but the booking.
        needed: 13,
        // Sorted: 0.25 0.5 1 1 1.5 2 3 4 5 6 8. Median: the 6th (ceil 5.5), 2; 90th percentile: the 10th (ceil 9.9), 6.
        answered: 11,
        medianHours: 2,
        p90Hours: 6,
        // The 11 answered and w6, past due; q2 isn't due yet. On time: w1 w2 w3 w5, i3 (exactly at due), q1.
        judged: 12,
        withinTarget: 6,
        withinTargetShare: 0.5,
      },
      // w3 and i2 gone quiet, i4 closed on its own after the store spoke last: 3 of the 11 answered.
      quiet: { answered: 11, goneQuiet: 3, share: 0.273 },
      // w1 w2 w5 i5: 4 of 14. $2,000 + $1,500 + $500, w5 has no amount. Days 1 3 7 10: the 2nd, 3.
      won: { count: 4, rate: 0.286, cents: 400_000, withoutAmount: 1, medianDaysToWin: 3 },
    });
    expect(trailing.citation.systems).toEqual(["Calendly", "Instagram", "Quo", "web form"]);
    expect(trailing.citation.eventIds).toHaveLength(14);
  });

  it("scores each source and each kind, most leads first and kinds in their order", () => {
    const t = card().trailing.current;
    expect(t.bySource.map((g) => [g.key, g.score.leads])).toEqual([
      ["web form", 6],
      ["Instagram", 5],
      ["Quo", 2],
      ["Calendly", 1],
    ]);
    const [web, ig, quo, booking] = t.bySource.map((g) => g.score);
    // Web form: 0.25 0.5 1 1.5 3: median the 3rd, 1; 90th the 5th, 3. 4 of 6 on time. 1 of 5 quiet. 3 of 6 won, days 1 3 7: 3.
    expect(web).toEqual({
      leads: 6,
      reply: { needed: 6, answered: 5, medianHours: 1, p90Hours: 3, judged: 6, withinTarget: 4, withinTargetShare: 0.667 },
      quiet: { answered: 5, goneQuiet: 1, share: 0.2 },
      won: { count: 3, rate: 0.5, cents: 350_000, withoutAmount: 1, medianDaysToWin: 3 },
    });
    // Instagram: 2 4 5 6 8: median 5, 90th 8. Only i3 on time. 2 of 5 quiet. 1 of 5 won, one win too few for a median.
    expect(ig).toEqual({
      leads: 5,
      reply: { needed: 5, answered: 5, medianHours: 5, p90Hours: 8, judged: 5, withinTarget: 1, withinTargetShare: 0.2 },
      quiet: { answered: 5, goneQuiet: 2, share: 0.4 },
      won: { count: 1, rate: 0.2, cents: 50_000, withoutAmount: 0, medianDaysToWin: null },
    });
    // Quo: too few for any share or median.
    expect(quo).toEqual({
      leads: 2,
      reply: { needed: 2, answered: 1, medianHours: null, p90Hours: null, judged: 1, withinTarget: 1, withinTargetShare: null },
      quiet: { answered: 1, goneQuiet: 0, share: null },
      won: { count: 0, rate: null, cents: 0, withoutAmount: 0, medianDaysToWin: null },
    });
    expect(booking!.reply).toMatchObject({ needed: 0, answered: 0, judged: 0 });
    expect(t.byKind.map((g) => [g.key, g.label, g.score.leads])).toEqual([
      ["custom_design", "custom design", 5],
      ["repair", "repair", 1],
      ["appraisal", "appraisal", 1],
      ["other", "general", 7],
    ]);
  });

  it("holds back shares under the minimum sample and medians under theirs, and gives counts in words instead", () => {
    expect(SCORECARD_MIN_SAMPLE).toBe(5);
    expect(SCORECARD_MIN_MEDIAN_SAMPLE).toBe(3);
    const four = ["a", "b", "c", "d"].map((id, i) => lead({ id, day: "2026-12-15", source: "web form", reply: i + 1, win: i === 0 ? { days: 2, cents: 10_000 } : undefined } as Spec));
    const s = scoreLeads(four, NOW_MS);
    // 1 2 3 4: median the 2nd, 2; too few for a 90th percentile or any share.
    expect(s.reply).toEqual({ needed: 4, answered: 4, medianHours: 2, p90Hours: null, judged: 4, withinTarget: 2, withinTargetShare: null });
    expect(s.won).toEqual({ count: 1, rate: null, cents: 10_000, withoutAmount: 0, medianDaysToWin: null });
    expect(scoreText(s, 2)).toBe("4 leads, median first reply 2 open hours, 2 of 4 answered within 2 open hours, 0 of 4 of those answered went quiet, 1 won for $100.00");
    const five = [...four, lead({ id: "e", day: "2026-12-15", source: "web form", reply: 5 })];
    // 1 2 3 4 5: median the 3rd, 3; 90th the 5th, 5; 2 of 5 on time.
    expect(scoreLeads(five, NOW_MS).reply).toMatchObject({ medianHours: 3, p90Hours: 5, withinTargetShare: 0.4 });
    expect(scoreLeads(five, NOW_MS).won.rate).toBe(0.2);
    expect(scoreLeads(four.slice(0, 2), NOW_MS).reply.medianHours).toBeNull();
    expect(scoreLeads(four.slice(0, 3), NOW_MS).reply.medianHours).toBe(2);
    expect(scoreText(scoreLeads([], NOW_MS), 2)).toBe("no leads");
  });

  it("says in words when nothing is answered or nothing needed a reply, and wins with no amount", () => {
    const waiting = lead({ id: "x", day: "2026-12-15", source: "web form" });
    expect(scoreText(scoreLeads([waiting], NOW_MS), 2)).toBe("1 lead, none answered yet, 0 of 1 answered within 2 open hours, none won yet");
    const booked = lead({ id: "y", day: "2026-12-15", source: "Calendly", selfBooked: true, status: "replied" });
    expect(scoreText(scoreLeads([booked], NOW_MS), 2)).toBe("1 lead, none needed a reply, none won yet");
    const two = [lead({ id: "z1", day: "2026-12-15", source: "web form", reply: 1 }), lead({ id: "z2", day: "2026-12-15", source: "web form", reply: 1, win: { days: 1, cents: null } })];
    expect(scoreText(scoreLeads(two, NOW_MS), 1)).toBe(
      "2 leads, 2 answered, too few for a median reply time, 2 of 2 answered within 1 open hour, 0 of 2 of those answered went quiet, 1 won for $0.00, 1 win with no amount on record",
    );
  });

  it("counts a reply on time up to and including its due time", () => {
    const due = lead({ id: "d", day: "2026-12-15", source: "web form", reply: 2 });
    expect(replyJudgement(due, NOW_MS)).toBe("on_time");
    expect(replyJudgement({ ...due, firstReplyAt: plus(due.replyDueAt!, 1) }, NOW_MS)).toBe("late");
    const open = lead({ id: "o", firstSeenAt: plus(NOW, -HOUR), source: "web form" });
    // Due in an hour: not judged yet; once due, late.
    expect(replyJudgement(open, NOW_MS)).toBeNull();
    expect(replyJudgement(open, Date.parse(open.replyDueAt!))).toBe("late");
    expect(replyJudgement(open, Date.parse(open.replyDueAt!) - 1)).toBeNull();
    // A purchase before the due time won it without a reply: not judged. One after it: late.
    const bought = { ...open, status: "won" as const, won: { kind: "sale" as const, recordId: "s", cents: 1, at: plus(open.firstSeenAt, 30 * 60_000) } };
    expect(replyJudgement(bought, NOW_MS + DAY)).toBeNull();
    expect(replyJudgement({ ...bought, won: { ...bought.won, at: plus(open.replyDueAt!, 1) } }, NOW_MS + DAY)).toBe("late");
    expect(replyJudgement({ ...bought, won: { ...bought.won, at: open.replyDueAt! } }, NOW_MS + DAY)).toBe("late");
    expect(replyJudgement(lead({ id: "b", day: "2026-12-15", source: "Calendly", selfBooked: true }), NOW_MS)).toBeNull();
  });

  it("says a lead went quiet only when the customer fell silent on the store's answer", () => {
    const answered = lead({ id: "a", day: "2026-12-01", source: "web form", reply: 1 });
    expect(wentQuiet({ ...answered, status: "gone_quiet" })).toBe(true);
    expect(wentQuiet(answered)).toBe(false);
    const closed = { ...answered, status: "closed" as const, closedBy: "auto" };
    expect(wentQuiet(closed)).toBe(true);
    // The store and the customer at the same moment: the store spoke last.
    expect(wentQuiet({ ...closed, lastCustomerAt: closed.lastStoreAt! })).toBe(true);
    // The customer wrote last and the store never answered again: that isn't the customer going quiet.
    expect(wentQuiet({ ...closed, lastCustomerAt: plus(closed.lastStoreAt!, 1) })).toBe(false);
    expect(wentQuiet({ ...closed, closedBy: "Sam" })).toBe(false);
    expect(wentQuiet({ ...closed, lastStoreAt: null })).toBe(false);
    expect(wentQuiet({ ...closed, firstReplyAt: null })).toBe(false);
  });

  it("rounds days to a win to a tenth", () => {
    // A quarter of a day, three times: 0.25 rounds up to 0.3.
    const quick = ["q1", "q2", "q3"].map((id) => lead({ id, day: "2026-12-15", source: "web form", reply: 1, win: { days: 0.25, cents: 100 } }));
    expect(scoreLeads(quick, NOW_MS).won.medianDaysToWin).toBe(0.3);
  });

  it("takes the nearest-rank percentile", () => {
    expect(nearestRank([1], 0.5)).toBe(1);
    expect(nearestRank([1, 2], 0.5)).toBe(1);
    expect(nearestRank([1, 2, 3], 0.5)).toBe(2);
    expect(nearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(nearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0.9)).toBe(10);
    expect(nearestRank([4], 0)).toBe(4);
    expect(() => nearestRank([], 0.5)).toThrow(RangeError);
  });
});

describe("the scorecard's periods", () => {
  it("lists the weeks Monday to Sunday on the store's clock, the current one first and so far", () => {
    const c = card();
    expect(c.weeks).toHaveLength(SCORECARD_DEFAULT_WEEKS);
    expect(c.weeks.map((w) => [w.label, w.complete, w.overall.leads])).toEqual([
      ["2026-12-14 to 2026-12-20, so far", false, 3],
      ["2026-12-07 to 2026-12-13", true, 5],
      ["2026-11-30 to 2026-12-06", true, 3],
      ["2026-11-23 to 2026-11-29", true, 3],
    ]);
    expect(c.weeks[0]).toMatchObject({ from: "2026-12-14T05:00:00.000Z", to: NOW });
    expect(c.weeks[1]).toMatchObject({ from: "2026-12-07T05:00:00.000Z", to: "2026-12-14T05:00:00.000Z" });
    expect(buildLeadScorecard(LEADS, NOW, { weeks: SCORECARD_MAX_WEEKS }).weeks).toHaveLength(8);
    expect(buildLeadScorecard(LEADS, NOW, { weeks: 1 }).weeks).toHaveLength(1);
    for (const weeks of [0, 9, 1.5, Number.NaN]) expect(() => buildLeadScorecard(LEADS, NOW, { weeks })).toThrow(RangeError);
    expect(() => buildLeadScorecard(LEADS, "not a time")).toThrow(RangeError);
  });

  it("puts a lead in the period its first sighting falls in on the store's clock", () => {
    // 2026-11-22 00:00 in New York is 05:00 UTC: the first instant of the trailing 28 days.
    const edge = [lead({ id: "in", firstSeenAt: "2026-11-22T05:00:00.000Z", source: "web form" }), lead({ id: "out", firstSeenAt: "2026-11-22T04:59:59.999Z", source: "web form" })];
    const c = buildLeadScorecard(edge, NOW);
    expect(c.trailing.current.overall.leads).toBe(1);
    expect(c.trailing.previous.overall.leads).toBe(1);
    expect(c.trailing.previous).toMatchObject({ fromDay: "2026-10-25", toDay: "2026-11-21", complete: true, to: "2026-11-22T05:00:00.000Z" });
    // In Los Angeles the same instants are the evening of the 21st.
    const west = buildLeadScorecard(edge, NOW, { storeHours: storeHours("America/Los_Angeles") });
    expect(west.timeZone).toBe("America/Los_Angeles");
    expect(west.trailing.current.overall.leads).toBe(0);
    expect(west.trailing.previous.overall.leads).toBe(2);
  });

  it("compares the trailing 28 days and the last week with the period before", () => {
    const c = card();
    // The 28 days before: 7 leads; replies 1 2 3 3 4: median 3; on time 2 of 7 judged (p6 and p7 unanswered); 0 of 5 quiet; 1 of 7 won.
    expect(c.trailing.previous.overall).toMatchObject({
      leads: 7,
      reply: { answered: 5, medianHours: 3, judged: 7, withinTarget: 2, withinTargetShare: 0.286 },
      quiet: { answered: 5, goneQuiet: 0, share: 0 },
      won: { count: 1, rate: 0.143, cents: 100_000 },
    });
    expect(c.trailing.trend).toEqual({
      leads: { current: 14, previous: 7, change: 7 },
      medianReplyHours: { current: 2, previous: 3, change: -1 },
      withinTargetPercent: { current: 50, previous: 28.6, change: 21.4 },
      goneQuietPercent: { current: 27.3, previous: 0, change: 27.3 },
      winRatePercent: { current: 28.6, previous: 14.3, change: 14.3 },
      wonCents: { current: 400_000, previous: 100_000, change: 300_000 },
      text: "Against the 28 days before: leads in up 7, from 7 to 14; median first reply faster by 1 open hour, from 3 open hours to 2 open hours; answered within 2 open hours up 21.4 points, from 28.6% to 50%; gone quiet up 27.3 points, from 0% to 27.3%; win rate up 14.3 points, from 14.3% to 28.6%; won revenue up $3,000.00, from $1,000.00 to $4,000.00.",
    });
    // Last week: w1 w2 w3 i1 i2; replies 0.5 1 1.5 4 6, median 1.5, 90th 6; 3 of 5 on time; 2 of 5 quiet; 2 of 5 won.
    expect(c.lastWeek.current.overall).toEqual({
      leads: 5,
      reply: { needed: 5, answered: 5, medianHours: 1.5, p90Hours: 6, judged: 5, withinTarget: 3, withinTargetShare: 0.6 },
      quiet: { answered: 5, goneQuiet: 2, share: 0.4 },
      won: { count: 2, rate: 0.4, cents: 350_000, withoutAmount: 0, medianDaysToWin: null },
    });
    // The week before: w4 w5 i3; replies 0.25 2 3, median 2; too few for shares.
    expect(c.lastWeek.previous.overall.reply).toMatchObject({ answered: 3, medianHours: 2, p90Hours: null, withinTargetShare: null });
    expect(c.lastWeek.previous).toMatchObject({ fromDay: "2026-11-30", toDay: "2026-12-06", label: "2026-11-30 to 2026-12-06" });
    expect(c.trailing.previous.label).toBe("2026-10-25 to 2026-11-21");
    expect(c.lastWeek.trend).toMatchObject({
      leads: { current: 5, previous: 3, change: 2 },
      medianReplyHours: { current: 1.5, previous: 2, change: -0.5 },
      withinTargetPercent: { current: 60, previous: null, change: null },
      winRatePercent: { change: null },
      wonCents: { current: 350_000, previous: 0, change: 350_000 },
    });
    expect(c.lastWeek.trend.text).toBe(
      "Against the week before: leads in up 2, from 3 to 5; median first reply faster by 0.5 open hours, from 2 open hours to 1.5 open hours; won revenue up $3,500.00, from $0.00 to $3,500.00. Figures with fewer than 5 leads on either side aren't compared.",
    );
  });

  it("words a trend that fell or held", () => {
    const base = scoreLeads(LEADS.slice(0, 6), NOW_MS);
    const same = leadTrend(base, base, 2);
    expect(same.text).toBe(
      "Against the period before: leads in held at 6; median first reply unchanged at 1 open hour; answered within 2 open hours unchanged at 66.7%; gone quiet unchanged at 20%; win rate unchanged at 50%.",
    );
    const worse = leadTrend(scoreLeads(LEADS.slice(6, 11), NOW_MS), base, 2, "last week");
    expect(worse.leads.change).toBe(-1);
    expect(worse.text).toBe(
      "Against last week: leads in down 1, from 6 to 5; median first reply slower by 4 open hours, from 1 open hour to 5 open hours; answered within 2 open hours down 46.7 points, from 66.7% to 20%; gone quiet up 20 points, from 20% to 40%; win rate down 30 points, from 50% to 20%; won revenue down $3,000.00, from $3,500.00 to $500.00.",
    );
    const onePoint = leadTrend({ ...base, won: { ...base.won, rate: 0.51 } }, base, 2);
    expect(onePoint.winRatePercent.change).toBe(1);
    expect(onePoint.text).toContain("win rate up 1 point, from 50% to 51%");
  });
});

describe("the callouts", () => {
  it("names the slowest channel and the best-converting source in plain words", () => {
    expect(card().callouts).toEqual({
      slowestChannel: { source: "Instagram", medianHours: 5, answered: 5, overallMedianHours: 2 },
      bestSource: { source: "web form", won: 3, leads: 6, rate: 0.5 },
      text: [
        "Slowest channel: Instagram, a median 5 open hours to a first reply over 5 answered leads, against 2 open hours for all leads.",
        "Best-converting source: web form, 3 of 6 leads won (50%).",
      ],
    });
  });

  it("says why it can't name them with too few leads by source", () => {
    const c = buildLeadScorecard(LEADS.filter((l) => l.source === "web form"), NOW);
    expect(c.callouts).toEqual({
      slowestChannel: null,
      bestSource: null,
      text: [
        "Too few answered leads by channel to say which is slowest: two channels each need 5.",
        "Too few leads by source to say which converts best: two sources each need 5.",
      ],
    });
  });

  it("says when no source has a win yet, and breaks ties by more leads, then by name", () => {
    const noWins = (src: string, n: number, reply: number) => Array.from({ length: n }, (_, i) => lead({ id: `${src}${i}`, day: "2026-12-15", source: src, reply }));
    const period = (leads: Lead[]): LeadScorecardPeriod => buildLeadScorecard(leads, NOW).trailing.current;
    expect(leadCallouts(period([...noWins("A", 5, 1), ...noWins("B", 5, 1)])).text).toEqual([
      // Same median and 90th percentile: the first by name.
      "Slowest channel: A, a median 1 open hour to a first reply over 5 answered leads, against 1 open hour for all leads.",
      "No source has won a lead yet in this period.",
    ]);
    const won = (src: string, n: number, wins: number) => Array.from({ length: n }, (_, i) => lead({ id: `${src}${i}`, day: "2026-12-15", source: src, reply: 1, ...(i < wins ? { win: { days: 1, cents: 100 } } : {}) }));
    // 2 of 5 and 4 of 10 are both 40%: the one with more leads.
    expect(leadCallouts(period([...won("A", 5, 2), ...won("B", 10, 4)])).bestSource).toEqual({ source: "B", won: 4, leads: 10, rate: 0.4 });
    expect(leadCallouts(period([...won("B", 5, 2), ...won("A", 5, 2)])).bestSource).toMatchObject({ source: "A" });
    expect(leadCallouts(period([...won("A", 5, 1), ...won("B", 5, 3)])).bestSource).toMatchObject({ source: "B", won: 3 });
    // The same tie the other way round: still the one with more leads.
    expect(leadCallouts(period([...won("B", 10, 4), ...won("A", 5, 2)])).bestSource).toMatchObject({ source: "B" });
    // One win is enough to be named.
    expect(leadCallouts(period([...won("A", 5, 0), ...won("B", 5, 1)])).text[1]).toBe("Best-converting source: B, 1 of 5 leads won (20%).");
    // A tie on the median goes to the slower 90th percentile.
    const replies = (src: string, hours: number[]) => hours.map((h, i) => lead({ id: `${src}${i}`, day: "2026-12-15", source: src, reply: h }));
    expect(leadCallouts(period([...replies("A", [1, 2, 3, 4, 5]), ...replies("B", [1, 2, 3, 4, 9])])).slowestChannel).toMatchObject({ source: "B", medianHours: 3 });
    expect(leadCallouts(period([...replies("A", [1, 2, 3, 4, 9]), ...replies("B", [1, 2, 3, 4, 5])])).slowestChannel).toMatchObject({ source: "A" });
    expect(leadCallouts(period([...replies("A", [1, 2, 3, 4, 5]), ...replies("B", [1, 2, 4, 4, 5])])).slowestChannel).toMatchObject({ source: "B", medianHours: 4 });
  });
});

describe("the scorecard in words", () => {
  it("reads the trailing period, its trend, the callouts, the channels and kinds, and last week", () => {
    expect(card().text.split("\n")).toEqual([
      "Lead scorecard, last 28 days (2026-11-22 to 2026-12-19): 14 leads, median first reply 2 open hours (90th percentile 6 open hours), 50% answered within 2 open hours, 27.3% of those answered went quiet, 4 won (28.6%) for $4,000.00, 1 win with no amount on record, median 3 days from first contact to a win.",
      "Against the 28 days before: leads in up 7, from 7 to 14; median first reply faster by 1 open hour, from 3 open hours to 2 open hours; answered within 2 open hours up 21.4 points, from 28.6% to 50%; gone quiet up 27.3 points, from 0% to 27.3%; win rate up 14.3 points, from 14.3% to 28.6%; won revenue up $3,000.00, from $1,000.00 to $4,000.00.",
      "Slowest channel: Instagram, a median 5 open hours to a first reply over 5 answered leads, against 2 open hours for all leads.",
      "Best-converting source: web form, 3 of 6 leads won (50%).",
      "By channel: web form 6 in, median reply 1 h, 66.7% on target, 3 won (50%); Instagram 5 in, median reply 5 h, 20% on target, 1 won (20%); Quo 2 in, 0 won; Calendly 1 in, 0 won.",
      "By kind: custom design 5 in, median reply 1 h, 60% on target, 2 won (40%); repair 1 in, 1 won; appraisal 1 in, 0 won; general 7 in, median reply 4 h, 33.3% on target, 1 won (14.3%).",
      "Last week (2026-12-07 to 2026-12-13): 5 leads, median first reply 1.5 open hours (90th percentile 6 open hours), 60% answered within 2 open hours, 40% of those answered went quiet, 2 won (40%) for $3,500.00.",
    ]);
    expect(scorecardLine(card())).toBe(
      "Leads, last 28 days: 14 leads, median first reply 2 open hours (90th percentile 6 open hours), 50% answered within 2 open hours, 27.3% of those answered went quiet, 4 won (28.6%) for $4,000.00, 1 win with no amount on record, median 3 days from first contact to a win.",
    );
  });

  it("names at most six groups a line and counts the rest", () => {
    const many = Array.from({ length: 8 }, (_, i) => lead({ id: `s${i}`, day: "2026-12-15", source: `source ${i}` }));
    const line = buildLeadScorecard(many, NOW).text.split("\n").find((l) => l.startsWith("By channel"))!;
    expect(line.endsWith("; source 5 1 in, 0 won; and 2 more.")).toBe(true);
  });

  it("says there is nothing to score with no leads, and the line says none came in", () => {
    const empty = buildLeadScorecard([], NOW);
    expect(empty.text).toBe("Lead scorecard: no leads in the last 56 days, so there is nothing to score yet.");
    expect(scorecardLine(empty)).toBe("Leads, last 28 days: none in.");
    const onlyOld = buildLeadScorecard(LEADS.filter((l) => l.firstSeenAt < "2026-11-22"), NOW);
    expect(onlyOld.text.split("\n")[0]).toBe("Lead scorecard, last 28 days (2026-11-22 to 2026-12-19): no leads.");
    expect(onlyOld.notes).toHaveLength(4);
    expect(onlyOld).toMatchObject({ replyTargetHours: 2, quietDays: 3, minimumSample: 5, minimumMedianSample: 3, generatedAt: NOW });
    expect(buildLeadScorecard([], NOW, { replyTargetHours: 1, quietDays: 5 })).toMatchObject({ replyTargetHours: 1, quietDays: 5 });
  });
});

describe("the brief's scorecard", () => {
  // Monday closed one week: the first open day is Tuesday.
  const hours = storeHours("America/New_York", "mon-sat 10:00-18:00; sun closed", "2026-12-14");

  it("is weekly on the store's first open day of the week, and a line on other days", () => {
    expect(weekStart("2026-12-19")).toBe("2026-12-14");
    expect(weekStart("2026-12-14")).toBe("2026-12-14");
    expect(weekStart("2026-12-20")).toBe("2026-12-14");
    expect(storeOpensOn("2026-12-20", STORE_HOURS)).toBe(false);
    expect(storeOpensOn("2026-12-14", hours)).toBe(false);
    expect(storeOpensOn("2026-12-15", hours)).toBe(true);
    expect(isFirstOpenDayOfWeek("2026-12-14", hours)).toBe(false);
    expect(isFirstOpenDayOfWeek("2026-12-15", hours)).toBe(true);
    expect(isFirstOpenDayOfWeek("2026-12-16", hours)).toBe(false);
    expect(isFirstOpenDayOfWeek("2026-12-21", hours)).toBe(true);
    expect(isFirstOpenDayOfWeek("2026-12-27", hours)).toBe(false);
    // A store open only on Sundays: Sunday is its first open day.
    const sundays = storeHours("America/New_York", "sun 12:00-17:00");
    expect(isFirstOpenDayOfWeek("2026-12-20", sundays)).toBe(true);
    expect(isFirstOpenDayOfWeek("2026-12-19", sundays)).toBe(false);

    const weekly = briefLeadScorecard(card(), "2026-12-15", hours)!;
    expect(weekly.weekly).toBe(true);
    expect(weekly.text.split("\n")).toEqual([
      "Last week (2026-12-07 to 2026-12-13): 5 leads, median first reply 1.5 open hours (90th percentile 6 open hours), 60% answered within 2 open hours, 40% of those answered went quiet, 2 won (40%) for $3,500.00.",
      "Against the week before: leads in up 2, from 3 to 5; median first reply faster by 0.5 open hours, from 2 open hours to 1.5 open hours; won revenue up $3,500.00, from $0.00 to $3,500.00. Figures with fewer than 5 leads on either side aren't compared.",
      "Last 28 days: 14 leads, median first reply 2 open hours (90th percentile 6 open hours), 50% answered within 2 open hours, 27.3% of those answered went quiet, 4 won (28.6%) for $4,000.00, 1 win with no amount on record, median 3 days from first contact to a win.",
      "Slowest channel: Instagram, a median 5 open hours to a first reply over 5 answered leads, against 2 open hours for all leads.",
      "Best-converting source: web form, 3 of 6 leads won (50%).",
    ]);
    expect(weekly.lastWeek.leads).toBe(5);
    expect(weekly.trailing.leads).toBe(14);
    expect(weekly.callouts.bestSource?.source).toBe("web form");
    const daily = briefLeadScorecard(card(), "2026-12-16", hours)!;
    expect(daily.weekly).toBe(false);
    expect(daily.text).toBe(scorecardLine(card()));
    expect(briefLeadScorecard(buildLeadScorecard([], NOW), "2026-12-15", hours)).toBeNull();
    // Leads only in the 28 days before still make a scorecard: the store hears it fell to none.
    expect(briefLeadScorecard(buildLeadScorecard(LEADS.filter((l) => l.firstSeenAt < "2026-11-22"), NOW), "2026-12-16", hours)?.text).toBe("Leads, last 28 days: none in.");
  });

  it("appears in the brief after the Leads section", () => {
    const section = briefLeadScorecard(card(), "2026-12-15", hours)!;
    const input = {
      organizationId: ORG,
      date: "2026-12-15",
      timeZone: "America/New_York",
      generatedAt: NOW,
      day: { events: [], truncated: false },
      lastWeek: { events: [], truncated: false },
      lastSaleBefore: null,
      recommendations: [],
      feedback: [],
    };
    const brief = buildDailyBrief({ ...input, leadScorecard: section });
    expect(brief.leadScorecard).toEqual(section);
    const lines = brief.text.split("\n");
    const at = lines.indexOf("Lead scorecard, weekly");
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe(section.text.split("\n")[0]);
    expect(lines.indexOf("Waiting on you")).toBeGreaterThan(at);
    const daily = buildDailyBrief({ ...input, leadScorecard: { ...section, weekly: false, text: "Leads, last 28 days: none in." } });
    expect(daily.text.split("\n")).toContain("Lead scorecard");
    expect(daily.text).toContain("Leads, last 28 days: none in.");
    expect(buildDailyBrief(input).leadScorecard).toBeUndefined();
    expect(buildDailyBrief(input).text).not.toContain("Lead scorecard");
  });
});

describe("asking about the scorecard", () => {
  const clock = { now: new Date(NOW), timeZone: "America/New_York" };

  it("routes how-are-we-doing questions about leads to the scorecard, and the rest to the desk", () => {
    for (const q of [
      "How are we doing on leads?",
      "how are we doing with inquiries this month",
      "What's our lead conversion?",
      "How fast do we reply to leads?",
      "lead response times",
      "which leads source converts best?",
      "Show me the lead scorecard",
      "what's our win rate on leads",
      "how many inquiries turn into sales",
      "lead stats",
    ]) {
      expect(routeQuestion(q, clock), q).toMatchObject({ kind: "intent", intent: "lead_scorecard" });
    }
    for (const q of ["What leads are waiting?", "Any new inquiries?", "which leads are going quiet?"]) expect(routeQuestion(q, clock), q).toMatchObject({ intent: "leads" });
    expect(routeQuestion("how are online sales doing", clock)).toMatchObject({ intent: "pace" });
    expect(asksLeadScorecard("How are we doing?")).toBe(false);
    expect(asksLeadScorecard("leads, how fast?")).toBe(true);
    expect(asksLeadScorecard("LEADS -- how   quickly")).toBe(true);
    expect(asksLeadScorecard("leads:conversion")).toBe(true);
    expect(asksLeadScorecard("leads doingmore")).toBe(false);
    // Letters and digits run into a word: a z, a 0 or a 9 isn't a break.
    expect(asksLeadScorecard("leads doingz")).toBe(false);
    expect(asksLeadScorecard("leads reply time0")).toBe(false);
    expect(asksLeadScorecard("leads doing9")).toBe(false);
    // Only the first 2,000 characters are read.
    const long = `${" ".repeat(2000 - " leads stat".length)} leads stat`;
    expect(long).toHaveLength(2000);
    expect(asksLeadScorecard(`${long}s more`)).toBe(false);
    expect(asksLeadScorecard(`${long.slice(1)}s more`)).toBe(true);
    expect(ASK_QUESTIONS.find((q) => q.intent === "lead_scorecard")?.example).toBe("How are we doing on leads?");
  });

  it("answers with the scorecard, its figures cited", () => {
    const route = routeQuestion("How are we doing on leads last week?", clock);
    expect(route).toMatchObject({ intent: "lead_scorecard", period: { label: "last week (2026-12-07 to 2026-12-13)" } });
    const data = { organizationId: ORG, timeZone: "America/New_York", generatedAt: NOW, latestSynced: null, leadScorecard: card() };
    const answer = answerQuestion("How are we doing on leads last week?", route, data);
    expect(answer.status).toBe("answered");
    expect(answer.leadScorecard).toEqual(card());
    expect(answer.period?.label).toBe("last week (2026-12-07 to 2026-12-13)");
    expect(answer.notes).toEqual(["The scorecard covers each week and the last 28 days; the period asked about (last week (2026-12-07 to 2026-12-13)) doesn't narrow it."]);
    expect(answer.text).toBe(`${card().text}\n${answer.notes[0]}`);
    const citation = card().trailing.current.citation;
    expect(answer.facts).toEqual([
      { label: "leads in, last 28 days", value: 14, unit: "count", citation },
      { label: "leads won, last 28 days", value: 4, unit: "count", citation },
      { label: "won revenue, last 28 days", value: 400_000, unit: "cents", citation },
    ]);

    const plain = answerQuestion("How are we doing on leads?", routeQuestion("How are we doing on leads?", clock), data);
    expect(plain.notes).toEqual([]);
    expect(plain.period).toBeUndefined();
    expect(plain.text).toBe(card().text);
  });

  it("says when there is no lead desk, or nothing synced, and answers an empty scorecard once something has", () => {
    const route = routeQuestion("How are we doing on leads?", clock);
    const base = { organizationId: ORG, timeZone: "America/New_York", generatedAt: NOW };
    expect(answerQuestion("q", route, base)).toMatchObject({ status: "no_data", text: "The lead desk isn't set up on this instance, so there is no lead scorecard." });
    const empty = buildLeadScorecard([], NOW);
    expect(answerQuestion("q", route, { ...base, latestSynced: null, leadScorecard: empty })).toMatchObject({
      status: "no_data",
      text: "Nothing has synced for that yet: no forms, messages, calls or bookings have come into this instance.",
      leadScorecard: empty,
    });
    const synced = { id: "evt_1", organizationId: ORG, source: "meta", type: "communication.message_logged", occurredAt: NOW, receivedAt: NOW, idempotencyKey: "k", payload: {}, payloadClearedAt: null } as never;
    const answered = answerQuestion("q", route, { ...base, latestSynced: synced, leadScorecard: empty });
    expect(answered).toMatchObject({ status: "answered", facts: [], text: empty.text });
    // Leads only in the 28 days before still answer, even with nothing synced since.
    const old = buildLeadScorecard(LEADS.filter((l) => l.firstSeenAt < "2026-11-22"), NOW);
    expect(answerQuestion("q", route, { ...base, latestSynced: null, leadScorecard: old }).status).toBe("answered");
  });
});
