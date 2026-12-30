import type { CustomDeal, Lead, MemoryStore } from "@karatos/core";
import {
  asksStoreGoals,
  briefStoreGoals,
  buildStoreGoals,
  customerLinks,
  dayBounds,
  storeGoalsSettings,
  storeGoalsSummary,
  storeGoalsOverPeriod,
  type GoalOverPeriod,
  GOAL_MAX_EVENTS,
  GOAL_REPEAT_HISTORY_DAYS,
  GOAL_SALE_TYPES,
  GOAL_SALES_DAYS,
  type BriefStoreGoals,
  type FeedId,
  type FeedCoverage,
  type InstanceCoverage,
  type MarketingReturn,
  type MoneyList,
  type SiteFunnel,
  type StoreGoal,
  type StoreGoalsReport,
  type StoreGoalsSettings,
} from "@karatos/retail";

/**
 * Store goals on a running instance: reads completed sales (a year and a month, or three years when a
 * repeat-customer goal is set), the lead desk's leads and their inquiry signals and the custom deal funnel's deals,
 * and builds each goal's figures, pace, streak and gap each time it is read; the brief's Goals section, "are we on
 * track?" in ask, the Slack agents' context and QUALITY_LEAD_MIN_CENTS's calibration. "What would close the gap"
 * picks from the money list, the website funnel and marketing return as they stand. Read-only: nothing is sent or
 * changed anywhere. See docs/store-goals.md.
 */

export interface StoreGoalsOptions {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  /** STORE_GOALS, parsed. */
  goals: readonly StoreGoal[];
  /** QUALITY_LEAD_MIN_CENTS. Absent: 300000. */
  settings?: Partial<StoreGoalsSettings>;
  now?: () => Date;
  /** The lead desk's current leads. Absent: no lead desk, so custom leads are none. */
  leads?: () => Promise<readonly Lead[]>;
  /** The custom deal funnel's deals. Absent: no funnel. */
  deals?: () => Promise<readonly CustomDeal[]>;
  /** What "what would close the gap" picks from. Each absent or failing is left out. */
  moneyList?: () => Promise<MoneyList>;
  siteFunnel?: () => Promise<SiteFunnel>;
  marketing?: () => Promise<MarketingReturn>;
  /** Each feed's coverage, so a goal nothing feeds is not connected, never 0. */
  coverage?: () => Promise<InstanceCoverage>;
  log?: (line: string) => void;
}

const DAY_MS = 86_400_000;

/** The feeds a goal's figures stand on. */
const GOAL_FEEDS: readonly FeedId[] = ["sales", "leads", "custom_deals"];

export function createStoreGoals(options: StoreGoalsOptions) {
  const settings = storeGoalsSettings(options.settings ?? {});
  const now = options.now ?? (() => new Date());
  const org = options.organizationId;
  const log = options.log ?? ((line: string) => console.error(line));
  const repeat = options.goals.some((g) => g.metric === "repeat_customer_share");

  /** One gap source, or null when it fails: the goals stand without it. */
  const optional = async <T,>(name: string, read: (() => Promise<T>) | undefined): Promise<T | null> => {
    if (!read) return null;
    try {
      return await read();
    } catch (error) {
      log(`store goals: ${name} couldn't be read (${error instanceof Error ? error.name : "unknown error"}), so its items are left out`);
      return null;
    }
  };

  /** The goals judged at `at`, with "what would close the gap" when `gap` is true. */
  async function report(at: Date, gap: boolean): Promise<StoreGoalsReport> {
    const generatedAt = now().toISOString();
    if (!options.goals.length) return buildStoreGoals({ organizationId: org, timeZone: options.timeZone, now: at.toISOString(), generatedAt, goals: [], settings, sales: { events: [], truncated: false }, salesFrom: at.toISOString(), leads: null, inquiries: [], deals: null });
    const asOf = at.getTime();
    const salesFrom = new Date(asOf - (repeat ? GOAL_REPEAT_HISTORY_DAYS : GOAL_SALES_DAYS) * DAY_MS).toISOString();
    const [events, identities, inquiries, leads, deals, coverage] = await Promise.all([
      options.memory.eventsBetween(org, GOAL_SALE_TYPES, salesFrom, new Date(asOf + 1).toISOString(), GOAL_MAX_EVENTS + 1),
      options.memory.recentSignals(org, GOAL_MAX_EVENTS, ["customer.identity", "customer.touch"]),
      options.memory.recentSignals(org, GOAL_MAX_EVENTS, ["lead.inquiry"]),
      options.leads ? options.leads() : Promise.resolve(null),
      options.deals ? options.deals() : Promise.resolve(null),
      options.coverage ? options.coverage().catch(() => null) : Promise.resolve(null),
    ]);
    const [moneyList, siteFunnel, marketing] = gap
      ? await Promise.all([optional("the money list", options.moneyList), optional("the website funnel", options.siteFunnel), optional("marketing return", options.marketing)])
      : [null, null, null];
    const links = customerLinks(identities);
    const feeds: Partial<Record<FeedId, FeedCoverage>> | undefined = coverage ? Object.fromEntries(GOAL_FEEDS.map((f) => [f, coverage.feeds[f]])) : undefined;
    return buildStoreGoals({
      organizationId: org,
      timeZone: options.timeZone,
      now: new Date(asOf).toISOString(),
      generatedAt,
      goals: options.goals,
      settings,
      sales: { events: events.slice(0, GOAL_MAX_EVENTS), truncated: events.length > GOAL_MAX_EVENTS },
      salesFrom,
      customerOf: (ref) => links.find(ref),
      leads,
      inquiries,
      deals,
      ...(feeds ? { coverage: feeds } : {}),
      ...(gap ? { gap: { moneyList, siteFunnel, marketing } } : {}),
    });
  }

  return {
    settings,
    goals: options.goals,
    /** Every goal as of now, with what would close each gap. */
    report: (): Promise<StoreGoalsReport> => report(now(), true),
    /**
     * The brief's Goals section for the day a brief covers: each goal judged at the end of that day (or now, while it
     * is under way), without the gap items. Null with no goals set.
     */
    async brief(date: string): Promise<BriefStoreGoals | null> {
      if (!options.goals.length) return null;
      const end = Math.min(now().getTime(), Date.parse(dayBounds(date, options.timeZone).to) - 1);
      return briefStoreGoals(await report(new Date(end), false));
    },
    /**
     * Every goal over the store days fromDay through toDay (the year review): its whole periods inside them, how many
     * were met and the longest run. Empty with no goals set.
     */
    async overPeriod(fromDay: string, toDay: string): Promise<GoalOverPeriod[]> {
      if (!options.goals.length) return [];
      const at = now();
      const start = Date.parse(dayBounds(fromDay, options.timeZone).from) - (repeat ? GOAL_REPEAT_HISTORY_DAYS : 7) * DAY_MS;
      const salesFrom = new Date(start).toISOString();
      const end = Math.min(at.getTime() + 1, Date.parse(dayBounds(toDay, options.timeZone).to));
      const [events, identities, inquiries, leads, deals, coverage] = await Promise.all([
        options.memory.eventsBetween(org, GOAL_SALE_TYPES, salesFrom, new Date(end).toISOString(), GOAL_MAX_EVENTS + 1),
        options.memory.recentSignals(org, GOAL_MAX_EVENTS, ["customer.identity", "customer.touch"]),
        options.memory.recentSignals(org, GOAL_MAX_EVENTS, ["lead.inquiry"]),
        options.leads ? options.leads() : Promise.resolve(null),
        options.deals ? options.deals() : Promise.resolve(null),
        options.coverage ? options.coverage().catch(() => null) : Promise.resolve(null),
      ]);
      const links = customerLinks(identities);
      const feeds: Partial<Record<FeedId, FeedCoverage>> | undefined = coverage ? Object.fromEntries(GOAL_FEEDS.map((f) => [f, coverage.feeds[f]])) : undefined;
      // A sales goal's periods are judged from the first sale on record, not before.
      const first = events.length ? events.reduce((min, e) => (e.occurredAt < min ? e.occurredAt : min), events[0]!.occurredAt) : at.toISOString();
      return storeGoalsOverPeriod(
        { organizationId: org, timeZone: options.timeZone, now: at.toISOString(), goals: options.goals, settings, sales: { events: events.slice(0, GOAL_MAX_EVENTS), truncated: events.length > GOAL_MAX_EVENTS }, salesFrom: first, customerOf: (ref) => links.find(ref), leads, inquiries, deals, ...(feeds ? { coverage: feeds } : {}) },
        fromDay,
        toDay,
      );
    },
    /** Each custom deal's won value, in cents, for deals whose deposit came in from `from` to `to`, for QUALITY_LEAD_MIN_CENTS. */
    async wonDealValues(from: string, to: string): Promise<number[]> {
      const deals = options.deals ? await options.deals() : [];
      return deals.filter((d) => d.depositAt !== null && d.depositAt >= from && d.depositAt < to && (d.wonCents ?? 0) > 0).map((d) => d.wonCents!);
    },
  };
}

export type StoreGoalsService = ReturnType<typeof createStoreGoals>;

/** Context for the agent runtime: when a request asks about the goals, each goal's figures and status, counts and dollars only. */
export function storeGoalsContext(service: Pick<StoreGoalsService, "report">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksStoreGoals(request)) return null;
    return storeGoalsSummary(await service.report());
  };
}
