/**
 * The review desk: reviews on Google and on the website (see @karatos/retail's
 * review desk) turned into what to do next: reviews that need a reply, and
 * happy customers to ask for one. The report is worked out each time it is
 * read; what is kept here is only that a person asked a customer for a
 * review, so that customer drops off the ask list. KaratOS never posts a
 * reply and never sends an ask: a person does both, on the platform or in
 * person.
 */

/** A note a person leaves when marking a customer asked is cut to this many characters. */
export const REVIEW_ASK_NOTE_MAX = 500;
/** Most customer references kept with one mark. */
export const REVIEW_ASK_MAX_REFS = 20;

/**
 * That a person asked one customer for a review. Kept with the customer's
 * keyed references as they stood when it was marked (never a name, an email
 * address or a phone number), so the customer stays off the list even when
 * identity matching later links them to another reference.
 */
export interface ReviewAskMark {
  organizationId: string;
  /** The ask's id, `rask_` and 16 hex characters. */
  askId: string;
  /** The customer's keyed references (such as shopify:customer:1001), at most REVIEW_ASK_MAX_REFS. */
  customerRefs: string[];
  /** Who marked it, as they gave their name. */
  actor: string;
  note: string | null;
  askedAt: string;
}

/** Where review asks are kept. */
export interface ReviewAskStore {
  /** Saves each mark, replacing the one with the same ask id. */
  saveAsks(organizationId: string, marks: readonly ReviewAskMark[]): Promise<void>;
  /** Every mark kept for the organization, latest first. */
  listAsks(organizationId: string): Promise<ReviewAskMark[]>;
}

/** Latest first, then by ask id, so a list reads the same every time. */
export function byAskedAt(a: ReviewAskMark, b: ReviewAskMark): number {
  return b.askedAt.localeCompare(a.askedAt) || a.askId.localeCompare(b.askId);
}

/** Review asks in memory, for tests and tools. */
export class InMemoryReviewAskStore implements ReviewAskStore {
  private readonly marks = new Map<string, ReviewAskMark>();

  async saveAsks(organizationId: string, marks: readonly ReviewAskMark[]): Promise<void> {
    for (const mark of marks) {
      if (mark.organizationId !== organizationId) throw new Error("a review ask must belong to the organization it is saved for");
      this.marks.set(`${organizationId}\u0000${mark.askId}`, structuredClone(mark));
    }
  }

  async listAsks(organizationId: string): Promise<ReviewAskMark[]> {
    return [...this.marks.values()]
      .filter((m) => m.organizationId === organizationId)
      .sort(byAskedAt)
      .map((m) => structuredClone(m));
  }
}
