import type { CustomDeal, Lead, MemoryStore, MoneyResultRecord, Signal, StoredEvent } from "@karatos/core";
import {
  addDays,
  asksYearReview,
  briefYearReview,
  buildYearReview,
  comparisonPeriod,
  firstOpenDayOfMonth,
  reviewPeriod,
  reviewPeriodBefore,
  reviewPeriodOfQuestion,
  yearReviewMarkdown,
  yearReviewSummary,
  SEASON_EVENTS,
  YEAR_REVIEW_AD_TYPES,
  YEAR_REVIEW_ANALYTICS_TYPES,
  YEAR_REVIEW_CATALOG_TYPES,
  YEAR_REVIEW_CUSTOMER_HISTORY_DAYS,
  YEAR_REVIEW_EMAIL_TYPES,
  YEAR_REVIEW_GIFT_CARD_TYPES,
  YEAR_REVIEW_MAX_EVENTS,
  YEAR_REVIEW_RETURN_TYPES,
  YEAR_REVIEW_REVIEW_TYPES,
  YEAR_REVIEW_SALE_TYPES,
  YEAR_REVIEW_SIGNAL_KINDS,
  type BriefYearReview,
  type FeedCoverage,
  type FeedId,
  type GoalOverPeriod,
  type InstanceCoverage,
  type OpenToBuy,
  type PaceRead,
  type SeasonEvent,
  type StoreHours,
  type YearReview,
} from "@karatos/retail";
import { HttpError } from "./http.js";

/**
 * The year review on a running instance: GET /v1/review?period=2026|2026-Q4|2026-12 reads the period's and the period
 * before's sales (and three years before them, for new against returning customers), the catalog, reviews, returns,
 * gift cards, ad, analytics and email rows, the lead desk's leads and the custom deal funnel's deals, STORE_GOALS over
 * the period, the value ledger's recommendations, feedback and results, and money list results, and builds the review
 * each time it is read; with the brief's mention on the first open day of January and of each quarter, "how was our
 * year?" in ask, and the Slack agents' context. Read-only: nothing is sent or kept. See docs/year-review.md.
 */

export interface YearReviewOptions {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** The season calendar (SEASON_EVENTS applied). Absent: the built-in peaks. */
  calendar?: readonly SeasonEvent[];
  /** The store's hours, for the brief's first open day. Absent: the 1st. */
  storeHours?: StoreHours;
  /** The lead desk's leads, saved ones included. Absent: no lead desk. */
  leads?: () => Promise<readonly Lead[]>;
  /** The custom deal funnel's deals. Absent: no funnel. */
  deals?: () => Promise<readonly CustomDeal[]>;
  /** STORE_GOALS over the store days fromDay through toDay. Absent: no goals. */
  goals?: (fromDay: string, toDay: string) => Promise<readonly GoalOverPeriod[]>;
  /** Money list results records shown or marked done since a time, and MONEY_RESULT_DAYS. Absent: none. */
  moneyResults?: { recordsSince(from: string): Promise<MoneyResultRecord[]>; windowDays: number };
  /** Open to buy's plan, for the buying focus points. Absent or failing: those rules don't apply. */
  openToBuy?: () => Promise<OpenToBuy>;
  /** The route a customer value report is served at, when the instance has one. */
  customerValueRoute?: string;
  coverage?: () => Promise<InstanceCoverage>;
  log?: (line: string) => void;
}

const DAY_MS = 86_400_000;
/** Most signals read: identity links, return reasons, repairs and store credit spent. */
export const YEAR_REVIEW_SIGNAL_LIMIT = 100_000;
/** The feeds the review's sections stand on. */
const REVIEW_FEEDS: readonly FeedId[] = ["sales", "leads", "custom_deals", "marketing", "reviews", "returns", "gift_cards", "money_list"];

export function createYearReview(options: YearReviewOptions) {
  const now = options.now ?? (() => new Date());
  const org = options.organizationId;
  const tz = options.timeZone;
  const log = options.log ?? ((line: string) => console.error(line));
  const calendar = options.calendar ?? SEASON_EVENTS;

  const optional = async <T,>(name: string, read: (() => Promise<T>) | undefined): Promise<T | null> => {
    if (!read) return null;
    try {
      return await read();
    } catch (error) {
      log(`year review: ${name} couldn't be read (${error instanceof Error ? error.name : "unknown error"}), so it is left out`);
      return null;
    }
  };

  /** The review of the period `id` names (or the default), or a 400 saying why it can't be read. */
  async function report(id: string | null): Promise<YearReview> {
    const at = now();
    const period = reviewPeriod(id, at, tz);
    if ("problem" in period) throw new HttpError(400, period.problem);
    const prev = comparisonPeriod(period, tz);
    const to = period.to;
    const salesFrom = new Date(Date.parse(prev.from) - YEAR_REVIEW_CUSTOMER_HISTORY_DAYS * DAY_MS).toISOString();
    const read = async (types: readonly string[], from: string): Promise<PaceRead> => {
      const events = (await options.memory.eventsBetween(org, types, from, to, YEAR_REVIEW_MAX_EVENTS + 1)) as StoredEvent[];
      return { events: events.slice(0, YEAR_REVIEW_MAX_EVENTS), truncated: events.length > YEAR_REVIEW_MAX_EVENTS };
    };
    // Returns and gift cards look back a year before the period before, for the sale a return came from and the card a redemption spends.
    const yearBack = new Date(Date.parse(prev.from) - 366 * DAY_MS).toISOString();
    const [sales, catalog, reviews, returns, giftCards, ads, analytics, email, signals, leads, deals, goals, coverage, moneyRecords, openToBuy, recommendations] = await Promise.all([
      read(YEAR_REVIEW_SALE_TYPES, salesFrom),
      read(YEAR_REVIEW_CATALOG_TYPES, yearBack),
      read(YEAR_REVIEW_REVIEW_TYPES, prev.from),
      read(YEAR_REVIEW_RETURN_TYPES, yearBack),
      read(YEAR_REVIEW_GIFT_CARD_TYPES, yearBack),
      read(YEAR_REVIEW_AD_TYPES, prev.from),
      read(YEAR_REVIEW_ANALYTICS_TYPES, prev.from),
      read(YEAR_REVIEW_EMAIL_TYPES, prev.from),
      options.memory.recentSignals(org, YEAR_REVIEW_SIGNAL_LIMIT, YEAR_REVIEW_SIGNAL_KINDS) as Promise<Signal[]>,
      options.leads ? options.leads() : Promise.resolve(null),
      options.deals ? options.deals() : Promise.resolve(null),
      options.goals ? options.goals(period.fromDay, period.throughDay) : Promise.resolve(null),
      options.coverage ? options.coverage().catch(() => null) : Promise.resolve(null),
      options.moneyResults ? options.moneyResults.recordsSince(prev.from) : Promise.resolve(null),
      optional("open to buy", options.openToBuy),
      options.memory.recommendationsBetween(org, period.from, to),
    ]);
    const ids = recommendations.map((r) => r.id);
    const [feedback, results] = ids.length ? await Promise.all([options.memory.listFeedback(org, ids), options.memory.listValueResults(org, ids)]) : [[], []];
    const feeds: Partial<Record<FeedId, FeedCoverage>> | undefined = coverage ? Object.fromEntries(REVIEW_FEEDS.map((f) => [f, coverage.feeds[f]])) : undefined;
    return buildYearReview({
      organizationId: org,
      timeZone: tz,
      now: at.toISOString(),
      period,
      sales,
      salesFrom,
      catalog,
      signals: signals.filter((s) => s.organizationId === org),
      calendar,
      leads,
      deals,
      marketing: { ads, analytics, email },
      reviews,
      returns,
      giftCards,
      goals,
      ledger: { recommendations, feedback, results },
      moneyResults: moneyRecords ? { records: moneyRecords, resultDays: options.moneyResults!.windowDays } : null,
      ...(openToBuy ? { openToBuy } : {}),
      ...(options.customerValueRoute ? { customerValueRoute: options.customerValueRoute } : {}),
      ...(feeds ? { coverage: feeds } : {}),
    });
  }

  return {
    /** The review as GET /v1/review serves it. */
    report: (id: string | null = null) => report(id),
    /** The same figures, as printable Markdown. */
    markdown: async (id: string | null = null) => yearReviewMarkdown(await report(id)),
    /** The review a question names ("how was last quarter?", "how was 2025?"), or the default. */
    forQuestion: (question: string) => report(reviewPeriodOfQuestion(question, now(), tz)),
    /**
     * The brief's mention for the day a brief covers, read the morning after: on the first open day of January it is the
     * year just ended, of April, July and October the quarter just ended. Null on any other morning.
     */
    async brief(date: string): Promise<BriefYearReview | null> {
      const readOn = addDays(date, 1);
      const month = readOn.slice(5, 7);
      if (!["01", "04", "07", "10"].includes(month) || readOn !== firstOpenDayOfMonth(readOn, options.storeHours)) return null;
      return briefYearReview(await report(reviewPeriodBefore(readOn)));
    },
  };
}

export type YearReviewService = ReturnType<typeof createYearReview>;

/** Context for the agent runtime: when a request asks about the year (or what KaratOS brought in over it), the review in a few lines, counts and dollars only. */
export function yearReviewContext(service: Pick<YearReviewService, "forQuestion">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksYearReview(request)) return null;
    return yearReviewSummary(await service.forQuestion(request));
  };
}
