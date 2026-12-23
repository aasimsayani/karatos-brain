import type { Lead, Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, dayBounds, localDay, type Citation } from "./brief.js";
import { ASSUMPTIONS, dollars, latestBySubject, value } from "./department.js";
import { VIP_LIFETIME_CENTS } from "./departments/clienteling.js";
import { customerLinks, customerRefsOf, type CustomerTouch } from "./departments/customer-match.js";
import { readQuotes, type QuoteView } from "./departments/custom-orders.js";
import { CUSTOM_FUNNEL_RATES, CUSTOM_QUOTE_DEFAULT_CENTS, type CustomFollowUp, type CustomRate } from "./custom-funnel.js";
import { leadKindWords, stableDigest } from "./lead-desk.js";

/**
 * The appointment desk: how consultations turn into sales, and which ones
 * need someone. For bridal and custom jewelry the consultation, in the store
 * or on video, is where most big sales close, so the desk reads the bookings
 * the instance already keeps (Acuity Scheduling and Calendly appointments:
 * `appointment.booked`, `appointment.canceled` and `appointment.no_show`)
 * beside the store's sales, quotes, repairs, the lead desk's leads and the
 * custom deal funnel, linked by the same identity matching every other
 * report uses. No new vendor scope and no new connector field.
 *
 * It reports:
 *
 * - Upcoming: who is coming in the next APPOINTMENT_UPCOMING_DAYS and what
 *   for (bridal, custom, repair, appraisal or other, from the booking's
 *   type), with what the store already knows that helps it prepare: prior
 *   purchases, an open quote, an open lead and a past repair. Never more
 *   about the person than the lead desk shows: no name, address or number.
 * - Outcomes over the last 30 and 90 days against the period before:
 *   bookings, kept, no-shows, cancellations and reschedules; conversion of a
 *   kept consult to a sale or a quote within APPOINTMENT_CONVERSION_DAYS;
 *   the average sale after a kept consult, by type and by booking source. A
 *   share or an average from fewer than APPOINTMENT_MIN_SAMPLE is too few to
 *   judge, and null.
 * - Three action lists, each item with a dollar value (a base times a named
 *   rate) and a next step: missed consults not rebooked after
 *   APPOINTMENT_REBOOK_DAYS (rebook), kept consults with no quote, sale or
 *   follow-up after APPOINTMENT_FOLLOW_UP_DAYS (follow up, cross-referenced
 *   with the custom deal funnel so a quote follow-up isn't listed twice), and
 *   upcoming consults for high-value customers or with an open quote
 *   (prepare).
 *
 * Pure: the server reads the events and signals. Read-only: KaratOS never
 * books, cancels or messages anyone. See docs/appointment-desk.md.
 */

// ---------------------------------------------------------------------------
// What is read, and the settings

/** The bookings, from Acuity Scheduling and Calendly (and anything posted in their shape). */
export const APPOINTMENT_EVENT_TYPES = ["appointment.booked", "appointment.canceled", "appointment.no_show"] as const;
/** Signals read beside them: sales, quotes, repairs, the store's answers and the identity links. */
export const APPOINTMENT_SIGNAL_KINDS = ["sale.customer_purchase", "custom.quote", "custom.quote_status", "repair.ticket", "repair.status", "customer.touch", "customer.identity"] as const;
/** Days after a kept consult within which a sale or a quote counts as its conversion: APPOINTMENT_CONVERSION_DAYS's default. */
export const APPOINTMENT_CONVERSION_DAYS = 14;
/** APPOINTMENT_CONVERSION_DAYS's bounds. */
export const APPOINTMENT_CONVERSION_DAYS_RANGE = { min: 1, max: 60 } as const;
/** Consults behind a share or an average before it is shown. */
export const APPOINTMENT_MIN_SAMPLE = 5;
/** The two report periods, in store days ending today. */
export const APPOINTMENT_PERIODS = [30, 90] as const;
/** Days ahead the upcoming list looks. */
export const APPOINTMENT_UPCOMING_DAYS = 7;
/** Days after a no-show or a cancellation with no new booking before it is listed to rebook. */
export const APPOINTMENT_REBOOK_DAYS = 3;
/** Days after a kept consult with no quote, sale or follow-up before it is listed to follow up. */
export const APPOINTMENT_FOLLOW_UP_DAYS = 2;
/** A listed item has this many days past when it was listed before it is overdue. */
export const APPOINTMENT_ACTION_GRACE_DAYS = 5;
/** Consults older than this are no longer listed to rebook or follow up: the moment has passed. */
export const APPOINTMENT_ACTION_STALE_DAYS = 30;
/** Days of kept consults the store's own average sale and close rate are worked out from. */
export const APPOINTMENT_BASE_DAYS = 365;
/** Settled consults needed before the store's own close rate replaces the planning figure. */
export const APPOINTMENT_RATE_MIN = 10;
/** Lifetime spend at which a customer coming in is high-value: clienteling's best-customer figure. */
export const APPOINTMENT_HIGH_VALUE_CENTS = VIP_LIFETIME_CENTS;
/**
 * Days of booking events read back from now. Calendly dates a booking when it was made, which can be well before the
 * consult, so this reaches past the 180 days the periods cover and the year the base is worked out from.
 */
export const APPOINTMENT_HISTORY_DAYS = 400;
/** Most booking events read for one report. Past it the report says it may be missing some. */
export const APPOINTMENT_MAX_EVENTS = 20_000;
/** Entries the brief shows of today's appointments and of the action lists. */
export const APPOINTMENT_BRIEF_SHOWN = 5;
/** Entries the report's text lists of each list. */
export const APPOINTMENT_TEXT_SHOWN = 10;

/** What an appointment is for, from its type's name. */
export const APPOINTMENT_TYPES = ["bridal", "custom", "repair", "appraisal", "other"] as const;
export type AppointmentType = (typeof APPOINTMENT_TYPES)[number];

export interface AppointmentDeskSettings {
  /** APPOINTMENT_CONVERSION_DAYS: days after a kept consult within which a sale or a quote is its conversion. */
  conversionDays: number;
  rebookDays: number;
  followUpDays: number;
  upcomingDays: number;
}

export const DEFAULT_APPOINTMENT_DESK_SETTINGS: AppointmentDeskSettings = {
  conversionDays: APPOINTMENT_CONVERSION_DAYS,
  rebookDays: APPOINTMENT_REBOOK_DAYS,
  followUpDays: APPOINTMENT_FOLLOW_UP_DAYS,
  upcomingDays: APPOINTMENT_UPCOMING_DAYS,
};

/** The settings with defaults filled in, checked. */
export function appointmentDeskSettings(settings: Partial<AppointmentDeskSettings> = {}): AppointmentDeskSettings {
  const s = { ...DEFAULT_APPOINTMENT_DESK_SETTINGS, ...settings };
  const r = APPOINTMENT_CONVERSION_DAYS_RANGE;
  if (!Number.isInteger(s.conversionDays) || s.conversionDays < r.min || s.conversionDays > r.max) throw new RangeError(`conversionDays must be a whole number from ${r.min} to ${r.max}`);
  for (const [name, days] of [
    ["rebookDays", s.rebookDays],
    ["followUpDays", s.followUpDays],
    ["upcomingDays", s.upcomingDays],
  ] as const) {
    if (!Number.isInteger(days) || days < 1 || days > 60) throw new RangeError(`${name} must be a whole number from 1 to 60`);
  }
  return s;
}

/** One rate an action's value is worked out with: its value and where it comes from. */
export interface AppointmentRate {
  rate: number;
  label: string;
  /** "store" when worked out from the store's own consults, "default" when it is a planning figure. */
  from: "store" | "default";
}
export type AppointmentRateName = "consultRebook" | "consultClose" | "quoteClose";

/** The planning rates, until the store's own consults can say. */
export const APPOINTMENT_RATES: Readonly<Record<AppointmentRateName, AppointmentRate>> = {
  consultRebook: { rate: 0.3, label: "of missed consults called back rebook and go on to buy or take a quote", from: "default" },
  consultClose: { rate: 0.35, label: "of kept consults followed up go on to buy or take a quote", from: "default" },
  quoteClose: CUSTOM_FUNNEL_RATES.quoteClose,
};

/** What a consult of each type is taken to be worth before the store's own sales can say, in cents. Planning figures. */
export const APPOINTMENT_DEFAULT_BASES: Readonly<Record<AppointmentType, { cents: number; label: string }>> = {
  bridal: { cents: 500_000, label: "a typical bridal sale" },
  custom: { cents: CUSTOM_QUOTE_DEFAULT_CENTS, label: "a typical custom piece" },
  repair: { cents: 15_000, label: "a typical repair" },
  appraisal: { cents: ASSUMPTIONS.appraisalFeeCents.likely, label: "a typical appraisal fee" },
  other: { cents: 100_000, label: "a typical sale after a consult" },
};

// ---------------------------------------------------------------------------
// Helpers

const DAY_MS = 86_400_000;
const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const cents = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const iso = (ms: number) => new Date(ms).toISOString();
const round1 = (n: number) => Math.round(n * 10) / 10;
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (share: number) => `${round1(share * 100)}%`;
const sortedUnique = (list: Iterable<string>) => [...new Set(list)].sort();
const shareOf = (part: number, whole: number) => (whole >= APPOINTMENT_MIN_SAMPLE ? round3(part / whole) : null);
const TOO_FEW = "too few to judge";
const timeOf = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

/** An action's id: the same kind and appointment always give the same id. */
export const appointmentActionId = (kind: AppointmentActionKind, key: string) => `apt_${stableDigest(`${kind}\u0000${key}`)}`;

/** Words in a booking's name that say what it is for, tried type by type. Matched whole, never as a pattern. */
const TYPE_WORDS: readonly [AppointmentType, ReadonlySet<string>][] = [
  ["bridal", new Set(["bridal", "engagement", "wedding", "proposal", "bride"])],
  ["custom", new Set(["custom", "design", "bespoke", "cad", "redesign", "remake"])],
  ["repair", new Set(["repair", "repairs", "resize", "resizing", "sizing", "cleaning", "inspection", "dropoff", "drop"])],
  ["appraisal", new Set(["appraisal", "appraisals", "valuation", "evaluation"])],
];
/** The connectors' own kinds (see the Calendly normalizer's appointmentKind), as the desk's types. */
const KIND_TYPES: Readonly<Record<string, AppointmentType>> = { bridal: "bridal", custom_design: "custom", repair: "repair", appraisal: "appraisal" };

/** Every lowercase word of a text, letters and digits only. A scan, never a pattern. */
function words(text: string): string[] {
  const out: string[] = [];
  let word = "";
  for (const ch of `${text.slice(0, 200).toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) word += ch;
    else if (word) {
      out.push(word);
      word = "";
    }
  }
  return out;
}

/** What an appointment is for: the connector's kind when it says, else a word in the type's name, else other. */
export function appointmentType(kind: string | null, title: string | null): AppointmentType {
  if (kind !== null && KIND_TYPES[kind]) return KIND_TYPES[kind]!;
  if (title !== null) {
    const found = new Set(words(title));
    for (const [type, list] of TYPE_WORDS) for (const w of list) if (found.has(w)) return type;
  }
  return "other";
}

const TYPE_WORDS_SHOWN: Readonly<Record<AppointmentType, string>> = { bridal: "bridal", custom: "custom design", repair: "repair", appraisal: "appraisal", other: "general" };
/** The type as words, such as "custom design". */
export const appointmentTypeWords = (type: AppointmentType) => TYPE_WORDS_SHOWN[type];

// ---------------------------------------------------------------------------
// Reading the bookings

/** How a booking ended, or that it is still to come. `rescheduled`: moved to a time not on record. */
export type AppointmentOutcome = "upcoming" | "kept" | "no_show" | "cancelled" | "rescheduled";

/** One booking as it stands now: its latest version, with a Calendly reschedule folded into the booking it became. */
export interface Appointment {
  /** `<source>:<appointment id>`, the booking's own key. */
  key: string;
  appointmentId: string;
  /** The system it was booked through, as the connector names it (Calendly, Acuity Scheduling). */
  system: string;
  /** The connector its events came from (calendly, acuity), as citations name it. */
  source: string;
  type: AppointmentType;
  /** The connector's own kind, such as custom_design or pickup. */
  kind: string | null;
  /** The type's name, when it names no person (the connectors check). */
  title: string | null;
  startAt: string;
  endAt: string | null;
  durationMinutes: number | null;
  /** Calendly's kind of place: in_person, phone, video and so on. */
  location: string | null;
  outcome: AppointmentOutcome;
  /** True when it was moved at least once. */
  rescheduled: boolean;
  /** When it was cancelled or missed, for a no-show or a cancellation. */
  missedAt: string | null;
  /** The keyed customer references the booking names. */
  customerRefs: string[];
  /** The customer it resolves to through identity matching, or null when it names none. */
  customer: string | null;
  eventIds: string[];
}

interface Version {
  event: StoredEvent;
  p: Record<string, unknown>;
  status: "booked" | "canceled" | "no_show";
  startMs: number;
}

const STATUS_OF: Readonly<Record<string, Version["status"]>> = { "appointment.booked": "booked", "appointment.canceled": "canceled", "appointment.no_show": "no_show" };

/**
 * Every booking as it stands at `now`, from its events: each version of one booking (the same source and appointment
 * id) read in the order it came in, the latest standing. A booking whose start time changed between versions (Acuity
 * keeps one id when an appointment is moved) or that names the booking it replaced (Calendly) was rescheduled; a
 * Calendly booking cancelled to be rescheduled is folded into the one that replaced it, so a move counts once.
 * Events whose payload retention cleared with nothing kept, or with no appointment id or start time, are left out.
 */
export function readAppointments(events: readonly StoredEvent[], now: string, customerOf: (ref: string) => string = (r) => r): Appointment[] {
  const nowMs = Date.parse(now);
  const versions = new Map<string, Version[]>();
  for (const raw of events) {
    const e = durableEvent(raw);
    if (payloadGone(e)) continue;
    const status = STATUS_OF[e.type];
    const p = e.payload;
    const id = str(p.appointmentId);
    const startMs = timeOf(p.startAt);
    if (!status || id === null || startMs === null) continue;
    // A version that came in after now isn't read yet.
    if (Date.parse(e.receivedAt) > nowMs) continue;
    const key = `${e.source}:${id}`;
    versions.set(key, [...(versions.get(key) ?? []), { event: e, p, status, startMs }]);
  }
  const RANK = { booked: 0, canceled: 1, no_show: 1 } as const;
  const drafts = new Map<string, Appointment>();
  const replacedBy = new Map<string, string>();
  for (const [key, list] of versions) {
    list.sort((a, b) => a.event.receivedAt.localeCompare(b.event.receivedAt) || a.event.occurredAt.localeCompare(b.event.occurredAt) || RANK[a.status] - RANK[b.status] || a.event.id.localeCompare(b.event.id));
    const last = list.at(-1)!;
    const p = last.p;
    const source = last.event.source;
    const starts = new Set(list.map((v) => v.startMs));
    const replaces = str(p.replacesAppointmentId);
    const replacement = str(p.replacedByAppointmentId);
    const movedAway = last.status === "canceled" && p.rescheduled === true;
    if (movedAway && replacement !== null) replacedBy.set(key, `${source}:${replacement}`);
    const firstCanceled = list.find((v) => v.status === "canceled");
    const missedAt =
      last.status === "no_show"
        ? (str(p.noShowAt) ?? iso(last.startMs))
        : last.status === "canceled"
          ? (str(p.canceledAt) ?? iso(Math.min(last.startMs, Date.parse(firstCanceled!.event.receivedAt))))
          : null;
    const kind = str(p.kind, 40);
    const title = str(p.title, 80);
    const refs = customerRefsOf(p);
    const outcome: AppointmentOutcome =
      last.status === "no_show" ? "no_show" : last.status === "canceled" ? (movedAway ? "rescheduled" : "cancelled") : last.startMs > nowMs ? "upcoming" : "kept";
    drafts.set(key, {
      key,
      appointmentId: str(p.appointmentId)!,
      system: str(p.system, 80) ?? source,
      source,
      type: appointmentType(kind, title),
      kind,
      title,
      startAt: iso(last.startMs),
      endAt: timeOf(p.endAt) === null ? null : iso(timeOf(p.endAt)!),
      durationMinutes: cents(p.durationMinutes),
      location: str(p.location, 40),
      outcome,
      rescheduled: starts.size > 1 || replaces !== null || p.rescheduled === true,
      missedAt,
      customerRefs: refs,
      customer: refs.length ? customerOf(refs[0]!) : null,
      eventIds: sortedUnique(list.map((v) => v.event.id)),
    });
  }
  // A Calendly booking moved to another time is the booking it became: its events go with that one.
  for (const [from, to] of replacedBy) {
    const into = drafts.get(to);
    const old = drafts.get(from);
    if (!into || !old) continue;
    into.rescheduled = true;
    into.eventIds = sortedUnique([...into.eventIds, ...old.eventIds]);
    drafts.delete(from);
  }
  return [...drafts.values()].sort((a, b) => a.startAt.localeCompare(b.startAt) || a.key.localeCompare(b.key));
}

// ---------------------------------------------------------------------------
// What the store knows about each customer

interface Sale {
  saleId: string;
  at: number;
  cents: number;
  customer: string;
  signalId: string;
  eventIds: readonly string[];
}

interface Repair {
  ticketId: string;
  at: string;
  status: string | null;
  customer: string;
}

/** What the store's own records say about the customers, by the customer each resolves to. */
export interface CustomerFacts {
  sales: Map<string, Sale[]>;
  quotes: Map<string, QuoteView[]>;
  repairs: Map<string, Repair[]>;
  /** When the store wrote or called each customer: the answers customer matching keeps. */
  answers: Map<string, number[]>;
  leads: Map<string, Lead[]>;
  /** Customers some record other than a booking names. */
  known: Set<string>;
}

const push = <T>(map: Map<string, T[]>, key: string, item: T) => map.set(key, [...(map.get(key) ?? []), item]);

/** The sales, quotes, repairs, answers and leads of each customer, linked by identity matching. */
export function customerFacts(signals: readonly Signal[], leads: readonly Lead[], now: string, timeZone: string, customerOf: (ref: string) => string): CustomerFacts {
  const nowMs = Date.parse(now);
  const facts: CustomerFacts = { sales: new Map(), quotes: new Map(), repairs: new Map(), answers: new Map(), leads: new Map(), known: new Set() };
  const seenSales = new Set<string>();
  for (const s of signals) {
    const at = Date.parse(s.observedAt);
    if (Number.isNaN(at) || at > nowMs) continue;
    if (s.kind === "sale.customer_purchase") {
      const v = value<{ saleId?: unknown; totalCents?: unknown }>(s);
      const saleId = str(v.saleId) ?? s.subject.id;
      const amount = cents(v.totalCents);
      if (amount === null || seenSales.has(saleId)) continue;
      seenSales.add(saleId);
      const customer = customerOf(s.subject.id);
      push(facts.sales, customer, { saleId, at, cents: amount, customer, signalId: s.id, eventIds: s.derivedFromEventIds });
      facts.known.add(customer);
    } else if (s.kind === "customer.touch") {
      const t = value<CustomerTouch>(s);
      if (t.role !== "answered") continue;
      for (const c of new Set(t.refs.map(customerOf))) push(facts.answers, c, at);
    }
  }
  for (const [, s] of latestBySubject([...signals], ["repair.ticket"])) {
    const v = value<{ ticketId?: unknown; customerId?: unknown }>(s);
    const ref = str(v.customerId);
    if (ref === null || Date.parse(s.observedAt) > nowMs) continue;
    const customer = customerOf(ref);
    push(facts.repairs, customer, { ticketId: str(v.ticketId) ?? s.subject.id, at: s.observedAt, status: null, customer });
    facts.known.add(customer);
  }
  const statuses = latestBySubject([...signals], ["repair.status"]);
  for (const list of facts.repairs.values()) {
    for (const r of list) {
      const st = statuses.get(`repair_ticket:${r.ticketId}`);
      r.status = st ? str(value<{ status?: unknown }>(st).status) : null;
    }
  }
  const today = localDay(nowMs, timeZone);
  for (const q of readQuotes(signals, now, today, (day) => dayBounds(day, timeZone).to).values()) {
    if (q.customerId === null) continue;
    const customer = customerOf(q.customerId);
    push(facts.quotes, customer, q);
    facts.known.add(customer);
  }
  for (const lead of leads) {
    const customer = customerOf(lead.customerRef);
    push(facts.leads, customer, lead);
    if (lead.knownCustomer) facts.known.add(customer);
  }
  return facts;
}

// ---------------------------------------------------------------------------
// Conversion

/** How one kept consult turned out within the conversion window. */
export interface ConsultResult {
  /** A sale or a quote came in within the window. */
  converted: boolean;
  /** The window has closed, or it converted: it can be judged. */
  settled: boolean;
  /** The sales within the window, their total in cents, and the first one's time. */
  saleCents: number;
  sales: Sale[];
  quote: QuoteView | null;
  /** Whole days from the consult to the first sale or quote, when it converted. */
  daysToConvert: number | null;
}

/** What a kept consult led to: the customer's sales and quotes from its start to `conversionDays` after. */
export function consultResult(a: Appointment, facts: CustomerFacts, conversionDays: number, nowMs: number): ConsultResult {
  const start = Date.parse(a.startAt);
  const end = start + conversionDays * DAY_MS;
  const none: ConsultResult = { converted: false, settled: nowMs >= end, saleCents: 0, sales: [], quote: null, daysToConvert: null };
  if (a.customer === null) return none;
  const sales = (facts.sales.get(a.customer) ?? []).filter((s) => s.at >= start && s.at <= end && s.at <= nowMs).sort((x, y) => x.at - y.at);
  const quote =
    (facts.quotes.get(a.customer) ?? [])
      .filter((q) => Date.parse(q.sentAt) >= start && Date.parse(q.sentAt) <= end && Date.parse(q.sentAt) <= nowMs)
      .sort((x, y) => x.sentAt.localeCompare(y.sentAt))[0] ?? null;
  const first = Math.min(sales[0]?.at ?? Infinity, quote ? Date.parse(quote.sentAt) : Infinity);
  const converted = Number.isFinite(first);
  return {
    converted,
    settled: converted || nowMs >= end,
    saleCents: sales.reduce((n, s) => n + s.cents, 0),
    sales,
    quote,
    daysToConvert: converted ? Math.floor((first - start) / DAY_MS) : null,
  };
}

/**
 * For threshold calibration: whole days from each consult kept in [from, to) to the customer's first sale or quote
 * within `linkDays`, for consults that converted. Pure.
 */
export function consultConversionLags(appointments: readonly Appointment[], facts: CustomerFacts, from: string, to: string, linkDays: number, now: string): number[] {
  const [a, b] = [Date.parse(from), Date.parse(to)];
  const nowMs = Date.parse(now);
  return appointments
    .filter((x) => x.outcome === "kept" && Date.parse(x.startAt) >= a && Date.parse(x.startAt) < b)
    .flatMap((x) => {
      const r = consultResult(x, facts, linkDays, nowMs);
      return r.daysToConvert === null ? [] : [r.daysToConvert];
    });
}

// ---------------------------------------------------------------------------
// Periods

export interface OutcomeRow {
  /** Bookings that started in the period: kept, no-shows, cancellations and ones moved to a time not on record. */
  booked: number;
  kept: number;
  noShow: number;
  cancelled: number;
  /** Bookings in the period moved at least once; each also counts as it ended. */
  rescheduled: number;
  /** No-shows over kept and no-shows; null under APPOINTMENT_MIN_SAMPLE. */
  noShowRate: number | null;
  /** Cancellations over bookings; null under APPOINTMENT_MIN_SAMPLE. */
  cancelRate: number | null;
  /** Kept consults whose conversion window has closed, or that converted. */
  settled: number;
  /** Of those, the ones with a sale or a quote within APPOINTMENT_CONVERSION_DAYS. */
  converted: number;
  convertedToSale: number;
  convertedToQuote: number;
  /** Converted over settled; null under APPOINTMENT_MIN_SAMPLE. */
  conversion: number | null;
  /** Kept consults followed by a sale within the window, and the average of those sales; null under APPOINTMENT_MIN_SAMPLE. */
  sales: number;
  saleCents: number;
  averageSaleCents: number | null;
}

export interface AppointmentPeriod extends OutcomeRow {
  label: string;
  fromDay: string;
  toDay: string;
  from: string;
  to: string;
  byType: (OutcomeRow & { type: AppointmentType })[];
  /** By the system the consult was booked through, most bookings first. */
  bySource: (OutcomeRow & { source: string })[];
  citation: Citation;
}

export interface AppointmentTrend {
  booked: { current: number; previous: number; change: number };
  kept: { current: number; previous: number; change: number };
  /** As percentages; change in points. Null when either side is too few to judge. */
  noShowPercent: { current: number | null; previous: number | null; change: number | null };
  conversionPercent: { current: number | null; previous: number | null; change: number | null };
  averageSaleCents: { current: number | null; previous: number | null; change: number | null };
  text: string;
}

export interface AppointmentComparison {
  days: number;
  current: AppointmentPeriod;
  previous: AppointmentPeriod;
  trend: AppointmentTrend;
}

function outcomeRow(list: readonly Appointment[], results: ReadonlyMap<string, ConsultResult>): OutcomeRow {
  const kept = list.filter((a) => a.outcome === "kept");
  const noShow = list.filter((a) => a.outcome === "no_show").length;
  const cancelled = list.filter((a) => a.outcome === "cancelled").length;
  const settled = kept.filter((a) => results.get(a.key)!.settled);
  const converted = settled.filter((a) => results.get(a.key)!.converted);
  const withSale = kept.filter((a) => results.get(a.key)!.sales.length > 0);
  const saleCents = withSale.reduce((n, a) => n + results.get(a.key)!.saleCents, 0);
  return {
    booked: list.length,
    kept: kept.length,
    noShow,
    cancelled,
    rescheduled: list.filter((a) => a.rescheduled).length,
    noShowRate: shareOf(noShow, kept.length + noShow),
    cancelRate: shareOf(cancelled, list.length),
    settled: settled.length,
    converted: converted.length,
    convertedToSale: converted.filter((a) => results.get(a.key)!.sales.length > 0).length,
    convertedToQuote: converted.filter((a) => results.get(a.key)!.quote !== null).length,
    conversion: shareOf(converted.length, settled.length),
    sales: withSale.length,
    saleCents,
    averageSaleCents: withSale.length >= APPOINTMENT_MIN_SAMPLE ? Math.round(saleCents / withSale.length) : null,
  };
}

/** The outcomes of the bookings that started from `fromDay` through `toDay`, up to now. */
export function appointmentPeriod(appointments: readonly Appointment[], results: ReadonlyMap<string, ConsultResult>, fromDay: string, toDay: string, timeZone: string, nowMs: number): AppointmentPeriod {
  const from = dayBounds(fromDay, timeZone).from;
  const end = Math.min(Date.parse(dayBounds(toDay, timeZone).to), nowMs);
  const here = appointments.filter((a) => a.outcome !== "upcoming" && Date.parse(a.startAt) >= Date.parse(from) && Date.parse(a.startAt) < end);
  const byType = APPOINTMENT_TYPES.flatMap((type) => {
    const list = here.filter((a) => a.type === type);
    return list.length ? [{ type, ...outcomeRow(list, results) }] : [];
  });
  const sources = new Map<string, Appointment[]>();
  for (const a of here) push(sources, a.system, a);
  const bySource = [...sources.entries()].map(([source, list]) => ({ source, ...outcomeRow(list, results) })).sort((a, b) => b.booked - a.booked || a.source.localeCompare(b.source));
  return {
    label: `${fromDay} to ${toDay}`,
    fromDay,
    toDay,
    from,
    to: iso(end),
    ...outcomeRow(here, results),
    byType,
    bySource,
    citation: { eventIds: sortedUnique(here.flatMap((a) => a.eventIds)), systems: sortedUnique(here.map((a) => a.source)) },
  };
}

const percent = (share: number | null) => (share === null ? null : round1(share * 100));
const points = (n: number) => `${Math.abs(round1(n))} ${Math.abs(round1(n)) === 1 ? "point" : "points"}`;

function appointmentTrend(current: AppointmentPeriod, previous: AppointmentPeriod, than: string): AppointmentTrend {
  const pair = (c: number | null, p: number | null) => ({ current: c, previous: p, change: c === null || p === null ? null : round1(c - p) });
  const t = {
    booked: { current: current.booked, previous: previous.booked, change: current.booked - previous.booked },
    kept: { current: current.kept, previous: previous.kept, change: current.kept - previous.kept },
    noShowPercent: pair(percent(current.noShowRate), percent(previous.noShowRate)),
    conversionPercent: pair(percent(current.conversion), percent(previous.conversion)),
    averageSaleCents: (() => {
      const [c, p] = [current.averageSaleCents, previous.averageSaleCents];
      return { current: c, previous: p, change: c === null || p === null ? null : c - p };
    })(),
  };
  const parts: string[] = [];
  const count = (label: string, x: { current: number; previous: number; change: number }) =>
    x.change === 0 ? `${label} held at ${x.current}` : `${label} ${x.change > 0 ? "up" : "down"} ${Math.abs(x.change)}, from ${x.previous} to ${x.current}`;
  parts.push(count("bookings", t.booked), count("kept", t.kept));
  const pts = (label: string, x: { current: number | null; previous: number | null; change: number | null }) =>
    x.change === null ? `${label} too few to compare (each side needs ${APPOINTMENT_MIN_SAMPLE})` : x.change === 0 ? `${label} unchanged at ${x.current}%` : `${label} ${x.change > 0 ? "up" : "down"} ${points(x.change)}, from ${x.previous}% to ${x.current}%`;
  parts.push(pts("no-show rate", t.noShowPercent), pts("conversion", t.conversionPercent));
  const s = t.averageSaleCents;
  parts.push(
    s.change === null
      ? "average sale after a consult too few to compare"
      : s.change === 0
        ? `average sale after a consult held at ${dollars(s.current!)}`
        : `average sale after a consult ${s.change > 0 ? "up" : "down"} ${dollars(Math.abs(s.change))}, from ${dollars(s.previous!)} to ${dollars(s.current!)}`,
  );
  return { ...t, text: `Against ${than}: ${parts.join("; ")}.` };
}

// ---------------------------------------------------------------------------
// Upcoming

/** What the store already knows about the person coming in, from its own records. Never their name, address or number. */
export interface AppointmentPrep {
  /** Sales before now: how many, their total and the latest. */
  purchases: { count: number; totalCents: number; lastAt: string | null };
  /** Their latest open quote, if any. */
  openQuote: { quoteId: string; amountCents: number; sentAt: string; expiresOn: string | null } | null;
  /** Their latest open lead (waiting, replied or gone quiet), if any. */
  openLead: { leadId: string; kind: string; status: string } | null;
  /** Their latest repair ticket, if any. */
  pastRepair: { ticketId: string; at: string; status: string | null } | null;
  /** True when they have spent APPOINTMENT_HIGH_VALUE_CENTS or more. */
  highValue: boolean;
}

export interface UpcomingAppointment {
  key: string;
  appointmentId: string;
  system: string;
  /** The connector its events came from, as citations name it. */
  source: string;
  type: AppointmentType;
  title: string | null;
  startAt: string;
  endAt: string | null;
  durationMinutes: number | null;
  location: string | null;
  rescheduled: boolean;
  /** The customer as identity matching knows them, by a keyed reference, or null. */
  customerRef: string | null;
  /** In general terms, as the lead desk says it: a past customer who has spent $X, a known customer, or a new contact. */
  who: string;
  prep: AppointmentPrep;
  text: string;
  eventIds: string[];
}

const OPEN_LEAD = new Set(["waiting", "replied", "gone_quiet"]);

function prepOf(customer: string | null, facts: CustomerFacts, nowMs: number): AppointmentPrep {
  const empty: AppointmentPrep = { purchases: { count: 0, totalCents: 0, lastAt: null }, openQuote: null, openLead: null, pastRepair: null, highValue: false };
  if (customer === null) return empty;
  const sales = (facts.sales.get(customer) ?? []).filter((s) => s.at <= nowMs);
  const total = sales.reduce((n, s) => n + s.cents, 0);
  const quote = (facts.quotes.get(customer) ?? []).filter((q) => q.state === "open").sort((a, b) => b.lastSentAt.localeCompare(a.lastSentAt))[0];
  const lead = (facts.leads.get(customer) ?? []).filter((l) => OPEN_LEAD.has(l.status)).sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt))[0];
  const repair = [...(facts.repairs.get(customer) ?? [])].sort((a, b) => b.at.localeCompare(a.at))[0];
  return {
    purchases: { count: sales.length, totalCents: total, lastAt: sales.length ? iso(Math.max(...sales.map((s) => s.at))) : null },
    openQuote: quote ? { quoteId: quote.quoteId, amountCents: quote.amountCents, sentAt: quote.lastSentAt, expiresOn: quote.expiresOn } : null,
    openLead: lead ? { leadId: lead.id, kind: lead.kind, status: lead.status } : null,
    pastRepair: repair ? { ticketId: repair.ticketId, at: repair.at, status: repair.status } : null,
    highValue: total >= APPOINTMENT_HIGH_VALUE_CENTS,
  };
}

function whoOf(customer: string | null, prep: AppointmentPrep, facts: CustomerFacts): string {
  if (prep.purchases.totalCents > 0) return `a past customer who has spent ${dollars(prep.purchases.totalCents)}`;
  return customer !== null && facts.known.has(customer) ? "a known customer" : "a new contact";
}

const shownTime = (ms: number, timeZone: string) => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms));
  return `${localDay(ms, timeZone)} ${parts}`;
};

function prepText(p: AppointmentPrep, timeZone: string): string {
  const bits: string[] = [];
  if (p.purchases.count) bits.push(`${plural(p.purchases.count, "purchase")} for ${dollars(p.purchases.totalCents)}, the last on ${localDay(Date.parse(p.purchases.lastAt!), timeZone)}`);
  if (p.openQuote) bits.push(`open quote ${p.openQuote.quoteId} for ${dollars(p.openQuote.amountCents)}, sent ${localDay(Date.parse(p.openQuote.sentAt), timeZone)}${p.openQuote.expiresOn ? `, good to ${p.openQuote.expiresOn}` : ""}`);
  if (p.openLead) bits.push(`open ${leadKindWords(p.openLead.kind as Lead["kind"])} lead ${p.openLead.leadId} (${p.openLead.status.replaceAll("_", " ")})`);
  if (p.pastRepair) bits.push(`repair ${p.pastRepair.ticketId} from ${localDay(Date.parse(p.pastRepair.at), timeZone)}${p.pastRepair.status ? ` (${p.pastRepair.status.replaceAll("_", " ")})` : ""}`);
  return bits.length ? `Before they come in: ${bits.join("; ")}.` : "Nothing on record about them yet.";
}

function upcomingOf(a: Appointment, facts: CustomerFacts, nowMs: number, timeZone: string): UpcomingAppointment {
  const prep = prepOf(a.customer, facts, nowMs);
  const who = whoOf(a.customer, prep, facts);
  const what = `${appointmentTypeWords(a.type)} appointment${a.title ? ` ("${a.title}")` : ""}`;
  return {
    key: a.key,
    appointmentId: a.appointmentId,
    system: a.system,
    source: a.source,
    type: a.type,
    title: a.title,
    startAt: a.startAt,
    endAt: a.endAt,
    durationMinutes: a.durationMinutes,
    location: a.location,
    rescheduled: a.rescheduled,
    customerRef: a.customer,
    who,
    prep,
    text: `${shownTime(Date.parse(a.startAt), timeZone)}: ${what} on ${a.system} with ${who}${a.rescheduled ? ", rescheduled" : ""}. ${prepText(prep, timeZone)} {${a.key}}`,
    eventIds: a.eventIds,
  };
}

// ---------------------------------------------------------------------------
// Actions

export const APPOINTMENT_ACTION_KINDS = ["rebook", "follow_up", "prepare"] as const;
export type AppointmentActionKind = (typeof APPOINTMENT_ACTION_KINDS)[number];

/** Something to do about one booking, with its expected value. A suggestion to staff: KaratOS books and sends nothing. */
export interface AppointmentAction {
  /** `apt_` and a digest of its kind and booking, the same every time it is worked out. */
  id: string;
  kind: AppointmentActionKind;
  appointmentKey: string;
  appointmentId: string;
  system: string;
  /** The connector its events came from, as citations name it. */
  source: string;
  type: AppointmentType;
  startAt: string;
  customerRef: string | null;
  why: string;
  nextStep: string;
  baseCents: number;
  baseLabel: string;
  rateName: AppointmentRateName;
  rate: number;
  rateFrom: "store" | "default";
  /** baseCents × rate, rounded to the cent. */
  valueCents: number;
  formula: string;
  /** When it is due: past it, it is overdue. */
  dueAt: string;
  /** Whole days since what it waits on: the miss, the consult, or until it starts (negative). */
  daysWaiting: number;
  /** The custom deal funnel's follow-up for the same customer, when it has one: that one is the one to work, and the money list lists it once. */
  customFunnelFollowUpId: string | null;
  eventIds: string[];
}

export interface AppointmentBase {
  cents: number;
  label: string;
  from: "store" | "default";
}

/** What a consult of each type is worth: the store's average sale after a kept consult of that type, else of any type, else a planning figure. */
export function appointmentBases(appointments: readonly Appointment[], results: ReadonlyMap<string, ConsultResult>, nowMs: number): Record<AppointmentType, AppointmentBase> {
  const since = nowMs - APPOINTMENT_BASE_DAYS * DAY_MS;
  const kept = appointments.filter((a) => a.outcome === "kept" && Date.parse(a.startAt) >= since && results.get(a.key)!.sales.length > 0);
  const avg = (list: readonly Appointment[]) => Math.round(list.reduce((n, a) => n + results.get(a.key)!.saleCents, 0) / list.length);
  const overall = kept.length >= APPOINTMENT_MIN_SAMPLE ? { cents: avg(kept), n: kept.length } : null;
  return Object.fromEntries(
    APPOINTMENT_TYPES.map((type) => {
      const own = kept.filter((a) => a.type === type);
      if (own.length >= APPOINTMENT_MIN_SAMPLE) {
        const c = avg(own);
        return [type, { cents: c, label: `the store's average sale after a kept ${appointmentTypeWords(type)} consult (over ${plural(own.length, "consult")})`, from: "store" }];
      }
      if (overall) return [type, { cents: overall.cents, label: `the store's average sale after a kept consult of any type (over ${plural(overall.n, "consult")})`, from: "store" }];
      const d = APPOINTMENT_DEFAULT_BASES[type];
      return [type, { cents: d.cents, label: `${d.label}, a planning figure until the store has ${APPOINTMENT_MIN_SAMPLE} sales after kept consults`, from: "default" }];
    }),
  ) as Record<AppointmentType, AppointmentBase>;
}

/** The store's own close rate after kept consults, where its settled consults are enough to say, otherwise the planning figures. */
export function appointmentRates(appointments: readonly Appointment[], results: ReadonlyMap<string, ConsultResult>, nowMs: number, quoteClose?: CustomRate): Record<AppointmentRateName, AppointmentRate> {
  const rates: Record<AppointmentRateName, AppointmentRate> = { ...APPOINTMENT_RATES, ...(quoteClose ? { quoteClose: { ...quoteClose } } : {}) };
  const since = nowMs - APPOINTMENT_BASE_DAYS * DAY_MS;
  const settled = appointments.filter((a) => a.outcome === "kept" && Date.parse(a.startAt) >= since && a.customer !== null && results.get(a.key)!.settled);
  if (settled.length >= APPOINTMENT_RATE_MIN) {
    const won = settled.filter((a) => results.get(a.key)!.converted).length;
    rates.consultClose = { rate: round3(won / settled.length), label: `of this store's kept consults led to a sale or a quote (${won} of ${settled.length} settled)`, from: "store" };
  }
  return rates;
}

/** Whole days from a time to now, floored. */
const daysSince = (at: string, nowMs: number) => Math.floor((nowMs - Date.parse(at)) / DAY_MS);

export interface ActionInput {
  appointments: readonly Appointment[];
  results: ReadonlyMap<string, ConsultResult>;
  facts: CustomerFacts;
  bases: Record<AppointmentType, AppointmentBase>;
  rates: Record<AppointmentRateName, AppointmentRate>;
  /** The custom deal funnel's follow-ups, for the cross-reference. */
  customFollowUps: readonly CustomFollowUp[];
  customerOf: (ref: string) => string;
  settings: AppointmentDeskSettings;
  now: string;
  timeZone: string;
}

/**
 * The three action lists as of `now`, highest value first:
 *
 * - rebook: a no-show or a cancellation (not a reschedule) APPOINTMENT_REBOOK_DAYS or more ago, up to
 *   APPOINTMENT_ACTION_STALE_DAYS, whose customer has booked nothing starting later and bought or been quoted nothing
 *   since. Valued at the type's base × consultRebook.
 * - follow_up: a kept consult (not a repair drop-off or a pickup) APPOINTMENT_FOLLOW_UP_DAYS or more ago, up to
 *   APPOINTMENT_ACTION_STALE_DAYS, with no sale, quote, answer from the store or later booking by the customer since
 *   it started. Valued at the type's base × consultClose. One the custom deal funnel also follows up names its
 *   follow-up.
 * - prepare: a consult in the next `upcomingDays` for a customer who has spent APPOINTMENT_HIGH_VALUE_CENTS or more,
 *   or who has an open quote. Valued at the open quote × quoteClose, else the type's base × consultClose.
 *
 * Bookings that name no customer are left out: nothing can say whether they were followed up.
 */
export function appointmentActions(input: ActionInput): { rebook: AppointmentAction[]; followUp: AppointmentAction[]; prepare: AppointmentAction[] } {
  const nowMs = Date.parse(input.now);
  const s = input.settings;
  const tz = input.timeZone;
  const stale = nowMs - APPOINTMENT_ACTION_STALE_DAYS * DAY_MS;
  const funnelBy = new Map<string, CustomFollowUp>();
  for (const f of input.customFollowUps) if (f.customerRef !== null && !funnelBy.has(input.customerOf(f.customerRef))) funnelBy.set(input.customerOf(f.customerRef), f);
  const byCustomer = new Map<string, Appointment[]>();
  for (const a of input.appointments) if (a.customer !== null) push(byCustomer, a.customer, a);
  const make = (
    kind: AppointmentActionKind,
    a: Appointment,
    f: { why: string; nextStep: string; baseCents: number; baseLabel: string; rateName: AppointmentRateName; dueAt: number; daysWaiting: number; funnel: CustomFollowUp | null },
  ): AppointmentAction | null => {
    const r = input.rates[f.rateName];
    const valueCents = Math.round(f.baseCents * r.rate);
    if (valueCents <= 0) return null;
    return {
      id: appointmentActionId(kind, a.key),
      kind,
      appointmentKey: a.key,
      appointmentId: a.appointmentId,
      system: a.system,
      source: a.source,
      type: a.type,
      startAt: a.startAt,
      customerRef: a.customer,
      why: f.why,
      nextStep: f.nextStep,
      baseCents: f.baseCents,
      baseLabel: f.baseLabel,
      rateName: f.rateName,
      rate: r.rate,
      rateFrom: r.from,
      valueCents,
      formula: `${dollars(f.baseCents)} ${f.baseLabel} × ${pctText(r.rate)} (${r.label}) = ${dollars(valueCents)}`,
      dueAt: iso(f.dueAt),
      daysWaiting: f.daysWaiting,
      customFunnelFollowUpId: f.funnel?.id ?? null,
      eventIds: a.eventIds,
    };
  };
  const what = (a: Appointment) => `${appointmentTypeWords(a.type)} appointment${a.title ? ` ("${a.title}")` : ""} on ${a.system}`;
  const rebook: AppointmentAction[] = [];
  const followUp: AppointmentAction[] = [];
  const prepare: AppointmentAction[] = [];
  for (const a of input.appointments) {
    if (a.customer === null) continue;
    const start = Date.parse(a.startAt);
    const theirs = byCustomer.get(a.customer) ?? [];
    const sales = input.facts.sales.get(a.customer) ?? [];
    const quotes = input.facts.quotes.get(a.customer) ?? [];
    const base = input.bases[a.type];
    if (a.outcome === "no_show" || a.outcome === "cancelled") {
      const missed = Date.parse(a.missedAt ?? a.startAt);
      if (nowMs - missed < s.rebookDays * DAY_MS || missed < stale) continue;
      const later = theirs.some((b) => b.key !== a.key && Date.parse(b.startAt) > start);
      const since = Math.min(missed, start);
      const bought = sales.some((x) => x.at >= since) || quotes.some((q) => Date.parse(q.sentAt) >= since);
      if (later || bought) continue;
      const days = daysSince(iso(missed), nowMs);
      const item = make("rebook", a, {
        why: `A ${what(a)} for ${localDay(start, tz)} was ${a.outcome === "no_show" ? "a no-show" : `cancelled on ${localDay(missed, tz)}`}, and they haven't booked again in ${plural(days, "day")}.`,
        nextStep: `Call or message them to find a new time that suits them, and ask whether anything has changed in what they are looking for. KaratOS books and sends nothing.`,
        baseCents: base.cents,
        baseLabel: base.label,
        rateName: "consultRebook",
        dueAt: missed + (s.rebookDays + APPOINTMENT_ACTION_GRACE_DAYS) * DAY_MS,
        daysWaiting: days,
        funnel: null,
      });
      if (item) rebook.push(item);
    } else if (a.outcome === "kept") {
      if (a.type === "repair" || a.kind === "pickup") continue;
      if (nowMs - start < s.followUpDays * DAY_MS || start < stale) continue;
      const answered = (input.facts.answers.get(a.customer) ?? []).some((t) => t >= start);
      const later = theirs.some((b) => b.key !== a.key && Date.parse(b.startAt) > start);
      const bought = sales.some((x) => x.at >= start) || quotes.some((q) => Date.parse(q.sentAt) >= start);
      if (answered || later || bought) continue;
      const days = daysSince(a.startAt, nowMs);
      const funnel = funnelBy.get(a.customer) ?? null;
      const item = make("follow_up", a, {
        why: `A ${what(a)} was kept on ${localDay(start, tz)}, and in ${plural(days, "day")} since there has been no quote, no sale and no word from the store.${funnel ? ` The custom deal funnel also lists this customer (${funnel.id}).` : ""}`,
        nextStep:
          a.type === "bridal" || a.type === "custom"
            ? `Follow up while the consult is fresh: send the designs or stones you showed with a price, or a quote, and offer a time to come back. KaratOS sends nothing.`
            : `Follow up on what they came in about, and offer what you discussed. KaratOS sends nothing.`,
        baseCents: base.cents,
        baseLabel: base.label,
        rateName: "consultClose",
        dueAt: start + (s.followUpDays + APPOINTMENT_ACTION_GRACE_DAYS) * DAY_MS,
        daysWaiting: days,
        funnel,
      });
      if (item) followUp.push(item);
    } else if (a.outcome === "upcoming") {
      if (start - nowMs > s.upcomingDays * DAY_MS) continue;
      const prep = prepOf(a.customer, input.facts, nowMs);
      if (!prep.highValue && !prep.openQuote) continue;
      const funnel = funnelBy.get(a.customer) ?? null;
      const reasons = [prep.highValue ? `they have spent ${dollars(prep.purchases.totalCents)} with the store` : null, prep.openQuote ? `quote ${prep.openQuote.quoteId} for ${dollars(prep.openQuote.amountCents)} is open` : null].filter((x): x is string => x !== null);
      const item = make("prepare", a, {
        why: `A ${what(a)} is booked for ${shownTime(start, tz)}, and ${reasons.join(", and ")}.${funnel ? ` The custom deal funnel lists this customer too (${funnel.id}).` : ""}`,
        nextStep: prep.openQuote
          ? `Have quote ${prep.openQuote.quoteId} and its design ready, with any revision they asked for, and plan how to close it at the visit. KaratOS sends nothing.`
          : `Pull their past purchases and sizes, and have pieces that go with what they own ready before they arrive. KaratOS sends nothing.`,
        baseCents: prep.openQuote ? prep.openQuote.amountCents : base.cents,
        baseLabel: prep.openQuote ? "the open quote" : base.label,
        rateName: prep.openQuote ? "quoteClose" : "consultClose",
        dueAt: start,
        daysWaiting: -Math.ceil((start - nowMs) / DAY_MS),
        funnel,
      });
      if (item) prepare.push(item);
    }
  }
  const byValue = (x: AppointmentAction, y: AppointmentAction) => y.valueCents - x.valueCents || x.dueAt.localeCompare(y.dueAt) || x.id.localeCompare(y.id);
  return { rebook: rebook.sort(byValue), followUp: followUp.sort(byValue), prepare: prepare.sort((x, y) => x.startAt.localeCompare(y.startAt) || x.id.localeCompare(y.id)) };
}

// ---------------------------------------------------------------------------
// The report

export interface AppointmentDesk {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  status: "ok" | "no_data";
  minimumSample: number;
  settings: AppointmentDeskSettings;
  upcoming: { days: number; count: number; byType: Record<AppointmentType, number>; items: UpcomingAppointment[] };
  /** The last 30 store days, today included, against the 30 before. */
  last30: AppointmentComparison;
  /** The last 90 store days, today included, against the 90 before. */
  last90: AppointmentComparison;
  actions: {
    rebook: AppointmentAction[];
    followUp: AppointmentAction[];
    prepare: AppointmentAction[];
    valueCents: { rebook: number; followUp: number; prepare: number };
  };
  rates: Record<AppointmentRateName, AppointmentRate>;
  bases: Record<AppointmentType, AppointmentBase>;
  /** Sentences on what the report could not see: more bookings than were read, or bookings that name no customer. */
  missing: string[];
  notes: string[];
  text: string;
}

export interface AppointmentDeskInput {
  organizationId: string;
  timeZone: string;
  now: string;
  /** Booking events of APPOINTMENT_EVENT_TYPES from APPOINTMENT_HISTORY_DAYS back to the end of the upcoming window. */
  events: readonly StoredEvent[];
  /** True when more booking events were found than were read. */
  truncated?: boolean;
  /** Signals of APPOINTMENT_SIGNAL_KINDS. */
  signals: readonly Signal[];
  /** The lead desk's leads, or an empty list without a lead desk. */
  leads?: readonly Lead[];
  /** The custom deal funnel's follow-ups and quote close rate, or null without a funnel. */
  customFunnel?: { followUps: readonly CustomFollowUp[]; quoteClose?: CustomRate } | null;
  settings?: Partial<AppointmentDeskSettings>;
}

/** The appointment desk as of `now`. Pure: the same input always gives the same report. */
export function buildAppointmentDesk(input: AppointmentDeskInput): AppointmentDesk {
  const settings = appointmentDeskSettings(input.settings);
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const links = customerLinks(input.signals);
  const customerOf = (ref: string) => links.find(ref);
  const appointments = readAppointments(input.events, input.now, customerOf);
  const facts = customerFacts(input.signals, input.leads ?? [], input.now, tz, customerOf);
  const results = new Map(appointments.map((a) => [a.key, consultResult(a, facts, settings.conversionDays, nowMs)] as const));
  const compare = (days: number): AppointmentComparison => {
    const start = addDays(today, -(days - 1));
    const prevStart = addDays(start, -days);
    const current = appointmentPeriod(appointments, results, start, today, tz, nowMs);
    const previous = appointmentPeriod(appointments, results, prevStart, addDays(start, -1), tz, nowMs);
    return { days, current, previous, trend: appointmentTrend(current, previous, `the ${days} days before`) };
  };
  const horizon = nowMs + settings.upcomingDays * DAY_MS;
  const coming = appointments.filter((a) => a.outcome === "upcoming" && Date.parse(a.startAt) <= horizon).map((a) => upcomingOf(a, facts, nowMs, tz));
  const byType = Object.fromEntries(APPOINTMENT_TYPES.map((t) => [t, coming.filter((u) => u.type === t).length])) as Record<AppointmentType, number>;
  const rates = appointmentRates(appointments, results, nowMs, input.customFunnel?.quoteClose);
  const bases = appointmentBases(appointments, results, nowMs);
  const actions = appointmentActions({ appointments, results, facts, bases, rates, customFollowUps: input.customFunnel?.followUps ?? [], customerOf, settings, now: input.now, timeZone: tz });
  const sum = (list: readonly AppointmentAction[]) => list.reduce((n, a) => n + a.valueCents, 0);
  const anonymous = appointments.filter((a) => a.customer === null && Date.parse(a.startAt) >= nowMs - 90 * DAY_MS).length;
  const missing: string[] = [];
  if (input.truncated) missing.push(`More than ${APPOINTMENT_MAX_EVENTS} booking events were found and only the first were read, so the oldest figures may be short.`);
  if (anonymous) missing.push(`${plural(anonymous, "booking")} in the last 90 days ${anonymous === 1 ? "names" : "name"} no customer, so ${anonymous === 1 ? "it isn't" : "they aren't"} linked to sales or quotes or listed to rebook or follow up.`);
  const desk: Omit<AppointmentDesk, "text"> = {
    organizationId: input.organizationId,
    generatedAt: iso(nowMs),
    timeZone: tz,
    status: appointments.length ? "ok" : "no_data",
    minimumSample: APPOINTMENT_MIN_SAMPLE,
    settings,
    upcoming: { days: settings.upcomingDays, count: coming.length, byType, items: coming },
    last30: compare(APPOINTMENT_PERIODS[0]),
    last90: compare(APPOINTMENT_PERIODS[1]),
    actions: { ...actions, valueCents: { rebook: sum(actions.rebook), followUp: sum(actions.followUp), prepare: sum(actions.prepare) } },
    rates,
    bases,
    missing,
    notes: [
      "A booking counts in the period it was for (its start time). Kept means it was neither cancelled nor marked a no-show; the booking systems don't say who walked in.",
      `A kept consult converted when the customer, matched by identity, bought or was sent a quote within ${plural(settings.conversionDays, "day")} (APPOINTMENT_CONVERSION_DAYS) after it started. Conversion counts only consults that converted or whose window has closed.`,
      `Shares and averages need at least ${APPOINTMENT_MIN_SAMPLE} consults behind them; below that they are null and said to be too few to judge.`,
      "Every next step is a suggestion: KaratOS never books, cancels or messages anyone.",
    ],
  };
  return { ...desk, text: appointmentDeskText(desk) };
}

// ---------------------------------------------------------------------------
// Words

function rowText(r: OutcomeRow): string {
  if (r.booked === 0) return "no bookings";
  const parts = [`${plural(r.booked, "booking")}: ${r.kept} kept, ${plural(r.noShow, "no-show")}, ${r.cancelled} cancelled, ${r.rescheduled} rescheduled`];
  parts.push(`no-show rate ${r.noShowRate === null ? TOO_FEW : pctText(r.noShowRate)}`);
  parts.push(`conversion to a sale or quote ${r.conversion === null ? `${TOO_FEW} (${r.settled} settled)` : `${pctText(r.conversion)} (${r.converted} of ${r.settled})`}`);
  parts.push(`average sale after a consult ${r.averageSaleCents === null ? `${TOO_FEW} (${plural(r.sales, "sale")})` : dollars(r.averageSaleCents)}`);
  return parts.join(", ");
}

/** One period in words, saying "too few to judge" for any figure held back for a small sample. */
export function appointmentPeriodText(p: AppointmentPeriod): string {
  return rowText(p);
}

function breakdown(label: string, rows: readonly (OutcomeRow & { key: string })[]): string | null {
  if (!rows.length) return null;
  return `${label}: ${rows
    .map((r) => `${r.key} ${r.booked} booked, ${r.kept} kept, conversion ${r.conversion === null ? TOO_FEW : pctText(r.conversion)}, average sale ${r.averageSaleCents === null ? TOO_FEW : dollars(r.averageSaleCents)}`)
    .join("; ")}.`;
}

/** One action as a line: its why, next step and expected value. */
export function appointmentActionLine(a: AppointmentAction): string {
  return `${a.why} Next: ${a.nextStep} About ${dollars(a.valueCents)} (${a.formula}). {${a.id}}`;
}

const ACTION_HEADS: Readonly<Record<AppointmentActionKind, string>> = {
  rebook: "missed consult to rebook",
  follow_up: "kept consult to follow up",
  prepare: "upcoming consult to prepare for",
};

/** One action list in words, the first `shown` listed. */
export function appointmentActionsText(kind: AppointmentActionKind, list: readonly AppointmentAction[], shown = APPOINTMENT_TEXT_SHOWN): string {
  const head = ACTION_HEADS[kind];
  if (!list.length) return `No ${head.replace("consult", "consults")} right now.`;
  const total = list.reduce((n, a) => n + a.valueCents, 0);
  const lines = [`${plural(list.length, head, head.replace("consult", "consults"))}, about ${dollars(total)} in expected value:`, ...list.slice(0, shown).map((a) => `- ${appointmentActionLine(a)}`)];
  if (list.length > shown) lines.push(`and ${list.length - shown} more.`);
  return lines.join("\n");
}

/** The upcoming list in words. */
export function upcomingText(items: readonly UpcomingAppointment[], days: number, shown = APPOINTMENT_TEXT_SHOWN): string {
  if (!items.length) return `No appointments booked in the next ${plural(days, "day")}.`;
  const lines = [`${plural(items.length, "appointment")} in the next ${plural(days, "day")}:`, ...items.slice(0, shown).map((u) => `- ${u.text}`)];
  if (items.length > shown) lines.push(`and ${items.length - shown} more.`);
  return lines.join("\n");
}

function appointmentDeskText(d: Omit<AppointmentDesk, "text">): string {
  if (d.status === "no_data") return "Appointment desk: no bookings have come in from a booking system yet, so there is nothing to report.";
  const lines: string[] = [upcomingText(d.upcoming.items, d.upcoming.days)];
  for (const c of [d.last30, d.last90]) lines.push(`Consults, last ${c.days} days (${c.current.label}): ${appointmentPeriodText(c.current)}.`, c.trend.text);
  const byType = breakdown("By type, last 90 days", d.last90.current.byType.map((r) => ({ ...r, key: appointmentTypeWords(r.type) })));
  const bySource = breakdown("By booking source, last 90 days", d.last90.current.bySource.map((r) => ({ ...r, key: r.source })));
  if (byType) lines.push(byType);
  if (bySource) lines.push(bySource);
  lines.push(appointmentActionsText("rebook", d.actions.rebook), appointmentActionsText("follow_up", d.actions.followUp), appointmentActionsText("prepare", d.actions.prepare));
  lines.push(...d.missing);
  return lines.join("\n");
}

/** The desk's one line for the last 30 days. */
export function appointmentDeskLine(d: AppointmentDesk): string {
  const p = d.last30.current;
  const todo = d.actions.rebook.length + d.actions.followUp.length;
  return `Consults, last 30 days: ${plural(p.booked, "booking")}, ${p.kept} kept, ${plural(p.noShow, "no-show")}, conversion ${p.conversion === null ? TOO_FEW : pctText(p.conversion)}; ${plural(d.upcoming.count, "appointment")} in the next ${plural(d.upcoming.days, "day")}; ${plural(todo, "consult")} to rebook or follow up, about ${dollars(d.actions.valueCents.rebook + d.actions.valueCents.followUp)}.`;
}

// ---------------------------------------------------------------------------
// The brief, ask and Slack

/** The brief's Today's appointments section: who is coming in on the day, and the top consults to rebook or follow up. */
export interface BriefAppointments {
  /** The day the appointments are for: the morning the brief is read. */
  date: string;
  /** "ok" when bookings have come in, "no_data" when none ever has (a connected, synced booking system with none is a real 0). */
  status: "ok" | "no_data";
  count: number;
  today: UpcomingAppointment[];
  line: string;
  actions: AppointmentAction[];
  actionCount: number;
  actionValueCents: number;
  text: string;
}

/** The desk as the brief shows it for one day's appointments. */
export function briefAppointments(d: AppointmentDesk, day: string): BriefAppointments {
  const today = d.upcoming.items.filter((u) => localDay(Date.parse(u.startAt), d.timeZone) === day);
  const all = [...d.actions.followUp.filter((a) => a.customFunnelFollowUpId === null), ...d.actions.rebook].sort((x, y) => y.valueCents - x.valueCents || x.id.localeCompare(y.id));
  const top = all.slice(0, APPOINTMENT_BRIEF_SHOWN);
  const value = all.reduce((n, a) => n + a.valueCents, 0);
  const shown = today.slice(0, APPOINTMENT_BRIEF_SHOWN);
  const lines = [today.length ? `${plural(today.length, "appointment")} on ${day}:` : `No appointments booked for ${day}.`, ...shown.map((u) => `- ${u.text}`)];
  if (today.length > shown.length) lines.push(`and ${today.length - shown.length} more.`);
  if (d.status === "ok") lines.push(appointmentDeskLine(d));
  if (top.length) lines.push(`To rebook or follow up, about ${dollars(value)} in expected value:`, ...top.map((a) => `- ${appointmentActionLine(a)}`));
  if (all.length > top.length) lines.push(`and ${all.length - top.length} more.`);
  return { date: day, status: d.status, count: today.length, today: shown, line: appointmentDeskLine(d), actions: top, actionCount: all.length, actionValueCents: value, text: lines.join("\n") };
}

/** Single words that make a request about appointments. */
const APPOINTMENT_WORDS: ReadonlySet<string> = new Set(["appointment", "appointments", "appt", "appts", "consult", "consults", "consultation", "consultations", "booking", "bookings", "booked", "noshow", "noshows", "calendar"]);
/** Phrases that do, matched as words over the text with punctuation turned into spaces. */
const APPOINTMENT_PHRASES = ["no show", "no shows", "coming in", "who is coming", "who s coming", "whos coming", "coming today", "coming tomorrow", "showed up", "show up", "in the diary"];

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

/** True when text asks about appointments or consultations ("who's coming in today?", "how do consultations convert?"). */
export function asksAppointments(text: string): boolean {
  const s = spaced(text);
  if (APPOINTMENT_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  return s.split(" ").some((w) => APPOINTMENT_WORDS.has(w));
}

/** True when an appointment question asks who is coming in, so the answer leads with the upcoming list. */
export function asksWhoIsComing(text: string): boolean {
  const s = spaced(text);
  return ["coming", "today", "tomorrow", "this week", "upcoming", "next", "booked in", "schedule", "scheduled", "prepare", "prep"].some((w) => s.includes(` ${w} `));
}

/** Days after a kept consult threshold calibration looks for the sale or quote that followed it. */
export const APPOINTMENT_CALIBRATION_LINK_DAYS = 90;

/**
 * For threshold calibration: whole days from each consult kept in [from, to) to the customer's first sale or quote
 * within APPOINTMENT_CALIBRATION_LINK_DAYS, worked out from the booking events and the signals (sales, quotes and
 * identity links). Pure.
 */
export function appointmentConversionLags(events: readonly StoredEvent[], signals: readonly Signal[], from: string, to: string, now: string, timeZone: string): number[] {
  const links = customerLinks(signals);
  const customerOf = (ref: string) => links.find(ref);
  const appointments = readAppointments(events, now, customerOf);
  return consultConversionLags(appointments, customerFacts(signals, [], now, timeZone, customerOf), from, to, APPOINTMENT_CALIBRATION_LINK_DAYS, now);
}
