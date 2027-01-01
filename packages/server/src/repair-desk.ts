import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksRepairs,
  briefRepairDesk,
  buildRepairDesk,
  repairDeskSettings,
  repairLatenessSample,
  repairsForMoneyList,
  repairsWithoutCustomers,
  REPAIR_EVENT_TYPES,
  REPAIR_HISTORY_DAYS,
  REPAIR_MAX_EVENTS,
  REPAIR_SALE_TYPES,
  REPAIR_SIGNAL_KINDS,
  type BriefRepairDesk,
  type InstanceCoverage,
  type PaceRead,
  type RepairDesk,
  type RepairDeskSettings,
  type RepairsForMoneyList,
} from "@karatos/retail";

/**
 * The repair desk on a running instance: reading two years of repair tickets (point-of-sale exports and repair forms,
 * RepairShopr's tickets and invoices) and sales, the identity signals that match a repair customer to their purchases,
 * and the follow-up rule's recent recommendations, and building the desk each time it is read; the brief's section, the
 * money list's repair_pickup and repair_late entries and the context Slack agents get. Read-only: no ticket is changed
 * and nothing is sent; RepairShopr's ticket writes stay behind the write gate, turned down. See docs/repair-desk.md.
 */

const DAY_MS = 86_400_000;
const SIGNAL_LIMIT = 20_000;
/** Days of the follow-up rule's recommendations read, for the pickups it raised: longer than a final notice waits. */
const RECOMMENDATION_DAYS = 14;

export interface RepairDeskSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** REPAIR_LATE_GRACE_DAYS, and the follow-up rule's REPAIR_PICKUP_REMINDER_DAYS and REPAIR_UNCLAIMED_DAYS. */
  settings?: Partial<RepairDeskSettings>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: string, to: string): Promise<PaceRead> {
  const part = await memory.eventsBetween(organizationId, types, from, to, REPAIR_MAX_EVENTS + 1);
  const events = (part.slice(0, REPAIR_MAX_EVENTS) as StoredEvent[]).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  return { events, truncated: part.length > REPAIR_MAX_EVENTS };
}

/** Reads what the desk needs and builds it as of now. */
export async function readRepairDesk(sources: RepairDeskSources): Promise<RepairDesk> {
  const { memory, organizationId: org, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const from = new Date(now.getTime() - REPAIR_HISTORY_DAYS * DAY_MS).toISOString();
  const to = new Date(now.getTime() + 1).toISOString();
  const [repairs, sales, signals, recommendations] = await Promise.all([
    read(memory, org, REPAIR_EVENT_TYPES, from, to),
    read(memory, org, REPAIR_SALE_TYPES, from, to),
    memory.recentSignals(org, SIGNAL_LIMIT, REPAIR_SIGNAL_KINDS),
    memory.recommendationsBetween(org, new Date(now.getTime() - RECOMMENDATION_DAYS * DAY_MS).toISOString(), to),
  ]);
  return buildRepairDesk({
    organizationId: org,
    timeZone,
    now: now.toISOString(),
    repairs,
    sales,
    signals,
    recommendations: recommendations.filter((r) => r.id.startsWith("rec_repairs_")).map((r) => ({ id: r.id, createdAt: r.createdAt })),
    ...(sources.settings ? { settings: sources.settings } : {}),
  });
}

export function createRepairDesk(options: RepairDeskSources) {
  const settings = repairDeskSettings(options.settings ?? {});
  const sources: RepairDeskSources = { ...options, settings };
  return {
    settings,
    /** The desk as of now. */
    async report(): Promise<RepairDesk> {
      return readRepairDesk(sources);
    },
    /** The brief's section: late jobs and pickups waiting. Null with neither. */
    async brief(): Promise<BriefRepairDesk | null> {
      return briefRepairDesk(await readRepairDesk(sources));
    },
    /** The largest pickups the follow-up rule hasn't raised and the late jobs, for the money list. Null without tickets. */
    async forMoneyList(): Promise<RepairsForMoneyList | null> {
      return repairsForMoneyList(await readRepairDesk(sources));
    },
    /** For REPAIR_LATE_GRACE_DAYS's calibration: days past its promise each job finished late in [from, to) came in. */
    async lateness(from: string, to: string): Promise<number[]> {
      const history = await read(options.memory, options.organizationId, REPAIR_EVENT_TYPES, new Date(Date.parse(from) - REPAIR_HISTORY_DAYS * DAY_MS).toISOString(), to);
      return repairLatenessSample(history.events, options.timeZone, from, to);
    },
  };
}

export type RepairDeskService = ReturnType<typeof createRepairDesk>;

/**
 * Context for the agent runtime: when a request asks about repairs, the desk's summary: tickets, stages, days and
 * dollars, never a customer.
 */
export function repairDeskContext(service: Pick<RepairDeskService, "report">, _coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksRepairs(request)) return null;
    return repairsWithoutCustomers(await service.report()).text;
  };
}
