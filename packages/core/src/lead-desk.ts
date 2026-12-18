/**
 * The lead desk: every new inquiry a customer starts (a website form, a
 * Messenger, Instagram or WhatsApp message, an email, a text, a missed call,
 * an appointment they booked themselves) kept as a lead, so none goes
 * unanswered. Each lead says where it came from, when it was first seen, the
 * customer it resolves to (a keyed reference, never a name, address or
 * number), what it is probably about, and where it stands.
 *
 * Leads are worked out from signals the instance already keeps (see
 * @karatos/retail's lead desk) and saved here, so a lead a person closed stays
 * closed and the first time a lead went past due is signalled once. KaratOS
 * only reads and reports: it drafts and sends nothing to a customer.
 */

/** Where a lead stands. */
export const LEAD_STATUSES = ["waiting", "replied", "gone_quiet", "won", "closed"] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** What a lead is probably about, from simple rules over what the inquiry kept (see docs/lead-desk.md). */
export const LEAD_KINDS = ["custom_design", "repair", "appraisal", "purchase_question", "other"] as const;
export type LeadKind = (typeof LEAD_KINDS)[number];

/** What turned a lead into a sale: a completed sale, a custom order, or a payment such as a deposit. */
export interface LeadWin {
  kind: "sale" | "custom_order" | "payment";
  /** The sale, order or payment's own reference. */
  recordId: string;
  /** What it came to, when the record says. */
  cents: number | null;
  at: string;
}

/** A follow-up the desk suggests to staff. KaratOS never sends it. */
export interface LeadFollowUp {
  /** From when a follow-up is due. */
  dueAt: string;
  suggestion: string;
}

export interface Lead {
  /** `lead_` and a digest of the customer and the inquiry that started it, so the same inquiry is always the same lead. */
  id: string;
  organizationId: string;
  /** The customer the lead resolves to: the reference that names them across linked records. Never a name, address or number. */
  customerRef: string;
  /** Whether a record other than email says who they are (a profile, a form, a booking, a payment). */
  knownCustomer: boolean;
  /** What they have bought before the lead started, in cents, from the sales the instance has. */
  priorSpendCents: number;
  /** The system the first inquiry came through, such as Instagram, Gmail or a web form. */
  source: string;
  /** The channel of the first inquiry, such as sms, email or web_form, when known. */
  channel: string | null;
  /** Every system the customer wrote through while the lead was open. */
  sources: string[];
  kind: LeadKind;
  /** Which rule chose the kind, in words. */
  kindReason: string;
  status: LeadStatus;
  /** Why it has that status, in words. */
  statusReason: string;
  firstSeenAt: string;
  /** How many inquiries the lead holds. */
  inquiries: number;
  /** When the first reply is due, counting the store's open hours; null when it never needs one (a self-booked appointment). */
  replyDueAt: string | null;
  firstReplyAt: string | null;
  /** The store's open hours from first seen to the first reply. */
  firstReplyBusinessHours: number | null;
  /** True when there is no reply yet and the reply is past due. */
  pastDue: boolean;
  /** The store's open hours the customer has waited without a first reply; 0 once answered. */
  waitingBusinessHours: number;
  lastCustomerAt: string;
  lastStoreAt: string | null;
  /** Set when the customer wrote again after the store's last reply and is waiting on an answer. */
  awaitingAnswerSince: string | null;
  followUp: LeadFollowUp | null;
  won: LeadWin | null;
  closedAt: string | null;
  /** Who closed it: a person's name as they gave it, or "auto" when it aged out. */
  closedBy: string | null;
  closeNote: string | null;
  /** When the desk first signalled the lead past due, so it is signalled once. */
  pastDueSignaledAt: string | null;
  /** The events the lead was worked out from. */
  eventIds: string[];
  updatedAt: string;
}

export interface LeadFilter {
  status?: readonly LeadStatus[];
  /** Only leads first seen at or after this time. */
  since?: string;
}

/** Where leads are kept. */
export interface LeadStore {
  /** Saves each lead whole, replacing the one with the same id. */
  saveLeads(organizationId: string, leads: readonly Lead[]): Promise<void>;
  /** Leads first seen latest first, at most `limit`. */
  listLeads(organizationId: string, filter: LeadFilter, limit: number): Promise<Lead[]>;
  getLead(organizationId: string, id: string): Promise<Lead | null>;
}

/** The most leads one list returns. */
export const LEAD_LIST_MAX = 500;

/** A note a person leaves when closing a lead is cut to this many characters. */
export const LEAD_CLOSE_NOTE_MAX = 500;

const matches = (lead: Lead, filter: LeadFilter) => (!filter.status || filter.status.includes(lead.status)) && (filter.since === undefined || lead.firstSeenAt >= filter.since);

/** Latest first seen first, then by id, so a list reads the same every time. */
export function byFirstSeen(a: Lead, b: Lead): number {
  return b.firstSeenAt.localeCompare(a.firstSeenAt) || a.id.localeCompare(b.id);
}

/** Leads in memory, for tests and tools. */
export class InMemoryLeadStore implements LeadStore {
  private readonly leads = new Map<string, Lead>();

  async saveLeads(organizationId: string, leads: readonly Lead[]): Promise<void> {
    for (const lead of leads) {
      if (lead.organizationId !== organizationId) throw new Error("a lead must belong to the organization it is saved for");
      this.leads.set(`${organizationId}\u0000${lead.id}`, structuredClone(lead));
    }
  }

  async listLeads(organizationId: string, filter: LeadFilter, limit: number): Promise<Lead[]> {
    return [...this.leads.values()]
      .filter((l) => l.organizationId === organizationId && matches(l, filter))
      .sort(byFirstSeen)
      .slice(0, Math.max(0, limit))
      .map((l) => structuredClone(l));
  }

  async getLead(organizationId: string, id: string): Promise<Lead | null> {
    const lead = this.leads.get(`${organizationId}\u0000${id}`);
    return lead ? structuredClone(lead) : null;
  }
}
