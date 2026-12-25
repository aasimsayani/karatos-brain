import { RETURN_REASON_WORDS, type MemoryStore, type ReturnReasonCode, type StoredEvent } from "@karatos/core";
import {
  asksReturns,
  asksWhyReturned,
  briefReturns,
  buildReturnsDesk,
  hotspotLine,
  RETURN_CATALOG_DAYS,
  RETURN_EVENT_TYPES,
  RETURN_HISTORY_DAYS,
  RETURN_MAX_EVENTS,
  RETURN_PRODUCT_TYPES,
  RETURN_SALE_TYPES,
  RETURN_SIGNAL_KINDS,
  returnsDeskLine,
  returnsForMoneyList,
  type BriefReturns,
  type ReturnsDesk,
  type ReturnsForMoneyList,
} from "@karatos/retail";

/**
 * The returns desk on a running instance: reading the returns, refunds, sales
 * and catalog the store and point-of-sale connectors already bring in, with
 * the repair tickets and identity links, and building the desk each time it
 * is read; and the context Slack agents get (counts and dollars, never a
 * customer). Read-only: nothing is refunded, exchanged or sent, and nothing is
 * kept. See docs/returns-desk.md.
 */

/** Most signals of the desk's kinds one read takes: the latest. */
export const RETURN_SIGNAL_LIMIT = 50_000;

const DAY_MS = 86_400_000;

export interface ReturnsSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** RETURN_RATE_ALERT_PERCENT. Absent: 100. */
  alertPercent?: number;
}

/** Reads RETURN_HISTORY_DAYS of returns, refunds and sales, RETURN_CATALOG_DAYS of catalog, and builds the desk. */
export async function readReturnsDesk(sources: ReturnsSources): Promise<ReturnsDesk> {
  const { memory, organizationId, timeZone } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const to = new Date(now.getTime() + 1).toISOString();
  const from = new Date(now.getTime() - RETURN_HISTORY_DAYS * DAY_MS).toISOString();
  const [returns, sales, products, signals] = await Promise.all([
    memory.eventsBetween(organizationId, RETURN_EVENT_TYPES, from, to, RETURN_MAX_EVENTS + 1) as Promise<StoredEvent[]>,
    memory.eventsBetween(organizationId, RETURN_SALE_TYPES, from, to, RETURN_MAX_EVENTS + 1) as Promise<StoredEvent[]>,
    memory.eventsBetween(organizationId, RETURN_PRODUCT_TYPES, new Date(now.getTime() - RETURN_CATALOG_DAYS * DAY_MS).toISOString(), to, RETURN_MAX_EVENTS + 1) as Promise<StoredEvent[]>,
    memory.recentSignals(organizationId, RETURN_SIGNAL_LIMIT, RETURN_SIGNAL_KINDS),
  ]);
  const own = (list: StoredEvent[]) => list.filter((e) => e.organizationId === organizationId).slice(0, RETURN_MAX_EVENTS);
  return buildReturnsDesk({
    organizationId,
    timeZone,
    now: now.toISOString(),
    events: [...own(returns), ...own(sales), ...own(products)],
    truncated: [returns, sales, products].some((l) => l.length > RETURN_MAX_EVENTS),
    signals: signals.filter((s) => s.organizationId === organizationId),
    ...(sources.alertPercent !== undefined ? { settings: { alertPercent: sources.alertPercent } } : {}),
  });
}

/** The desk as the server holds it: the report, the brief's section and what the money list takes. */
export function createReturnsDesk(sources: ReturnsSources) {
  const report = () => readReturnsDesk(sources);
  return {
    alertPercent: sources.alertPercent,
    /** The whole desk as of now. */
    report,
    /** The brief's Returns section, or null when nothing is open and no piece is a hotspot. */
    async brief(): Promise<BriefReturns | null> {
      return briefReturns(await report());
    },
    /** Each open return and the worst hotspot, or null when no sale or return has come in. */
    async forMoneyList(): Promise<ReturnsForMoneyList | null> {
      return returnsForMoneyList(await report());
    },
  };
}

export type ReturnsDeskService = ReturnType<typeof createReturnsDesk>;

/**
 * Context for the agent runtime: the returns desk in counts and dollars when a request is about returns, refunds or
 * exchanges, the hotspots first when it asks why something comes back. Never a customer, a reference or a contact
 * detail. Otherwise nothing.
 */
export function returnsDeskContext(report: () => Promise<ReturnsDesk>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksReturns(request)) return null;
    const d = await report();
    const head = `The returns desk as of ${d.generatedAt} (returns and refunds from the store and point of sale; values are the refund at risk times a named save rate; KaratOS never refunds, exchanges or messages anyone):`;
    if (d.status === "no_data") return `${head}\n${d.text}`;
    const reasons = Object.entries(d.open.byReason)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k === "none" ? "reason not given" : RETURN_REASON_WORDS[k as ReturnReasonCode]} ${n}`)
      .join(", ");
    const lines = [returnsDeskLine(d)];
    if (reasons) lines.push(`Open returns by reason: ${reasons}.`);
    const hot = d.hotspots.slice(0, 3).map((h) => `- ${hotspotLine(h)}`);
    if (asksWhyReturned(request) && hot.length) lines.unshift("Hotspots:", ...hot);
    else if (hot.length) lines.push("Hotspots:", ...hot);
    return `${head}\n${lines.join("\n")}`;
  };
}
