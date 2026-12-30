import type { Lead, MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksCustomerValue,
  briefCustomerValue,
  buildCustomerValue,
  channelMeasurer,
  cohortSizes,
  customerFirsts,
  customerLinks,
  customerValueForMoneyList,
  customerValueSettings,
  customerValueSummary,
  customerValueWindow,
  CV_AD_TYPES,
  CV_MAX_EVENTS,
  CV_SALE_TYPES,
  notConnectedText,
  type BriefCustomerValue,
  type ChannelMeasurer,
  type CustomerValue,
  type CustomerValueForMoneyList,
  type CustomerValueInput,
  type CustomerValueSettings,
  type FeedCoverage,
  type InstanceCoverage,
  type PaceRead,
  type StoreHours,
} from "@karatos/retail";

/**
 * Customer value on a running instance: reading what the report needs (four years of completed sales, which keep each
 * keyed customer reference, channel, total and visit past retention, the ad connectors' spend over the same days, the
 * lead desk's saved leads and the identity links), building it each time it is read; the brief's monthly section, the
 * money list's channel_value entry, money list results' channel measure, threshold calibration's cohort sizes and the
 * context Slack agents get. Read-only: nothing is sent, no budget is changed and no vendor is asked for a write scope.
 * See docs/customer-value.md.
 */

/** Identity links read, so a customer's references in several systems are one customer. */
export const CV_IDENTITY_LIMIT = 100_000;

export interface CustomerValueSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** CUSTOMER_VALUE_MIN_COHORT and VIP_LAPSED_DAYS. Absent: 10 and 365. */
  settings?: Partial<CustomerValueSettings>;
  /** The lead desk's leads, for customers who came in as one. Absent or failing: no lead sources. */
  leads?: () => Promise<readonly Lead[]>;
  /** STORE_HOURS and STORE_CLOSED_DATES, for the brief's first open day of the month. */
  storeHours?: StoreHours;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], w: { from: string; to: string }): Promise<PaceRead> {
  const part = await memory.eventsBetween(organizationId, types, w.from, w.to, CV_MAX_EVENTS + 1);
  const events = (part.slice(0, CV_MAX_EVENTS) as StoredEvent[]).filter((e) => e.organizationId === organizationId);
  return { events, truncated: part.length > CV_MAX_EVENTS };
}

/** Everything the report is built from, as of `at`. */
export async function readCustomerValueInput(sources: CustomerValueSources, at: Date): Promise<Omit<CustomerValueInput, "settings">> {
  const { memory, organizationId: org } = sources;
  const w = customerValueWindow(at);
  const [sales, before, ads, identities, leads] = await Promise.all([
    read(memory, org, CV_SALE_TYPES, w),
    memory.eventsBetween(org, CV_SALE_TYPES, new Date(0).toISOString(), w.from, 1),
    // Ad rows are dated at midnight UTC of their account's day: a day before is read too.
    read(memory, org, CV_AD_TYPES, { from: new Date(Date.parse(w.from) - 86_400_000).toISOString(), to: w.to }),
    memory.recentSignals(org, CV_IDENTITY_LIMIT, ["customer.identity", "customer.touch"]),
    sources.leads ? sources.leads().catch(() => null) : Promise.resolve(null),
  ]);
  const links = customerLinks(identities.filter((s) => s.organizationId === org));
  return {
    organizationId: org,
    timeZone: sources.timeZone,
    now: at.toISOString(),
    sales,
    ads,
    historyBefore: before.length > 0,
    leads,
    customerOf: (ref) => links.find(ref),
  };
}

export async function readCustomerValue(sources: CustomerValueSources, at?: Date): Promise<CustomerValue> {
  const now = at ?? (sources.now ?? (() => new Date()))();
  const input = await readCustomerValueInput(sources, now);
  return buildCustomerValue({ ...input, ...(sources.settings ? { settings: sources.settings } : {}) });
}

export function createCustomerValue(options: CustomerValueSources) {
  const settings = customerValueSettings(options.settings ?? {});
  const sources: CustomerValueSources = { ...options, settings };
  const clock = options.now ?? (() => new Date());
  return {
    settings,
    /** The report as of now. */
    report: (): Promise<CustomerValue> => readCustomerValue(sources),
    /** The brief's monthly section for the morning `readOn`, or null on other days. */
    async brief(readOn: string): Promise<BriefCustomerValue | null> {
      return briefCustomerValue(await readCustomerValue(sources), readOn, options.storeHours);
    },
    /** The money list's channel_value shift, when one is worth suggesting. */
    async forMoneyList(): Promise<CustomerValueForMoneyList | null> {
      return customerValueForMoneyList(await readCustomerValue(sources));
    },
    /** New customers by acquisition channel and day, for money list results' channel_value entries. */
    async measurer(): Promise<ChannelMeasurer> {
      const input = await readCustomerValueInput(sources, clock());
      const { firsts, lastSaleDay } = customerFirsts(input);
      return channelMeasurer({ status: input.sales.events.length ? "ok" : "no_data" }, firsts, lastSaleDay);
    },
    /** For CUSTOMER_VALUE_MIN_COHORT's calibration: channel cohorts with a first purchase in [fromDay, toDay], and the spread of year-old customers' value. */
    async cohortSizes(fromDay: string, toDay: string): Promise<{ sizes: number[]; cv: number | null; matured: number }> {
      return cohortSizes(await readCustomerValueInput(sources, clock()), fromDay, toDay);
    },
  };
}

export type CustomerValueService = ReturnType<typeof createCustomerValue>;

/** The report as served: its cost figures say "not connected" when no ad connector is. */
export type ServedCustomerValue = CustomerValue & { adSpendCoverage?: string };

/**
 * The report with the coverage of its ad spend (which coverReport doesn't withhold: the customers stand without it):
 * with no ad connector connected and no spend sent in, cost per new customer and value-to-cost are null and say "not
 * connected", never $0.
 */
export function coverCustomerValue(report: CustomerValue, adSpend: FeedCoverage | undefined): ServedCustomerValue {
  if (!adSpend || adSpend.state !== "not_connected" || report.totals.adSpendCents !== null) return report;
  const words = `Ad spend: ${notConnectedText(adSpend.notConnected)}. Cost per new customer and value-to-cost are not known, not $0.00.`;
  return { ...report, adSpendCoverage: words, missing: [...report.missing.filter((m) => !m.startsWith("Ad spend: no ad connector")), words], text: `${report.text}\n${words}` };
}

/** Context for the agent runtime: when a request asks what customers are worth or which channel brings the best ones, counts and dollars only. */
export function customerValueContext(service: Pick<CustomerValueService, "report">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksCustomerValue(request)) return null;
    const report = await service.report();
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    return customerValueSummary(coverCustomerValue(report, feeds?.ad_spend));
  };
}
