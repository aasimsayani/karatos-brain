import type { MemoryStore, StoredEvent } from "@karatos/core";
import {
  asksPairings,
  briefPairings,
  buildPairings,
  customerLinks,
  notConnectedText,
  pairingSettings,
  pairingsForMoneyList,
  pairingsSummary,
  pairingWindow,
  PAIRING_CATALOG_TYPES,
  PAIRING_MAX_EVENTS,
  PAIRING_SALE_TYPES,
  PAIRING_SEGMENT_ID,
  type Audiences,
  type BriefPairings,
  type FeedCoverage,
  type InstanceCoverage,
  type PaceRead,
  type PairingFollowOnEntry,
  type Pairings,
  type PairingSegment,
  type PairingSettings,
  type PairingsForMoneyList,
} from "@karatos/retail";

/**
 * Pairings on a running instance: reading what they need (completed sales over PAIRING_WINDOW_DAYS, the catalog and
 * stock, the identity links), building the report each time it is read, with the ready_for_next_piece audience from
 * audiences (so its consent and export rules hold), the brief's Monday section, the money list's pairing entries and
 * the context Slack agents get. Read-only: nothing is listed, linked or sent, and no vendor is asked for a write scope.
 * See docs/pairings.md.
 */

/** Signals read for identity matching. */
export const PAIRING_IDENTITY_LIMIT = 50_000;

export interface PairingSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** PAIRING_MIN_ORDERS and PAIRING_WINDOW_DAYS. Absent: 5 and 365. */
  settings?: Partial<PairingSettings>;
  /** Audiences, for the ready_for_next_piece segment. Absent: the report says the segment isn't counted. */
  audiences?: () => Promise<Audiences>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], from: string, to: string): Promise<PaceRead> {
  const events = (await memory.eventsBetween(organizationId, types, from, to, PAIRING_MAX_EVENTS + 1)) as StoredEvent[];
  return { events: events.slice(0, PAIRING_MAX_EVENTS), truncated: events.length > PAIRING_MAX_EVENTS };
}

/** The segment as pairings show it: its size, value and formula, never its members. */
function segmentOf(audiences: Audiences | null): { segment: PairingSegment | null; followOns: PairingFollowOnEntry[] } {
  const s = audiences?.segments.find((x) => x.id === PAIRING_SEGMENT_ID);
  if (!s) return { segment: null, followOns: [] };
  const followOns: PairingFollowOnEntry[] = s.members.flatMap((m) => (m.next ? [{ customer: m.customer, from: m.next.from, to: m.next.to, boughtOn: m.next.boughtOn, dueTo: m.next.dueTo, baseCents: m.baseCents, rate: m.next.rate, why: m.why, eventIds: m.eventIds }] : []));
  return { segment: { id: PAIRING_SEGMENT_ID, name: s.name, size: s.size, baseCents: s.baseCents, valueCents: s.valueCents, formula: s.formula, exportPath: `/v1/audiences/${PAIRING_SEGMENT_ID}/export.csv` }, followOns };
}

/** Reads what pairings need and builds them, narrowed to a question's piece or category when one is given. */
export async function readPairings(sources: PairingSources, question?: string): Promise<{ report: Pairings; followOns: PairingFollowOnEntry[] }> {
  const { memory, organizationId: org } = sources;
  const now = (sources.now ?? (() => new Date()))();
  const settings = pairingSettings(sources.settings ?? {});
  const w = pairingWindow(now, sources.timeZone, settings.windowDays);
  const [sales, catalog, identities, audiences] = await Promise.all([
    read(memory, org, PAIRING_SALE_TYPES, w.from, w.to),
    read(memory, org, PAIRING_CATALOG_TYPES, w.from, w.to),
    memory.recentSignals(org, PAIRING_IDENTITY_LIMIT, ["customer.identity", "customer.touch"]),
    sources.audiences ? sources.audiences() : Promise.resolve(null),
  ]);
  const links = customerLinks(identities.filter((s) => s.organizationId === org));
  const own = (r: PaceRead): PaceRead => ({ events: r.events.filter((e) => e.organizationId === org), truncated: r.truncated });
  const { segment, followOns } = segmentOf(audiences);
  const report = buildPairings({
    organizationId: org,
    timeZone: sources.timeZone,
    now: now.toISOString(),
    sales: own(sales),
    catalog: own(catalog),
    customerOf: (ref) => links.find(ref),
    settings,
    ...(sources.audiences ? { segment } : {}),
    ...(question !== undefined ? { question } : {}),
  });
  return { report, followOns };
}

export function createPairings(options: PairingSources) {
  const settings = pairingSettings(options.settings ?? {});
  const sources: PairingSources = { ...options, settings };
  return {
    settings,
    /** Every pair, follow-on, cross-sell and stock flag, with the follow-on segment's size and value. */
    async report(): Promise<Pairings> {
      return (await readPairings(sources)).report;
    },
    /** The report narrowed to the piece or category a question names ("what sells with this pendant?"). */
    async forQuestion(question: string): Promise<Pairings> {
      return (await readPairings(sources, question)).report;
    },
    /** The brief's Monday section for the morning `readOn`, or null on other days. */
    async brief(readOn: string): Promise<BriefPairings | null> {
      return briefPairings((await readPairings(sources)).report, readOn);
    },
    /** The top cross-sell gaps and the customers ready for the next piece, for the money list. */
    async forMoneyList(): Promise<PairingsForMoneyList | null> {
      const { report, followOns } = await readPairings(sources);
      return pairingsForMoneyList(report, followOns);
    },
  };
}

export type PairingsService = ReturnType<typeof createPairings>;

/** The report as served: stock flags null, with what isn't connected, when no point of sale or inventory system is. */
export type ServedPairings = Omit<Pairings, "stock"> & { stock: Pairings["stock"] | null; stockCoverage?: string; pagesCoverage?: string };

/**
 * The report with the coverage of what it reads beyond sales (which coverReport withholds as a whole): with no point of
 * sale or inventory system connected, the stock flags are null and say "not connected", never "nothing out".
 */
export function coverPairings(report: Pairings, catalog: FeedCoverage | undefined, details?: FeedCoverage): ServedPairings {
  const covered = coverPages(report, details);
  const stock = catalog?.notConnected.find((n) => n.group === "stock");
  if (!stock) return covered;
  report = covered;
  const words = `Partner stock: ${notConnectedText([stock])}. No stock flag is shown, not "none out".`;
  return { ...report, stock: null, stockCoverage: words, missing: [...report.missing, words], text: `${report.text}\n${words}` };
}

/**
 * With no Shopify store connected and synced, how many cross-sells its pages already show is null, not 0, and every
 * cross-sell's pageShowsPartner stays "not read".
 */
function coverPages(report: Pairings, details: FeedCoverage | undefined): Pairings & { pagesCoverage?: string } {
  if (!details || details.shown) return report;
  const words = `Pages that already show a partner: ${details.notConnected.length ? notConnectedText(details.notConnected) : details.text}. Whether a page shows its partner isn't read, so none is left out; how many are already shown is unknown, not 0.`;
  return { ...report, crossSellsAlreadyShown: null, pagesCoverage: words, missing: [...report.missing, words], text: `${report.text}\n${words}` };
}

/**
 * Context for the agent runtime: when a request asks what sells together or what to cross-sell, the report's text:
 * pairs, follow-ons, cross-sells and the segment's size and value. Pieces and categories only, never a customer.
 */
export function pairingsContext(service: Pick<PairingsService, "forQuestion">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksPairings(request)) return null;
    const report = await service.forQuestion(request);
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    return pairingsSummary(coverPairings(report, feeds?.catalog, feeds?.product_details));
  };
}
