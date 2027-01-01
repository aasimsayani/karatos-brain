import { isSystemQuoteId, type Reasoner, type Signal } from "@karatos/core";
import { z } from "zod";
import type { DepartmentModule } from "../department.js";
import { calendarDaysSince, daysBetween, dollars, entityFrom, estimate, extractor, latestBySubject, measured, pct, recommend, signalFrom, value } from "../department.js";
import { customerLinks, type CustomerLinks } from "./customer-match.js";

export const CUSTOM_STAGES = ["design", "cad", "approval", "casting", "setting", "finishing", "ready", "delivered", "cancelled"] as const;
type Stage = (typeof CUSTOM_STAGES)[number];

const CustomOrderCreated = z.object({
  orderId: z.string().min(1),
  customerId: z.string().min(1),
  description: z.string().min(1),
  quotedCents: z.number().int().positive(),
  dueBy: z.iso.date(),
  /** The quote the order was signed from, when the store records it. */
  quoteId: z.string().min(1).max(200).optional(),
  /** The lead desk's lead it came from, when the store records it. */
  leadId: z.string().min(1).max(200).optional(),
});
const StageChanged = z.object({ orderId: z.string().min(1), stage: z.enum(CUSTOM_STAGES) });
const PaymentReceived = z.object({ orderId: z.string().min(1), amountCents: z.number().int().positive() });

/** What a quote's status can change to: accepted, declined, revised (sent again, maybe at a new amount) or expired. */
export const CUSTOM_QUOTE_STATUSES = ["accepted", "declined", "revised", "expired"] as const;
export type CustomQuoteStatus = (typeof CUSTOM_QUOTE_STATUSES)[number];

/** A quote or proposal sent to a customer for a custom piece. It names the lead it answers, the customer, or both. */
const QuoteSent = z
  .object({
    quoteId: z.string().min(1).max(200),
    leadId: z.string().min(1).max(200).optional(),
    customerId: z.string().min(1).max(200).optional(),
    amountCents: z.number().int().positive(),
    /** When it went to the customer. Absent: when the event happened. */
    sentAt: z.iso.datetime({ offset: true }).optional(),
    /** The last day it holds. */
    expiresOn: z.iso.date().optional(),
    description: z.string().min(1).max(200).optional(),
    /** A CRM deal the quote is on, as its system's reference (hubspot:deal:9), so the money list doesn't list the deal and its quote twice. */
    dealRef: z.string().min(1).max(200).optional(),
    /** The pieces the quote is for, by SKU, when the store records them (the memo desk counts a memo piece a quote names as interest). */
    skus: z.array(z.string().min(1).max(64)).max(20).optional(),
  })
  .refine((p) => p.leadId !== undefined || p.customerId !== undefined, { message: "a quote must name its lead (leadId) or its customer (customerId)" });
const QuoteStatusChanged = z.object({
  quoteId: z.string().min(1).max(200),
  status: z.enum(CUSTOM_QUOTE_STATUSES),
  /** For a revision: the new amount. */
  amountCents: z.number().int().positive().optional(),
  /** For a revision: the new last day it holds. */
  expiresOn: z.iso.date().optional(),
});

/** What a `custom.quote` signal keeps: the quote as sent. */
export type CustomQuoteSignal = {
  quoteId: string;
  leadId: string | null;
  customerId: string | null;
  amountCents: number;
  sentAt: string;
  expiresOn: string | null;
  description: string | null;
  /** Absent on quotes kept before deal references were. */
  dealRef?: string | null;
  /** The pieces it is for, by SKU, only when the quote names them (the memo desk reads them). */
  skus?: string[];
};
/** What a `custom.quote_status` signal keeps. */
export type CustomQuoteStatusSignal = { quoteId: string; status: CustomQuoteStatus; amountCents: number | null; expiresOn: string | null };

/** The signal kinds a quote is kept as. */
export const CUSTOM_QUOTE_SIGNAL_KINDS = ["custom.quote", "custom.quote_status"] as const;

/** A quote as it stands at a time, from its signals. */
export interface QuoteView {
  quoteId: string;
  leadId: string | null;
  customerId: string | null;
  description: string | null;
  amountCents: number;
  sentAt: string;
  lastSentAt: string;
  expiresOn: string | null;
  state: "open" | "accepted" | "declined" | "expired";
  answeredAt: string | null;
  revisions: number;
  /** The CRM deal the quote is on, when its system says. */
  dealRef: string | null;
  /** Hand-posted quotes found to be this system quote posted again, folded into it by foldMirroredQuotes. */
  mirrors: string[];
  signals: Signal[];
}

const DAY_MS = 86_400_000;

/**
 * Every quote as it stands at `now`, by id. Its first `custom.quote` gives when it was sent. Everything after it is read
 * in the order it happened: the quote sent again, or a `revised` status, is a revision that opens it again and may bring
 * a new amount and last day; accepted, declined and expired answer it. An open quote past its last day (`today` is
 * after `expiresOn`) has expired, at the end of that day as `dayEnd` gives it. Signals dated after `now` aren't read yet.
 *
 * A quote a connector read from its system (isSystemQuoteId) restates its terms on every change it reads, so for those
 * a `revised` that brings the amount and last day the quote already has changes nothing: only new terms revise it.
 */
export function readQuotes(signals: readonly Signal[], now: string, today: string = now.slice(0, 10), dayEnd: (day: string) => string = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString()): Map<string, QuoteView> {
  const nowMs = Date.parse(now);
  const byQuote = new Map<string, Signal[]>();
  for (const s of signals) {
    if (Date.parse(s.observedAt) > nowMs) continue;
    if (s.kind !== "custom.quote" && s.kind !== "custom.quote_status") continue;
    const id = s.subject.id;
    byQuote.set(id, [...(byQuote.get(id) ?? []), s]);
  }
  // In time order; at the same moment a sent quote comes before what was said about it, and a revision before an answer.
  const rank = (s: Signal) => (s.kind === "custom.quote" ? 0 : value<CustomQuoteStatusSignal>(s).status === "revised" ? 1 : 2);
  const byTime = (a: Signal, b: Signal) => a.observedAt.localeCompare(b.observedAt) || rank(a) - rank(b) || a.id.localeCompare(b.id);
  const out = new Map<string, QuoteView>();
  for (const [id, list] of byQuote) {
    list.sort(byTime);
    const firstAt = list.findIndex((s) => s.kind === "custom.quote");
    // A status with no quote sent is nothing to read.
    if (firstAt < 0) continue;
    const first = value<CustomQuoteSignal>(list[firstAt]!);
    const q: QuoteView = {
      quoteId: id,
      leadId: first.leadId ?? null,
      customerId: first.customerId ?? null,
      description: first.description ?? null,
      amountCents: first.amountCents,
      sentAt: first.sentAt,
      lastSentAt: first.sentAt,
      expiresOn: first.expiresOn ?? null,
      state: "open",
      answeredAt: null,
      revisions: 0,
      dealRef: first.dealRef ?? null,
      mirrors: [],
      signals: [list[firstAt]!],
    };
    const fromSystem = isSystemQuoteId(id);
    for (const s of list.slice(firstAt + 1)) {
      q.signals.push(s);
      const reopen = () => {
        q.state = "open";
        q.answeredAt = null;
        q.revisions += 1;
        if (s.observedAt > q.lastSentAt) q.lastSentAt = s.observedAt;
      };
      if (s.kind === "custom.quote") {
        const v = value<CustomQuoteSignal>(s);
        reopen();
        q.leadId = v.leadId ?? q.leadId;
        q.customerId = v.customerId ?? q.customerId;
        q.description = v.description ?? q.description;
        q.dealRef = v.dealRef ?? q.dealRef;
        q.amountCents = v.amountCents;
        q.expiresOn = v.expiresOn ?? null;
        continue;
      }
      const v = value<CustomQuoteStatusSignal>(s);
      if (v.status === "revised") {
        // A system restating the terms it already sent: nothing new.
        if (fromSystem && v.amountCents === q.amountCents && (v.expiresOn ?? null) === q.expiresOn) continue;
        reopen();
        if (v.amountCents !== null) q.amountCents = v.amountCents;
        if (v.expiresOn !== null) q.expiresOn = v.expiresOn;
      } else {
        q.state = v.status;
        q.answeredAt = s.observedAt;
      }
    }
    if (q.state === "open" && q.expiresOn !== null && today > q.expiresOn) {
      q.state = "expired";
      q.answeredAt = dayEnd(q.expiresOn);
    }
    out.set(id, q);
  }
  return out;
}

/** A hand-posted quote sent this many days or fewer from a system quote for the same customer may be that quote posted again. */
export const MIRROR_WITHIN_DAYS = 14;
/** ...when its amount is within this share of the system quote's (tax, rounding, a deposit line). */
export const MIRROR_AMOUNT_SHARE = 0.1;

/**
 * The quotes with each hand-posted quote that is a system quote posted again folded into that system quote, so one
 * quote is never counted, chased or listed twice. A hand-posted quote is taken as a system quote's twin when both
 * name the same customer (through identity matching), were sent no more than MIRROR_WITHIN_DAYS apart, and their
 * amounts differ by no more than MIRROR_AMOUNT_SHARE of the larger; the nearest in time wins. The system quote stays:
 * its system keeps its amount and status up to date. It takes the hand-posted quote's lead and description when it has
 * none, and its answer when the system still shows it open (the store recorded an answer the system didn't). Quotes
 * with no customer, and two hand-posted or two system quotes, are never folded.
 */
export function foldMirroredQuotes(quotes: Iterable<QuoteView>, links: Pick<CustomerLinks, "find">): Map<string, QuoteView> {
  const all = [...quotes].map((q) => ({ ...q, mirrors: [...q.mirrors], signals: [...q.signals] }));
  const who = (q: QuoteView) => (q.customerId === null ? null : links.find(q.customerId));
  const system = all.filter((q) => isSystemQuoteId(q.quoteId) && who(q) !== null);
  const folded = new Set<string>();
  for (const h of all) {
    if (isSystemQuoteId(h.quoteId)) continue;
    const customer = who(h);
    if (customer === null) continue;
    const gap = (s: QuoteView) => Math.abs(Date.parse(s.sentAt) - Date.parse(h.sentAt));
    const twin = system
      .filter((s) => who(s) === customer && gap(s) <= MIRROR_WITHIN_DAYS * DAY_MS && Math.abs(s.amountCents - h.amountCents) <= MIRROR_AMOUNT_SHARE * Math.max(s.amountCents, h.amountCents))
      .sort((a, b) => gap(a) - gap(b) || a.quoteId.localeCompare(b.quoteId))[0];
    if (!twin) continue;
    twin.leadId ??= h.leadId;
    twin.description ??= h.description;
    if (twin.state === "open" && (h.state === "accepted" || h.state === "declined")) {
      twin.state = h.state;
      twin.answeredAt = h.answeredAt;
    }
    twin.mirrors.push(h.quoteId);
    twin.signals.push(...h.signals);
    folded.add(h.quoteId);
  }
  return new Map(all.filter((q) => !folded.has(q.quoteId)).map((q) => [q.quoteId, q]));
}

/** Days a quote goes with no answer before the follow-up rule says to follow it up: CUSTOM_QUOTE_FOLLOWUP_DAYS's default. */
export const CUSTOM_QUOTE_FOLLOWUP_DAYS = 3;
/** The follow-up rule's name, by which an instance's own CUSTOM_QUOTE_FOLLOWUP_DAYS puts its rule in place of the default. */
export const CUSTOM_QUOTE_FOLLOW_UP_RULE = "custom-orders.quote-follow-up";
/** The planning share of followed-up custom quotes a store closes, until its own quotes say. */
export const QUOTE_CLOSE_RATE = 0.35;
/** Days with no answer after which a quote is taken as lost: neither the rule nor the funnel's follow-ups chase it any longer. */
export const CUSTOM_QUOTE_STALE_DAYS = 60;

/**
 * Builds the quote follow-up rule: a quote sent (or last revised) `followUpDays` or more days ago that the customer
 * hasn't accepted or declined, that hasn't run out, that is no more than CUSTOM_QUOTE_STALE_DAYS old and that no
 * custom order has followed. A custom order counts when it names the quote, or is for the same customer (through
 * identity matching) and came in after the quote was sent.
 * CUSTOM_QUOTE_FOLLOWUP_DAYS sets the days. It suggests a follow-up to staff; KaratOS sends nothing.
 */
export function customQuoteFollowUpReasoner(followUpDays: number = CUSTOM_QUOTE_FOLLOWUP_DAYS): Reasoner {
  if (!(followUpDays >= 1)) throw new RangeError("the quote follow-up limit must be at least 1 day");
  if (!(followUpDays < CUSTOM_QUOTE_STALE_DAYS)) throw new RangeError(`the quote follow-up limit must be under ${CUSTOM_QUOTE_STALE_DAYS} days`);
  return {
    name: CUSTOM_QUOTE_FOLLOW_UP_RULE,
    reason: ({ organizationId, signals, now }) => {
      const links = customerLinks(signals);
      const orders = [...latestBySubject(signals, ["custom.order"]).values()].map((s) => ({ signal: s, order: value<Order>(s) }));
      const out = [];
      for (const q of foldMirroredQuotes(readQuotes(signals, now).values(), links).values()) {
        if (q.state !== "open") continue;
        const days = daysBetween(q.lastSentAt, now);
        if (days < followUpDays || days > CUSTOM_QUOTE_STALE_DAYS) continue;
        const customer = q.customerId === null ? null : links.find(q.customerId);
        const ordered = orders.some(
          ({ signal, order }) => order.quoteId === q.quoteId || (order.quoteId !== undefined && q.mirrors.includes(order.quoteId)) || (customer !== null && order.quoteId === undefined && links.find(order.customerId) === customer && signal.observedAt >= q.sentAt),
        );
        if (ordered) continue;
        const what = q.description ? ` (${q.description})` : "";
        const impact = estimate("makes", `The ${dollars(q.amountCents)} quote, at the ${pct(QUOTE_CLOSE_RATE)} of followed-up custom quotes a store usually closes.`, () => q.amountCents * QUOTE_CLOSE_RATE);
        out.push(
          recommend({
            department: "custom_orders",
            key: `quote_cold_${q.quoteId}`,
            organizationId,
            summary: `Quote ${q.quoteId} for ${dollars(q.amountCents)}${what} was ${q.revisions ? "last revised" : "sent"} ${days} days ago, on ${q.lastSentAt.slice(0, 10)}, and the customer hasn't answered. Follow up: ask whether the design and price work for them, and offer to revise it${q.expiresOn ? ` before it runs out on ${q.expiresOn}` : ""}.`,
            confidence: 0.7,
            expectedImpact: "Turns a quote gone quiet into a signed custom order",
            impact,
            basedOn: q.signals,
            now,
          }),
        );
      }
      return out;
    },
  };
}

type Order = z.infer<typeof CustomOrderCreated>;
/** Days a custom order sits at one stage before the progress rule asks what's holding it up: CUSTOM_ORDER_STALLED_DAYS's default. */
export const CUSTOM_ORDER_STALLED_DAYS = 14;
/** The progress rule's name, by which an instance's own CUSTOM_ORDER_STALLED_DAYS puts its rule in place of the default. */
export const CUSTOM_ORDER_PROGRESS_RULE = "custom-orders.progress";
/** Days before its due date that an order still early in the work is raised as at risk: CUSTOM_ORDER_AT_RISK_DAYS's default. */
export const CUSTOM_ORDER_AT_RISK_DAYS = 7;
/** Stages a custom order is finished in, where the progress rule never calls it stalled. */
export const CUSTOM_DONE_STAGES: readonly (typeof CUSTOM_STAGES)[number][] = ["ready", "delivered", "cancelled"];
const DONE: readonly Stage[] = CUSTOM_DONE_STAGES;
/** Stages from which a custom order is no longer early in the work, so the progress rule never calls it at risk. */
export const CUSTOM_LATE_STAGES: readonly Stage[] = ["finishing", ...DONE];
const LATE_STAGES: readonly Stage[] = CUSTOM_LATE_STAGES;

/**
 * Builds the progress rule: a custom order at one unfinished stage `stalledAfterDays` or more, one due within
 * `atRiskDays` calendar days (or past due) that is still early in the work, and one ready with a balance to
 * collect. CUSTOM_ORDER_STALLED_DAYS and CUSTOM_ORDER_AT_RISK_DAYS set the days.
 */
export function customOrderProgressReasoner(stalledAfterDays: number = CUSTOM_ORDER_STALLED_DAYS, atRiskDays: number = CUSTOM_ORDER_AT_RISK_DAYS): Reasoner {
  if (!(stalledAfterDays > 0)) throw new RangeError("the stalled limit must be more than 0 days");
  if (!(atRiskDays >= 1)) throw new RangeError("the at-risk lead must be at least 1 day");
  return {
    name: CUSTOM_ORDER_PROGRESS_RULE,
    reason: ({ organizationId, signals, now }) => {
      const orders = latestBySubject(signals, ["custom.order"]);
      const stages = latestBySubject(signals, ["custom.stage"]);
      const payments = new Map<string, Signal[]>();
      for (const s of signals.filter((s) => s.kind === "custom.payment")) {
        payments.set(s.subject.id, [...(payments.get(s.subject.id) ?? []), s]);
      }

      return [...orders.entries()].flatMap(([key, orderSignal]) => {
        const stageSignal = stages.get(key);
        if (!stageSignal) return [];
        const o = value<Order>(orderSignal);
        const stage = value<{ stage: Stage }>(stageSignal).stage;
        const paid = (payments.get(o.orderId) ?? []).reduce((sum, s) => sum + value<{ amountCents: number }>(s).amountCents, 0);
        const basedOn = [orderSignal, stageSignal, ...(payments.get(o.orderId) ?? [])];
        const base = { department: "custom_orders", organizationId, basedOn, now };
        const out = [];

        const inStage = daysBetween(stageSignal.observedAt, now);
        if (!DONE.includes(stage) && inStage >= stalledAfterDays) {
          out.push(
            recommend({
              ...base,
              key: `stalled_${o.orderId}`,
              summary: `Custom order ${o.orderId} (${o.description}) has been in ${stage} for ${inStage} days. Find out what's holding it up.`,
              confidence: 0.75,
              expectedImpact: "Keeps custom work moving toward its due date",
            }),
          );
        }
        const daysLeft = -calendarDaysSince(o.dueBy, now);
        if (!LATE_STAGES.includes(stage) && daysLeft <= atRiskDays) {
          out.push(
            recommend({
              ...base,
              key: `at_risk_${o.orderId}`,
              summary: `Custom order ${o.orderId} ${daysLeft < 0 ? `was due ${-daysLeft} days ago` : `is due in ${daysLeft} days`} but is only at ${stage}. Tell the customer now or expedite the work.`,
              confidence: 0.85,
              expectedImpact: "Avoids a missed promise on a high-value order",
            }),
          );
        }
        if (stage === "ready" && paid < o.quotedCents) {
          out.push(
            recommend({
              ...base,
              key: `balance_${o.orderId}`,
              summary: `Custom order ${o.orderId} is ready with ${dollars(o.quotedCents - paid)} still due. Collect the balance when the customer picks it up.`,
              confidence: 0.9,
              expectedImpact: `Collects ${dollars(o.quotedCents - paid)}`,
              impact: measured(estimate("protects", `The ${dollars(o.quotedCents - paid)} balance, collected at pickup.`, () => o.quotedCents - paid), {
                signalKind: "custom.payment",
                subject: { kind: "custom_order", id: o.orderId },
                centsField: "amountCents",
                share: 1,
                windowDays: 30,
                label: "payments",
              }),
            }),
          );
        }
        return out;
      });
    },
  };
}

/** Custom design and special orders, from the quote and sketch to delivery. */
export const customOrders: DepartmentModule = {
  id: "custom_orders",
  name: "Custom and Special Orders",
  purpose: "Custom designs and special orders from the quote and first sketch to delivery, with deposits and deadlines.",
  events: {
    "custom_order.created": CustomOrderCreated,
    "custom_order.stage_changed": StageChanged,
    "custom_order.payment_received": PaymentReceived,
    "custom_quote.sent": QuoteSent,
    "custom_quote.status_changed": QuoteStatusChanged,
  },
  normalizers: [
    entityFrom<Order>("custom-orders", "custom_order.created", (p) => ({
      ref: { kind: "custom_order", id: p.orderId },
      attributes: { ...p, stage: "design" },
    })),
  ],
  extractors: [
    extractor("custom-order-signals", (event) => {
      const ref = (id: string) => ({ kind: "custom_order", id });
      switch (event.type) {
        case "custom_order.created": {
          const p = CustomOrderCreated.parse(event.payload);
          return [
            signalFrom(event, "custom.order", ref(p.orderId), { ...p }),
            signalFrom(event, "custom.stage", ref(p.orderId), { stage: "design" }),
          ];
        }
        case "custom_order.stage_changed": {
          const p = StageChanged.parse(event.payload);
          return [signalFrom(event, "custom.stage", ref(p.orderId), { stage: p.stage })];
        }
        case "custom_order.payment_received": {
          const p = PaymentReceived.parse(event.payload);
          return [signalFrom(event, "custom.payment", ref(p.orderId), { amountCents: p.amountCents })];
        }
        case "custom_quote.sent": {
          const p = QuoteSent.parse(event.payload);
          const sentAt = new Date(Date.parse(p.sentAt ?? event.occurredAt)).toISOString();
          const quote: CustomQuoteSignal = {
            quoteId: p.quoteId,
            leadId: p.leadId ?? null,
            customerId: p.customerId ?? null,
            amountCents: p.amountCents,
            sentAt,
            expiresOn: p.expiresOn ?? null,
            description: p.description ?? null,
            dealRef: p.dealRef ?? null,
            ...(p.skus ? { skus: p.skus } : {}),
          };
          return [{ ...signalFrom(event, "custom.quote", { kind: "custom_quote", id: p.quoteId }, { ...quote }), observedAt: sentAt }];
        }
        case "custom_quote.status_changed": {
          const p = QuoteStatusChanged.parse(event.payload);
          const status: CustomQuoteStatusSignal = { quoteId: p.quoteId, status: p.status, amountCents: p.amountCents ?? null, expiresOn: p.expiresOn ?? null };
          return [signalFrom(event, "custom.quote_status", { kind: "custom_quote", id: p.quoteId }, { ...status })];
        }
        default:
          return [];
      }
    }),
  ],
  reasoners: [customOrderProgressReasoner(), customQuoteFollowUpReasoner()],
};
