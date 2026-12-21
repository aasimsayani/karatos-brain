/**
 * The custom deal funnel: each custom jewelry deal (an engagement ring, a
 * bespoke piece) followed from the inquiry through the quote, the signed
 * order and its first deposit to delivery, so the owner sees where custom
 * deals stall and which ones to follow up.
 *
 * Deals are worked out from signals the instance already keeps (the lead
 * desk's leads, `custom.quote` and `custom.quote_status`, and the custom
 * orders department's orders, stages and payments; see @karatos/retail's
 * custom funnel) and saved here, so the first time a quote went cold is
 * signalled once and a deal outlasts the signals read for one refresh.
 * Keyed customer references, ids, amounts and times only: never a name, an
 * address, a number or message text. KaratOS reads and reports: it drafts and
 * sends nothing to a customer.
 */

/** The steps of the funnel, in order. A deal reaches each one at most once. */
export const CUSTOM_DEAL_STEPS = ["inquiry", "quoted", "accepted", "deposited", "delivered"] as const;
export type CustomDealStep = (typeof CUSTOM_DEAL_STEPS)[number];

/** Where a deal stands: its furthest step, or how it ended. */
export const CUSTOM_DEAL_STAGES = ["inquiry", "quoted", "accepted", "deposited", "delivered", "declined", "expired", "cancelled"] as const;
export type CustomDealStage = (typeof CUSTOM_DEAL_STAGES)[number];

/** Where a quote stands. "open" is sent (or revised) and not yet answered. */
export const CUSTOM_QUOTE_STATES = ["open", "accepted", "declined", "expired"] as const;
export type CustomQuoteState = (typeof CUSTOM_QUOTE_STATES)[number];

/** One quote or proposal on a deal, as it stands. */
export interface CustomDealQuote {
  quoteId: string;
  /** The amount quoted, the latest revision's. */
  amountCents: number;
  /** When it was first sent. */
  sentAt: string;
  /** When it was last sent: its latest revision, or when it was first sent. */
  lastSentAt: string;
  /** The day it runs out, YYYY-MM-DD, when it says. */
  expiresOn: string | null;
  state: CustomQuoteState;
  /** When the customer accepted or declined it, or it ran out. Null while open. */
  answeredAt: string | null;
  revisions: number;
  /** The CRM deal the quote is on (hubspot:deal:9), when its system says. */
  dealRef?: string;
  /** Hand-posted quotes found to be this system quote posted again, when there were any. */
  mirrors?: string[];
}

export interface CustomDeal {
  /** `deal_` and a digest of the record that started it: its lead, else its first quote, else its order. */
  id: string;
  organizationId: string;
  /** The customer it resolves to through identity matching: a keyed reference, never a name. Null when no record names one. */
  customerRef: string | null;
  /** The lead desk's lead it started from, when there is one. */
  leadId: string | null;
  /** Where it came in: the lead's source, or "no inquiry on record" for a quote or order with no lead. */
  source: string;
  /** What the first record was. */
  startedAs: "lead" | "quote" | "order";
  stage: CustomDealStage;
  /** Why it is at that stage, in words. */
  stageReason: string;
  /** When each step was reached; null when it hasn't been. */
  inquiryAt: string;
  quotedAt: string | null;
  acceptedAt: string | null;
  depositAt: string | null;
  deliveredAt: string | null;
  /** When it was declined, ran out or was cancelled. */
  closedAt: string | null;
  /** Every quote linked to it, first sent first. */
  quotes: CustomDealQuote[];
  /** The latest quote's amount. */
  quoteCents: number | null;
  /** The custom order it became, when it did. */
  orderId: string | null;
  /** What the order was quoted at. */
  orderCents: number | null;
  /** The first payment on the order: the deposit. */
  depositCents: number | null;
  /** Every payment on the order so far. */
  paidCents: number;
  /** What the deal is worth once won (deposited): the order's amount, else the accepted quote's. Null until then. */
  wonCents: number | null;
  /** What the order or quote says it is for, cut short. */
  description: string | null;
  /** When the funnel first signalled one of its quotes cold, so it is signalled once. */
  coldSignaledAt: string | null;
  /** The events it was worked out from. */
  eventIds: string[];
  updatedAt: string;
}

export interface CustomDealFilter {
  /** Only deals that came in at or after this time. */
  since?: string;
}

/** Where deals are kept. */
export interface CustomDealStore {
  /** Saves each deal whole, replacing the one with the same id. */
  saveDeals(organizationId: string, deals: readonly CustomDeal[]): Promise<void>;
  /** Deals that came in latest first, at most `limit`. */
  listDeals(organizationId: string, filter: CustomDealFilter, limit: number): Promise<CustomDeal[]>;
  getDeal(organizationId: string, id: string): Promise<CustomDeal | null>;
}

/** Latest inquiry first, then by id, so a list reads the same every time. */
export function byInquiry(a: CustomDeal, b: CustomDeal): number {
  return b.inquiryAt.localeCompare(a.inquiryAt) || a.id.localeCompare(b.id);
}

/** Deals in memory, for tests and tools. */
export class InMemoryCustomDealStore implements CustomDealStore {
  private readonly deals = new Map<string, CustomDeal>();

  async saveDeals(organizationId: string, deals: readonly CustomDeal[]): Promise<void> {
    for (const deal of deals) {
      if (deal.organizationId !== organizationId) throw new Error("a deal must belong to the organization it is saved for");
      this.deals.set(`${organizationId}\u0000${deal.id}`, structuredClone(deal));
    }
  }

  async listDeals(organizationId: string, filter: CustomDealFilter, limit: number): Promise<CustomDeal[]> {
    return [...this.deals.values()]
      .filter((d) => d.organizationId === organizationId && (filter.since === undefined || d.inquiryAt >= filter.since))
      .sort(byInquiry)
      .slice(0, Math.max(0, limit))
      .map((d) => structuredClone(d));
  }

  async getDeal(organizationId: string, id: string): Promise<CustomDeal | null> {
    const deal = this.deals.get(`${organizationId}\u0000${id}`);
    return deal ? structuredClone(deal) : null;
  }
}
