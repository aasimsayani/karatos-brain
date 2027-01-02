import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksGoldBuying,
  briefGoldBuying,
  buildGoldBuyingDesk,
  goldBuyingSettings,
  goldForMoneyList,
  goldHoldSample,
  GOLD_EVENT_TYPES,
  GOLD_HISTORY_DAYS,
  GOLD_MAX_EVENTS,
  GOLD_METAL_TYPES,
  GOLD_SPOT_MAX_AGE_MS,
  type BriefGoldBuying,
  type GoldBuyingDesk,
  type GoldBuyingSettings,
  type GoldForMoneyList,
  type PaceRead,
} from "@karatos/retail";

/**
 * The gold buying desk on a running instance: reading two years of purchases from the public and refiner settlement
 * lines, and spot prices, and building the desk each time it is read; the brief's section, the money list's gold_send
 * entries and the context Slack agents get. Read-only: nothing is sold, sent or paid, and no seller is named. See
 * docs/gold-buying-desk.md.
 */

const DAY_MS = 86_400_000;

export interface GoldBuyingSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** GOLD_HOLD_DAYS. */
  settings?: Partial<GoldBuyingSettings>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: string, to: string): Promise<PaceRead> {
  const part = await memory.eventsBetween(organizationId, types, from, to, GOLD_MAX_EVENTS + 1);
  const events = (part.slice(0, GOLD_MAX_EVENTS) as StoredEvent[]).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1));
  return { events, truncated: part.length > GOLD_MAX_EVENTS };
}

/** Reads what the desk needs and builds it as of now. */
export async function readGoldBuyingDesk(sources: GoldBuyingSources): Promise<GoldBuyingDesk> {
  const { memory, organizationId: org, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const from = new Date(now.getTime() - GOLD_HISTORY_DAYS * DAY_MS).toISOString();
  const to = new Date(now.getTime() + 1).toISOString();
  const [records, metals] = await Promise.all([read(memory, org, GOLD_EVENT_TYPES, from, to), read(memory, org, GOLD_METAL_TYPES, new Date(Date.parse(from) - GOLD_SPOT_MAX_AGE_MS).toISOString(), to)]);
  return buildGoldBuyingDesk({ organizationId: org, timeZone, now: now.toISOString(), records, metals, ...(sources.settings ? { settings: sources.settings } : {}) });
}

export function createGoldBuyingDesk(options: GoldBuyingSources) {
  const settings = goldBuyingSettings(options.settings ?? {});
  const sources: GoldBuyingSources = { ...options, settings };
  return {
    settings,
    /** The desk as of now. */
    async report(): Promise<GoldBuyingDesk> {
      return readGoldBuyingDesk(sources);
    },
    /** The brief's section: the desk's actions. Null with none. */
    async brief(): Promise<BriefGoldBuying | null> {
      return briefGoldBuying(await readGoldBuyingDesk(sources));
    },
    /** Metal past the hold to send while spot is up, for the money list. Null with no purchase or settlement. */
    async forMoneyList(): Promise<GoldForMoneyList | null> {
      return goldForMoneyList(await readGoldBuyingDesk(sources));
    },
    /** For GOLD_HOLD_DAYS's calibration: days each purchase made in [from, to) that names its lot was held until settled. */
    async holdDays(from: string, to: string): Promise<number[]> {
      const history = await read(options.memory, options.organizationId, GOLD_EVENT_TYPES, from, new Date(Date.parse(to) + GOLD_HISTORY_DAYS * DAY_MS).toISOString());
      return goldHoldSample(history.events, options.timeZone, from, to);
    },
  };
}

export type GoldBuyingService = ReturnType<typeof createGoldBuyingDesk>;

/**
 * Context for the agent runtime: when a request asks about buying gold, scrap or refiners, the desk's summary: grams,
 * counts and dollars, never a seller.
 */
export function goldBuyingContext(service: Pick<GoldBuyingService, "report">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksGoldBuying(request)) return null;
    return (await service.report()).text;
  };
}
