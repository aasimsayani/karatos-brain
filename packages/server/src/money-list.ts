import { MONEY_LIST_NOTE_MAX, MONEY_LIST_SNOOZE_MAX_DAYS, type Lead, type MemoryStore, type MoneyListAction, type MoneyListState, type MoneyListStore } from "@karatos/core";
import {
  asksMoneyList,
  briefMoneyList,
  buildMoneyList,
  customerLinks,
  dayBounds,
  addDays,
  localDay,
  isDay,
  limitMoneyList,
  MONEY_DEAL_DAYS,
  MONEY_DEAL_TYPES,
  MONEY_HISTORY_DAYS,
  MONEY_PRODUCT_TYPES,
  MONEY_SALE_SIGNAL_KINDS,
  MONEY_SIGNAL_KINDS,
  PACE_MAX_EVENTS,
  type BriefMoneyList,
  type MoneyList,
  type MoneyListInput,
  type MoneyListItem,
  type MoneyListSettings,
  type PaceRead,
  type PaceSettings,
} from "@karatos/retail";
import { readSalesPace } from "./sales-pace.js";

/**
 * The money list on a running instance: reading what the list needs (today's
 * sales pace with every recoverable item, three years of sales, pieces and
 * stock, CRM deals, the department signals, the lead desk's leads, the
 * custom deal funnel's follow-ups, the review desk's asks and replies and
 * product performance's pieces to push and restock), building it, and keeping what people
 * marked done or snoozed. Read-only
 * toward customers and vendors: nothing is drafted or sent. See
 * docs/money-list.md.
 */

export interface MoneyListOptions {
  memory: MemoryStore;
  store: MoneyListStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** The settings sales pace runs with, for the recoverable sales. Absent: the defaults. */
  pace?: Partial<PaceSettings>;
  settings?: Partial<MoneyListSettings>;
  /** The lead desk's current leads. Absent: the list has no leads in it. */
  leads?: () => Promise<readonly Lead[]>;
  /** The custom deal funnel's follow-ups, rates and quoted leads. Absent: the list has no custom deal follow-ups in it. */
  customFunnel?: () => Promise<NonNullable<MoneyListInput["customFunnel"]>>;
  /** The review desk's customers to ask and reviews to reply to. Absent: the list has no review asks or replies in it. */
  reviewDesk?: () => Promise<NonNullable<MoneyListInput["reviewDesk"]>>;
  /** The appointment desk's consults to rebook and follow up. Absent: the list has none of them in it. */
  appointmentDesk?: () => Promise<MoneyListInput["appointmentDesk"]>;
  /** Audiences' biggest segment by value, for one entry to send its campaign. Absent: the list has no audience entry. */
  audiences?: () => Promise<MoneyListInput["audiences"]>;
  /** The season plan's top gaps while the next peak is within SEASON_LEAD_DAYS. Absent: the list has no season entries. */
  season?: () => Promise<MoneyListInput["season"]>;
  /** Pairings' top cross-sell gaps and the customers ready for the next piece. Absent: the list has no pairing entries. */
  pairings?: () => Promise<MoneyListInput["pairings"]>;
  /** The website funnel's fixes with a dollar value. Absent: the list has no funnel_fix entries. */
  siteFunnel?: () => Promise<MoneyListInput["siteFunnel"]>;
  /** The price check's flagged pieces worth the most. Absent: the list has no price_fix entries. */
  priceCheck?: () => Promise<MoneyListInput["priceCheck"]>;
  /** The returns desk's open returns to save and worst hotspot. Absent: the list has none of them in it. */
  returns?: () => Promise<MoneyListInput["returns"]>;
  /** The repair desk's largest pickups waiting and its late jobs. Absent: the list has none of them in it. */
  repairs?: () => Promise<MoneyListInput["repairs"]>;
  /** The gold buying desk's metal past the hold to send while spot is up. Absent: the list has none of them in it. */
  goldBuying?: () => Promise<MoneyListInput["goldBuying"]>;
  /** The gift card desk's biggest cards unredeemed past the nudge age. Absent: the list has none of them in it. */
  giftCards?: () => Promise<MoneyListInput["giftCards"]>;
  /** Open to buy's reorders inside the budget and its largest aged category. Absent: the list has none of them in it. */
  openToBuy?: () => Promise<MoneyListInput["openToBuy"]>;
  /** The memo desk's overdue returns and top conversions. Absent: the list has none of them in it. */
  memo?: () => Promise<MoneyListInput["memo"]>;
  /** The vendor desk's late orders to chase and over-billed lines to dispute. Absent: the list has none of them in it. */
  vendors?: () => Promise<MoneyListInput["vendors"]>;
  /** Customer value's budget shift toward the channel that pays back best. Absent: the list has none in it. */
  customerValue?: () => Promise<MoneyListInput["customerValue"]>;
  /** Product performance's pieces to push and to restock. Absent: the list has none of them in it. */
  productPerformance?: () => Promise<MoneyListInput["productPerformance"]>;
  /** Catalog gaps' pieces in stock but not online and sold out online. Absent: the list has none of them in it. */
  catalogGaps?: () => Promise<MoneyListInput["catalogGaps"]>;
  /**
   * Money list results (see money-results.ts): every list read is kept as shown, so what comes of it can be measured,
   * and each source with enough settled results is valued with its own measured conversion. Absent: neither.
   */
  results?: { observe(list: MoneyList, at: Date): Promise<void>; measuredRates(): Promise<MoneyListInput["measuredRates"]> };
}

/** A request the list can't carry out, with the HTTP status it stands for. */
export class MoneyListError extends Error {
  override name = "MoneyListError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Most signals of the kinds the list reads, and most identity links, read for one list. */
export const MONEY_SIGNAL_LIMIT = 50_000;
/** Most sale signals (each sale's purchase and lines) read for one list: the latest. */
export const MONEY_SALE_SIGNAL_LIMIT = 100_000;

const DAY_MS = 86_400_000;

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: number, to: number): Promise<PaceRead> {
  const events = await memory.eventsBetween(organizationId, types, new Date(from).toISOString(), new Date(to).toISOString(), PACE_MAX_EVENTS + 1);
  return { events: events.slice(0, PACE_MAX_EVENTS), truncated: events.length > PACE_MAX_EVENTS };
}

export interface MarkInput {
  actor: string;
  note?: string;
  /** For a snooze: until when, an instant or a store day (its start). Absent: the start of tomorrow on the store's clock. */
  until?: string;
}

export function createMoneyList(options: MoneyListOptions) {
  const now = options.now ?? (() => new Date());
  const org = options.organizationId;
  const tz = options.timeZone;

  /** The list as of `at`, built with the given marks, every entry kept. */
  async function build(at: Date, actions: readonly MoneyListAction[], limit: number): Promise<MoneyList> {
    const nowMs = at.getTime();
    const today = localDay(nowMs, tz);
    const [pace, sales, products, deals, signals, identities, leads, customFunnel, reviewDesk, productPerformance, catalogGaps, appointmentDesk, audiences, season, pairings, siteFunnel, priceCheck, returns, giftCards, openToBuy, customerValue, repairs, goldBuying, memo, vendors, measuredRates] = await Promise.all([
      readSalesPace({ memory: options.memory, organizationId: org, timeZone: tz, now: () => at, recoverableShown: Number.MAX_SAFE_INTEGER, ...(options.pace ? { settings: options.pace } : {}) }, today),
      // Sales by their signals, which outlast raw-data retention: a year-old purchase still counts.
      options.memory.recentSignals(org, MONEY_SALE_SIGNAL_LIMIT + 1, MONEY_SALE_SIGNAL_KINDS),
      read(options.memory, org, MONEY_PRODUCT_TYPES, nowMs - MONEY_HISTORY_DAYS * DAY_MS, nowMs + 1),
      read(options.memory, org, MONEY_DEAL_TYPES, nowMs - MONEY_DEAL_DAYS * DAY_MS, nowMs + 1),
      options.memory.recentSignals(org, MONEY_SIGNAL_LIMIT, MONEY_SIGNAL_KINDS),
      options.memory.recentSignals(org, MONEY_SIGNAL_LIMIT, ["customer.identity", "customer.touch"]),
      options.leads ? options.leads() : Promise.resolve(null),
      options.customFunnel ? options.customFunnel() : Promise.resolve(null),
      options.reviewDesk ? options.reviewDesk() : Promise.resolve(null),
      options.productPerformance ? options.productPerformance() : Promise.resolve(null),
      options.catalogGaps ? options.catalogGaps() : Promise.resolve(null),
      options.appointmentDesk ? options.appointmentDesk() : Promise.resolve(null),
      options.audiences ? options.audiences() : Promise.resolve(undefined),
      options.season ? options.season() : Promise.resolve(undefined),
      options.pairings ? options.pairings() : Promise.resolve(undefined),
      options.siteFunnel ? options.siteFunnel() : Promise.resolve(undefined),
      options.priceCheck ? options.priceCheck() : Promise.resolve(undefined),
      options.returns ? options.returns() : Promise.resolve(undefined),
      options.giftCards ? options.giftCards() : Promise.resolve(undefined),
      options.openToBuy ? options.openToBuy() : Promise.resolve(undefined),
      options.customerValue ? options.customerValue() : Promise.resolve(undefined),
      options.repairs ? options.repairs() : Promise.resolve(undefined),
      options.goldBuying ? options.goldBuying() : Promise.resolve(undefined),
      options.memo ? options.memo() : Promise.resolve(undefined),
      options.vendors ? options.vendors() : Promise.resolve(undefined),
      options.results ? options.results.measuredRates() : Promise.resolve(undefined),
    ]);
    const links = customerLinks(identities);
    return buildMoneyList({
      organizationId: org,
      timeZone: tz,
      now: at.toISOString(),
      pace,
      sales: sales.slice(-MONEY_SALE_SIGNAL_LIMIT),
      salesTruncated: sales.length > MONEY_SALE_SIGNAL_LIMIT,
      products,
      deals,
      signals,
      leads,
      customFunnel,
      reviewDesk,
      productPerformance: productPerformance ?? null,
      catalogGaps: catalogGaps ?? null,
      appointmentDesk: appointmentDesk ?? null,
      ...(options.audiences ? { audiences: audiences ?? null } : {}),
      ...(options.season ? { season: season ?? null } : {}),
      ...(options.pairings ? { pairings: pairings ?? null } : {}),
      ...(options.siteFunnel ? { siteFunnel: siteFunnel ?? null } : {}),
      ...(options.priceCheck ? { priceCheck: priceCheck ?? null } : {}),
      ...(options.returns ? { returns: returns ?? null } : {}),
      ...(options.repairs ? { repairs: repairs ?? null } : {}),
      ...(options.goldBuying ? { goldBuying: goldBuying ?? null } : {}),
      ...(options.giftCards ? { giftCards: giftCards ?? null } : {}),
      ...(options.openToBuy ? { openToBuy: openToBuy ?? null } : {}),
      ...(options.customerValue ? { customerValue: customerValue ?? null } : {}),
      ...(options.memo ? { memo: memo ?? null } : {}),
      ...(options.vendors ? { vendors: vendors ?? null } : {}),
      customerOf: (ref) => links.find(ref),
      actions,
      ...(measuredRates ? { measuredRates } : {}),
      limit,
      settings: {
        ...(options.pace?.vipLapsedDays !== undefined ? { vipLapsedDays: options.pace.vipLapsedDays } : {}),
        ...(options.pace?.vipLifetimeCents !== undefined ? { vipLifetimeCents: options.pace.vipLifetimeCents } : {}),
        ...options.settings,
      },
    });
  }

  /** When a snooze ends: the instant or day given, or the start of tomorrow. Never in the past, never more than the most a snooze can be. */
  function snoozeUntil(at: Date, until: string | undefined): string {
    const ms = until === undefined ? Date.parse(dayBounds(addDays(localDay(at.getTime(), tz), 1), tz).from) : isDay(until) ? Date.parse(dayBounds(until, tz).from) : Date.parse(until);
    if (Number.isNaN(ms)) throw new MoneyListError(400, "until must be a day, such as 2026-12-24, or an ISO 8601 time");
    if (ms <= at.getTime()) throw new MoneyListError(400, "until must be in the future");
    if (ms > at.getTime() + MONEY_LIST_SNOOZE_MAX_DAYS * DAY_MS) throw new MoneyListError(400, `a snooze is at most ${MONEY_LIST_SNOOZE_MAX_DAYS} days`);
    return new Date(ms).toISOString();
  }

  /** The whole list as it stands at `at`, less what people marked, kept as shown for money list results. */
  async function shown(at: Date): Promise<MoneyList> {
    const list = await build(at, await options.store.listActions(org), Number.MAX_SAFE_INTEGER);
    if (options.results) await options.results.observe(list, at);
    return list;
  }

  return {
    /** The list as it stands now, ranked, with what people marked done or snoozed left out. */
    async list(limit?: number): Promise<MoneyList> {
      return limitMoneyList(await shown(now()), limit ?? 25);
    },
    /** The list as the brief shows it: the top entries and the value at stake, or null when there is nothing on it. */
    async brief(): Promise<BriefMoneyList | null> {
      return briefMoneyList(limitMoneyList(await shown(now()), 25));
    },
    /**
     * Marks an entry (`ml_…`, every opportunity on it) or one opportunity (`mop_…`) done or snoozed, in the
     * instance's own record. Nothing is sent to anyone. Null when nothing on the list has that id.
     */
    async mark(id: string, state: MoneyListState, input: MarkInput): Promise<{ item: MoneyListItem; actions: MoneyListAction[] } | null> {
      const at = now();
      // Every entry, marked or not, so an entry snoozed earlier can be marked done.
      const all = await build(at, [], Number.MAX_SAFE_INTEGER);
      // What is marked was shown: kept, so its result can be measured from the mark.
      if (options.results) await options.results.observe(all, at);
      const item = all.items.find((i) => i.id === id) ?? all.items.find((i) => i.opportunities.some((o) => o.id === id));
      if (!item) return null;
      const until = state === "snoozed" ? snoozeUntil(at, input.until) : null;
      const chosen = item.id === id ? item.opportunities : item.opportunities.filter((o) => o.id === id);
      const actions: MoneyListAction[] = chosen.map((o) => ({
        organizationId: org,
        opportunityId: o.id,
        itemId: item.id,
        state,
        until,
        actor: input.actor,
        note: input.note ? input.note.slice(0, MONEY_LIST_NOTE_MAX) : null,
        recordedAt: at.toISOString(),
      }));
      await options.store.saveActions(org, actions);
      return { item, actions };
    },
  };
}

export type MoneyListService = ReturnType<typeof createMoneyList>;

/**
 * Context for the agent runtime: when a request asks what to do to bring in money, the top of the money list,
 * so an agent answers from it rather than guessing. Otherwise nothing.
 */
export function moneyListContext(service: Pick<MoneyListService, "list">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksMoneyList(request)) return null;
    const list = await service.list(10);
    return `The money list as of ${list.generatedAt} (expected values; every next step is a suggestion, nothing is sent):\n${list.text}`;
  };
}
