/**
 * Quotes read from the systems a store already sends them from (QuickBooks
 * Online estimates, Xero quotes, HubSpot quotes), turned into the custom
 * orders department's own quote events, `custom_quote.sent` and
 * `custom_quote.status_changed`, so the custom deal funnel counts them
 * exactly as it counts a quote the store posts by hand.
 *
 * Connectors keep no state between syncs beyond their checkpoint, so every
 * read of a quote gives the same events for the same quote, and each event's
 * key says what it records:
 *
 * - `<kind>:<id>:sent`: the quote as first read, dated when it was sent. A
 *   later read is a duplicate.
 * - `<kind>:<id>:terms:<cents>:<last day>`: a `revised` status carrying the
 *   amount and last day the quote has now. While they don't change it is a
 *   duplicate; on the first read it repeats what was sent, and the funnel
 *   reads a system quote's revision that changes nothing as nothing, so only
 *   a new amount or a new last day counts as a revision.
 * - `<kind>:<id>:accepted:<cents>` and `:declined:<cents>`: the answer, once
 *   for each amount, so a quote revised and answered again is answered again.
 * - `<kind>:<id>:removed`: a sent quote deleted or voided in the system,
 *   kept as declined.
 *
 * A draft gives nothing. Expiry needs no event: the funnel reads an open
 * quote past its last day as expired, on the store's calendar, as it does
 * for a hand-posted one. Ids, amounts, dates and keyed references only.
 */

/** Where system quote ids start: the system and its own name for a quote. */
export const SYSTEM_QUOTE_PREFIXES = ["quickbooks:estimate:", "xero:quote:", "hubspot:quote:"] as const;

/** True when a quote id is one a connector wrote, rather than one the store posted by hand. */
export const isSystemQuoteId = (quoteId: string): boolean => SYSTEM_QUOTE_PREFIXES.some((p) => quoteId.startsWith(p));

/** Where a quote stands in the system it came from, read down to what the funnel uses. */
export type SystemQuoteState = "draft" | "open" | "accepted" | "declined";

export interface SystemQuote {
  /** The connector's source name: quickbooks, xero or hubspot. */
  source: string;
  /** The system's own name for the record: estimate or quote. */
  kind: string;
  /** The system's id for it. */
  id: string;
  state: SystemQuoteState;
  /** The customer, as the connector's own customer reference (quickbooks:customer:58). */
  customerId: string | undefined;
  /** A CRM deal the quote is on, as the connector's own reference (hubspot:deal:9). */
  dealRef?: string | undefined;
  amountCents: number | null;
  /** When it went to the customer, ISO 8601. */
  sentAt: string | undefined;
  /** When the system last changed it, ISO 8601. */
  changedAt: string | undefined;
  /** The last day it holds, YYYY-MM-DD. */
  expiresOn?: string | undefined;
  /** A short description with no personal details: the system and its number. */
  description?: string | undefined;
}

export interface SystemQuoteEvent {
  /** The event's key within its source, without the source itself. */
  key: string;
  type: "custom_quote.sent" | "custom_quote.status_changed";
  occurredAt: string | undefined;
  payload: Record<string, unknown>;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The namespaced quote id: quickbooks:estimate:1042. */
export const systemQuoteId = (q: Pick<SystemQuote, "source" | "kind" | "id">) => `${q.source}:${q.kind}:${q.id}`;

const later = (a: string, b: string | undefined) => (b !== undefined && Date.parse(b) > Date.parse(a) ? b : a);
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));

/**
 * The events for one read of a system quote. Nothing for a draft, for a quote
 * with no amount above 0 in whole cents, with no customer, or with no time
 * it was sent or changed: none could be counted, and a missing time is never
 * made up.
 */
export function systemQuoteEvents(q: SystemQuote): SystemQuoteEvent[] {
  if (q.state === "draft") return [];
  const amount = q.amountCents;
  if (amount === null || !Number.isSafeInteger(amount) || amount <= 0) return [];
  if (!q.customerId) return [];
  const sentAt = q.sentAt ?? q.changedAt;
  if (sentAt === undefined || Number.isNaN(Date.parse(sentAt))) return [];
  const changedAt = later(sentAt, q.changedAt);
  const quoteId = systemQuoteId(q);
  const expiresOn = q.expiresOn !== undefined && DAY.test(q.expiresOn) ? q.expiresOn : undefined;
  const base = `${q.kind}:${q.id}`;
  const out: SystemQuoteEvent[] = [
    {
      key: `${base}:sent`,
      type: "custom_quote.sent",
      occurredAt: sentAt,
      payload: defined({ quoteId, customerId: q.customerId, dealRef: q.dealRef, amountCents: amount, sentAt, expiresOn, description: q.description?.slice(0, 200) || undefined }),
    },
    {
      key: `${base}:terms:${amount}:${expiresOn ?? "none"}`,
      type: "custom_quote.status_changed",
      occurredAt: changedAt,
      payload: defined({ quoteId, status: "revised", amountCents: amount, expiresOn }),
    },
  ];
  if (q.state === "accepted" || q.state === "declined") {
    out.push({ key: `${base}:${q.state}:${amount}`, type: "custom_quote.status_changed", occurredAt: changedAt, payload: { quoteId, status: q.state } });
  }
  return out;
}

/**
 * A sent quote deleted or voided in its system, kept as declined: dropping it
 * would leave the funnel chasing a quote the store took back. A quote never
 * read as sent has no `custom_quote.sent`, so the funnel reads nothing for it.
 */
export function systemQuoteRemoved(q: Pick<SystemQuote, "source" | "kind" | "id">, at: string | undefined): SystemQuoteEvent {
  return { key: `${q.kind}:${q.id}:removed`, type: "custom_quote.status_changed", occurredAt: at, payload: { quoteId: systemQuoteId(q), status: "declined" } };
}
