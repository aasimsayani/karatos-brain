import { LEAD_KINDS, type Lead, type LeadKind } from "@karatos/core";
import { addDays, dayBounds, localDay, type BriefLeadScorecard } from "./brief.js";
import { dollars } from "./department.js";
import { LEAD_LOOKBACK_DAYS, LEAD_QUIET_DAYS, LEAD_REPLY_TARGET_HOURS, leadKindWords, mentionsLeads } from "./lead-desk.js";
import { STORE_HOURS, type StoreHours } from "./store-hours.js";

/**
 * The lead scorecard: how well a store turns inquiries into sales, worked out
 * from the lead desk's leads alone (see lead-desk.ts), so the owner can see it
 * and improve it. For each week and for the trailing 28 days, overall, by the
 * system a lead came through and by what it is about:
 *
 * - leads in (counted in the period they were first seen);
 * - the median and 90th percentile time to a first reply, in the store's open hours;
 * - the share of leads answered within the reply target;
 * - the share of answered leads that went quiet;
 * - leads won, the win rate and the revenue of the purchases that won them;
 * - the median days from first contact to a win.
 *
 * Percentages and 90th percentiles need SCORECARD_MIN_SAMPLE leads behind them and medians
 * SCORECARD_MIN_MEDIAN_SAMPLE; below that the figure is null and the text gives the counts instead.
 * Each period is compared with the one before it, and the slowest channel and the best-converting
 * source are named in words. Pure and read-only: nothing here is sent to anyone.
 */

/** Leads behind a percentage or a 90th percentile before it is shown. */
export const SCORECARD_MIN_SAMPLE = 5;
/** Leads behind a median before it is shown. */
export const SCORECARD_MIN_MEDIAN_SAMPLE = 3;
/** Days in the trailing period, ending today. */
export const SCORECARD_TRAILING_DAYS = 28;
/** Weeks listed when none are asked for. */
export const SCORECARD_DEFAULT_WEEKS = 4;
/** The most weeks listed: what the lead desk still works out (LEAD_LOOKBACK_DAYS) holds about eight. */
export const SCORECARD_MAX_WEEKS = 8;
/** How many groups each by-channel and by-kind line in the text names. */
export const SCORECARD_GROUPS_SHOWN = 6;

const DAY_MS = 86_400_000;

export interface LeadScorecardSettings {
  /** The store's clock, for weeks and days. Absent: STORE_HOURS. */
  storeHours?: StoreHours;
  /** LEAD_REPLY_TARGET_HOURS. */
  replyTargetHours?: number;
  /** LEAD_QUIET_DAYS, only to say it in the text. */
  quietDays?: number;
  /** Weeks to list, the current one first, 1 to SCORECARD_MAX_WEEKS. */
  weeks?: number;
}

/** What a set of leads scored. A figure held back for too small a sample is null. */
export interface LeadScore {
  leads: number;
  reply: {
    /** Leads that needed a first reply: every one but those that began with the customer booking a time. */
    needed: number;
    /** Of those, answered. */
    answered: number;
    /** Open hours to the first reply, over the answered ones. */
    medianHours: number | null;
    p90Hours: number | null;
    /** Leads whose reply clock has run out or that were answered: the share's denominator. */
    judged: number;
    /** Of those, answered by their reply due time. */
    withinTarget: number;
    withinTargetShare: number | null;
  };
  quiet: {
    /** Leads the store answered: the share's denominator. */
    answered: number;
    /** Of those, the customer went quiet after the store's answer (gone quiet now, or closed on its own after it). */
    goneQuiet: number;
    share: number | null;
  };
  won: {
    count: number;
    /** Won over leads in. */
    rate: number | null;
    /** What the purchases that won them came to, where the record says. */
    cents: number;
    /** Wins whose record gives no amount, left out of `cents`. */
    withoutAmount: number;
    medianDaysToWin: number | null;
  };
}

export interface LeadScoreGroup {
  /** The source system (such as Instagram or web form), or the lead kind. */
  key: string;
  /** In words. */
  label: string;
  score: LeadScore;
}

export interface LeadScorecardPeriod {
  label: string;
  fromDay: string;
  toDay: string;
  from: string;
  to: string;
  /** False while the period is still going. */
  complete: boolean;
  overall: LeadScore;
  /** Most leads first. */
  bySource: LeadScoreGroup[];
  /** In LEAD_KINDS order, kinds with leads only. */
  byKind: LeadScoreGroup[];
  /** The events behind the period's leads and the systems they came through. */
  citation: { eventIds: string[]; systems: string[] };
}

/** One figure now against the period before. `change` is null when either side is held back. */
export interface TrendFigure {
  current: number | null;
  previous: number | null;
  change: number | null;
}

export interface LeadTrend {
  leads: TrendFigure;
  medianReplyHours: TrendFigure;
  /** Shares as percentages; `change` in percentage points. */
  withinTargetPercent: TrendFigure;
  goneQuietPercent: TrendFigure;
  winRatePercent: TrendFigure;
  wonCents: TrendFigure;
  text: string;
}

export interface LeadComparison {
  current: LeadScorecardPeriod;
  previous: LeadScorecardPeriod;
  trend: LeadTrend;
}

export interface LeadCallouts {
  /** The source with the slowest median first reply over the trailing period, when two or more have enough answered leads. */
  slowestChannel: { source: string; medianHours: number; answered: number; overallMedianHours: number | null } | null;
  /** The source with the best win rate over the trailing period, when two or more have enough leads and one has a win. */
  bestSource: { source: string; won: number; leads: number; rate: number } | null;
  /** Both in plain words, or why one can't be said yet. */
  text: string[];
}

export interface LeadScorecard {
  generatedAt: string;
  timeZone: string;
  replyTargetHours: number;
  quietDays: number;
  minimumSample: number;
  minimumMedianSample: number;
  /** The current week so far first, then whole weeks before it, Monday to Sunday on the store's clock. */
  weeks: LeadScorecardPeriod[];
  /** The last whole week against the week before. */
  lastWeek: LeadComparison;
  /** The last SCORECARD_TRAILING_DAYS store days, today included, against the 28 before. */
  trailing: LeadComparison;
  callouts: LeadCallouts;
  notes: string[];
  /** The scorecard in words: the trailing period, its trend, the callouts, and the last week. */
  text: string;
}

// ---------------------------------------------------------------------------
// Figures

/** The nearest-rank percentile of a sorted list: the smallest value at least `p` of the list is at or below. */
export function nearestRank(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new RangeError("no values");
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const sorted = (list: readonly number[]) => [...list].sort((a, b) => a - b);
const ms = (iso: string) => Date.parse(iso);

/** A share, or null under the minimum sample. */
const shareOf = (part: number, whole: number) => (whole >= SCORECARD_MIN_SAMPLE ? round3(part / whole) : null);
const medianOf = (list: readonly number[]) => (list.length >= SCORECARD_MIN_MEDIAN_SAMPLE ? round1(nearestRank(sorted(list), 0.5)) : null);
const p90Of = (list: readonly number[]) => (list.length >= SCORECARD_MIN_SAMPLE ? round1(nearestRank(sorted(list), 0.9)) : null);

/** True when the customer went quiet on the store's answer: gone quiet now, or closed on its own with the store having spoken last. */
export function wentQuiet(lead: Lead): boolean {
  if (lead.status === "gone_quiet") return true;
  return lead.status === "closed" && lead.closedBy === "auto" && lead.lastStoreAt !== null && lead.firstReplyAt !== null && ms(lead.lastStoreAt) >= ms(lead.lastCustomerAt);
}

/**
 * Whether a lead's first reply counts toward the reply-target share, and if so whether it was on time: answered
 * leads count, and so do unanswered ones whose due time has passed, unless a purchase won the lead before then.
 * Leads that began with a booking, or with no due time, aren't judged.
 */
export function replyJudgement(lead: Lead, nowMs: number): "on_time" | "late" | null {
  if (lead.replyDueAt === null) return null;
  const due = ms(lead.replyDueAt);
  if (lead.firstReplyAt !== null) return ms(lead.firstReplyAt) <= due ? "on_time" : "late";
  if (lead.won && ms(lead.won.at) < due) return null;
  return nowMs >= due ? "late" : null;
}

/** What a set of leads scored, as of `nowMs`. */
export function scoreLeads(leads: readonly Lead[], nowMs: number): LeadScore {
  const needing = leads.filter((l) => l.replyDueAt !== null);
  // A lead has its open hours to a first reply exactly when it has a first reply.
  const replyHours = needing.flatMap((l) => (l.firstReplyBusinessHours !== null ? [l.firstReplyBusinessHours] : []));
  const judged = needing.map((l) => replyJudgement(l, nowMs)).filter((j) => j !== null);
  const withinTarget = judged.filter((j) => j === "on_time").length;
  const answered = leads.filter((l) => l.firstReplyAt !== null);
  const quiet = answered.filter(wentQuiet).length;
  // A lead with a win is won: a person's close never stands against a purchase.
  const won = leads.filter((l) => l.won !== null);
  // The desk only counts a purchase made after the lead started, so this is never negative.
  const days = won.map((l) => (ms(l.won!.at) - ms(l.firstSeenAt)) / DAY_MS);
  return {
    leads: leads.length,
    reply: {
      needed: needing.length,
      answered: replyHours.length,
      medianHours: medianOf(replyHours),
      p90Hours: p90Of(replyHours),
      judged: judged.length,
      withinTarget,
      withinTargetShare: shareOf(withinTarget, judged.length),
    },
    quiet: { answered: answered.length, goneQuiet: quiet, share: shareOf(quiet, answered.length) },
    won: {
      count: won.length,
      rate: shareOf(won.length, leads.length),
      cents: won.reduce((n, l) => n + (l.won!.cents ?? 0), 0),
      withoutAmount: won.filter((l) => l.won!.cents === null).length,
      medianDaysToWin: medianOf(days),
    },
  };
}

function groups(leads: readonly Lead[], nowMs: number, keyOf: (l: Lead) => string, labelOf: (key: string) => string): LeadScoreGroup[] {
  const by = new Map<string, Lead[]>();
  for (const l of leads) by.set(keyOf(l), [...(by.get(keyOf(l)) ?? []), l]);
  return [...by.entries()].map(([key, list]) => ({ key, label: labelOf(key), score: scoreLeads(list, nowMs) }));
}

/** The leads first seen from `from` up to, not including, `to`. Leads are never first seen after now. */
const within = (leads: readonly Lead[], from: string, to: string) => leads.filter((l) => l.firstSeenAt >= from && l.firstSeenAt < to);

function period(leads: readonly Lead[], fromDay: string, toDay: string, label: string, timeZone: string, nowMs: number): LeadScorecardPeriod {
  const from = dayBounds(fromDay, timeZone).from;
  const end = dayBounds(toDay, timeZone).to;
  const complete = ms(end) <= nowMs;
  const to = complete ? end : new Date(nowMs).toISOString();
  const here = within(leads, from, end);
  const bySource = groups(here, nowMs, (l) => l.source, (k) => k).sort((a, b) => b.score.leads - a.score.leads || a.key.localeCompare(b.key));
  const kindOrder = (k: string) => LEAD_KINDS.indexOf(k as LeadKind);
  const byKind = groups(here, nowMs, (l) => l.kind, (k) => leadKindWords(k as LeadKind)).sort((a, b) => kindOrder(a.key) - kindOrder(b.key));
  return {
    label,
    fromDay,
    toDay,
    from,
    to,
    complete,
    overall: scoreLeads(here, nowMs),
    bySource,
    byKind,
    citation: { eventIds: [...new Set(here.flatMap((l) => l.eventIds))], systems: [...new Set(here.map((l) => l.source))].sort() },
  };
}

// ---------------------------------------------------------------------------
// Trend

const percent = (share: number | null) => (share === null ? null : round1(share * 100));
const figure = (current: number | null, previous: number | null, round: (n: number) => number = (n) => n): TrendFigure => ({
  current,
  previous,
  change: current === null || previous === null ? null : round(current - previous),
});

/** The current period against the previous one, figure by figure, and in words. */
export function leadTrend(current: LeadScore, previous: LeadScore, replyTargetHours: number, than = "the period before"): LeadTrend {
  const trend = {
    leads: figure(current.leads, previous.leads),
    medianReplyHours: figure(current.reply.medianHours, previous.reply.medianHours, round1),
    withinTargetPercent: figure(percent(current.reply.withinTargetShare), percent(previous.reply.withinTargetShare), round1),
    goneQuietPercent: figure(percent(current.quiet.share), percent(previous.quiet.share), round1),
    winRatePercent: figure(percent(current.won.rate), percent(previous.won.rate), round1),
    wonCents: figure(current.won.cents, previous.won.cents),
  };
  return { ...trend, text: trendText(trend, replyTargetHours, than) };
}

const points = (n: number) => `${Math.abs(round1(n))} ${Math.abs(round1(n)) === 1 ? "point" : "points"}`;

function trendText(t: Omit<LeadTrend, "text">, replyTargetHours: number, than: string): string {
  const parts: string[] = [];
  const leads = t.leads.change!;
  parts.push(leads === 0 ? `leads in held at ${t.leads.current}` : `leads in ${leads > 0 ? "up" : "down"} ${Math.abs(leads)}, from ${t.leads.previous} to ${t.leads.current}`);
  const reply = t.medianReplyHours.change;
  if (reply !== null) {
    parts.push(
      reply === 0
        ? `median first reply unchanged at ${hours(t.medianReplyHours.current!)}`
        : `median first reply ${reply < 0 ? "faster" : "slower"} by ${hours(Math.abs(reply))}, from ${hours(t.medianReplyHours.previous!)} to ${hours(t.medianReplyHours.current!)}`,
    );
  }
  const shareWords = (f: TrendFigure, what: string) => {
    if (f.change === null) return;
    parts.push(f.change === 0 ? `${what} unchanged at ${f.current}%` : `${what} ${f.change > 0 ? "up" : "down"} ${points(f.change)}, from ${f.previous}% to ${f.current}%`);
  };
  shareWords(t.withinTargetPercent, `answered within ${plural(replyTargetHours, "open hour")}`);
  shareWords(t.goneQuietPercent, "gone quiet");
  shareWords(t.winRatePercent, "win rate");
  const cents = t.wonCents.change!;
  if (cents !== 0) parts.push(`won revenue ${cents > 0 ? "up" : "down"} ${dollars(Math.abs(cents))}, from ${dollars(t.wonCents.previous!)} to ${dollars(t.wonCents.current!)}`);
  const held = [t.medianReplyHours, t.withinTargetPercent, t.winRatePercent].some((f) => f.change === null);
  return `Against ${than}: ${parts.join("; ")}.${held ? ` Figures with fewer than ${SCORECARD_MIN_SAMPLE} leads on either side aren't compared.` : ""}`;
}

// ---------------------------------------------------------------------------
// Callouts

/** The slowest channel and the best-converting source over a period, each only when two or more sources have enough leads to compare. */
export function leadCallouts(p: LeadScorecardPeriod): LeadCallouts {
  const text: string[] = [];
  const timed = p.bySource.filter((g) => g.score.reply.answered >= SCORECARD_MIN_SAMPLE && g.score.reply.medianHours !== null);
  let slowestChannel: LeadCallouts["slowestChannel"] = null;
  if (timed.length >= 2) {
    const slow = [...timed].sort((a, b) => b.score.reply.medianHours! - a.score.reply.medianHours! || b.score.reply.p90Hours! - a.score.reply.p90Hours! || a.key.localeCompare(b.key))[0]!;
    slowestChannel = { source: slow.key, medianHours: slow.score.reply.medianHours!, answered: slow.score.reply.answered, overallMedianHours: p.overall.reply.medianHours };
    text.push(
      `Slowest channel: ${slow.key}, a median ${hours(slow.score.reply.medianHours!)} to a first reply over ${plural(slow.score.reply.answered, "answered lead")}${
        p.overall.reply.medianHours !== null ? `, against ${hours(p.overall.reply.medianHours)} for all leads` : ""
      }.`,
    );
  } else {
    text.push(`Too few answered leads by channel to say which is slowest: two channels each need ${SCORECARD_MIN_SAMPLE}.`);
  }
  const sized = p.bySource.filter((g) => g.score.won.rate !== null);
  let bestSource: LeadCallouts["bestSource"] = null;
  if (sized.length >= 2) {
    // bySource is in order of most leads, then by name, and sorting keeps that order among equal rates.
    const best = [...sized].sort((a, b) => b.score.won.rate! - a.score.won.rate!)[0]!;
    if (best.score.won.count > 0) {
      bestSource = { source: best.key, won: best.score.won.count, leads: best.score.leads, rate: best.score.won.rate! };
      text.push(`Best-converting source: ${best.key}, ${best.score.won.count} of ${best.score.leads} leads won (${percent(best.score.won.rate)}%).`);
    } else text.push("No source has won a lead yet in this period.");
  } else {
    text.push(`Too few leads by source to say which converts best: two sources each need ${SCORECARD_MIN_SAMPLE}.`);
  }
  return { slowestChannel, bestSource, text };
}

// ---------------------------------------------------------------------------
// Words

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const hours = (h: number) => `${round1(h)} open ${round1(h) === 1 ? "hour" : "hours"}`;
const pct = (share: number | null, part: number, whole: number) => (share === null ? `${part} of ${whole}` : `${percent(share)}%`);

/** One score in words, saying counts instead of figures held back for too small a sample. */
export function scoreText(s: LeadScore, replyTargetHours: number): string {
  if (s.leads === 0) return "no leads";
  const parts = [plural(s.leads, "lead")];
  if (s.reply.answered === 0) parts.push(s.reply.needed ? "none answered yet" : "none needed a reply");
  else if (s.reply.medianHours === null) parts.push(`${s.reply.answered} answered, too few for a median reply time`);
  else parts.push(`median first reply ${hours(s.reply.medianHours)}${s.reply.p90Hours !== null ? ` (90th percentile ${hours(s.reply.p90Hours)})` : ""}`);
  if (s.reply.judged) parts.push(`${pct(s.reply.withinTargetShare, s.reply.withinTarget, s.reply.judged)} answered within ${plural(replyTargetHours, "open hour")}`);
  if (s.quiet.answered) parts.push(`${pct(s.quiet.share, s.quiet.goneQuiet, s.quiet.answered)} of those answered went quiet`);
  const won = s.won.count === 0 ? "none won yet" : `${s.won.count} won${s.won.rate !== null ? ` (${percent(s.won.rate)}%)` : ""} for ${dollars(s.won.cents)}`;
  parts.push(won);
  if (s.won.withoutAmount) parts.push(`${plural(s.won.withoutAmount, "win")} with no amount on record`);
  if (s.won.medianDaysToWin !== null) parts.push(`median ${round1(s.won.medianDaysToWin)} days from first contact to a win`);
  return parts.join(", ");
}

const groupLine = (title: string, list: readonly LeadScoreGroup[]) => {
  const shown = list.slice(0, SCORECARD_GROUPS_SHOWN).map((g) => {
    const s = g.score;
    const bits = [`${g.label} ${s.leads} in`];
    if (s.reply.medianHours !== null) bits.push(`median reply ${round1(s.reply.medianHours)} h`);
    if (s.reply.withinTargetShare !== null) bits.push(`${percent(s.reply.withinTargetShare)}% on target`);
    bits.push(s.won.rate !== null ? `${s.won.count} won (${percent(s.won.rate)}%)` : `${s.won.count} won`);
    return bits.join(", ");
  });
  const more = list.length - shown.length;
  return `${title}: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
};

function scorecardText(card: Omit<LeadScorecard, "text">): string {
  const t = card.trailing.current;
  if (t.overall.leads === 0 && card.trailing.previous.overall.leads === 0) {
    return `Lead scorecard: no leads in the last ${SCORECARD_TRAILING_DAYS * 2} days, so there is nothing to score yet.`;
  }
  const lines = [
    `Lead scorecard, last ${SCORECARD_TRAILING_DAYS} days (${t.label}): ${scoreText(t.overall, card.replyTargetHours)}.`,
    card.trailing.trend.text,
    ...card.callouts.text,
  ];
  if (t.bySource.length) lines.push(groupLine("By channel", t.bySource));
  if (t.byKind.length) lines.push(groupLine("By kind", t.byKind));
  const w = card.lastWeek.current;
  lines.push(`Last week (${w.label}): ${scoreText(w.overall, card.replyTargetHours)}.`);
  return lines.join("\n");
}

/** The scorecard's one short line: the trailing period, for a brief day that isn't the week's first. */
export function scorecardLine(card: LeadScorecard): string {
  const s = card.trailing.current.overall;
  if (s.leads === 0) return `Leads, last ${SCORECARD_TRAILING_DAYS} days: none in.`;
  return `Leads, last ${SCORECARD_TRAILING_DAYS} days: ${scoreText(s, card.replyTargetHours)}.`;
}

/** The scorecard as the weekly brief shows it: last week against the week before, then the trailing period and its callouts. */
export function scorecardWeekly(card: LeadScorecard): string {
  const w = card.lastWeek;
  return [
    `Last week (${w.current.label}): ${scoreText(w.current.overall, card.replyTargetHours)}.`,
    w.trend.text,
    `Last ${SCORECARD_TRAILING_DAYS} days: ${scoreText(card.trailing.current.overall, card.replyTargetHours)}.`,
    ...card.callouts.text,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The scorecard

/** Monday on or before a day. Weeks start on Monday. */
export function weekStart(day: string): string {
  const weekday = new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

/** True when the store opens on a day: its week has hours that weekday and the day isn't a closed date. */
export function storeOpensOn(day: string, hours: StoreHours): boolean {
  const weekday = new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay();
  return (hours.week[weekday] ?? []).length > 0 && !hours.closedDates.includes(day);
}

/** True when a day is the first day of its week (from Monday) the store opens: the brief's weekly scorecard day. */
export function isFirstOpenDayOfWeek(day: string, hours: StoreHours): boolean {
  if (!storeOpensOn(day, hours)) return false;
  for (let d = weekStart(day); d < day; d = addDays(d, 1)) if (storeOpensOn(d, hours)) return false;
  return true;
}

const span = (fromDay: string, toDay: string) => `${fromDay} to ${toDay}`;

/**
 * The scorecard over the lead desk's leads as of `now`. Pure: the same leads, time and settings give the same
 * scorecard. A lead counts in the period it was first seen; its reply, quiet and win are as they stand at `now`.
 */
export function buildLeadScorecard(leads: readonly Lead[], now: string, settings: LeadScorecardSettings = {}): LeadScorecard {
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const weeks = settings.weeks ?? SCORECARD_DEFAULT_WEEKS;
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > SCORECARD_MAX_WEEKS) throw new RangeError(`weeks must be a whole number from 1 to ${SCORECARD_MAX_WEEKS}`);
  const storeHours = settings.storeHours ?? STORE_HOURS;
  const replyTargetHours = settings.replyTargetHours ?? LEAD_REPLY_TARGET_HOURS;
  const tz = storeHours.timeZone;
  const today = localDay(nowMs, tz);
  const monday = weekStart(today);
  const make = (fromDay: string, toDay: string, label: string) => period(leads, fromDay, toDay, label, tz, nowMs);
  const week = (start: string, label?: string) => make(start, addDays(start, 6), label ?? span(start, addDays(start, 6)));

  const listed = Array.from({ length: weeks }, (_, i) => {
    const start = addDays(monday, -7 * i);
    return week(start, i === 0 ? `${span(start, addDays(start, 6))}, so far` : undefined);
  });
  const lastWeek = week(addDays(monday, -7));
  const weekBefore = week(addDays(monday, -14));
  const trailingStart = addDays(today, -(SCORECARD_TRAILING_DAYS - 1));
  const trailing = make(trailingStart, today, span(trailingStart, today));
  const previousStart = addDays(trailingStart, -SCORECARD_TRAILING_DAYS);
  const previous = make(previousStart, addDays(trailingStart, -1), span(previousStart, addDays(trailingStart, -1)));
  const card: Omit<LeadScorecard, "text"> = {
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: tz,
    replyTargetHours,
    quietDays: settings.quietDays ?? LEAD_QUIET_DAYS,
    minimumSample: SCORECARD_MIN_SAMPLE,
    minimumMedianSample: SCORECARD_MIN_MEDIAN_SAMPLE,
    weeks: listed,
    lastWeek: { current: lastWeek, previous: weekBefore, trend: leadTrend(lastWeek.overall, weekBefore.overall, replyTargetHours, "the week before") },
    trailing: { current: trailing, previous, trend: leadTrend(trailing.overall, previous.overall, replyTargetHours, `the ${SCORECARD_TRAILING_DAYS} days before`) },
    callouts: leadCallouts(trailing),
    notes: [
      "A lead counts in the period it was first seen. Its reply, whether it went quiet and whether it was won are as they stand now, so the latest leads have had the least time to be won.",
      `Percentages and 90th percentiles need at least ${SCORECARD_MIN_SAMPLE} leads behind them and medians at least ${SCORECARD_MIN_MEDIAN_SAMPLE}; below that the counts are given instead.`,
      `Reply times are the store's open hours, on its own clock; the target is ${plural(replyTargetHours, "open hour")} (LEAD_REPLY_TARGET_HOURS). A lead that began with the customer booking a time needs no first reply.`,
      `Won revenue is what the purchase that won each lead came to. The lead desk works leads out for ${LEAD_LOOKBACK_DAYS} days after they are first seen, so a win after that isn't counted.`,
    ],
  };
  return { ...card, text: scorecardText(card) };
}

/**
 * The scorecard as the brief for `date` shows it: weekly on the store's first open day of the week, otherwise one
 * line. Null when there were no leads in the trailing period or the one before, so a store without leads isn't told so daily.
 */
export function briefLeadScorecard(card: LeadScorecard, date: string, hours: StoreHours): BriefLeadScorecard | null {
  if (card.trailing.current.overall.leads === 0 && card.trailing.previous.overall.leads === 0) return null;
  const weekly = isFirstOpenDayOfWeek(date, hours);
  return {
    weekly,
    text: weekly ? scorecardWeekly(card) : scorecardLine(card),
    lastWeek: card.lastWeek.current.overall,
    trailing: card.trailing.current.overall,
    callouts: card.callouts,
  };
}

/** Words that make a lead question one about how the store is doing with them, read as whole words or phrases. */
const SCORECARD_WORDS = ["scorecard", "score", "scores", "doing", "convert", "converts", "converting", "converted", "conversion", "conversions", "performance", "performing", "stats", "metrics", "win rate", "close rate", "closing rate", "response time", "response times", "reply time", "reply times", "how fast", "how quickly", "turn into", "turning into", "turned into"];

/**
 * True when text asks how the store is doing with its leads ("how are we doing on leads?", "lead conversion",
 * "how fast do we reply to inquiries"), as plain words padded with spaces, never a pattern. It must also name leads.
 */
export function asksLeadScorecard(text: string): boolean {
  const lower = text.slice(0, 2_000).toLowerCase();
  // Letters and digits kept, every run of anything else one space, so phrases match across punctuation.
  let spaced = " ";
  for (const ch of lower) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) spaced += ch;
    else if (!spaced.endsWith(" ")) spaced += " ";
  }
  if (!spaced.endsWith(" ")) spaced += " ";
  return mentionsLeads(lower) && SCORECARD_WORDS.some((w) => spaced.includes(` ${w} `));
}
