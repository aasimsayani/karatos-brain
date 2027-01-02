import type { BriefStore, MemoryStore, StoredEvent } from "@karatos/core";
import {
  type BriefMemoDesk,
  type BriefVendorDesk,
  addDays,
  BRIEF_MAX_EVENTS_PER_DAY,
  BRIEF_OPEN_LOOKBACK_DAYS,
  BRIEF_SALE_TYPES,
  buildDailyBrief,
  dayBounds,
  localDay,
  wallClock,
  zonedInstant,
  type BriefEvents,
  type BriefSyncInput,
  type DailyBrief,
  type PaceSettings,
  type LeadDeskSummary,
  type BriefLeadScorecard,
  type BriefMoneyList,
  type BriefCustomFunnel,
  type BriefReviewDesk,
  type BriefMarketingReturn,
  type BriefProductPerformance,
  type BriefCatalogGaps,
  type BriefAppointments,
  type BriefAudiences,
  type BriefSeasonPlan,
  type BriefOpenToBuy,
  type BriefCustomerValue,
  type BriefPairings,
  type BriefSiteFunnel,
  type BriefStoreGoals,
  type BriefYearReview,
  type BriefPriceCheck,
  type BriefReturns,
  type BriefRepairDesk,
  type BriefGoldBuying,
  type BriefGiftCards,
  type BriefMoneyResults,
  type InstanceCoverage,
} from "@karatos/retail";
import { readBriefPace } from "./sales-pace.js";

/**
 * The daily brief on a running instance: reading what one day's brief needs
 * from the store, and building yesterday's brief once each morning at the
 * store's local hour. See docs/daily-brief.md.
 */

export const DEFAULT_BRIEF_HOUR = 7;

/** After a failed build, the next try. */
export const BRIEF_RETRY_MS = 15 * 60_000;

/** How long a webhook delivery may take before it is given up. */
export const BRIEF_WEBHOOK_TIMEOUT_MS = 10_000;

export interface BriefSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  /** What the sync runner knows now. Absent: the brief says sync results aren't available. */
  sync?: () => BriefSyncInput;
  now?: () => Date;
  /** The settings sales pace runs with. Absent: the defaults. */
  pace?: Partial<PaceSettings>;
  /** The lead desk's summary. Absent: the brief has no Leads section. One that fails leaves the section out and is logged. */
  leads?: () => Promise<LeadDeskSummary>;
  /**
   * The lead scorecard as the brief for a day shows it (weekly on the store's first open day of the week), or null
   * when there were no leads to score. Absent: no scorecard section. One that fails leaves the section out and is logged.
   */
  leadScorecard?: (date: string) => Promise<BriefLeadScorecard | null>;
  /**
   * The money list as of the brief's build: its top entries and the value at stake, or null when there is nothing on
   * it. Absent: no money list section. One that fails leaves the section out and is logged.
   */
  moneyList?: () => Promise<BriefMoneyList | null>;
  /**
   * The custom deal funnel as of the brief's build: the last 30 days in a line and the top follow-ups, or null when it
   * has no deals. Absent: no custom deals section. One that fails leaves the section out and is logged.
   */
  customFunnel?: () => Promise<BriefCustomFunnel | null>;
  /**
   * The review desk as of the brief's build: the last 30 days in a line, the reviews to reply to and the customers to
   * ask, or null when no review source has sent anything. Absent: no reviews section. One that fails leaves it out and is logged.
   */
  reviewDesk?: () => Promise<BriefReviewDesk | null>;
  /**
   * Marketing return as the brief for a day shows it (weekly on the store's first open day of the week), or null when
   * there is no ad spend or email campaign to report on. Absent: no marketing section. One that fails leaves it out and is logged.
   */
  marketing?: (date: string) => Promise<BriefMarketingReturn | null>;
  /**
   * Product performance as of the brief's build: the last 28 days in a line and the top callouts, or null when there is
   * no GA4 or storefront data. Absent: no Online products section. One that fails leaves it out and is logged.
   */
  products?: () => Promise<BriefProductPerformance | null>;
  /**
   * Catalog gaps as of the brief's build: the gaps in a line and the top five, or null when there is nothing to
   * compare. Shown only when both a website store and a stock system are connected. Absent: no Catalog gaps section.
   * One that fails leaves it out and is logged.
   */
  catalog?: () => Promise<BriefCatalogGaps | null>;
  /**
   * The appointment desk's Today's appointments for a brief's day (the morning after it), shown when a booking system
   * is connected. Absent: no appointments section. One that fails leaves it out and is logged.
   */
  appointments?: (day: string) => Promise<BriefAppointments | null>;
  /**
   * Audiences' Monday line for the morning a brief is read (the day after it): the two biggest segments by value. Null
   * on other days. Absent: no audiences line. One that fails leaves it out and is logged.
   */
  audiences?: (day: string) => Promise<BriefAudiences | null>;
  /**
   * The season plan's section for the morning a brief is read (the day after it): daily from SEASON_LEAD_DAYS before
   * the next peak to the peak. Null outside that. Absent: no season section. One that fails leaves it out and is logged.
   */
  season?: (day: string) => Promise<BriefSeasonPlan | null>;
  /**
   * Open to buy's section for the morning a brief is read (the day after it): the month's plan by category on its first
   * open day, or an alert when a category went overbought this month. Null otherwise. Absent: no section. One that fails
   * leaves it out and is logged.
   */
  openToBuy?: (day: string) => Promise<BriefOpenToBuy | null>;
  /**
   * The memo desk's section: memo pieces due back within a week or overdue, as of when the brief is built. Null with
   * none. Absent: no section. One that fails leaves it out and is logged.
   */
  memo?: () => Promise<BriefMemoDesk | null>;
  /**
   * The vendor desk's section: late purchase orders, over-billed invoice lines and warranty gaps, as of when the brief is
   * built. Null with none. Absent: no section. One that fails leaves it out and is logged.
   */
  vendors?: () => Promise<BriefVendorDesk | null>;
  /**
   * Customer value's section for the morning a brief is read (the day after it): last month's new customers by channel
   * and their projected year, on the month's first open day. Null otherwise. Absent: no section. One that fails leaves it
   * out and is logged.
   */
  customerValue?: (day: string) => Promise<BriefCustomerValue | null>;
  /**
   * Pairings' Monday section for the morning a brief is read (the day after it): the top pair, the top cross-sell and
   * the customers ready for the next piece. Null on other days. Absent: no section. One that fails leaves it out and is logged.
   */
  pairings?: (day: string) => Promise<BriefPairings | null>;
  /**
   * The website funnel's section for the morning a brief is read (the day after it): weekly on Mondays, and on other
   * days when a step's 7-day conversion fell past FUNNEL_DROP_ALERT_PERCENT. Null otherwise. Absent: no section. One that
   * fails leaves it out and is logged.
   */
  siteFunnel?: (day: string) => Promise<BriefSiteFunnel | null>;
  /**
   * The Goals section for the day the brief covers: each goal with that day and its period so far, and on pace or not.
   * Null with no goals set. Absent: no section. One that fails leaves it out and is logged.
   */
  goals?: (day: string) => Promise<BriefStoreGoals | null>;
  /**
   * The year review's mention for the day the brief covers, read the morning after: on the first open day of January and
   * of each quarter. Null on other days. Absent: no mention. One that fails leaves it out and is logged.
   */
  yearReview?: (day: string) => Promise<BriefYearReview | null>;
  /**
   * The price check's section: a metal move in the day, or a piece flagged now that wasn't a day earlier. Null otherwise.
   * Absent: no section. One that fails leaves it out and is logged.
   */
  priceCheck?: () => Promise<BriefPriceCheck | null>;
  /**
   * The returns desk's Returns section: open returns to save and the worst hotspot. Null when there are none. Absent: no
   * Returns section. One that fails leaves it out and is logged.
   */
  returns?: () => Promise<BriefReturns | null>;
  /**
   * The repair desk's Repairs section: late jobs and pickups waiting. Null when there are none. Absent: no Repairs
   * section. One that fails leaves it out and is logged.
   */
  repairs?: () => Promise<BriefRepairDesk | null>;
  /**
   * The gold buying desk's Gold buying section: its actions. Null when there are none. Absent: no Gold buying section.
   * One that fails leaves it out and is logged.
   */
  goldBuying?: () => Promise<BriefGoldBuying | null>;
  /**
   * The gift card desk's Gift cards section: holiday cards unredeemed past GIFT_CARD_NUDGE_DAYS. Null when there are
   * none. Absent: no Gift cards section. One that fails leaves it out and is logged.
   */
  giftCards?: () => Promise<BriefGiftCards | null>;
  /**
   * Money list results' weekly "What the money list brought in" for a brief's day: on the store's first open day of the
   * week, when anything marked done in the last 7 days settled or was credited. Absent: no such section. One that
   * fails leaves it out and is logged.
   */
  moneyResults?: (day: string) => Promise<BriefMoneyResults | null>;
  /**
   * Which systems feed each section and how their syncs stand (see coverage.ts). Given, a section nothing connected
   * feeds is null and says "not connected: …" in place of 0. One that fails is logged and the brief is built without it.
   */
  coverage?: () => Promise<InstanceCoverage>;
}

async function readDay(memory: MemoryStore, organizationId: string, bounds: { from: string; to: string }): Promise<BriefEvents> {
  const events: StoredEvent[] = await memory.eventsBetween(organizationId, BRIEF_SALE_TYPES, bounds.from, bounds.to, BRIEF_MAX_EVENTS_PER_DAY + 1);
  return { events: events.slice(0, BRIEF_MAX_EVENTS_PER_DAY), truncated: events.length > BRIEF_MAX_EVENTS_PER_DAY };
}

/** The store day before the one `now` falls on. */
export function yesterdayIn(now: Date, timeZone: string): string {
  return addDays(localDay(now.getTime(), timeZone), -1);
}

/**
 * Reads everything a day's brief needs and builds it. Recommendations count
 * if they were raised in the BRIEF_OPEN_LOOKBACK_DAYS before the morning after
 * the day (or before now, for a day that has just ended or is under way).
 */
export async function readDailyBrief(sources: BriefSources, date: string): Promise<DailyBrief> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const day = dayBounds(date, timeZone);
  const lastWeek = dayBounds(addDays(date, -7), timeZone);
  const until = Math.min(now.getTime(), Date.parse(day.to) + 86_400_000);
  const since = until - BRIEF_OPEN_LOOKBACK_DAYS * 86_400_000;
  const recommendations = await memory.recommendationsBetween(organizationId, new Date(since).toISOString(), new Date(until).toISOString());
  const [dayEvents, lastWeekEvents, lastSaleBefore, feedback, pace, leads, leadScorecard, moneyList, customFunnel, reviewDesk, marketing, products, catalog, appointments, audiences, season, pairings, siteFunnel, goals, priceCheck, moneyResults, returns, giftCards, openToBuy, customerValue, yearReview, repairs, goldBuying, memo, vendors, coverage] = await Promise.all([
    readDay(memory, organizationId, day),
    readDay(memory, organizationId, lastWeek),
    memory.latestEventBefore(organizationId, BRIEF_SALE_TYPES, day.from),
    memory.listFeedback(organizationId, recommendations.map((r) => r.id)),
    readBriefPace({ memory, organizationId, timeZone, now: () => now, ...(sources.pace ? { settings: sources.pace } : {}) }, date),
    sources.leads
      ? sources.leads().catch((error: unknown) => {
          console.error(`brief ${date}: the lead desk couldn't be read (${error instanceof Error ? error.name : "unknown error"}), so the Leads section is left out`);
          return undefined;
        })
      : undefined,
    sources.leadScorecard
      ? sources.leadScorecard(date).catch((error: unknown) => {
          console.error(`brief ${date}: the lead scorecard couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.moneyList
      ? sources.moneyList().catch((error: unknown) => {
          console.error(`brief ${date}: the money list couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.customFunnel
      ? sources.customFunnel().catch((error: unknown) => {
          console.error(`brief ${date}: the custom deal funnel couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.reviewDesk
      ? sources.reviewDesk().catch((error: unknown) => {
          console.error(`brief ${date}: the review desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.marketing
      ? sources.marketing(date).catch((error: unknown) => {
          console.error(`brief ${date}: marketing return couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.products
      ? sources.products().catch((error: unknown) => {
          console.error(`brief ${date}: product performance couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.catalog
      ? sources.catalog().catch((error: unknown) => {
          console.error(`brief ${date}: catalog gaps couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so they are left out`);
          return null;
        })
      : null,
    sources.appointments
      ? sources.appointments(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: the appointment desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    // Audiences on Mondays: the morning the brief is read, the day after the day it covers.
    sources.audiences
      ? sources.audiences(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: audiences couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so they are left out`);
          return null;
        })
      : null,
    // The season plan, read the morning after the day the brief covers.
    sources.season
      ? sources.season(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: the season plan couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    // Pairings, read the Monday morning after the day the brief covers.
    sources.pairings
      ? sources.pairings(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: pairings couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so they are left out`);
          return null;
        })
      : null,
    // The website funnel, read the morning after the day the brief covers.
    sources.siteFunnel
      ? sources.siteFunnel(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: the website funnel couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    // The goals, judged at the end of the day the brief covers.
    sources.goals
      ? sources.goals(date).catch((error: unknown) => {
          console.error(`brief ${date}: the store goals couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so they are left out`);
          return null;
        })
      : null,
    sources.priceCheck
      ? sources.priceCheck().catch((error: unknown) => {
          console.error(`brief ${date}: the price check couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.moneyResults
      ? sources.moneyResults(date).catch((error: unknown) => {
          console.error(`brief ${date}: money list results couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so they are left out`);
          return null;
        })
      : null,
    sources.returns
      ? sources.returns().catch((error: unknown) => {
          console.error(`brief ${date}: the returns desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.giftCards
      ? sources.giftCards().catch((error: unknown) => {
          console.error(`brief ${date}: the gift card desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    // Open to buy, read the morning after the day the brief covers.
    sources.openToBuy
      ? sources.openToBuy(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: open to buy couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    // Customer value, read the morning after the day the brief covers.
    sources.customerValue
      ? sources.customerValue(addDays(date, 1)).catch((error: unknown) => {
          console.error(`brief ${date}: customer value couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.yearReview
      ? sources.yearReview(date).catch((error: unknown) => {
          console.error(`brief ${date}: the year review couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so its mention is left out`);
          return null;
        })
      : null,
    sources.repairs
      ? sources.repairs().catch((error: unknown) => {
          console.error(`brief ${date}: the repair desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.goldBuying
      ? sources.goldBuying().catch((error: unknown) => {
          console.error(`brief ${date}: the gold buying desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.memo
      ? sources.memo().catch((error: unknown) => {
          console.error(`brief ${date}: the memo desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.vendors
      ? sources.vendors().catch((error: unknown) => {
          console.error(`brief ${date}: the vendor desk couldn't be worked out (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
          return null;
        })
      : null,
    sources.coverage
      ? sources.coverage().catch((error: unknown) => {
          console.error(`brief ${date}: coverage couldn't be read (${error instanceof Error ? error.name : "unknown error"}), so sections are shown as worked out`);
          return null;
        })
      : null,
  ]);
  return buildDailyBrief({
    organizationId,
    date,
    timeZone,
    generatedAt: now.toISOString(),
    day: dayEvents,
    lastWeek: lastWeekEvents,
    lastSaleBefore,
    recommendations,
    feedback,
    pace,
    ...(sources.sync ? { sync: sources.sync() } : {}),
    ...(leads ? { leads } : {}),
    ...(leadScorecard ? { leadScorecard } : {}),
    ...(moneyList ? { moneyList } : {}),
    ...(customFunnel ? { customFunnel } : {}),
    ...(reviewDesk ? { reviewDesk } : {}),
    ...(marketing ? { marketing } : {}),
    ...(products ? { products } : {}),
    ...(catalog ? { catalog } : {}),
    ...(appointments ? { appointments } : {}),
    ...(audiences ? { audiences } : {}),
    ...(season ? { season } : {}),
    ...(pairings ? { pairings } : {}),
    ...(siteFunnel ? { siteFunnel } : {}),
    ...(goals ? { goals } : {}),
    ...(priceCheck ? { priceCheck } : {}),
    ...(moneyResults ? { moneyResults } : {}),
    ...(returns ? { returns } : {}),
    ...(repairs ? { repairs } : {}),
    ...(goldBuying ? { goldBuying } : {}),
    ...(giftCards ? { giftCards } : {}),
    ...(openToBuy ? { openToBuy } : {}),
    ...(customerValue ? { customerValue } : {}),
    ...(yearReview ? { yearReview } : {}),
    ...(memo ? { memo } : {}),
    ...(vendors ? { vendors } : {}),
    ...(coverage ? { coverage } : {}),
  });
}

/**
 * Sends a brief to an operator's webhook: one JSON POST, https only, with a
 * timeout. Never retried, so a slow or failing receiver can't hold up the
 * instance. Errors name the status, never the URL, which may carry a token.
 */
export function webhookDelivery(url: string, fetcher: typeof fetch = fetch, timeoutMs = BRIEF_WEBHOOK_TIMEOUT_MS): (brief: DailyBrief) => Promise<void> {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new Error("BRIEF_WEBHOOK_URL must be an https URL");
  return async (brief) => {
    const response = await fetcher(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "karatos.daily_brief", brief }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`the brief webhook answered ${response.status}`);
  };
}

export interface BriefRunnerOptions {
  store: BriefStore;
  organizationId: string;
  timeZone: string;
  /** The store's local hour, 0 to 23, from which yesterday's brief is built. */
  hour: number;
  build: (date: string) => Promise<DailyBrief>;
  /**
   * Run just before a due brief is built, such as scheduled reasoning, so the
   * brief reports fresh findings. Not run when the brief is not due or already
   * built. A failure is logged and the brief is built anyway.
   */
  beforeBuild?: () => Promise<unknown>;
  /** Where a newly built brief is sent, when an operator set one up. */
  deliver?: (brief: DailyBrief) => Promise<void>;
  log?: (line: string) => void;
  now?: () => Date;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** What one check did. */
export type BriefRunResult =
  | { outcome: "not_due"; date: string }
  | { outcome: "already_built"; date: string }
  | { outcome: "built"; date: string; brief: DailyBrief; delivered: boolean | null }
  | { outcome: "failed"; date: string; error: string };

const describe = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : "unknown error").slice(0, 300);

function counts(brief: DailyBrief): string {
  if (!brief.hasData) return "no synced data to report";
  const s = brief.sales;
  const sales = "note" in s ? (s.status === "no_data" ? "no sales data" : `sales ${s.status.replace("_", " ")}`) : `${s.day.totals.sales} sales, ${s.day.totals.refunds} refunds${s.status === "partial" ? " (partial)" : ""}`;
  const sync = brief.sync.known ? brief.sync.problems.length : 0;
  return `${sales}, ${brief.unusual.length} unusual, ${sync} sync problems, ${brief.waiting.length + brief.moreWaiting} waiting`;
}

/**
 * Builds yesterday's brief once a day, at the configured local hour. Each
 * check looks at the store's own clock: once the hour has come and the day
 * before has no saved brief, it builds, saves and (if set up) delivers it.
 * The saved brief is what stops a second build, so a restart after the hour
 * never builds or sends the same day twice, and a restart before it waits.
 * A day missed while the instance was down is not built late.
 */
export function createBriefRunner(options: BriefRunnerOptions) {
  if (!Number.isInteger(options.hour) || options.hour < 0 || options.hour > 23) throw new RangeError("the brief hour must be a whole hour from 0 to 23");
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? (() => new Date());
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const { timeZone, hour, organizationId } = options;
  let timer: unknown;
  let running: Promise<BriefRunResult> | null = null;
  let stopped = true;

  async function check(): Promise<BriefRunResult> {
    const at = now();
    const date = yesterdayIn(at, timeZone);
    if (Number(wallClock(at.getTime(), timeZone).slice(11, 13)) < hour) return { outcome: "not_due", date };
    try {
      if (await options.store.getBrief(organizationId, date)) return { outcome: "already_built", date };
      if (options.beforeBuild) {
        try {
          await options.beforeBuild();
        } catch (error) {
          log(`brief ${date} went ahead without its first step: ${describe(error)}`);
        }
      }
      const brief = await options.build(date);
      const saved = await options.store.saveBrief({ organizationId, date, generatedAt: brief.generatedAt, brief: brief as unknown as Record<string, unknown> });
      if (!saved) return { outcome: "already_built", date };
      log(`brief ${date} built: ${counts(brief)}`);
      let delivered: boolean | null = null;
      if (options.deliver) {
        try {
          await options.deliver(brief);
          delivered = true;
          log(`brief ${date} sent to the webhook`);
        } catch (error) {
          delivered = false;
          log(`brief ${date} webhook failed: ${describe(error)}`);
        }
      }
      return { outcome: "built", date, brief, delivered };
    } catch (error) {
      const message = describe(error);
      log(`brief ${date} failed: ${message}`);
      return { outcome: "failed", date, error: message };
    }
  }

  /** One check. A check in progress is joined, never doubled. */
  function runOnce(): Promise<BriefRunResult> {
    running ??= check().finally(() => {
      running = null;
    });
    return running;
  }

  /** Milliseconds from `at` to the next time the hour comes round on the store's clock. */
  function untilNext(at: Date): number {
    const today = localDay(at.getTime(), timeZone);
    const todays = zonedInstant(today, hour, timeZone);
    const next = todays > at.getTime() ? todays : zonedInstant(addDays(today, 1), hour, timeZone);
    return next - at.getTime();
  }

  function schedule(ms: number): void {
    if (stopped) return;
    timer = setTimer(() => {
      void runOnce().then((result) => schedule(result.outcome === "failed" ? BRIEF_RETRY_MS : untilNext(now())));
    }, ms);
  }

  return {
    runOnce,
    untilNext,
    /** Checks right away, so a brief due while the instance was restarting is built now, then at the hour each day. */
    start(): void {
      if (!stopped) return;
      stopped = false;
      schedule(0);
    },
    /** Stops scheduling and waits for a check in progress to finish. */
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      await running;
    },
  };
}
