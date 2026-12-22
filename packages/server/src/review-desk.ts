import { REVIEW_ASK_MAX_REFS, REVIEW_ASK_NOTE_MAX, type MemoryStore, type Reasoner, type Recommendation, type ReviewAskMark, type ReviewAskStore, type Signal } from "@karatos/core";
import {
  asksReviewAsks,
  asksReviewDesk,
  asksReviewReplies,
  asksText,
  briefReviewDesk,
  buildReviewDesk,
  customerLinks,
  dollars,
  estimate,
  localDay,
  lowUnanswered,
  ratingDrops,
  replyNeededText,
  reviewDeskLine,
  reviewDeskSettings,
  REVIEW_EXCLUDE_DAYS,
  REVIEW_HISTORY_DAYS,
  REVIEW_LOW_REPLY_DAYS,
  REVIEW_ORDER_TYPES,
  REVIEW_RATES,
  REVIEW_RATING_DROP,
  REVIEW_RETURN_TYPES,
  REVIEW_SALE_DAYS,
  REVIEW_SALE_TYPES,
  REVIEW_SIGNAL_KINDS,
  REVIEW_TICKET_DAYS,
  REVIEW_TICKET_TYPES,
  REVIEW_TYPES,
  REVIEW_VALUE_CENTS,
  type BriefReviewDesk,
  type PaceRead,
  type ReplyNeeded,
  type ReviewAsk,
  type ReviewDesk,
  type ReviewDeskSettings,
} from "@karatos/retail";

/**
 * The review desk on a running instance: reading what the report needs
 * (a year of reviews, half a year of sales and help desk tickets, 90 days of
 * orders, returns and refunds, the custom order, repair and profile signals,
 * and the identity links), building it, and keeping who people marked asked
 * for a review. The rules that raise a 1 or 2 star review left unanswered
 * and a falling rating live here too. Read-only toward customers and
 * vendors: no reply is posted and no ask is sent. See docs/review-desk.md.
 */

/** Most events of one kind read for one report; past it the report says it is short. */
export const REVIEW_MAX_EVENTS = 50_000;
/** Most signals of the desk's kinds, and most identity links, read for one report. */
export const REVIEW_SIGNAL_LIMIT = 50_000;

/** The rules' names, by which their findings are known in the brief and the feedback loop. */
export const REVIEW_LOW_UNANSWERED_RULE = "reviews.low-rating-unanswered";
export const REVIEW_RATING_DROP_RULE = "reviews.rating-drop";
/** The signals they record: once per review, and once per platform a day. */
export const REVIEW_LOW_UNANSWERED_SIGNAL = "review.low_unanswered";
export const REVIEW_RATING_DROP_SIGNAL = "review.rating_drop";

const DAY_MS = 86_400_000;

export interface ReviewDeskSources {
  memory: MemoryStore;
  organizationId: string;
  timeZone: string;
  now?: () => Date;
  /** REVIEW_ASK_DAYS. Absent: 7. */
  settings?: Partial<ReviewDeskSettings>;
  /** Who people marked asked. Absent: no one. */
  asked?: readonly ReviewAskMark[];
}

async function read(memory: MemoryStore, organizationId: string, types: readonly string[], nowMs: number, days: number): Promise<PaceRead> {
  const events = await memory.eventsBetween(organizationId, types, new Date(nowMs - days * DAY_MS).toISOString(), new Date(nowMs + 1).toISOString(), REVIEW_MAX_EVENTS + 1);
  return { events: events.slice(0, REVIEW_MAX_EVENTS), truncated: events.length > REVIEW_MAX_EVENTS };
}

/** Reads what the review desk needs from the store and builds it. */
export async function readReviewDesk(sources: ReviewDeskSources): Promise<ReviewDesk> {
  const { memory, organizationId: org } = sources;
  const at = (sources.now ?? (() => new Date()))();
  const nowMs = at.getTime();
  const [reviews, sales, orders, returns, tickets, signals, identities] = await Promise.all([
    read(memory, org, REVIEW_TYPES, nowMs, REVIEW_HISTORY_DAYS),
    read(memory, org, REVIEW_SALE_TYPES, nowMs, REVIEW_SALE_DAYS),
    read(memory, org, REVIEW_ORDER_TYPES, nowMs, REVIEW_EXCLUDE_DAYS),
    read(memory, org, REVIEW_RETURN_TYPES, nowMs, REVIEW_EXCLUDE_DAYS),
    read(memory, org, REVIEW_TICKET_TYPES, nowMs, REVIEW_TICKET_DAYS),
    memory.recentSignals(org, REVIEW_SIGNAL_LIMIT, REVIEW_SIGNAL_KINDS),
    memory.recentSignals(org, REVIEW_SIGNAL_LIMIT, ["customer.identity", "customer.touch"]),
  ]);
  const links = customerLinks(identities);
  return buildReviewDesk({
    organizationId: org,
    timeZone: sources.timeZone,
    now: at.toISOString(),
    reviews,
    sales,
    orders,
    returns,
    tickets,
    signals,
    customerOf: (ref) => links.find(ref),
    ...(sources.asked ? { asked: sources.asked } : {}),
    ...(sources.settings ? { settings: sources.settings } : {}),
  });
}

export interface ReviewDeskOptions extends Omit<ReviewDeskSources, "asked"> {
  store: ReviewAskStore;
}

export function createReviewDesk(options: ReviewDeskOptions) {
  const settings = reviewDeskSettings(options.settings ?? {});
  const now = options.now ?? (() => new Date());
  const org = options.organizationId;

  async function report(at: Date = now()): Promise<ReviewDesk> {
    const asked = await options.store.listAsks(org);
    return readReviewDesk({ memory: options.memory, organizationId: org, timeZone: options.timeZone, now: () => at, settings, asked });
  }

  return {
    settings,
    /** The report: the last 30 and 90 days against the period before, the reviews to reply to and the customers to ask. */
    report: () => report(),
    /** The desk as the brief shows it, or null when no review source has sent anything. */
    async brief(): Promise<BriefReviewDesk | null> {
      return briefReviewDesk(await report());
    },
    /** What the money list needs: the customers to ask and the reviews to reply to. */
    async forMoneyList(): Promise<{ asks: ReviewAsk[]; replyNeeded: ReplyNeeded[] }> {
      const desk = await report();
      return { asks: desk.asks, replyNeeded: desk.replyNeeded };
    },
    /**
     * Marks a customer asked for a review (`rask_…`), in the instance's own record, so they drop off the list. Nothing is
     * sent to anyone. A customer already marked answers with the mark kept; null when no one on the list or marked has that id.
     */
    async markAsked(id: string, input: { actor: string; note?: string }): Promise<{ mark: ReviewAskMark; ask: ReviewAsk | null; alreadyAsked: boolean } | null> {
      const at = now();
      const desk = await report(at);
      const ask = desk.asks.find((a) => a.id === id);
      if (!ask) {
        const kept = (await options.store.listAsks(org)).find((m) => m.askId === id);
        return kept ? { mark: kept, ask: null, alreadyAsked: true } : null;
      }
      const mark: ReviewAskMark = {
        organizationId: org,
        askId: ask.id,
        customerRefs: [...new Set([ask.customer.id, ...ask.customer.refs])].slice(0, REVIEW_ASK_MAX_REFS),
        actor: input.actor,
        note: input.note ? input.note.slice(0, REVIEW_ASK_NOTE_MAX) : null,
        askedAt: at.toISOString(),
      };
      await options.store.saveAsks(org, [mark]);
      return { mark, ask, alreadyAsked: false };
    },
  };
}

export type ReviewDeskService = ReturnType<typeof createReviewDesk>;

/** The rules read reviews and sales only: who was asked doesn't change what they raise. */
type RuleSources = Omit<ReviewDeskSources, "organizationId" | "asked">;

/**
 * The rule that watches low reviews: each run works out the desk and, for each 1 or 2 star review whose platform says it
 * has had no reply for REVIEW_LOW_REPLY_DAYS (2) or more, records a `review.low_unanswered` signal once for that review
 * and raises a finding to answer it, once a day while it stays unanswered. KaratOS posts no reply; the finding says
 * where to.
 */
export function reviewLowUnansweredReasoner(sources: RuleSources): Reasoner {
  return {
    name: REVIEW_LOW_UNANSWERED_RULE,
    reason: async ({ organizationId, now }): Promise<Recommendation[]> => {
      const at = new Date(now);
      const desk = await readReviewDesk({ ...sources, organizationId, now: () => at });
      const late = lowUnanswered(desk);
      if (!late.length) return [];
      const day = localDay(at.getTime(), sources.timeZone);
      const recorded = new Set((await sources.memory.recentSignals(organizationId, 5_000, [REVIEW_LOW_UNANSWERED_SIGNAL])).map((s) => s.id));
      const fresh: Signal[] = [];
      const out: Recommendation[] = [];
      for (const r of late) {
        const hex = r.id.slice("rrv_".length);
        const signal: Signal = {
          id: `sig_${REVIEW_LOW_UNANSWERED_SIGNAL}_review_${hex}`,
          organizationId,
          kind: REVIEW_LOW_UNANSWERED_SIGNAL,
          subject: { kind: "review", id: r.reviewId },
          value: { reviewId: r.reviewId, platform: r.platform, system: r.system, rating: r.rating, publishedAt: r.publishedAt, daysWaiting: r.daysWaiting, replyDays: REVIEW_LOW_REPLY_DAYS },
          confidence: 0.9,
          derivedFromEventIds: r.eventIds,
          // When it went past its reply time.
          observedAt: new Date(Date.parse(r.publishedAt) + REVIEW_LOW_REPLY_DAYS * DAY_MS).toISOString(),
        };
        if (!recorded.has(signal.id)) fresh.push(signal);
        const impact = estimate(
          "protects",
          `The planning value of one more review (${dollars(REVIEW_VALUE_CENTS)}) times the ${Math.round(REVIEW_RATES.reviewReply.rate * 100)}% ${REVIEW_RATES.reviewReply.label}.`,
          () => REVIEW_VALUE_CENTS * REVIEW_RATES.reviewReply.rate,
        );
        out.push({
          id: `rec_marketing_review_unanswered_${hex}_${day}`,
          organizationId,
          summary: `${r.why} Reply on ${r.platform} today, plainly and without arguing, and offer to make it right off the platform. A draft to start from: "${r.draft}" KaratOS never posts a reply.`,
          confidence: signal.confidence,
          expectedImpact: "Shows future customers the store answers when something goes wrong",
          ...(impact ? { impact } : {}),
          provenance: { eventIds: r.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        });
      }
      if (fresh.length) await sources.memory.appendSignals(fresh);
      return out;
    },
  };
}

/**
 * The rule that watches the rating: each run works out the desk and, when the last 30 days' average rating is
 * REVIEW_RATING_DROP (0.3) or more below the 30 days before, overall or on one platform, with enough reviews on both
 * sides, records a `review.rating_drop` signal and raises a finding to look into it. Once a day: the signal's id and the
 * finding's carry the day.
 */
export function reviewRatingDropReasoner(sources: RuleSources): Reasoner {
  return {
    name: REVIEW_RATING_DROP_RULE,
    reason: async ({ organizationId, now }): Promise<Recommendation[]> => {
      const at = new Date(now);
      const desk = await readReviewDesk({ ...sources, organizationId, now: () => at });
      const drops = ratingDrops(desk);
      if (!drops.length) return [];
      const day = localDay(at.getTime(), sources.timeZone);
      const recorded = new Set((await sources.memory.recentSignals(organizationId, 500, [REVIEW_RATING_DROP_SIGNAL])).map((s) => s.id));
      const fresh: Signal[] = [];
      const out: Recommendation[] = [];
      for (const d of drops) {
        const signal: Signal = {
          id: `sig_${REVIEW_RATING_DROP_SIGNAL}_review_platform_${d.key}_${day}`,
          organizationId,
          kind: REVIEW_RATING_DROP_SIGNAL,
          subject: { kind: "review_platform", id: d.key },
          value: { platform: d.platform, current: d.current, previous: d.previous, change: d.change, reviews: d.reviews, previousReviews: d.previousReviews, drop: REVIEW_RATING_DROP },
          confidence: Math.min(0.85, 0.5 + Math.min(d.reviews, d.previousReviews) * 0.03),
          derivedFromEventIds: d.citation.eventIds,
          observedAt: at.toISOString(),
        };
        if (!recorded.has(signal.id)) fresh.push(signal);
        out.push({
          id: `rec_marketing_review_rating_drop_${d.key}_${day}`,
          organizationId,
          summary: `The average rating on ${d.platform} fell ${Math.abs(d.change).toFixed(2)} stars over the last 30 days, to ${d.current.toFixed(2)} from ${d.previous.toFixed(2)} (${d.reviews} reviews against ${d.previousReviews}). Read the low ones for a pattern (a piece, a person, delivery times), answer each, and fix what keeps coming up. KaratOS posts no reply.`,
          confidence: signal.confidence,
          expectedImpact: "Stops a falling rating before it costs inquiries",
          provenance: { eventIds: d.citation.eventIds, signalIds: [signal.id], documentIds: [] },
          degraded: false,
          createdAt: now,
        });
      }
      if (fresh.length) await sources.memory.appendSignals(fresh);
      return out;
    },
  };
}

/**
 * Context for the agent runtime: when a request is about reviews ("how are our reviews?", "who should we ask for a
 * review?"), the review desk, the ask list or the replies first when that is what it asks. Otherwise nothing.
 */
export function reviewDeskContext(service: Pick<ReviewDeskService, "report">): (request: string) => Promise<string | null> {
  return async (request) => {
    if (!asksReviewDesk(request)) return null;
    const d = await service.report();
    const head = `The review desk as of ${d.generatedAt} (no reviewer names; KaratOS posts no reply and sends no ask, every next step is a suggestion):`;
    if (asksReviewAsks(request)) return `${head}\n${asksText(d.asks, d.excluded)}\n${reviewDeskLine(d)}`;
    if (asksReviewReplies(request)) return `${head}\n${replyNeededText(d.replyNeeded)}\n${reviewDeskLine(d)}`;
    return `${head}\n${d.text}`;
  };
}
