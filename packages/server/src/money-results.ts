import type { MemoryStore, MoneyListStore, MoneyResultRecord, MoneyResultStore } from "@karatos/core";
import {
  asksMoneyResults,
  briefMoneyResults,
  buildMoneyResults,
  customerLinks,
  measuredMoneyRates,
  moneyResultLags,
  readMoneyOutcomes,
  settleMoneyResults,
  shownFromList,
  STORE_HOURS,
  MONEY_RESULT_DAYS,
  MONEY_RESULT_CALIBRATION_DAYS,
  MONEY_RESULT_EVENT_TYPES,
  MONEY_RESULT_LOOKBACK_DAYS,
  MONEY_RESULT_SALE_SIGNAL_KINDS,
  MONEY_RESULT_SIGNAL_KINDS,
  PACE_MAX_EVENTS,
  type BriefMoneyResults,
  type MoneyOutcome,
  type MeasuredMoneyRate,
  type MoneyList,
  type MoneyResults,
  type MoneySource,
  type FunnelMeasurer,
  type ChannelMeasurer,
  type StoreHours,
} from "@karatos/retail";

/**
 * Money list results on a running instance: keeping every opportunity the money list shows (money_list_results),
 * settling what came of the ones marked done (and, as the baseline, of the ones never marked) from the store's own
 * sales, payments, invoices, quotes, deals, repairs, bookings, reviews and listings, and the report, the brief's
 * weekly section, ask and the Slack agents' context. Settling runs whenever results are read: the report, the brief,
 * ask and the threshold suggestions. Read-only toward customers and vendors: nothing is sent. See
 * docs/money-list-results.md.
 */

export interface MoneyResultsOptions {
  memory: MemoryStore;
  store: MoneyResultStore;
  /** Where the money list keeps what people marked done. */
  actions: Pick<MoneyListStore, "listActions">;
  organizationId: string;
  timeZone: string;
  /** MONEY_RESULT_DAYS. Absent: 14. */
  windowDays?: number;
  now?: () => Date;
  /**
   * The website funnel's step conversions from a time to now, for funnel_fix entries. Absent: they close with no
   * outcome once their window passes.
   */
  funnel?: (from: string) => Promise<FunnelMeasurer>;
  /** Customer value's new customers by channel, for channel_value entries. Absent: they close with no outcome once their window passes. */
  channels?: () => Promise<ChannelMeasurer>;
}

/** Most signals of each group, and most events, read to settle results. */
export const MONEY_RESULT_SIGNAL_LIMIT = 100_000;

const DAY_MS = 86_400_000;

export function createMoneyResults(options: MoneyResultsOptions) {
  const now = options.now ?? (() => new Date());
  const org = options.organizationId;
  const windowDays = options.windowDays ?? MONEY_RESULT_DAYS;
  const since = (at: Date) => new Date(at.getTime() - MONEY_RESULT_LOOKBACK_DAYS * DAY_MS).toISOString();

  /** Every record in the lookback, settled as of `at`, with what changed saved. */
  async function settled(at: Date): Promise<{ records: MoneyResultRecord[]; outcomes: MoneyOutcome[]; truncated: boolean }> {
    const records = await options.store.listResults(org, since(at));
    if (!records.length) return { records, outcomes: [], truncated: false };
    // Outcomes from the earliest time any record can still be credited: its mark, or when it was first shown.
    const earliest = Math.min(...records.map((r) => Date.parse(r.doneAt ?? r.firstShownAt)), at.getTime() - MONEY_RESULT_CALIBRATION_DAYS * DAY_MS);
    // A funnel fix compares the window after its mark with the same days before it.
    const funnelFrom = new Date(earliest - (windowDays + 2) * DAY_MS).toISOString();
    const [actions, sales, signals, events, identities, funnel, channels] = await Promise.all([
      options.actions.listActions(org),
      options.memory.recentSignals(org, MONEY_RESULT_SIGNAL_LIMIT, MONEY_RESULT_SALE_SIGNAL_KINDS),
      options.memory.recentSignals(org, MONEY_RESULT_SIGNAL_LIMIT, MONEY_RESULT_SIGNAL_KINDS),
      options.memory.eventsBetween(org, MONEY_RESULT_EVENT_TYPES, new Date(earliest).toISOString(), new Date(at.getTime() + 1).toISOString(), PACE_MAX_EVENTS + 1),
      options.memory.recentSignals(org, MONEY_RESULT_SIGNAL_LIMIT, ["customer.identity", "customer.touch"]),
      options.funnel && records.some((r) => r.source === "funnel_fix" && (r.status === "open" || r.doneAt === null)) ? options.funnel(funnelFrom) : Promise.resolve(undefined),
      options.channels && records.some((r) => r.source === "channel_value" && (r.status === "open" || r.doneAt === null)) ? options.channels() : Promise.resolve(undefined),
    ]);
    const links = customerLinks(identities);
    const outcomes = readMoneyOutcomes({ sales, signals, events: events.slice(0, PACE_MAX_EVENTS) });
    const result = settleMoneyResults({ records, actions, outcomes, now: at.toISOString(), windowDays, customerOf: (ref) => links.find(ref), timeZone: options.timeZone, ...(funnel ? { funnel } : {}), ...(channels ? { channels } : {}) });
    if (result.changed.length) await options.store.saveResults(org, result.changed);
    return { records: result.records, outcomes, truncated: events.length > PACE_MAX_EVENTS || sales.length >= MONEY_RESULT_SIGNAL_LIMIT || signals.length >= MONEY_RESULT_SIGNAL_LIMIT };
  }

  async function report(at: Date): Promise<{ report: MoneyResults; records: MoneyResultRecord[] }> {
    const { records, outcomes, truncated } = await settled(at);
    // The outcomes too, for the margin the price check's fixes kept after the listing changed.
    const r = buildMoneyResults({ organizationId: org, timeZone: options.timeZone, now: at.toISOString(), records, windowDays, outcomes });
    if (truncated) r.notes.push("More sales, payments or events were found than were read, so some outcomes may be missing.");
    return { report: r, records };
  }

  return {
    windowDays,
    /** Keeps every opportunity on a list built with every entry, as shown at `at`. */
    async observe(list: Pick<MoneyList, "organizationId" | "items">, at: Date): Promise<void> {
      const shown = shownFromList(list, at.toISOString());
      if (shown.length) await options.store.recordShown(org, shown);
    },
    /** The report as of now, settled first. */
    async report(): Promise<MoneyResults> {
      return (await report(now())).report;
    },
    /** The brief's weekly "What the money list brought in", or null when it isn't the week's first open day or nothing came of the week. */
    async brief(date: string, hours?: StoreHours): Promise<BriefMoneyResults | null> {
      const { report: r, records } = await report(now());
      return briefMoneyResults(r, records, date, hours ?? { ...STORE_HOURS, timeZone: options.timeZone });
    },
    /** Each source's measured conversion from what is already settled, for the money list. Doesn't settle. */
    async measuredRates(): Promise<Partial<Record<MoneySource, MeasuredMoneyRate>>> {
      return measuredMoneyRates(await options.store.listResults(org, since(now())), windowDays);
    },
    /** Days from each mark in [from, to) to the first outcome that fits it, for MONEY_RESULT_DAYS's calibration. */
    async lags(from: string, to: string): Promise<number[]> {
      const at = now();
      const records = await options.store.listResults(org, new Date(Math.min(Date.parse(from), Date.parse(since(at)))).toISOString());
      if (!records.length) return [];
      const [actions, sales, signals, events, identities] = await Promise.all([
        options.actions.listActions(org),
        options.memory.recentSignals(org, MONEY_RESULT_SIGNAL_LIMIT, MONEY_RESULT_SALE_SIGNAL_KINDS),
        options.memory.recentSignals(org, MONEY_RESULT_SIGNAL_LIMIT, MONEY_RESULT_SIGNAL_KINDS),
        options.memory.eventsBetween(org, MONEY_RESULT_EVENT_TYPES, from, new Date(at.getTime() + 1).toISOString(), PACE_MAX_EVENTS),
        options.memory.recentSignals(org, MONEY_RESULT_SIGNAL_LIMIT, ["customer.identity", "customer.touch"]),
      ]);
      const links = customerLinks(identities);
      return moneyResultLags({ records, actions, outcomes: readMoneyOutcomes({ sales, signals, events }), now: at.toISOString(), from, to, customerOf: (ref) => links.find(ref) });
    },
    /**
     * For the year review: every record shown or marked done since `from` (records older than the lookback keep the
     * status they settled with), the recent ones settled as of now first.
     */
    async recordsSince(from: string): Promise<MoneyResultRecord[]> {
      const { records } = await settled(now());
      const older = Date.parse(from) < Date.parse(since(now())) ? await options.store.listResults(org, from) : [];
      const fresh = new Map(records.map((r) => [r.opportunityId, r]));
      for (const r of older) if (!fresh.has(r.opportunityId)) fresh.set(r.opportunityId, r);
      return [...fresh.values()];
    },
    /**
     * For the value report: what entries marked done in [from, to) brought in, settled as of now. Collected money is
     * what the times-back figure compares with what the owner pays.
     */
    async valueLine(from: string, to: string): Promise<MoneyListValueLine> {
      const { records } = await settled(now());
      const f = Date.parse(from);
      const t = Date.parse(to);
      const done = records.filter((r) => r.doneAt !== null && Date.parse(r.doneAt) >= f && Date.parse(r.doneAt) < t);
      const converted = done.filter((r) => r.status === "converted" && r.outcome);
      const sum = (money: "collected" | "booked") => converted.reduce((n, r) => n + (r.outcome!.money === money ? r.outcome!.cents : 0), 0);
      return { done: done.length, settled: done.filter((r) => r.status !== "open").length, converted: converted.length, collectedCents: sum("collected"), bookedCents: sum("booked"), resultDays: windowDays };
    },
  };
}

/** The value report's money list line: entries marked done in the period and what they brought in, measured. */
export interface MoneyListValueLine {
  done: number;
  settled: number;
  converted: number;
  collectedCents: number;
  bookedCents: number;
  resultDays: number;
}

export type MoneyResultsService = ReturnType<typeof createMoneyResults>;

/**
 * Context for the agent runtime: when a request asks what the money list brought in, or whether KaratOS is working,
 * the results, measured, so an agent answers from them. Otherwise nothing.
 */
export function moneyResultsContext(service: Pick<MoneyResultsService, "report">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksMoneyResults(request)) return null;
    const r = await service.report();
    return `Money list results as of ${r.generatedAt} (measured from the store's own sales, payments and records; the baseline is entries never marked done):\n${r.text}`;
  };
}
