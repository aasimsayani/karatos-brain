import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksSeasonPlan,
  briefSeasonPlan,
  buildSeasonPlan,
  isSeasonEventId,
  notConnectedText,
  SEASON_AD_TYPES,
  SEASON_CATALOG_TYPES,
  SEASON_EMAIL_TYPES,
  SEASON_MAX_EVENTS,
  SEASON_SALE_TYPES,
  seasonCalendar,
  seasonEventOf,
  seasonForMoneyList,
  seasonSettings,
  seasonWindows,
  type BriefSeasonPlan,
  type FeedCoverage,
  type InstanceCoverage,
  type PaceRead,
  type SeasonEvent,
  type SeasonEventChanges,
  type SeasonForMoneyList,
  type SeasonPlan,
  type SeasonSettings,
  type StoreHours,
} from "@karatos/retail";
import { HttpError } from "./http.js";

/**
 * The season plan on a running instance: reading what the plan needs (last year's window around the next peak and its
 * baseline, the last 28 days and the same days a year back, the catalog and stock, ad rows and email campaigns),
 * building it each time it is read, the brief's daily section in the lead window, the money list's season entries and
 * the context Slack agents get. Read-only: nothing is ordered, listed, advertised or sent, and no vendor is asked for a
 * write scope. See docs/season-plan.md.
 */

/** Money list entries the season plan gives at most: its top gaps. */
export const SEASON_MONEY_LIST_TOP = 10;

export interface SeasonSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** SEASON_LEAD_DAYS and SEASON_SHIP_DAYS. Absent: 45 and 5. */
  settings?: Partial<SeasonSettings>;
  /** SEASON_EVENTS, read. Absent: the built-in calendar. */
  events?: SeasonEventChanges;
  /** STORE_HOURS and STORE_CLOSED_DATES: a date on a closed day moves to the open day before. */
  storeHours?: StoreHours;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], spans: readonly { from: string; to: string }[]): Promise<PaceRead> {
  const parts = await Promise.all(spans.map((w) => memory.eventsBetween(organizationId, types, w.from, w.to, SEASON_MAX_EVENTS + 1)));
  const seen = new Set<string>();
  const events: StoredEvent[] = [];
  let truncated = false;
  for (const part of parts) {
    if (part.length > SEASON_MAX_EVENTS) truncated = true;
    for (const e of part.slice(0, SEASON_MAX_EVENTS)) {
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      events.push(e as StoredEvent);
    }
  }
  events.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  return { events, truncated };
}

/** Reads what the plan needs and builds it, for the peak asked about or the next one. */
export async function readSeasonPlan(sources: SeasonSources, eventId?: string): Promise<SeasonPlan> {
  const { memory, organizationId: org, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const calendar = seasonCalendar(sources.events);
  const w = seasonWindows({ now, timeZone, calendar, ...(eventId !== undefined ? { eventId } : {}) });
  const [sales, first, catalog, ads, email] = await Promise.all([
    read(memory, org, SEASON_SALE_TYPES, w.sales),
    memory.eventsBetween(org, SEASON_SALE_TYPES, new Date(0).toISOString(), new Date(now.getTime() + 1).toISOString(), 1),
    read(memory, org, SEASON_CATALOG_TYPES, [w.catalog]),
    read(memory, org, SEASON_AD_TYPES, w.marketing),
    read(memory, org, SEASON_EMAIL_TYPES, w.marketing),
  ]);
  return buildSeasonPlan({
    organizationId: org,
    timeZone,
    now: now.toISOString(),
    calendar,
    ...(eventId !== undefined ? { eventId } : {}),
    ...(sources.settings ? { settings: sources.settings } : {}),
    ...(sources.storeHours ? { storeHours: sources.storeHours } : {}),
    sales,
    firstSale: (first[0] as StoredEvent | undefined) ?? null,
    catalog,
    marketing: { ads, email },
  });
}

export function createSeasonPlan(options: SeasonSources) {
  const settings = seasonSettings(options.settings ?? {});
  const calendar = seasonCalendar(options.events);
  const sources: SeasonSources = { ...options, settings };
  return {
    settings,
    calendar,
    /** The plan for the peak asked about (an event id), or the next one. A name that isn't on the calendar is a 400. */
    async report(eventId?: string | null): Promise<SeasonPlan> {
      if (eventId !== undefined && eventId !== null && !isSeasonEventId(eventId, calendar)) throw new HttpError(400, `event must be one of ${calendar.map((e) => e.id).join(", ")}`);
      return readSeasonPlan(sources, eventId ?? undefined);
    },
    /** The plan for the peak a question names, or the next one. */
    async forQuestion(question: string): Promise<SeasonPlan> {
      return readSeasonPlan(sources, seasonEventOf(question, calendar) ?? undefined);
    },
    /** The brief's season section for the morning `readOn`, or null outside the lead window. */
    async brief(readOn: string): Promise<BriefSeasonPlan | null> {
      return briefSeasonPlan(await readSeasonPlan(sources), readOn);
    },
    /** The top gaps for the money list while the next peak is in its lead window. */
    async forMoneyList(): Promise<SeasonForMoneyList | null> {
      return seasonForMoneyList(await readSeasonPlan(sources), SEASON_MONEY_LIST_TOP);
    },
  };
}

export type SeasonPlanService = ReturnType<typeof createSeasonPlan>;

/** The plan as served: its ads figures null, with what isn't connected, when no ad platform is connected. */
export type ServedSeasonPlan = Omit<SeasonPlan, "marketing"> & { marketing: SeasonPlan["marketing"] | null; adsCoverage?: string };

/**
 * The plan with the coverage of what it reads beyond sales (which coverReport withholds as a whole): with no ad platform
 * connected, the ads figures and the ads date's value are null and say "not connected", never $0 of spend.
 */
export function coverSeasonPlan(plan: SeasonPlan, marketing: FeedCoverage | undefined): ServedSeasonPlan {
  if (!marketing) return plan;
  const ads = marketing.notConnected.find((n) => n.group === "ads");
  if (!ads || !plan.marketing) return plan;
  const words = `Ads: ${notConnectedText([ads])}. No spend is shown, not $0.00.`;
  const actions = plan.actions.map((a) => (a.kind === "ads_by" ? { ...a, valueCents: null, formula: words } : a));
  return { ...plan, marketing: null, actions, adsCoverage: words, missing: [...plan.missing, words], text: `${plan.text}\n${words}` };
}

/**
 * Context for the agent runtime: when a request asks whether the store is ready for a peak or what to stock for one,
 * the plan's text: the peak, the days to go, the plan, the gaps and the checklist. Pieces and dates only, never a customer.
 */
export function seasonPlanContext(service: Pick<SeasonPlanService, "forQuestion" | "calendar">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksSeasonPlan(request, service.calendar)) return null;
    const plan = await service.forQuestion(request);
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    const served = coverSeasonPlan(plan, feeds?.marketing);
    return `Season plan as of ${plan.generatedAt} (last year's same window from the store's own sales, its top movers against stock and listings now, and a dated checklist; KaratOS orders, lists and sends nothing).\n${served.text}`;
  };
}

export type { SeasonEvent };
