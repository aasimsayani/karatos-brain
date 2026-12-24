/**
 * Money list results: what came of the entries people marked done on the
 * money list (see @karatos/retail's money results). Every opportunity the list
 * shows is kept here as it was first shown, with what it was worth then; once
 * it is marked done, KaratOS looks for the outcome its source stands for (a
 * sale, a deposit, a paid invoice, an accepted quote, a booking, a listing)
 * within MONEY_RESULT_DAYS of the mark, and records it here as a measured
 * result. Entries shown and never marked done are followed the same way from
 * when they were first shown, as the baseline. Nothing is sent to anyone.
 */

/** Where a result stands: still within its window, settled with an outcome, or settled without one. */
export const MONEY_RESULT_STATUSES = ["open", "converted", "no_outcome"] as const;
export type MoneyResultStatus = (typeof MONEY_RESULT_STATUSES)[number];

/** Whether an outcome is money in the till (collected), money promised (booked: an accepted quote, a deal won), or no money (a booking, a review, a listing). */
export const MONEY_RESULT_MONEY = ["collected", "booked", "none"] as const;
export type MoneyResultMoney = (typeof MONEY_RESULT_MONEY)[number];

/** What came of one opportunity: the outcome credited to it. */
export interface MoneyResultOutcome {
  /** What kind of outcome it was, such as sale, payment, invoice_paid or quote_accepted. */
  kind: string;
  /** The outcome's own id (sale, payment, invoice reading, quote), which no other entry may be credited with. */
  ref: string;
  /** When it happened, ISO 8601. */
  at: string;
  /** Whole cents credited, zero or more. Zero for an outcome that is no money (a booking, a review, a listing). */
  cents: number;
  money: MoneyResultMoney;
}

/**
 * One opportunity the money list showed, and what came of it. Kept per opportunity (`mop_…`). Never a customer's
 * name, email address or phone number: the customer is the keyed reference the list already uses.
 */
export interface MoneyResultRecord {
  organizationId: string;
  /** The opportunity's stable id, `mop_` and 16 hex characters. */
  opportunityId: string;
  /** The list entry it was last shown in, `ml_` and 16 hex characters. */
  itemId: string;
  /** The money list source, such as abandoned_checkout. */
  source: string;
  /** The record it was about, such as an order, a quote or a piece. */
  recordKind: string;
  recordId: string;
  recordSystem: string | null;
  /** The keyed customer reference it came with; null when it names none. */
  customerRef: string | null;
  /** Its expected value when first shown, and the base that was worked out from, in cents. */
  baseCents: number;
  valueCents: number;
  firstShownAt: string;
  lastShownAt: string;
  /** When it was marked done, as of when it was last settled; null while it hasn't been. */
  doneAt: string | null;
  status: MoneyResultStatus;
  /** The outcome credited to it; null unless converted. */
  outcome: MoneyResultOutcome | null;
  /** When it settled (converted, or its window passed with nothing); null while open. */
  settledAt: string | null;
}

/** What the list shows of an opportunity, for keeping it: the record less what settling decides. */
export type MoneyResultShown = Omit<MoneyResultRecord, "doneAt" | "status" | "outcome" | "settledAt">;

/** Where results are kept. */
export interface MoneyResultStore {
  /**
   * Keeps each opportunity shown: a new one as it is, one already kept only its entry, its last shown time (the later)
   * and, while it is still open and never marked done, its value. What it first showed and what it settled at stay.
   */
  recordShown(organizationId: string, shown: readonly MoneyResultShown[]): Promise<void>;
  /** Saves each record whole, replacing the one for the same opportunity. */
  saveResults(organizationId: string, records: readonly MoneyResultRecord[]): Promise<void>;
  /** The records first shown, or marked done, at or after `since`, and every one still open; oldest shown first. */
  listResults(organizationId: string, since: string): Promise<MoneyResultRecord[]>;
}

/** Oldest shown first, then by opportunity, so a list reads the same every time. */
export function byFirstShown(a: MoneyResultRecord, b: MoneyResultRecord): number {
  return a.firstShownAt.localeCompare(b.firstShownAt) || a.opportunityId.localeCompare(b.opportunityId);
}

/** Whether a record belongs in a read from `since`. */
export function resultInRead(r: MoneyResultRecord, since: string): boolean {
  const from = Date.parse(since);
  return r.status === "open" || Date.parse(r.firstShownAt) >= from || (r.doneAt !== null && Date.parse(r.doneAt) >= from);
}

const later = (a: string, b: string) => (Date.parse(a) >= Date.parse(b) ? a : b);

/** A kept record updated by a new showing, as both stores do it. */
export function mergeShown(kept: MoneyResultRecord | undefined, shown: MoneyResultShown): MoneyResultRecord {
  if (!kept) return { ...shown, doneAt: null, status: "open", outcome: null, settledAt: null };
  const fresh = kept.status === "open" && kept.doneAt === null;
  return {
    ...kept,
    itemId: shown.itemId,
    lastShownAt: later(kept.lastShownAt, shown.lastShownAt),
    ...(fresh ? { baseCents: shown.baseCents, valueCents: shown.valueCents } : {}),
  };
}

/** Results in memory, for tests and tools. */
export class InMemoryMoneyResultStore implements MoneyResultStore {
  private readonly records = new Map<string, MoneyResultRecord>();

  private key(organizationId: string, opportunityId: string) {
    return `${organizationId}\u0000${opportunityId}`;
  }

  async recordShown(organizationId: string, shown: readonly MoneyResultShown[]): Promise<void> {
    for (const s of shown) {
      if (s.organizationId !== organizationId) throw new Error("a money list result must belong to the organization it is saved for");
      const key = this.key(organizationId, s.opportunityId);
      this.records.set(key, structuredClone(mergeShown(this.records.get(key), s)));
    }
  }

  async saveResults(organizationId: string, records: readonly MoneyResultRecord[]): Promise<void> {
    for (const r of records) {
      if (r.organizationId !== organizationId) throw new Error("a money list result must belong to the organization it is saved for");
      this.records.set(this.key(organizationId, r.opportunityId), structuredClone(r));
    }
  }

  async listResults(organizationId: string, since: string): Promise<MoneyResultRecord[]> {
    return [...this.records.values()]
      .filter((r) => r.organizationId === organizationId && resultInRead(r, since))
      .sort(byFirstShown)
      .map((r) => structuredClone(r));
  }
}
