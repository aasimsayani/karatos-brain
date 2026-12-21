import { CUSTOM_DEAL_STEPS, type CustomDeal, type CustomDealQuote, type CustomDealStage, type CustomDealStep, type Lead, type Signal } from "@karatos/core";
import { addDays, dayBounds, localDay, type Citation } from "./brief.js";
import { dollars, latestBySubject, value } from "./department.js";
import { customerLinks } from "./departments/customer-match.js";
import { CUSTOM_QUOTE_FOLLOWUP_DAYS, CUSTOM_QUOTE_STALE_DAYS, QUOTE_CLOSE_RATE, foldMirroredQuotes, readQuotes, type QuoteView } from "./departments/custom-orders.js";
import { LEAD_LOOKBACK_DAYS, stableDigest } from "./lead-desk.js";
import { nearestRank } from "./lead-scorecard.js";

/**
 * The custom deal funnel: how custom jewelry inquiries (engagement rings,
 * bespoke pieces) turn into signed, deposited orders, worked out from what the
 * instance already keeps: the lead desk's leads, the quotes the store records
 * (`custom_quote.sent` and `custom_quote.status_changed`, kept as
 * `custom.quote` and `custom.quote_status`) and the custom orders
 * department's orders, stages and payments. No new vendor scope.
 *
 * Each deal is linked by ids where the records give them (a quote's leadId, an
 * order's quoteId or leadId) and otherwise by the customer, through the same
 * identity matching the lead desk uses: a quote goes with the customer's
 * latest lead first seen up to LINK_WITHIN_DAYS before it, and an order with
 * the customer's deal that came in before it, one with an accepted quote first.
 *
 * The report counts each step, inquiry → quoted → accepted → deposited →
 * delivered, for the deals that came in over the last 30 and 90 days against
 * the period before, with the conversion from each step to the next, the
 * median days between steps, the average quote, what share of the order the
 * deposit was, conversion by lead source and the value won. Shares, medians
 * and averages need FUNNEL_MIN_SAMPLE deals behind them; below that they are
 * null and the text says too few to judge.
 *
 * Follow-ups list what to do next, each with an expected value: quotes with
 * no answer after CUSTOM_QUOTE_FOLLOWUP_DAYS, quotes about to run out,
 * accepted quotes with no deposit, and custom leads that never got a quote.
 * KaratOS reads and reports only: every next step is a suggestion to staff and
 * nothing is sent to a customer or a vendor. See docs/custom-funnel.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** The signal kinds the funnel reads, besides the identity links and the lead desk's leads. */
export const CUSTOM_FUNNEL_SIGNAL_KINDS = ["custom.quote", "custom.quote_status", "custom.order", "custom.stage", "custom.payment"] as const;
/** The signal the funnel writes the first time a quote goes cold: no answer after CUSTOM_QUOTE_FOLLOWUP_DAYS. */
export const CUSTOM_QUOTE_COLD_SIGNAL = "custom.quote_cold";
/** A quote links to the customer's lead first seen up to this many days before it, and an order to a deal that came in up to this many days before it. */
export const LINK_WITHIN_DAYS = 90;
/** Deals behind a share, a median or an average before it is shown. */
export const FUNNEL_MIN_SAMPLE = 5;
/** The two report periods, in store days ending today. */
export const FUNNEL_PERIODS = [30, 90] as const;
/** A quote whose last day is this many days away or fewer is about to run out. */
export const CUSTOM_QUOTE_EXPIRING_DAYS = 7;
/** Days after a quote is accepted (or the order is taken) by which the deposit is due. */
export const CUSTOM_DEPOSIT_DUE_DAYS = 3;
/** Days a custom lead the store has answered can go without a quote before it is listed. */
export const CUSTOM_QUOTE_DUE_DAYS = 3;
export { CUSTOM_QUOTE_STALE_DAYS };
/** A follow-up has this many days from when it became due before it goes stale. */
export const FOLLOW_UP_GRACE_DAYS = 7;
/** A custom piece's base when the store has no quotes or custom orders to average, in cents. */
export const CUSTOM_QUOTE_DEFAULT_CENTS = 300_000;
/** Settled deals needed before the store's own rate replaces the planning figure. */
export const CUSTOM_RATE_MIN_DEALS = 10;
/** Days a quoted deal has had to be accepted, or an accepted one to be deposited, before it counts toward the store's own rate. */
export const CUSTOM_RATE_SETTLED_DAYS = 30;
/** How many follow-ups the brief shows. */
export const CUSTOM_FUNNEL_BRIEF_SHOWN = 5;
/** How many follow-ups the report's text lists. */
export const CUSTOM_FUNNEL_TEXT_SHOWN = 10;
/** Event ids kept per deal, at most. */
const DEAL_EVENTS = 50;

export interface CustomFunnelSettings {
  /** CUSTOM_QUOTE_FOLLOWUP_DAYS: days a quote goes with no answer before it is followed up. */
  followUpDays: number;
  expiringDays: number;
  depositDueDays: number;
  quoteDueDays: number;
  staleDays: number;
}

export const DEFAULT_CUSTOM_FUNNEL_SETTINGS: CustomFunnelSettings = {
  followUpDays: CUSTOM_QUOTE_FOLLOWUP_DAYS,
  expiringDays: CUSTOM_QUOTE_EXPIRING_DAYS,
  depositDueDays: CUSTOM_DEPOSIT_DUE_DAYS,
  quoteDueDays: CUSTOM_QUOTE_DUE_DAYS,
  staleDays: CUSTOM_QUOTE_STALE_DAYS,
};

/** The settings with every default filled in, checked. */
export function customFunnelSettings(settings: Partial<CustomFunnelSettings> = {}): CustomFunnelSettings {
  const s = { ...DEFAULT_CUSTOM_FUNNEL_SETTINGS, ...settings };
  for (const [name, days] of Object.entries(s)) {
    if (!Number.isInteger(days) || days < 1) throw new RangeError(`the custom funnel's ${name} must be a whole number of days, at least 1`);
  }
  if (s.staleDays <= s.followUpDays) throw new RangeError("a quote must be followed up before it is taken as lost: the stale limit must be more than the follow-up days");
  return s;
}

const DAY_MS = 86_400_000;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const cents = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const round1 = (n: number) => Math.round(n * 10) / 10;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (share: number) => `${round1(share * 100)}%`;
const iso = (ms: number) => new Date(ms).toISOString();

/** A deal's id: the same starting record always gives the same id. */
export const customDealId = (key: string) => `deal_${stableDigest(key)}`;
/** A follow-up's id: the same kind and record always give the same id. */
export const customFollowUpId = (kind: CustomFollowUpKind, key: string) => `cfu_${stableDigest(`${kind}\u0000${key}`)}`;

// ---------------------------------------------------------------------------
// Working out the deals

export interface CustomDealInput {
  organizationId: string;
  timeZone: string;
  /** When the deals are worked out, ISO 8601. */
  now: string;
  /** The signals of CUSTOM_FUNNEL_SIGNAL_KINDS, with `customer.identity` and `customer.touch` for identity matching. */
  signals: readonly Signal[];
  /** The lead desk's leads, saved ones included. */
  leads: readonly Lead[];
}

interface OrderRow {
  orderId: string;
  customerId: string | null;
  quoteId: string | null;
  leadId: string | null;
  cents: number | null;
  description: string | null;
  at: string;
  signal: Signal;
}

interface Draft {
  key: string;
  startedAs: CustomDeal["startedAs"];
  lead: Lead | null;
  customer: string | null;
  inquiryAt: string;
  quotes: QuoteView[];
  order: OrderRow | null;
}

const byTime = (a: Signal, b: Signal) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id);
const within = (from: string, to: string, days: number) => Date.parse(to) >= Date.parse(from) && Date.parse(to) - Date.parse(from) <= days * DAY_MS;

/**
 * Every custom deal, worked out from the signals and the leads as of `now`, latest inquiry first. Pure: the same
 * input always gives the same deals. A deal starts from a lead the lead desk says is about a custom design, from any
 * lead a quote or an order is linked to, from a quote with no lead, or from a custom order with neither.
 */
export function detectCustomDeals(input: CustomDealInput): CustomDeal[] {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const signals = input.signals.filter((s) => Date.parse(s.observedAt) <= nowMs);
  const links = customerLinks(signals);
  const who = (ref: string | null) => (ref === null ? null : links.find(ref));
  const quotes = [...foldMirroredQuotes(readQuotes(signals, input.now, today, (day) => dayBounds(day, tz).to).values(), links).values()].sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.quoteId.localeCompare(b.quoteId));
  const leads = input.leads.filter((l) => Date.parse(l.firstSeenAt) <= nowMs);
  const leadById = new Map(leads.map((l) => [l.id, l]));

  const drafts: Draft[] = [];
  const byLead = new Map<string, Draft>();
  const leadDraft = (lead: Lead): Draft => {
    let d = byLead.get(lead.id);
    if (!d) {
      d = { key: `lead:${lead.id}`, startedAs: "lead", lead, customer: who(lead.customerRef), inquiryAt: lead.firstSeenAt, quotes: [], order: null };
      byLead.set(lead.id, d);
      drafts.push(d);
    }
    return d;
  };
  for (const lead of leads) if (lead.kind === "custom_design") leadDraft(lead);
  /** The customer's latest lead first seen at or before `at`, up to LINK_WITHIN_DAYS before it. */
  const leadOf = (customer: string | null, at: string): Lead | null => {
    if (customer === null) return null;
    const found = leads.filter((l) => who(l.customerRef) === customer && within(l.firstSeenAt, at, LINK_WITHIN_DAYS));
    return found.sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt) || a.id.localeCompare(b.id))[0] ?? null;
  };

  // Quotes: to the lead they name, else the customer's latest lead before them, else the customer's open quote-only deal.
  const quoteDraft = new Map<string, Draft>();
  for (const q of quotes) {
    const customer = who(q.customerId);
    const named = q.leadId === null ? undefined : leadById.get(q.leadId);
    const lead = named ?? leadOf(customer, q.sentAt);
    let d: Draft | undefined = lead ? leadDraft(lead) : undefined;
    if (!d && customer !== null) {
      d = drafts
        .filter((x) => x.startedAs === "quote" && x.customer === customer && within(x.inquiryAt, q.sentAt, LINK_WITHIN_DAYS))
        .sort((a, b) => b.inquiryAt.localeCompare(a.inquiryAt))[0];
    }
    if (!d) {
      d = { key: `quote:${q.quoteId}`, startedAs: "quote", lead: null, customer, inquiryAt: q.sentAt, quotes: [], order: null };
      drafts.push(d);
    }
    d.customer ??= customer;
    d.quotes.push(q);
    quoteDraft.set(q.quoteId, d);
    // An order naming the hand-posted twin of a system quote goes with the system quote's deal.
    for (const m of q.mirrors) quoteDraft.set(m, d);
  }

  // Orders: to the quote or lead they name, else the customer's deal that came in before them.
  const orders: OrderRow[] = [...latestBySubject([...signals], ["custom.order"]).values()]
    .map((s) => {
      const v = value<Record<string, unknown>>(s);
      return { orderId: str(v.orderId) ?? s.subject.id, customerId: str(v.customerId), quoteId: str(v.quoteId), leadId: str(v.leadId), cents: cents(v.quotedCents), description: str(v.description), at: s.observedAt, signal: s };
    })
    .sort((a, b) => a.at.localeCompare(b.at) || a.orderId.localeCompare(b.orderId));
  for (const o of orders) {
    const customer = who(o.customerId);
    let d: Draft | undefined = o.quoteId === null ? undefined : quoteDraft.get(o.quoteId);
    if (!d && o.leadId !== null && leadById.has(o.leadId)) d = leadDraft(leadById.get(o.leadId)!);
    if (d?.order) d = undefined;
    if (!d && customer !== null) {
      const open = drafts.filter((x) => x.order === null && x.customer === customer && within(x.inquiryAt, o.at, LINK_WITHIN_DAYS));
      const accepted = (x: Draft) => (x.quotes.some((q) => q.state === "accepted") ? 1 : 0);
      d = open.sort((a, b) => accepted(b) - accepted(a) || b.inquiryAt.localeCompare(a.inquiryAt))[0];
      if (!d) {
        const lead = leadOf(customer, o.at);
        if (lead && !byLead.has(lead.id)) d = leadDraft(lead);
      }
    }
    if (!d) {
      d = { key: `order:${o.orderId}`, startedAs: "order", lead: null, customer, inquiryAt: o.at, quotes: [], order: null };
      drafts.push(d);
    }
    d.customer ??= customer;
    d.order = o;
  }

  const stages = new Map<string, Signal[]>();
  const payments = new Map<string, Signal[]>();
  for (const s of signals) {
    const into = s.kind === "custom.stage" ? stages : s.kind === "custom.payment" ? payments : null;
    if (into) into.set(s.subject.id, [...(into.get(s.subject.id) ?? []), s]);
  }
  return drafts
    .map((d) => dealOf(d, input.organizationId, input.now, stages.get(d.order?.orderId ?? "")?.sort(byTime) ?? [], payments.get(d.order?.orderId ?? "")?.sort(byTime) ?? []))
    .sort((a, b) => b.inquiryAt.localeCompare(a.inquiryAt) || a.id.localeCompare(b.id));
}

const earliest = (...times: (string | null)[]) => times.filter((t): t is string => t !== null).sort()[0] ?? null;

function dealOf(d: Draft, organizationId: string, now: string, stages: readonly Signal[], payments: readonly Signal[]): CustomDeal {
  const quotes: CustomDealQuote[] = d.quotes.map((q) => ({
    quoteId: q.quoteId,
    amountCents: q.amountCents,
    sentAt: q.sentAt,
    lastSentAt: q.lastSentAt,
    expiresOn: q.expiresOn,
    state: q.state,
    answeredAt: q.answeredAt,
    revisions: q.revisions,
    ...(q.dealRef !== null ? { dealRef: q.dealRef } : {}),
    ...(q.mirrors.length ? { mirrors: [...q.mirrors] } : {}),
  }));
  const latestQuote = [...d.quotes].sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt) || a.quoteId.localeCompare(b.quoteId))[0] ?? null;
  const acceptedQuote = d.quotes.filter((q) => q.state === "accepted").sort((a, b) => (a.answeredAt ?? "").localeCompare(b.answeredAt ?? ""))[0] ?? null;
  const o = d.order;
  const deposit = payments[0] ?? null;
  const delivered = stages.find((s) => value<{ stage?: unknown }>(s).stage === "delivered") ?? null;
  const lastStage = stages.at(-1) ?? null;
  const cancelled = lastStage !== null && value<{ stage?: unknown }>(lastStage).stage === "cancelled" ? lastStage : null;
  const quotedAt = earliest(...d.quotes.map((q) => q.sentAt));
  const acceptedAt = earliest(acceptedQuote?.answeredAt ?? null, o?.at ?? null);
  const depositAt = deposit?.observedAt ?? null;
  const deliveredAt = delivered?.observedAt ?? null;
  const paidCents = payments.reduce((n, s) => n + (cents(value(s).amountCents) ?? 0), 0);
  const depositCents = deposit === null ? null : cents(value(deposit).amountCents);
  const answered = d.quotes.length > 0 && d.quotes.every((q) => q.state === "declined" || q.state === "expired");
  let stage: CustomDealStage;
  let stageReason: string;
  let closedAt: string | null = null;
  if (cancelled && !deliveredAt) {
    stage = "cancelled";
    closedAt = cancelled.observedAt;
    stageReason = `custom order ${o!.orderId} was cancelled on ${closedAt.slice(0, 10)}`;
  } else if (deliveredAt) {
    stage = "delivered";
    stageReason = `custom order ${o!.orderId} was delivered on ${deliveredAt.slice(0, 10)}`;
  } else if (depositAt) {
    stage = "deposited";
    stageReason = `the deposit of ${dollars(depositCents ?? 0)} on custom order ${o!.orderId} came in on ${depositAt.slice(0, 10)}`;
  } else if (acceptedAt) {
    stage = "accepted";
    stageReason = o ? `custom order ${o.orderId} was taken on ${o.at.slice(0, 10)}, with no deposit yet` : `quote ${acceptedQuote!.quoteId} was accepted on ${acceptedAt.slice(0, 10)}, with no order or deposit yet`;
  } else if (answered) {
    const last = [...d.quotes].sort((a, b) => (b.answeredAt ?? "").localeCompare(a.answeredAt ?? ""))[0]!;
    stage = last.state === "expired" ? "expired" : "declined";
    closedAt = last.answeredAt;
    stageReason = stage === "expired" ? `quote ${last.quoteId} ran out on ${last.expiresOn ?? closedAt!.slice(0, 10)} with no answer` : `quote ${last.quoteId} was declined on ${closedAt!.slice(0, 10)}`;
  } else if (latestQuote) {
    stage = "quoted";
    stageReason = `quote ${latestQuote.quoteId} for ${dollars(latestQuote.amountCents)} was ${latestQuote.revisions ? "last revised" : "sent"} on ${latestQuote.lastSentAt.slice(0, 10)} and is waiting on an answer`;
  } else {
    stage = "inquiry";
    stageReason = d.lead && d.lead.status === "closed" ? `the inquiry was closed (${d.lead.statusReason}) with no quote` : "no quote has been recorded yet";
  }
  const won = depositAt !== null || deliveredAt !== null;
  const eventIds = [
    ...new Set([
      ...(d.lead?.eventIds ?? []),
      ...d.quotes.flatMap((q) => q.signals.flatMap((s) => s.derivedFromEventIds)),
      ...(o ? o.signal.derivedFromEventIds : []),
      ...payments.flatMap((s) => s.derivedFromEventIds),
      ...stages.flatMap((s) => s.derivedFromEventIds),
    ]),
  ].slice(0, DEAL_EVENTS);
  const description = o?.description ?? latestQuote?.description ?? null;
  return {
    id: customDealId(d.key),
    organizationId,
    customerRef: d.customer,
    leadId: d.lead?.id ?? null,
    source: d.lead?.source ?? "no inquiry on record",
    startedAs: d.startedAs,
    stage,
    stageReason,
    inquiryAt: d.inquiryAt,
    quotedAt,
    acceptedAt,
    depositAt,
    deliveredAt,
    closedAt,
    quotes,
    quoteCents: latestQuote?.amountCents ?? null,
    orderId: o?.orderId ?? null,
    orderCents: o?.cents ?? null,
    depositCents,
    paidCents,
    wonCents: won ? (o?.cents ?? acceptedQuote?.amountCents ?? latestQuote?.amountCents ?? null) : null,
    description: description === null ? null : description.slice(0, 80),
    coldSignaledAt: null,
    eventIds,
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Steps

/** When a deal reached a step, as its own record says; null when the record skips it. */
function stepAt(deal: CustomDeal, step: CustomDealStep): string | null {
  switch (step) {
    case "inquiry":
      return deal.inquiryAt;
    case "quoted":
      return deal.quotedAt;
    case "accepted":
      return deal.acceptedAt;
    case "deposited":
      return deal.depositAt;
    case "delivered":
      return deal.deliveredAt;
  }
}

/** True when a deal has reached a step: it was recorded, or a later step was, since a later step can't be reached without it. */
export function reached(deal: CustomDeal, step: CustomDealStep): boolean {
  return CUSTOM_DEAL_STEPS.slice(CUSTOM_DEAL_STEPS.indexOf(step)).some((s) => stepAt(deal, s) !== null);
}

// ---------------------------------------------------------------------------
// Follow-ups

export const CUSTOM_FOLLOW_UP_KINDS = ["quote_no_answer", "quote_expiring", "accepted_no_deposit", "lead_no_quote"] as const;
export type CustomFollowUpKind = (typeof CUSTOM_FOLLOW_UP_KINDS)[number];

/** A rate a follow-up's expected value is worked out with: its value and where it comes from. */
export interface CustomRate {
  rate: number;
  label: string;
  /** "store" when worked out from the store's own deals, "default" when it is a planning figure. */
  from: "store" | "default";
}
export type CustomRateName = "quoteClose" | "depositCollect";

/** The planning rates, until the store's own deals can say. */
export const CUSTOM_FUNNEL_RATES: Readonly<Record<CustomRateName, CustomRate>> = {
  quoteClose: { rate: QUOTE_CLOSE_RATE, label: "of custom quotes followed up are accepted", from: "default" },
  depositCollect: { rate: 0.8, label: "of accepted custom quotes go on to pay a deposit once followed up", from: "default" },
};

/** Something to do next on a custom deal, with its expected value. A suggestion to staff: KaratOS sends nothing. */
export interface CustomFollowUp {
  /** `cfu_` and a digest of its kind and record, the same every time it is worked out. */
  id: string;
  kind: CustomFollowUpKind;
  dealId: string;
  leadId: string | null;
  quoteId: string | null;
  orderId: string | null;
  customerRef: string | null;
  source: string;
  why: string;
  nextStep: string;
  /** What the value is worked out from, in cents: the quote, the order, or a typical custom quote. */
  baseCents: number;
  baseLabel: string;
  rateName: CustomRateName;
  rate: number;
  rateFrom: "store" | "default";
  /** baseCents × rate, rounded to the cent. */
  valueCents: number;
  formula: string;
  /** When it is due: past it, the follow-up is overdue. */
  dueAt: string;
  /** Whole days since what it waits on happened: the quote was sent, accepted, or the lead came in. */
  daysWaiting: number;
  eventIds: string[];
}

/** The store's own rates where its deals are enough to say, otherwise the planning figures. */
export function customFunnelRates(deals: readonly CustomDeal[], now: string): Record<CustomRateName, CustomRate> {
  const nowMs = Date.parse(now);
  const settled = nowMs - CUSTOM_RATE_SETTLED_DAYS * DAY_MS;
  const rates = { ...CUSTOM_FUNNEL_RATES };
  const quoted = deals.filter((d) => d.quotedAt !== null && (Date.parse(d.quotedAt) <= settled || reached(d, "accepted") || d.stage === "declined" || d.stage === "expired"));
  if (quoted.length >= CUSTOM_RATE_MIN_DEALS) {
    const won = quoted.filter((d) => reached(d, "accepted")).length;
    rates.quoteClose = { rate: round3(won / quoted.length), label: `of this store's custom quotes were accepted (${won} of ${quoted.length} quoted deals settled)`, from: "store" };
  }
  const accepted = deals.filter((d) => d.acceptedAt !== null && (Date.parse(d.acceptedAt) <= settled || reached(d, "deposited") || d.stage === "cancelled"));
  if (accepted.length >= CUSTOM_RATE_MIN_DEALS) {
    const paid = accepted.filter((d) => reached(d, "deposited")).length;
    rates.depositCollect = { rate: round3(paid / accepted.length), label: `of this store's accepted custom deals paid a deposit (${paid} of ${accepted.length} settled)`, from: "store" };
  }
  return rates;
}

/** What a typical custom quote is, for a lead with none yet: the store's average quote over the last year, else its average custom order, else a planning figure. */
export function typicalCustomQuote(deals: readonly CustomDeal[], now: string): { cents: number; label: string } {
  const since = Date.parse(now) - 365 * DAY_MS;
  const quoted = deals.filter((d) => d.quoteCents !== null && d.quotedAt !== null && Date.parse(d.quotedAt) >= since);
  if (quoted.length) {
    const avg = Math.round(quoted.reduce((n, d) => n + d.quoteCents!, 0) / quoted.length);
    return { cents: avg, label: `the store's average custom quote over the last year (${dollars(avg)} over ${plural(quoted.length, "deal")})` };
  }
  const ordered = deals.filter((d) => d.orderCents !== null);
  if (ordered.length) {
    const avg = Math.round(ordered.reduce((n, d) => n + d.orderCents!, 0) / ordered.length);
    return { cents: avg, label: `the store's average custom order (${dollars(avg)} over ${plural(ordered.length, "order")})` };
  }
  return { cents: CUSTOM_QUOTE_DEFAULT_CENTS, label: `a typical custom piece (${dollars(CUSTOM_QUOTE_DEFAULT_CENTS)}), as no quotes or custom orders have synced` };
}

const daysSince = (at: string, nowMs: number) => Math.floor((nowMs - Date.parse(at)) / DAY_MS);
/** Whole days from one YYYY-MM-DD day to another. */
const daysFrom = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/**
 * What to do next on each open deal, as of `now`, highest expected value first. One per deal: a quote about to run
 * out before one with no answer. Quotes last sent more than `staleDays` ago are left off as lost.
 */
export function customFollowUps(deals: readonly CustomDeal[], leads: readonly Lead[], input: { now: string; timeZone: string; settings?: Partial<CustomFunnelSettings> }): CustomFollowUp[] {
  const s = customFunnelSettings(input.settings);
  const nowMs = Date.parse(input.now);
  const today = localDay(nowMs, input.timeZone);
  const rates = customFunnelRates(deals, input.now);
  const typical = typicalCustomQuote(deals, input.now);
  const leadById = new Map(leads.map((l) => [l.id, l]));
  const out: CustomFollowUp[] = [];
  const add = (deal: CustomDeal, f: Omit<CustomFollowUp, "id" | "dealId" | "leadId" | "orderId" | "customerRef" | "source" | "rate" | "rateFrom" | "valueCents" | "formula" | "eventIds"> & { key: string }) => {
    const r = rates[f.rateName];
    const valueCents = Math.round(f.baseCents * r.rate);
    if (valueCents <= 0) return;
    const { key, ...rest } = f;
    out.push({
      ...rest,
      id: customFollowUpId(f.kind, key),
      dealId: deal.id,
      leadId: deal.leadId,
      orderId: deal.orderId,
      customerRef: deal.customerRef,
      source: deal.source,
      rate: r.rate,
      rateFrom: r.from,
      valueCents,
      formula: `${dollars(f.baseCents)} ${f.baseLabel} × ${pctText(r.rate)} (${r.label}) = ${dollars(valueCents)}`,
      eventIds: deal.eventIds,
    });
  };
  for (const deal of deals) {
    const what = deal.description ? ` for ${deal.description}` : "";
    if (deal.stage === "quoted") {
      const open = deal.quotes.filter((q) => q.state === "open").sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt) || a.quoteId.localeCompare(b.quoteId))[0];
      if (!open) continue;
      const waited = daysSince(open.lastSentAt, nowMs);
      if (waited > s.staleDays) continue;
      const sent = `${open.revisions ? "last revised" : "sent"} on ${localDay(Date.parse(open.lastSentAt), input.timeZone)}`;
      const left = open.expiresOn === null ? null : daysFrom(today, open.expiresOn);
      if (left !== null && left >= 0 && left <= s.expiringDays && waited >= 1) {
        add(deal, {
          key: `${open.quoteId}:${open.expiresOn}`,
          kind: "quote_expiring",
          quoteId: open.quoteId,
          why: `Quote ${open.quoteId}${what}, ${dollars(open.amountCents)}, ${sent}, runs out ${left === 0 ? "today" : `in ${plural(left, "day")}`} (${open.expiresOn}) with no answer.`,
          nextStep: `Call or message the customer before ${open.expiresOn} to answer their questions and confirm the design, or offer to extend the quote. KaratOS sends nothing.`,
          baseCents: open.amountCents,
          baseLabel: "the quote",
          rateName: "quoteClose",
          dueAt: dayBounds(open.expiresOn!, input.timeZone).to,
          daysWaiting: waited,
        });
      } else if (waited >= s.followUpDays) {
        add(deal, {
          key: `${open.quoteId}:${open.lastSentAt}`,
          kind: "quote_no_answer",
          quoteId: open.quoteId,
          why: `Quote ${open.quoteId}${what}, ${dollars(open.amountCents)}, was ${sent} and has had no answer for ${plural(waited, "day")}.`,
          nextStep: `Follow up with the customer on quote ${open.quoteId}: ask whether the design and price work for them and offer to revise it or set a time to come in. KaratOS sends nothing.`,
          baseCents: open.amountCents,
          baseLabel: "the quote",
          rateName: "quoteClose",
          dueAt: iso(Date.parse(open.lastSentAt) + (s.followUpDays + FOLLOW_UP_GRACE_DAYS) * DAY_MS),
          daysWaiting: waited,
        });
      }
    } else if (deal.stage === "accepted" && deal.acceptedAt !== null) {
      const accepted = deal.quotes.find((q) => q.state === "accepted");
      const base = deal.orderCents ?? accepted?.amountCents ?? deal.quoteCents;
      if (base === null) continue;
      const waited = daysSince(deal.acceptedAt, nowMs);
      const on = localDay(Date.parse(deal.acceptedAt), input.timeZone);
      add(deal, {
        key: deal.orderId ? `order:${deal.orderId}` : `quote:${accepted?.quoteId ?? deal.id}`,
        kind: "accepted_no_deposit",
        quoteId: accepted?.quoteId ?? null,
        why: deal.orderId
          ? `Custom order ${deal.orderId}${what}, ${dollars(base)}, was taken on ${on} and no deposit has come in.`
          : `Quote ${accepted!.quoteId}${what}, ${dollars(base)}, was accepted on ${on} and no deposit or order has been recorded.`,
        nextStep: `Call the customer to take the deposit and confirm the design and the date, so work can start. KaratOS sends nothing.`,
        baseCents: base,
        baseLabel: deal.orderCents !== null ? "the custom order" : "the accepted quote",
        rateName: "depositCollect",
        dueAt: iso(Date.parse(deal.acceptedAt) + s.depositDueDays * DAY_MS),
        daysWaiting: waited,
      });
    } else if (deal.stage === "inquiry" && deal.startedAs === "lead" && deal.leadId !== null) {
      const lead = leadById.get(deal.leadId);
      if (!lead || lead.kind !== "custom_design" || (lead.status !== "replied" && lead.status !== "gone_quiet")) continue;
      const waited = daysSince(lead.firstSeenAt, nowMs);
      if (waited < s.quoteDueDays || waited > LEAD_LOOKBACK_DAYS) continue;
      add(deal, {
        key: lead.id,
        kind: "lead_no_quote",
        quoteId: null,
        why: `A custom design inquiry through ${lead.source}, first seen ${localDay(Date.parse(lead.firstSeenAt), input.timeZone)}, was answered but has had no quote in ${plural(waited, "day")}.`,
        nextStep: `Send them a quote or a design proposal, or book a design appointment to take their ideas and budget. KaratOS sends nothing.`,
        baseCents: typical.cents,
        baseLabel: typical.label,
        rateName: "quoteClose",
        dueAt: iso(Date.parse(lead.firstSeenAt) + (s.quoteDueDays + FOLLOW_UP_GRACE_DAYS) * DAY_MS),
        daysWaiting: waited,
      });
    }
  }
  return out.sort((a, b) => b.valueCents - a.valueCents || a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// The report

export interface FunnelStep {
  step: CustomDealStep;
  /** Deals that reached it. */
  count: number;
  /** Of the deals at the step before, the share that reached this one; null for the first step or under FUNNEL_MIN_SAMPLE. */
  fromPrevious: number | null;
  /** Of every inquiry, the share that reached it; null under FUNNEL_MIN_SAMPLE. */
  fromInquiry: number | null;
}

export interface FunnelMedian {
  from: CustomDealStep;
  to: CustomDealStep;
  /** Median days, to a tenth; null under FUNNEL_MIN_SAMPLE. */
  days: number | null;
  /** Deals with both steps on record. */
  sample: number;
}

export interface FunnelSourceRow {
  source: string;
  inquiries: number;
  quoted: number;
  deposited: number;
  /** Deposited over inquiries; null under FUNNEL_MIN_SAMPLE inquiries. */
  conversion: number | null;
  wonCents: number;
}

export interface FunnelPeriod {
  label: string;
  fromDay: string;
  toDay: string;
  from: string;
  to: string;
  /** Deals that came in during the period. */
  deals: number;
  steps: FunnelStep[];
  medians: FunnelMedian[];
  /** The average latest quote over the deals quoted; null under FUNNEL_MIN_SAMPLE. */
  averageQuoteCents: number | null;
  quoted: number;
  /** The average deposit as a share of its order; null under FUNNEL_MIN_SAMPLE. */
  depositShare: number | null;
  deposits: number;
  /** Deals won (deposited) and what they are worth. */
  won: number;
  wonCents: number;
  /** Deposits taken on the period's deals. */
  depositCents: number;
  /** Most inquiries first. */
  bySource: FunnelSourceRow[];
  citation: Citation;
}

export interface FunnelTrend {
  inquiries: { current: number; previous: number; change: number };
  /** Inquiry to deposit, as percentages; change in points. Null when either side is too few to judge. */
  conversionPercent: { current: number | null; previous: number | null; change: number | null };
  wonCents: { current: number; previous: number; change: number };
  text: string;
}

export interface FunnelComparison {
  days: number;
  current: FunnelPeriod;
  previous: FunnelPeriod;
  trend: FunnelTrend;
}

export interface CustomFunnel {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  status: "ok" | "no_data";
  minimumSample: number;
  settings: CustomFunnelSettings;
  /** The last 30 store days, today included, against the 30 before. */
  last30: FunnelComparison;
  /** The last 90 store days, today included, against the 90 before. */
  last90: FunnelComparison;
  /** Every follow-up, highest expected value first. */
  followUps: CustomFollowUp[];
  followUpValueCents: number;
  rates: Record<CustomRateName, CustomRate>;
  /** Deals open now, by stage. */
  open: { quoted: number; accepted: number };
  notes: string[];
  text: string;
}

const shareOf = (part: number, whole: number) => (whole >= FUNNEL_MIN_SAMPLE ? round3(part / whole) : null);

function medianDays(deals: readonly CustomDeal[], from: CustomDealStep, to: CustomDealStep): FunnelMedian {
  const days = deals.flatMap((d) => {
    const a = stepAt(d, from);
    const b = stepAt(d, to);
    return a !== null && b !== null && b >= a ? [(Date.parse(b) - Date.parse(a)) / DAY_MS] : [];
  });
  return { from, to, days: days.length >= FUNNEL_MIN_SAMPLE ? round1(nearestRank([...days].sort((x, y) => x - y), 0.5)) : null, sample: days.length };
}

/** The funnel over a set of deals. */
export function funnelPeriod(deals: readonly CustomDeal[], fromDay: string, toDay: string, timeZone: string, nowMs: number): FunnelPeriod {
  const from = dayBounds(fromDay, timeZone).from;
  const end = dayBounds(toDay, timeZone).to;
  const here = deals.filter((d) => d.inquiryAt >= from && d.inquiryAt < end);
  const counts = CUSTOM_DEAL_STEPS.map((step) => here.filter((d) => reached(d, step)).length);
  const steps: FunnelStep[] = CUSTOM_DEAL_STEPS.map((step, i) => ({ step, count: counts[i]!, fromPrevious: i === 0 ? null : shareOf(counts[i]!, counts[i - 1]!), fromInquiry: shareOf(counts[i]!, counts[0]!) }));
  const medians = [
    medianDays(here, "inquiry", "quoted"),
    medianDays(here, "quoted", "accepted"),
    medianDays(here, "accepted", "deposited"),
    medianDays(here, "deposited", "delivered"),
    medianDays(here, "inquiry", "deposited"),
  ];
  const quoted = here.filter((d) => d.quoteCents !== null);
  const deposits = here.filter((d) => d.depositCents !== null && d.orderCents !== null && d.orderCents > 0);
  const won = here.filter((d) => reached(d, "deposited"));
  const sources = new Map<string, CustomDeal[]>();
  for (const d of here) sources.set(d.source, [...(sources.get(d.source) ?? []), d]);
  const bySource: FunnelSourceRow[] = [...sources.entries()]
    .map(([source, list]) => {
      const dep = list.filter((d) => reached(d, "deposited"));
      return { source, inquiries: list.length, quoted: list.filter((d) => reached(d, "quoted")).length, deposited: dep.length, conversion: shareOf(dep.length, list.length), wonCents: dep.reduce((n, d) => n + (d.wonCents ?? 0), 0) };
    })
    .sort((a, b) => b.inquiries - a.inquiries || a.source.localeCompare(b.source));
  return {
    label: `${fromDay} to ${toDay}`,
    fromDay,
    toDay,
    from,
    to: end <= iso(nowMs) ? end : iso(nowMs),
    deals: here.length,
    steps,
    medians,
    averageQuoteCents: quoted.length >= FUNNEL_MIN_SAMPLE ? Math.round(quoted.reduce((n, d) => n + d.quoteCents!, 0) / quoted.length) : null,
    quoted: quoted.length,
    depositShare: deposits.length >= FUNNEL_MIN_SAMPLE ? round3(deposits.reduce((n, d) => n + d.depositCents! / d.orderCents!, 0) / deposits.length) : null,
    deposits: deposits.length,
    won: won.length,
    wonCents: won.reduce((n, d) => n + (d.wonCents ?? 0), 0),
    depositCents: here.reduce((n, d) => n + (d.depositCents ?? 0), 0),
    bySource,
    citation: { eventIds: [...new Set(here.flatMap((d) => d.eventIds))], systems: [...new Set(here.map((d) => d.source))].sort() },
  };
}

const percent = (share: number | null) => (share === null ? null : round1(share * 100));
const points = (n: number) => `${Math.abs(round1(n))} ${Math.abs(round1(n)) === 1 ? "point" : "points"}`;

function funnelTrend(current: FunnelPeriod, previous: FunnelPeriod, than: string): FunnelTrend {
  const conv = (p: FunnelPeriod) => percent(p.steps.find((s) => s.step === "deposited")!.fromInquiry);
  const c = conv(current);
  const p = conv(previous);
  const t = {
    inquiries: { current: current.deals, previous: previous.deals, change: current.deals - previous.deals },
    conversionPercent: { current: c, previous: p, change: c === null || p === null ? null : round1(c - p) },
    wonCents: { current: current.wonCents, previous: previous.wonCents, change: current.wonCents - previous.wonCents },
  };
  const parts: string[] = [];
  const n = t.inquiries.change;
  parts.push(n === 0 ? `inquiries held at ${t.inquiries.current}` : `inquiries ${n > 0 ? "up" : "down"} ${Math.abs(n)}, from ${t.inquiries.previous} to ${t.inquiries.current}`);
  if (t.conversionPercent.change === null) parts.push(`inquiry to deposit too few to compare (each side needs ${FUNNEL_MIN_SAMPLE} inquiries)`);
  else if (t.conversionPercent.change === 0) parts.push(`inquiry to deposit unchanged at ${c}%`);
  else parts.push(`inquiry to deposit ${t.conversionPercent.change > 0 ? "up" : "down"} ${points(t.conversionPercent.change)}, from ${p}% to ${c}%`);
  const w = t.wonCents.change;
  parts.push(w === 0 ? `won value held at ${dollars(t.wonCents.current)}` : `won value ${w > 0 ? "up" : "down"} ${dollars(Math.abs(w))}, from ${dollars(t.wonCents.previous)} to ${dollars(t.wonCents.current)}`);
  return { ...t, text: `Against ${than}: ${parts.join("; ")}.` };
}

const STEP_WORDS: Readonly<Record<CustomDealStep, string>> = { inquiry: "inquiries", quoted: "quoted", accepted: "accepted", deposited: "deposited", delivered: "delivered" };
const TOO_FEW = "too few to judge";

/** One period in words, saying "too few to judge" for any figure held back for a small sample. */
export function funnelPeriodText(p: FunnelPeriod): string {
  if (p.deals === 0) return "no custom inquiries";
  const steps = p.steps.map((s, i) => {
    if (i === 0) return plural(s.count, "inquiry", "inquiries");
    const prev = CUSTOM_DEAL_STEPS[i - 1]!;
    return `${s.count} ${STEP_WORDS[s.step]} (${s.fromPrevious === null ? TOO_FEW : `${pctText(s.fromPrevious)} of ${STEP_WORDS[prev]}`})`;
  });
  const parts = [steps.join(", ")];
  parts.push(p.won ? `${plural(p.won, "deal")} won for ${dollars(p.wonCents)}` : "none won yet");
  parts.push(`average quote ${p.averageQuoteCents === null ? `${TOO_FEW} (${p.quoted} quoted)` : dollars(p.averageQuoteCents)}`);
  parts.push(`deposit ${p.depositShare === null ? `share ${TOO_FEW} (${plural(p.deposits, "deposit")})` : `${pctText(p.depositShare)} of the order on average`}`);
  const m = p.medians.map((x) => `${x.from} to ${x.to} ${x.days === null ? `${TOO_FEW} (${x.sample})` : plural(x.days, "day")}`);
  parts.push(`median days: ${m.join("; ")}`);
  return parts.join(", ");
}

function sourceLine(p: FunnelPeriod): string {
  const rows = p.bySource.slice(0, 6).map((r) => `${r.source} ${r.inquiries} in, ${r.quoted} quoted, ${r.deposited} won (${r.conversion === null ? TOO_FEW : pctText(r.conversion)})`);
  const more = p.bySource.length - rows.length;
  return `By source: ${rows.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** One follow-up as a line: its why, next step and expected value. */
export function followUpLine(f: CustomFollowUp): string {
  return `${f.why} Next: ${f.nextStep} About ${dollars(f.valueCents)} (${f.formula}). {${f.id}}`;
}

/** The follow-ups in words, the first `shown` listed. */
export function followUpsText(list: readonly CustomFollowUp[], shown = CUSTOM_FUNNEL_TEXT_SHOWN): string {
  if (!list.length) return "No custom deal needs a follow-up right now.";
  const total = list.reduce((n, f) => n + f.valueCents, 0);
  const lines = [`${plural(list.length, "custom deal follow-up")} worth about ${dollars(total)} in expected value:`, ...list.slice(0, shown).map((f) => `- ${followUpLine(f)}`)];
  if (list.length > shown) lines.push(`and ${list.length - shown} more.`);
  return lines.join("\n");
}

export interface CustomFunnelInput {
  organizationId: string;
  timeZone: string;
  now: string;
  deals: readonly CustomDeal[];
  leads: readonly Lead[];
  settings?: Partial<CustomFunnelSettings>;
}

/** The funnel report as of `now`. Pure: the same deals, leads, time and settings give the same report. */
export function buildCustomFunnel(input: CustomFunnelInput): CustomFunnel {
  const settings = customFunnelSettings(input.settings);
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const compare = (days: number): FunnelComparison => {
    const start = addDays(today, -(days - 1));
    const prevStart = addDays(start, -days);
    const current = funnelPeriod(input.deals, start, today, tz, nowMs);
    const previous = funnelPeriod(input.deals, prevStart, addDays(start, -1), tz, nowMs);
    return { days, current, previous, trend: funnelTrend(current, previous, `the ${days} days before`) };
  };
  const followUps = customFollowUps(input.deals, input.leads, { now: input.now, timeZone: tz, settings });
  const last30 = compare(FUNNEL_PERIODS[0]);
  const last90 = compare(FUNNEL_PERIODS[1]);
  const funnel: Omit<CustomFunnel, "text"> = {
    organizationId: input.organizationId,
    generatedAt: iso(nowMs),
    timeZone: tz,
    status: input.deals.length ? "ok" : "no_data",
    minimumSample: FUNNEL_MIN_SAMPLE,
    settings,
    last30,
    last90,
    followUps,
    followUpValueCents: followUps.reduce((n, f) => n + f.valueCents, 0),
    rates: customFunnelRates(input.deals, input.now),
    open: { quoted: input.deals.filter((d) => d.stage === "quoted").length, accepted: input.deals.filter((d) => d.stage === "accepted").length },
    notes: [
      "A deal counts in the period it came in: its lead was first seen, else its first quote was sent, else its order was taken. Each step is as it stands now, so the latest deals have had the least time to close.",
      "A deal that reached a later step counts at every step before it, even one its records skip (an order taken with no quote on record was quoted).",
      `Shares, medians and averages need at least ${FUNNEL_MIN_SAMPLE} deals behind them; below that they are null and said to be too few to judge.`,
      `A quote with no answer after ${plural(settings.followUpDays, "day")} (CUSTOM_QUOTE_FOLLOWUP_DAYS) is followed up; one last sent more than ${settings.staleDays} days ago is taken as lost.`,
      "Every next step is a suggestion: KaratOS sends nothing to a customer or a vendor.",
    ],
  };
  return { ...funnel, text: customFunnelText(funnel) };
}

function customFunnelText(f: Omit<CustomFunnel, "text">): string {
  if (f.status === "no_data") return "Custom deal funnel: no custom inquiries, quotes or custom orders have come in yet, so there is nothing to follow.";
  const lines: string[] = [];
  for (const c of [f.last30, f.last90]) {
    lines.push(`Custom deals, last ${c.days} days (${c.current.label}): ${funnelPeriodText(c.current)}.`, c.trend.text);
  }
  if (f.last90.current.bySource.length) lines.push(sourceLine(f.last90.current));
  lines.push(`Open now: ${plural(f.open.quoted, "quote")} waiting on an answer, ${plural(f.open.accepted, "accepted deal")} waiting on a deposit.`);
  lines.push(followUpsText(f.followUps));
  return lines.join("\n");
}

/** The funnel's one line for the last 30 days. */
export function customFunnelLine(f: CustomFunnel): string {
  const p = f.last30.current;
  const won = p.steps.find((s) => s.step === "deposited")!;
  if (p.deals === 0) return `Custom deals, last 30 days: no new inquiries; ${plural(f.followUps.length, "follow-up")} worth about ${dollars(f.followUpValueCents)}.`;
  return `Custom deals, last 30 days: ${plural(p.deals, "inquiry", "inquiries")}, ${p.steps[1]!.count} quoted, ${won.count} won for ${dollars(p.wonCents)} (${won.fromInquiry === null ? TOO_FEW : `${pctText(won.fromInquiry)} of inquiries`}); ${plural(f.followUps.length, "follow-up")} worth about ${dollars(f.followUpValueCents)}.`;
}

// ---------------------------------------------------------------------------
// The brief, ask and Slack

/** The brief's custom deals section: the last 30 days in a line and the top follow-ups. */
export interface BriefCustomFunnel {
  line: string;
  followUps: CustomFollowUp[];
  followUpCount: number;
  followUpValueCents: number;
  text: string;
}

/** The funnel as the brief shows it, or null when there were no custom deals in the last 180 days and nothing to follow up. */
export function briefCustomFunnel(f: CustomFunnel): BriefCustomFunnel | null {
  if (f.last90.current.deals === 0 && f.last90.previous.deals === 0 && f.followUps.length === 0) return null;
  const line = customFunnelLine(f);
  const top = f.followUps.slice(0, CUSTOM_FUNNEL_BRIEF_SHOWN);
  const text = f.followUps.length ? [line, followUpsText(f.followUps, CUSTOM_FUNNEL_BRIEF_SHOWN)].join("\n") : line;
  return { line, followUps: top, followUpCount: f.followUps.length, followUpValueCents: f.followUpValueCents, text };
}

/** Words that name custom work. */
const CUSTOM_WORDS = ["custom", "customs", "bespoke", "engagement", "commission", "commissions", "commissioned", "made to order"];
/** Words that, beside custom work, ask about deals moving along. */
const DEAL_WORDS = [
  "deal",
  "deals",
  "funnel",
  "pipeline",
  "convert",
  "converts",
  "converting",
  "converted",
  "conversion",
  "conversions",
  "close rate",
  "win rate",
  "won",
  "winning",
  "doing",
  "follow up",
  "follow ups",
  "followup",
  "followups",
  "deposit",
  "deposits",
  "sign",
  "signed",
];
/** Words that are about quotes on their own. */
const QUOTE_WORDS = ["quote", "quotes", "quoted", "quoting", "proposal", "proposals", "funnel"];

/** Letters and digits kept, every run of anything else one space, padded: so phrases match across punctuation, never by pattern. */
function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

/**
 * True when text asks about the custom deal funnel: it names quotes or proposals ("which quotes need a follow-up?"), or
 * names custom work beside a word about deals moving along ("how are custom deals converting?").
 */
export function asksCustomFunnel(text: string): boolean {
  const s = spaced(text);
  const has = (words: readonly string[]) => words.some((w) => s.includes(` ${w} `));
  return has(QUOTE_WORDS) || (has(CUSTOM_WORDS) && has(DEAL_WORDS));
}

/** True when a custom funnel question asks what to follow up, so the answer lists the follow-ups first. */
export function asksCustomFollowUps(text: string): boolean {
  const s = spaced(text);
  return ["follow up", "follow ups", "followup", "followups", "chase", "need", "needs", "nudge", "waiting", "expiring", "expire", "expire soon", "running out"].some((w) => s.includes(` ${w} `));
}
