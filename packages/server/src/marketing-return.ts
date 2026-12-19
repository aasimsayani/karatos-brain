import type { Lead, MemoryStore, Reasoner, Recommendation, Signal, StoredEvent } from "@karatos/core";
import {
  asksMarketingReturn,
  briefMarketingReturn,
  buildMarketingReturn,
  dollars,
  estimate,
  localDay,
  MARKETING_AD_TYPES,
  MARKETING_ANALYTICS_TYPES,
  MARKETING_EMAIL_TYPES,
  MARKETING_MAX_EVENTS,
  MARKETING_SALE_TYPES,
  marketingLine,
  marketingWindow,
  noSalesText,
  STORE_HOURS,
  type BriefMarketingReturn,
  type MarketingReturn,
  type StoreHours,
} from "@karatos/retail";

/**
 * Marketing return on a running instance: reading what the report needs from
 * the store, the rule that signals spend running with no sales traced to it,
 * and the context Slack agents get. Read-only: nothing is sent to anyone and
 * no campaign, budget or bid is changed. Ad write actions stay behind the
 * write gate. See docs/marketing-return.md.
 */

export interface MarketingSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** MARKETING_NO_SALES_DAYS. Absent: 7. */
  noSalesDays?: number;
  /** The lead desk's leads, for leads by where they came in. Absent: no lead figures. */
  leads?: () => Promise<readonly Lead[]>;
}

/** The rule's name, by which its findings are known in the brief and the feedback loop. */
export const MARKETING_NO_SALES_RULE = "marketing.spend-without-sales";

/** The signal recorded when a paid channel spends day after day with no order traced to it, once per channel a day. */
export const MARKETING_NO_SALES_SIGNAL = "marketing.spend_without_sales";

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], window: { from: string; to: string }): Promise<{ events: StoredEvent[]; truncated: boolean }> {
  const events = await memory.eventsBetween(organizationId, types, window.from, window.to, MARKETING_MAX_EVENTS + 1);
  return { events: events.slice(0, MARKETING_MAX_EVENTS), truncated: events.length > MARKETING_MAX_EVENTS };
}

/** Reads the last 56 days of ad rows, sales, analytics, email campaigns and leads, and builds the report. */
export async function readMarketingReturn(sources: MarketingSources): Promise<MarketingReturn> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const window = marketingWindow(now, timeZone);
  const [ads, sales, analytics, email, leads] = await Promise.all([
    read(memory, organizationId, MARKETING_AD_TYPES, window),
    read(memory, organizationId, MARKETING_SALE_TYPES, window),
    read(memory, organizationId, MARKETING_ANALYTICS_TYPES, window),
    read(memory, organizationId, MARKETING_EMAIL_TYPES, window),
    sources.leads ? sources.leads() : Promise.resolve(undefined),
  ]);
  return buildMarketingReturn({
    organizationId,
    generatedAt: now.toISOString(),
    settings: { timeZone, ...(sources.noSalesDays !== undefined ? { noSalesDays: sources.noSalesDays } : {}) },
    ads,
    sales,
    analytics,
    email,
    ...(leads ? { leads } : {}),
  });
}

/**
 * The brief's marketing section for a day, or null when there is no ad spend and no email campaign to report on, so
 * a store that doesn't advertise isn't told so daily. Weekly on the store's first open day of the week.
 */
export async function readBriefMarketing(sources: MarketingSources, date: string, hours?: StoreHours): Promise<BriefMarketingReturn | null> {
  const report = await readMarketingReturn(sources);
  if (!report.sources.ads.length && !report.sources.email.length) return null;
  return briefMarketingReturn(report, date, hours ?? { ...STORE_HOURS, timeZone: sources.timeZone });
}

/**
 * The rule that watches spend: each run works out the report and, for each paid channel that has spent every day for
 * MARKETING_NO_SALES_DAYS days or more in a row with no order the store can trace to it, records a
 * `marketing.spend_without_sales` signal and raises a finding to look at it. Once per channel a day: the signal's id
 * and the finding's carry the day. KaratOS changes no spend; the finding says where to do it.
 */
export function marketingReturnReasoner(sources: Omit<MarketingSources, "organizationId">): Reasoner {
  return {
    name: MARKETING_NO_SALES_RULE,
    reason: async ({ organizationId, now }): Promise<Recommendation[]> => {
      const at = new Date(now);
      const report = await readMarketingReturn({ ...sources, organizationId, now: () => at });
      if (!report.noSales.length) return [];
      const day = localDay(at.getTime(), sources.timeZone);
      const recorded = await sources.memory.recentSignals(organizationId, 50, [MARKETING_NO_SALES_SIGNAL]);
      const out: Recommendation[] = [];
      for (const run of report.noSales) {
        const signal: Signal = {
          id: `sig_${MARKETING_NO_SALES_SIGNAL}_channel_${run.channel}_${day}`,
          organizationId,
          kind: MARKETING_NO_SALES_SIGNAL,
          subject: { kind: "channel", id: run.channel },
          value: { days: run.days, fromDay: run.fromDay, toDay: run.toDay, spendCents: run.spendCents, platformConversions: run.platformConversions, platformValueCents: run.platformValueCents, noSalesDays: report.settings.noSalesDays },
          confidence: Math.min(0.85, 0.5 + run.days * 0.02),
          derivedFromEventIds: run.eventIds,
          observedAt: at.toISOString(),
        };
        if (!recorded.some((s) => s.id === signal.id)) await sources.memory.appendSignals([signal]);
        const impact = estimate("saves", `The ${dollars(run.spendCents)} ${run.label} spent over ${run.days} days with no order traced to it, if the next ${run.days} days run the same.`, () => run.spendCents);
        out.push({
          id: `rec_marketing_spend_without_sales_${run.channel}_${day}`,
          organizationId,
          summary: noSalesText(run),
          confidence: signal.confidence,
          expectedImpact: "Moves ad spend to what sells",
          ...(impact ? { impact } : {}),
          provenance: { eventIds: run.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        });
      }
      return out;
    },
  };
}

/**
 * Context for the agent runtime: the marketing return report when a request is about ads, campaigns or marketing,
 * otherwise nothing, so agents answer "is our advertising working?" from the store's own figures.
 */
export function marketingReturnContext(report: () => Promise<MarketingReturn>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksMarketingReturn(request)) return null;
    const r = await report();
    return `Marketing return as of ${r.generatedAt} (store-observed orders beside what each platform reports; platform claims overlap and are never added up). ${marketingLine(r)}\n${r.text}`;
  };
}

/** Several context sources as one: each one's context that has any, in order, separated by a blank line. One that fails is left out. */
export function combinedContext(...contexts: ((request: string) => Promise<string | null>)[]): (request: string) => Promise<string | null> {
  return async (request) => {
    const found = await Promise.all(contexts.map((c) => c(request).catch(() => null)));
    const kept = found.filter((c): c is string => c !== null && c.length > 0);
    return kept.length ? kept.join("\n\n") : null;
  };
}
