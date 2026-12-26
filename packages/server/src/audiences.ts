import { AUDIENCE_EXPORT_ACTOR_MAX, type AudienceExportLog, type AudienceExportRecord, type MemoryStore, type StoredEvent } from "@karatos/core";
import {
  AUDIENCE_CHECKOUT_TYPES,
  AUDIENCE_CONSENT_TYPES,
  AUDIENCE_CONTACT_TYPES,
  AUDIENCE_HISTORY_DAYS,
  AUDIENCE_ORDER_TYPES,
  AUDIENCE_PRODUCT_TYPES,
  AUDIENCE_REFUND_DAYS,
  AUDIENCE_RETURN_TYPES,
  AUDIENCE_SALE_SIGNAL_KINDS,
  AUDIENCE_SEGMENT_GROUPS,
  AUDIENCE_SEND_DAYS,
  AUDIENCE_SEND_TYPES,
  AUDIENCE_SIGNAL_KINDS,
  AUDIENCE_TICKET_TYPES,
  AUDIENCE_VIEWED_DAYS,
  SOURCE_GROUPS,
  addDays,
  asksAudiences,
  audienceContacts,
  audienceExport,
  audienceForMoneyList,
  audienceSettings,
  audiencesSummary,
  briefAudiences,
  buildAudiences,
  customerLinks,
  isAudienceSegmentId,
  type AudienceExport,
  type AudienceForMoneyList,
  type Audiences,
  type AudienceSettings,
  type BriefAudiences,
  type FeedCoverage,
  type InstanceCoverage,
  type GiftCardHolding,
  type PaceRead,
  type PairingSettings,
} from "@karatos/retail";

/**
 * Audiences on a running instance: reading what the segments need (sales by
 * their purchase signals, the catalog and stock, abandoned checkouts, repair
 * tickets, profiles, consent changes, refunds, help desk tickets, the email and
 * text tools' campaign sends and the identity links), building them each time
 * they are read, and exporting one segment as a CSV with an audit record of
 * every export. KaratOS never sends a campaign and never pushes a list into
 * Klaviyo, Mailchimp or Attentive: their write actions stay behind WriteGate,
 * turned down. See docs/audiences.md.
 */

/** Most events of one kind, and most signals, read for one report; past it the report says it is short. */
export const AUDIENCE_MAX_EVENTS = 50_000;
export const AUDIENCE_SIGNAL_LIMIT = 50_000;
/** Exports an instance may make in an hour before the route answers 429. */
export const AUDIENCE_EXPORTS_PER_HOUR = 20;
/** Recent exports the report lists. */
export const AUDIENCE_EXPORTS_SHOWN = 10;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export interface AudienceSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** AUDIENCE_COOLDOWN_DAYS. Absent: 14. */
  settings?: Partial<AudienceSettings>;
  /** PAIRING_MIN_ORDERS and PAIRING_WINDOW_DAYS, for ready_for_next_piece. Absent: 5 and 365. */
  pairing?: Partial<PairingSettings>;
  /** The gift card desk's cards with a known recipient, for "gift card holders yet to visit". Absent: that segment is empty. */
  giftCards?: () => Promise<readonly GiftCardHolding[]>;
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], nowMs: number, days: number): Promise<PaceRead> {
  const events = (await memory.eventsBetween(organizationId, types, new Date(nowMs - days * DAY_MS).toISOString(), new Date(nowMs + 1).toISOString(), AUDIENCE_MAX_EVENTS + 1)) as StoredEvent[];
  return { events: events.slice(0, AUDIENCE_MAX_EVENTS), truncated: events.length > AUDIENCE_MAX_EVENTS };
}

/** Reads what audiences need from the store and builds them; `membersShown` caps each segment's list (the export takes all). */
export async function readAudiences(sources: AudienceSources, membersShown?: number): Promise<{ report: Audiences; customerOf: (ref: string) => string }> {
  const { memory, organizationId: org } = sources;
  const at = (sources.now ?? (() => new Date()))();
  const nowMs = at.getTime();
  const [sales, signals, identities, products, checkouts, returns, orders, tickets, consents, sends, memberships, giftCards] = await Promise.all([
    memory.recentSignals(org, AUDIENCE_SIGNAL_LIMIT + 1, AUDIENCE_SALE_SIGNAL_KINDS),
    memory.recentSignals(org, AUDIENCE_SIGNAL_LIMIT, AUDIENCE_SIGNAL_KINDS),
    memory.recentSignals(org, AUDIENCE_SIGNAL_LIMIT, ["customer.identity", "customer.touch"]),
    read(memory, org, AUDIENCE_PRODUCT_TYPES, nowMs, AUDIENCE_HISTORY_DAYS),
    read(memory, org, AUDIENCE_CHECKOUT_TYPES, nowMs, AUDIENCE_VIEWED_DAYS + 1),
    read(memory, org, AUDIENCE_RETURN_TYPES, nowMs, AUDIENCE_REFUND_DAYS),
    read(memory, org, AUDIENCE_ORDER_TYPES, nowMs, AUDIENCE_REFUND_DAYS),
    read(memory, org, AUDIENCE_TICKET_TYPES, nowMs, 180),
    read(memory, org, AUDIENCE_CONSENT_TYPES, nowMs, AUDIENCE_HISTORY_DAYS),
    read(memory, org, AUDIENCE_SEND_TYPES.filter((t) => t !== "marketing.group_membership_seen"), nowMs, AUDIENCE_SEND_DAYS),
    // Audience members are seen when a sync reads them, which can be long before a campaign goes to that audience.
    read(memory, org, ["marketing.group_membership_seen"], nowMs, AUDIENCE_HISTORY_DAYS),
    sources.giftCards ? sources.giftCards() : Promise.resolve(undefined),
  ]);
  const links = customerLinks(identities);
  const customerOf = (ref: string) => links.find(ref);
  const own = <T extends { organizationId: string }>(list: readonly T[]) => list.filter((x) => x.organizationId === org);
  const report = buildAudiences({
    organizationId: org,
    timeZone: sources.timeZone,
    now: at.toISOString(),
    sales: own(sales).slice(0, AUDIENCE_SIGNAL_LIMIT),
    salesTruncated: sales.length > AUDIENCE_SIGNAL_LIMIT,
    signals: own(signals),
    products,
    checkouts,
    returns,
    orders,
    tickets,
    consents,
    sends: { events: [...sends.events, ...memberships.events], truncated: sends.truncated || memberships.truncated },
    customerOf,
    ...(giftCards ? { giftCards } : {}),
    ...(sources.settings ? { settings: sources.settings } : {}),
    ...(sources.pairing ? { pairing: sources.pairing } : {}),
    ...(membersShown !== undefined ? { membersShown } : {}),
  });
  return { report, customerOf };
}

/** Said when the export rate limit is reached. */
export class AudienceExportLimitError extends Error {
  constructor(
    readonly retryAfterSeconds: number,
    perHour: number = AUDIENCE_EXPORTS_PER_HOUR,
  ) {
    super(`at most ${perHour} audience exports an hour; try again in ${Math.ceil(retryAfterSeconds / 60)} minutes`);
    this.name = "AudienceExportLimitError";
  }
}

export interface AudiencesOptions extends AudienceSources {
  /** Where every export is recorded. */
  log: AudienceExportLog;
  /** Exports an hour before 429. Absent: AUDIENCE_EXPORTS_PER_HOUR. */
  exportsPerHour?: number;
}

export function createAudiences(options: AudiencesOptions) {
  const settings = audienceSettings(options.settings ?? {});
  const now = options.now ?? (() => new Date());
  const org = options.organizationId;
  const perHour = options.exportsPerHour ?? AUDIENCE_EXPORTS_PER_HOUR;
  const recentExports: number[] = [];
  const sources = (at: Date): AudienceSources => ({ memory: options.memory, organizationId: org, timeZone: options.timeZone, now: () => at, settings, ...(options.pairing ? { pairing: options.pairing } : {}), ...(options.giftCards ? { giftCards: options.giftCards } : {}) });

  async function report(): Promise<Audiences> {
    return (await readAudiences(sources(now()))).report;
  }

  return {
    settings,
    /** Every segment: description, size, value, campaign theme, send window, exclusions and later campaigns' results. */
    report,
    /** The latest exports, newest first: who, when, which segment and how many rows. */
    exports: (limit = AUDIENCE_EXPORTS_SHOWN) => options.log.listAudienceExports(org, limit),
    /** The brief's Monday line for the morning `readOn`, or null on other days and when no segment has anyone. */
    async brief(readOn: string): Promise<BriefAudiences | null> {
      return briefAudiences(await report(), readOn);
    },
    /** The biggest segment, for the money list's one audience entry. */
    async forMoneyList(): Promise<AudienceForMoneyList | null> {
      return audienceForMoneyList(await report());
    },
    /**
     * One segment as a CSV, with an audit record of the export. Throws AudienceExportLimitError past the hourly limit;
     * null for a segment id that isn't one. Only customers who agreed, where consent is tracked; only contact details as
     * the store's own systems sent them.
     */
    async exportSegment(id: string, actor: string): Promise<AudienceExport | null> {
      if (!isAudienceSegmentId(id)) return null;
      const at = now();
      while (recentExports.length && recentExports[0]! <= at.getTime() - HOUR_MS) recentExports.shift();
      if (recentExports.length >= perHour) throw new AudienceExportLimitError(Math.max(1, Math.ceil((recentExports[0]! + HOUR_MS - at.getTime()) / 1000)), perHour);
      recentExports.push(at.getTime());
      const { report: full, customerOf } = await readAudiences(sources(at), Number.MAX_SAFE_INTEGER);
      const segment = full.segments.find((s) => s.id === id)!;
      const profiles = (await options.memory.eventsBetween(org, AUDIENCE_CONTACT_TYPES, new Date(at.getTime() - AUDIENCE_HISTORY_DAYS * DAY_MS).toISOString(), new Date(at.getTime() + 1).toISOString(), AUDIENCE_MAX_EVENTS)) as StoredEvent[];
      const out = audienceExport(segment, audienceContacts({ events: profiles.filter((e) => e.organizationId === org), truncated: false }, customerOf));
      const record: AudienceExportRecord = { organizationId: org, segmentId: id, rows: out.rows, withoutContact: out.withoutContact, actor: exportActor(actor), at: at.toISOString() };
      await options.log.recordAudienceExport(record);
      console.log(JSON.stringify({ msg: "audience export", segment: id, rows: out.rows, withoutContact: out.withoutContact, actor: record.actor }));
      return out;
    },
  };
}

export type AudiencesService = ReturnType<typeof createAudiences>;

/** Who an export is recorded as: the instance key, and the name the person gave, letters, digits, spaces and . ' - only. */
export function exportActor(name: string | null | undefined): string {
  let clean = "";
  for (const ch of (name ?? "").slice(0, AUDIENCE_EXPORT_ACTOR_MAX)) {
    const ok = ch.toLowerCase() !== ch.toUpperCase() || (ch >= "0" && ch <= "9") || ch === " " || ch === "." || ch === "'" || ch === "-";
    if (ok) clean += ch;
  }
  clean = clean.trim();
  return clean ? `instance key (${clean})` : "instance key";
}

/** A segment as served: its size and value null with what isn't connected when nothing that feeds it is. */
type ServedSegment = Omit<Audiences["segments"][number], "size" | "valueCents" | "baseCents" | "results"> & {
  size: number | null;
  valueCents: number | null;
  baseCents: number | null;
  results: Audiences["segments"][number]["results"];
  notConnected?: string[];
  resultsCoverage?: string;
};

/**
 * The report with each segment's coverage: a segment none of whose systems is connected shows null, not 0, and names
 * them; results are null and say "not connected" when no tool that says who a campaign reached is connected.
 */
export function coverAudienceSegments(report: Audiences, coverage: FeedCoverage | undefined, sends: FeedCoverage | undefined): Omit<Audiences, "segments"> & { segments: ServedSegment[]; sendsCoverage?: string } {
  // A segment's own systems, by integration: the website segment lacks a storefront even where a till feeds the rest.
  const connected = new Set(coverage?.connected.map((c) => c.id) ?? []);
  const groupConnected = (g: keyof typeof SOURCE_GROUPS) => SOURCE_GROUPS[g].integrations.some((id) => connected.has(id));
  const segments: ServedSegment[] = report.segments.map((s) => {
    const groups = AUDIENCE_SEGMENT_GROUPS[s.id];
    const lacking = coverage?.shown === true && groups !== undefined && groups.length > 0 && !groups.some(groupConnected) && s.size === 0;
    const withResults: ServedSegment = sends && !sends.shown ? { ...s, results: null, resultsCoverage: sends.text } : s;
    return lacking ? { ...withResults, size: null, valueCents: null, baseCents: null, notConnected: groups!.map((g) => SOURCE_GROUPS[g].label) } : withResults;
  });
  return { ...report, segments, ...(sends && !sends.shown ? { sendsCoverage: sends.text, notes: [...report.notes, sends.text] } : {}) };
}

/**
 * Context for the agent runtime: when a request asks who to email or text or which customers to win back, the
 * segments' names, sizes and values only. Never a customer, a reference or a contact detail.
 */
export function audiencesContext(service: Pick<AudiencesService, "report">, coverage?: () => Promise<InstanceCoverage>): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksAudiences(request)) return null;
    const report = await service.report();
    const feeds = coverage ? (await coverage().catch(() => null))?.feeds : undefined;
    const served = coverAudienceSegments(report, feeds?.audiences, feeds?.campaign_sends);
    return audiencesSummary(served);
  };
}

/** The Monday a brief built for `date` is read on: the morning after. */
export const audienceBriefDay = (date: string) => addDays(date, 1);
