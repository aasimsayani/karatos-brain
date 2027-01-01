import type { Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, cite, dayBounds, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { customerLinks } from "./departments/customer-match.js";
import { REPAIR_FOLLOW_UP_RULE, REPAIR_PICKUP_REMINDER_DAYS, REPAIR_UNCLAIMED_DAYS } from "./departments/repairs.js";
import type { PaceRead } from "./sales-pace.js";

/**
 * The repair desk: repairs are a jeweler's steadiest traffic and a big source of later sales. From the repair tickets the
 * connectors already bring in (a point-of-sale or repair form's `repair.received` and `repair.status_changed`, and
 * RepairShopr's `repair.ticket_updated` with its `repair.invoice_updated`) and the store's own sales:
 *
 * - Open jobs by stage, each with its age, promised date and whether it is late (open past its promised day by more than
 *   REPAIR_LATE_GRACE_DAYS), and the count and value of the late ones.
 * - Turnaround: the median and 90th percentile days from intake to finished, by job type (sizing, prongs, stone setting,
 *   chain, clasp, watch, engraving, plating, polishing), over the last 30 and 90 days against the period before, and the
 *   share finished on time against the promised date.
 * - Pickups waiting: finished jobs not picked up, with the balance due, days waiting and the value waiting, each with the
 *   step the follow-up rule (repairs.follow-up) takes at the store's REPAIR_PICKUP_REMINDER_DAYS and REPAIR_UNCLAIMED_DAYS
 *   and a link to its recommendation when it raised one; the desk never words a reminder of its own.
 * - Revenue: repair revenue and the average ticket by job type over the same periods, at pickup.
 * - Repair to sale: the share of repair customers who bought within 90 days of a pickup, and what they spent, against
 *   repair customers overall; the job types that convert best; and how many repair customers never bought, with the
 *   audience segment that lists them.
 *
 * A job's type comes from the type its system reports (a POS's workType, RepairShopr's problem type) or a plain word scan
 * of the job's type field (`work`). Its item description, subject, comments and notes are never read. Counts, days and
 * dollars only; a customer is a keyed reference, used to match their later purchases and never shown. Read-only: KaratOS
 * changes no ticket and sends nothing (RepairShopr's ticket writes are declared behind the write gate and turned down).
 * See docs/repair-desk.md.
 */

const DAY_MS = 86_400_000;
const CITED = 20;

// ---------------------------------------------------------------------------
// Settings

/** REPAIR_LATE_GRACE_DAYS: days past its promised day an open job may run before it counts as late. */
export const REPAIR_LATE_GRACE_DAYS = 0;
export const REPAIR_LATE_GRACE_DAYS_RANGE = { min: 0, max: 30 } as const;
/** The periods turnaround and revenue are read over, each against the period before. */
export const REPAIR_PERIODS = [30, 90] as const;
/** Days after a pickup within which the same customer's purchase counts as repair to sale. */
export const REPAIR_SALE_WINDOW_DAYS = 90;
/** Days of pickups (ending REPAIR_SALE_WINDOW_DAYS ago, so each has had its whole window) repair to sale is read from. */
export const REPAIR_SALE_COHORT_DAYS = 365;
/** Customers a job type needs in the cohort before its conversion is judged. */
export const REPAIR_SALE_MIN_CUSTOMERS = 3;
/** Days of repair tickets and sales read. */
export const REPAIR_HISTORY_DAYS = 730;
/** The most events of each kind read. */
export const REPAIR_MAX_EVENTS = 50_000;
/** Jobs shown in the text and the brief. */
export const REPAIR_TEXT_SHOWN = 5;
/** The money list's pickups (largest balances first) and late jobs (largest value first). */
export const REPAIR_MONEY_PICKUPS = 5;
export const REPAIR_MONEY_LATE = 10;

/** The events the desk reads: repair tickets from point-of-sale exports and forms, and RepairShopr's tickets and invoices. */
export const REPAIR_EVENT_TYPES = ["repair.received", "repair.status_changed", "repair.ticket_updated", "repair.invoice_updated"] as const;
export const REPAIR_SALE_TYPES = ["sale.completed"] as const;
/** The identity signals that match a repair customer to their purchases. */
export const REPAIR_SIGNAL_KINDS = ["customer.identity", "customer.touch"] as const;
/** The audience segment of repair customers who never bought. */
export const REPAIR_AUDIENCE_SEGMENT = "repair_never_bought";

export interface RepairDeskSettings {
  /** REPAIR_LATE_GRACE_DAYS. */
  lateGraceDays: number;
  /** REPAIR_PICKUP_REMINDER_DAYS, the follow-up rule's. */
  reminderDays: number;
  /** REPAIR_UNCLAIMED_DAYS, the follow-up rule's. */
  unclaimedDays: number;
}

/** Settings checked: whole days, the grace within REPAIR_LATE_GRACE_DAYS_RANGE and the pickup limits as the follow-up rule takes them. */
export function repairDeskSettings(settings: Partial<RepairDeskSettings> = {}): RepairDeskSettings {
  const lateGraceDays = settings.lateGraceDays ?? REPAIR_LATE_GRACE_DAYS;
  const reminderDays = settings.reminderDays ?? REPAIR_PICKUP_REMINDER_DAYS;
  const unclaimedDays = settings.unclaimedDays ?? REPAIR_UNCLAIMED_DAYS;
  if (!Number.isInteger(lateGraceDays) || lateGraceDays < REPAIR_LATE_GRACE_DAYS_RANGE.min || lateGraceDays > REPAIR_LATE_GRACE_DAYS_RANGE.max) {
    throw new RangeError(`lateGraceDays must be a whole number of days from ${REPAIR_LATE_GRACE_DAYS_RANGE.min} to ${REPAIR_LATE_GRACE_DAYS_RANGE.max}`);
  }
  if (!Number.isInteger(reminderDays) || reminderDays < 1) throw new RangeError("reminderDays must be a whole number of days, 1 or more");
  if (!Number.isInteger(unclaimedDays) || unclaimedDays <= reminderDays) throw new RangeError("unclaimedDays must be a whole number of days, more than reminderDays");
  return { lateGraceDays, reminderDays, unclaimedDays };
}

// ---------------------------------------------------------------------------
// Job types and stages, by plain word scans (never a pattern)

export const REPAIR_JOB_TYPES = ["watch", "sizing", "prong", "stone_setting", "chain", "clasp", "engraving", "plating", "polishing", "other"] as const;
export type RepairJobType = (typeof REPAIR_JOB_TYPES)[number];

export const REPAIR_JOB_TYPE_WORDS: Readonly<Record<RepairJobType, string>> = {
  watch: "watch",
  sizing: "sizing",
  prong: "prongs and retipping",
  stone_setting: "stone setting",
  chain: "chain",
  clasp: "clasp",
  engraving: "engraving",
  plating: "plating",
  polishing: "polishing and cleaning",
  other: "other",
};

/** Words and two-word phrases for each type, tried in REPAIR_JOB_TYPES' order, so "watch band" is a watch and "ring sizing" sizing. */
const TYPE_WORDS: Readonly<Record<Exclude<RepairJobType, "other">, readonly string[]>> = {
  watch: ["watch", "watches", "battery", "batteries", "crystal", "crown", "movement", "overhaul", "strap", "bracelet pins"],
  sizing: ["size", "sizes", "sizing", "sized", "resize", "resized", "resizing", "sizer", "size up", "size down"],
  prong: ["prong", "prongs", "retip", "retips", "retipping", "retipped", "re tip"],
  stone_setting: ["setting", "stone", "stones", "reset", "remount", "mounting", "tighten", "set stone", "stone set"],
  chain: ["chain", "chains", "necklace", "link", "links", "solder"],
  clasp: ["clasp", "clasps", "lobster", "catch"],
  engraving: ["engrave", "engraving", "engraved"],
  plating: ["rhodium", "plating", "plate", "replate", "replating", "dip"],
  polishing: ["polish", "polishing", "clean", "cleaning", "refinish", "refinishing", "buff"],
};

/** Text as lowercase words of letters and digits, at most 200 characters read. */
export function repairWords(text: string): string[] {
  const words: string[] = [];
  let word = "";
  for (const ch of `${text.slice(0, 200).toLowerCase()} `) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) word += ch;
    else if (ch === "'" || ch === "\u2019") continue;
    else if (word) {
      words.push(word);
      word = "";
    }
  }
  return words;
}

function hasAny(words: readonly string[], phrases: readonly string[]): boolean {
  const joined = ` ${words.join(" ")} `;
  return phrases.some((p) => joined.includes(` ${p} `));
}

/** The job type a text names, or null when it names none. */
export function jobTypeOf(text: string | null): Exclude<RepairJobType, "other"> | null {
  if (!text) return null;
  const words = repairWords(text);
  for (const type of REPAIR_JOB_TYPES) if (type !== "other" && hasAny(words, TYPE_WORDS[type])) return type;
  return null;
}

/** A job's type: from the type its system reports, else a word scan of its type field, else other. */
export function classifyJob(reported: string | null, typeField: string | null): { type: RepairJobType; typeFrom: "reported" | "type_field" | "none" } {
  const fromReported = jobTypeOf(reported);
  if (fromReported) return { type: fromReported, typeFrom: "reported" };
  const fromField = jobTypeOf(typeField);
  if (fromField) return { type: fromField, typeFrom: "type_field" };
  return { type: "other", typeFrom: "none" };
}

export const REPAIR_STAGES = ["received", "at_bench", "sent_out", "waiting", "ready", "picked_up", "cancelled"] as const;
export type RepairStage = (typeof REPAIR_STAGES)[number];
export const REPAIR_OPEN_STAGES: readonly RepairStage[] = ["received", "at_bench", "sent_out", "waiting"];

export const REPAIR_STAGE_WORDS: Readonly<Record<RepairStage, string>> = {
  received: "received",
  at_bench: "at the bench",
  sent_out: "sent out",
  waiting: "waiting on parts or the customer",
  ready: "ready for pickup",
  picked_up: "picked up",
  cancelled: "cancelled",
};

/** A ticket system's status words to a stage, tried in this order. */
const STATUS_WORDS: readonly [RepairStage, readonly string[]][] = [
  ["cancelled", ["cancelled", "canceled", "cancel", "void", "voided", "declined"]],
  ["picked_up", ["picked up", "pickedup", "picked", "collected", "delivered", "closed"]],
  ["ready", ["ready", "resolved", "invoiced", "complete", "completed", "done", "finished", "repaired"]],
  ["sent_out", ["sent out", "sent", "vendor", "outsourced", "outside"]],
  ["waiting", ["waiting", "awaiting", "parts", "hold", "approval"]],
  ["at_bench", ["progress", "bench", "working", "repairing", "in shop"]],
  ["received", ["new", "received", "intake", "scheduled", "open", "checked in"]],
];

/** The stage a status names, or null when it names none of them. */
export function repairStageOf(status: string | null): RepairStage | null {
  if (!status) return null;
  const words = repairWords(status);
  // A department status (at_bench, sent_out, picked_up) reads as itself.
  const exact = words.join("_");
  if ((REPAIR_STAGES as readonly string[]).includes(exact)) return exact as RepairStage;
  for (const [stage, phrases] of STATUS_WORDS) if (hasAny(words, phrases)) return stage;
  return null;
}

// ---------------------------------------------------------------------------
// Jobs

/** One repair job as the desk reads it from its ticket's events. */
export interface RepairJob {
  ticketId: string;
  /** The ticket's number as its system shows it, or null. */
  number: string | null;
  /** The system the ticket came from. */
  system: string;
  /** The keyed customer reference the ticket names, or null. */
  customerRef: string | null;
  type: RepairJobType;
  typeFrom: "reported" | "type_field" | "none";
  stage: RepairStage;
  /** True when the system's status named no stage the desk knows: counted as at the bench. */
  unknownStatus: boolean;
  receivedAt: string;
  /** When it first reached ready (or picked up), or null. */
  finishedAt: string | null;
  pickedUpAt: string | null;
  /** The store day it was promised by, or null. */
  promisedDay: string | null;
  /** What the job is worth: the estimate, or the invoice's amount before tax; null when neither is known. */
  valueCents: number | null;
  /** What the customer still owes at pickup: the estimate, or an unpaid invoice's total; 0 once paid; null when not known. */
  balanceDueCents: number | null;
  eventIds: string[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const dayOf = (v: unknown): string | null => {
  const s = str(v);
  return s && s.length >= 10 && !Number.isNaN(Date.parse(`${s.slice(0, 10)}T00:00:00Z`)) ? s.slice(0, 10) : null;
};
const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const byTime = (a: StoredEvent, b: StoredEvent) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

interface Draft {
  ticketId: string;
  number: string | null;
  system: string;
  customerRef: string | null;
  reported: string | null;
  typeField: string | null;
  stage: RepairStage | null;
  unknownStatus: boolean;
  receivedAt: number | null;
  finishedAt: number | null;
  pickedUpAt: number | null;
  promisedDay: string | null;
  estimateCents: number | null;
  eventIds: string[];
}

interface Invoice {
  ticketId: string;
  subtotalCents: number | null;
  totalCents: number | null;
  paid: boolean;
  /** When it was first seen paid. */
  paidAt: number | null;
  eventId: string;
}

/**
 * Every job in the events, each ticket's versions read in time order: the stage it is in now, when it came in, first
 * finished and was picked up, its promise and its value. A point-of-sale ticket is dated by its events; a RepairShopr
 * ticket by when it was opened and by each version's change, and it counts as picked up once finished with its invoice
 * paid (at the later of the two), or when its status says so. Pure.
 */
export function readRepairJobs(events: readonly StoredEvent[]): RepairJob[] {
  const drafts = new Map<string, Draft>();
  const invoices = new Map<string, Invoice>();
  const draft = (ticketId: string, system: string): Draft => {
    let d = drafts.get(ticketId);
    if (!d) {
      d = { ticketId, number: null, system, customerRef: null, reported: null, typeField: null, stage: null, unknownStatus: false, receivedAt: null, finishedAt: null, pickedUpAt: null, promisedDay: null, estimateCents: null, eventIds: [] };
      drafts.set(ticketId, d);
    }
    return d;
  };
  const move = (d: Draft, stage: RepairStage, at: number) => {
    d.stage = stage;
    if ((stage === "ready" || stage === "picked_up") && d.finishedAt === null) d.finishedAt = at;
    if (stage === "picked_up" && d.pickedUpAt === null) d.pickedUpAt = at;
  };
  for (const raw of [...events].sort(byTime)) {
    if (payloadGone(raw)) continue;
    const e = durableEvent(raw);
    const p = e.payload as Record<string, unknown>;
    const at = Date.parse(e.occurredAt);
    const ticketId = str(p.ticketId);
    if (Number.isNaN(at) || !ticketId) continue;
    if (e.type === "repair.invoice_updated") {
      const paid = p.paid === true || p.verifiedPaid === true || p.techMarkedPaid === true;
      const before = invoices.get(ticketId);
      invoices.set(ticketId, { ticketId, subtotalCents: nonNegInt(p.subtotalCents), totalCents: nonNegInt(p.totalCents), paid, paidAt: paid ? (before?.paidAt ?? at) : null, eventId: e.id });
      continue;
    }
    const d = draft(ticketId, e.type === "repair.ticket_updated" ? (str(p.system) ?? "RepairShopr") : e.source);
    d.eventIds.push(e.id);
    if (e.type === "repair.received") {
      d.receivedAt ??= at;
      d.customerRef = str(p.customerId) ?? d.customerRef;
      d.reported = str(p.workType) ?? d.reported;
      d.typeField = str(p.work) ?? d.typeField;
      d.promisedDay = dayOf(p.promisedBy) ?? d.promisedDay;
      d.estimateCents = nonNegInt(p.estimateCents) ?? d.estimateCents;
      if (d.stage === null) d.stage = "received";
    } else if (e.type === "repair.status_changed") {
      d.receivedAt ??= at;
      const stage = repairStageOf(str(p.status));
      if (stage) move(d, stage, at);
    } else if (e.type === "repair.ticket_updated") {
      const opened = Date.parse(str(p.openedAt) ?? "");
      d.receivedAt = Math.min(d.receivedAt ?? at, Number.isNaN(opened) ? at : opened);
      d.number = str(p.number) ?? d.number;
      d.customerRef = str(p.customerId) ?? d.customerRef;
      d.reported = str(p.problemType) ?? d.reported;
      d.promisedDay = dayOf(p.dueDate) ?? d.promisedDay;
      const stage = repairStageOf(str(p.status));
      d.unknownStatus = stage === null;
      move(d, stage ?? "at_bench", at);
    }
  }
  const jobs: RepairJob[] = [];
  for (const d of drafts.values()) {
    if (d.receivedAt === null || d.stage === null) continue;
    const invoice = invoices.get(d.ticketId);
    // A finished RepairShopr job whose invoice is paid has been picked up: at the later of the two.
    if (invoice?.paid && d.finishedAt !== null && d.pickedUpAt === null && d.stage !== "cancelled") {
      d.pickedUpAt = Math.max(d.finishedAt, invoice.paidAt ?? d.finishedAt);
      d.stage = "picked_up";
    }
    const valueCents = d.estimateCents ?? invoice?.subtotalCents ?? invoice?.totalCents ?? null;
    const balanceDueCents = d.estimateCents !== null ? d.estimateCents : invoice ? (invoice.paid ? 0 : invoice.totalCents) : null;
    const { type, typeFrom } = classifyJob(d.reported, d.typeField);
    jobs.push({
      ticketId: d.ticketId,
      number: d.number,
      system: d.system,
      customerRef: d.customerRef,
      type,
      typeFrom,
      stage: d.stage,
      unknownStatus: d.unknownStatus,
      receivedAt: iso(d.receivedAt),
      finishedAt: d.finishedAt === null ? null : iso(Math.max(d.finishedAt, d.receivedAt)),
      pickedUpAt: d.pickedUpAt === null ? null : iso(Math.max(d.pickedUpAt, d.receivedAt)),
      promisedDay: d.promisedDay,
      valueCents,
      balanceDueCents,
      eventIds: [...d.eventIds, ...(invoice ? [invoice.eventId] : [])],
    });
  }
  return jobs.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.ticketId.localeCompare(b.ticketId));
}

/** When each job was finished and picked up, for money list results: a late job completing, a pickup. Pure. */
export function repairMilestones(events: readonly StoredEvent[]): { ticketId: string; system: string; finishedAt: number | null; pickedUpAt: number | null; valueCents: number | null; eventIds: string[] }[] {
  return readRepairJobs(events).map((j) => ({
    ticketId: j.ticketId,
    system: j.system,
    finishedAt: j.finishedAt === null ? null : Date.parse(j.finishedAt),
    pickedUpAt: j.pickedUpAt === null ? null : Date.parse(j.pickedUpAt),
    valueCents: j.valueCents,
    eventIds: j.eventIds,
  }));
}

// ---------------------------------------------------------------------------
// Figures

/** The median of sorted numbers (the mean of the middle two when even), to one place. */
export function medianOf(sorted: readonly number[]): number | null {
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  const m = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(m * 10) / 10;
}

/** The 90th percentile of sorted numbers, nearest rank, to one place. */
export function p90Of(sorted: readonly number[]): number | null {
  if (!sorted.length) return null;
  return Math.round(sorted[Math.ceil(0.9 * sorted.length) - 1]! * 10) / 10;
}

const daysOf = (fromIso: string, toIso: string) => (Date.parse(toIso) - Date.parse(fromIso)) / DAY_MS;

export interface RepairOpenJob {
  ticketId: string;
  number: string | null;
  system: string;
  /** The keyed customer reference on the ticket, for the money list; taken off in answers (repairsWithoutCustomers). */
  customerRef: string | null;
  type: RepairJobType;
  stage: RepairStage;
  receivedAt: string;
  /** Whole days since it came in. */
  ageDays: number;
  promisedDay: string | null;
  /** Calendar days past its promised day (negative before it); null without a promise. */
  daysPastPromise: number | null;
  /** Open past its promised day by more than REPAIR_LATE_GRACE_DAYS. */
  late: boolean;
  valueCents: number | null;
  eventIds: string[];
}

export interface RepairStageGroup {
  stage: RepairStage;
  count: number;
  late: number;
  valueCents: number;
  /** Oldest first. */
  jobs: RepairOpenJob[];
}

export interface RepairTurnaroundRow {
  type: RepairJobType;
  finished: number;
  medianDays: number | null;
  p90Days: number | null;
  /** Finished on or before the promised day (plus the grace), of those with a promise; null with none. */
  onTimeRate: number | null;
}

export interface RepairTurnaroundPeriod {
  days: number;
  fromDay: string;
  toDay: string;
  finished: number;
  medianDays: number | null;
  p90Days: number | null;
  onTime: { judged: number; onTime: number; rate: number | null };
  byType: RepairTurnaroundRow[];
  previous: { fromDay: string; toDay: string; finished: number; medianDays: number | null; p90Days: number | null; onTimeRate: number | null };
  citation: Citation;
}

export interface RepairPickup {
  ticketId: string;
  number: string | null;
  system: string;
  /** The keyed customer reference on the ticket, for the money list; taken off in answers (repairsWithoutCustomers). */
  customerRef: string | null;
  type: RepairJobType;
  finishedAt: string;
  /** Whole days since it was finished. */
  daysWaiting: number;
  /** What is still owed at pickup; null when not known. */
  balanceDueCents: number | null;
  /**
   * The follow-up rule's step at the store's limits: a reminder from REPAIR_PICKUP_REMINDER_DAYS, a final notice from
   * REPAIR_UNCLAIMED_DAYS, or none yet; and the recommendation it raised for this ticket, when there is one.
   */
  followUp: { rule: string; step: "reminder" | "final_notice" | null; recommendationId: string | null };
  eventIds: string[];
}

export interface RepairRevenueRow {
  type: RepairJobType;
  jobs: number;
  revenueCents: number;
  averageCents: number | null;
}

export interface RepairRevenuePeriod {
  days: number;
  fromDay: string;
  toDay: string;
  /** Jobs picked up in the period with a known value, and what they came to. */
  jobs: number;
  revenueCents: number;
  averageCents: number | null;
  /** Jobs picked up in the period whose value isn't known, so they aren't in the revenue. */
  valueUnknown: number;
  byType: RepairRevenueRow[];
  previous: { fromDay: string; toDay: string; jobs: number; revenueCents: number; averageCents: number | null };
  citation: Citation;
}

export interface RepairSaleRow {
  type: RepairJobType;
  customers: number;
  bought: number;
  /** null under REPAIR_SALE_MIN_CUSTOMERS customers: too few to judge. */
  rate: number | null;
}

export interface RepairToSale {
  windowDays: number;
  /** Pickups from this day to this day: each has had its whole window. */
  fromDay: string;
  toDay: string;
  /** Repair customers with a pickup in the cohort, those who bought within the window after one, and what they spent. */
  customers: number;
  bought: number;
  rate: number | null;
  revenueCents: number;
  /** Every repair customer the desk knows, and how many have ever bought from the store. */
  overall: { customers: number; bought: number; rate: number | null };
  byType: RepairSaleRow[];
  /** The job types that convert best, with enough customers to judge. */
  bestTypes: RepairJobType[];
  /** Repair customers with no purchase at all, and the audience segment that lists them for a campaign. */
  neverBought: { count: number; audience: { segmentId: string; path: string } };
  /** Tickets with no customer on them, which can't be followed. */
  withoutCustomer: number;
  citation: Citation;
}

export interface RepairDesk {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  status: "ok" | "no_data";
  settings: RepairDeskSettings;
  open: { count: number; valueCents: number; late: { count: number; valueCents: number; valueUnknown: number }; byStage: RepairStageGroup[] };
  turnaround: { last30: RepairTurnaroundPeriod; last90: RepairTurnaroundPeriod };
  pickups: { count: number; valueWaitingCents: number; balanceUnknown: number; reminders: number; finalNotices: number; items: RepairPickup[] };
  revenue: { last30: RepairRevenuePeriod; last90: RepairRevenuePeriod };
  repairToSale: RepairToSale;
  missing: string[];
  notes: string[];
  text: string;
}

export interface RepairDeskInput {
  organizationId: string;
  timeZone: string;
  now: string;
  /** REPAIR_EVENT_TYPES over REPAIR_HISTORY_DAYS. */
  repairs: PaceRead;
  /** Completed sales over REPAIR_HISTORY_DAYS. */
  sales: PaceRead;
  /** Signals of REPAIR_SIGNAL_KINDS. */
  signals: readonly Signal[];
  /** The follow-up rule's recommendations (their ids), for the pickups it raised. */
  recommendations?: readonly { id: string; createdAt: string }[];
  settings?: Partial<RepairDeskSettings>;
}

const citeJobs = (jobs: readonly { eventIds: readonly string[]; system: string }[]): Citation => ({
  eventIds: [...new Set(jobs.flatMap((j) => j.eventIds))].slice(0, CITED),
  systems: [...new Set(jobs.map((j) => j.system))].sort(),
});

/** The period [from, to) of `days` store days ending today, and the one before it. */
function periodBounds(days: number, today: string, tz: string) {
  const fromDay = addDays(today, -(days - 1));
  const prevFromDay = addDays(today, -(2 * days - 1));
  return {
    fromDay,
    prevFromDay,
    prevToDay: addDays(fromDay, -1),
    from: Date.parse(dayBounds(fromDay, tz).from),
    prevFrom: Date.parse(dayBounds(prevFromDay, tz).from),
  };
}

/** Whether a finished job was on time: finished on a store day no later than its promise plus the grace. Null without a promise. */
function onTime(j: RepairJob, tz: string, graceDays: number): boolean | null {
  if (j.promisedDay === null || j.finishedAt === null) return null;
  return localDay(Date.parse(j.finishedAt), tz) <= addDays(j.promisedDay, graceDays);
}

function turnaroundOf(jobs: readonly RepairJob[], tz: string, graceDays: number) {
  const days = jobs.map((j) => daysOf(j.receivedAt, j.finishedAt!)).sort((a, b) => a - b);
  const judged = jobs.map((j) => onTime(j, tz, graceDays)).filter((x): x is boolean => x !== null);
  const kept = judged.filter(Boolean).length;
  return { finished: jobs.length, medianDays: medianOf(days), p90Days: p90Of(days), onTime: { judged: judged.length, onTime: kept, rate: judged.length ? Math.round((kept / judged.length) * 1000) / 1000 : null } };
}

function turnaroundPeriod(days: number, today: string, tz: string, nowMs: number, jobs: readonly RepairJob[], graceDays: number): RepairTurnaroundPeriod {
  const b = periodBounds(days, today, tz);
  const finishedIn = (from: number, to: number) => jobs.filter((j) => j.finishedAt !== null && Date.parse(j.finishedAt) >= from && Date.parse(j.finishedAt) < to);
  const mine = finishedIn(b.from, nowMs + 1);
  const prev = turnaroundOf(finishedIn(b.prevFrom, b.from), tz, graceDays);
  const all = turnaroundOf(mine, tz, graceDays);
  const byType = REPAIR_JOB_TYPES.flatMap((type) => {
    const of = mine.filter((j) => j.type === type);
    if (!of.length) return [];
    const t = turnaroundOf(of, tz, graceDays);
    return [{ type, finished: t.finished, medianDays: t.medianDays, p90Days: t.p90Days, onTimeRate: t.onTime.rate }];
  });
  return {
    days,
    fromDay: b.fromDay,
    toDay: today,
    ...all,
    byType,
    previous: { fromDay: b.prevFromDay, toDay: b.prevToDay, finished: prev.finished, medianDays: prev.medianDays, p90Days: prev.p90Days, onTimeRate: prev.onTime.rate },
    citation: citeJobs(mine),
  };
}

function revenueOf(jobs: readonly RepairJob[]) {
  const known = jobs.filter((j) => j.valueCents !== null);
  const revenueCents = known.reduce((n, j) => n + j.valueCents!, 0);
  return { jobs: known.length, revenueCents, averageCents: known.length ? Math.round(revenueCents / known.length) : null, valueUnknown: jobs.length - known.length };
}

function revenuePeriod(days: number, today: string, tz: string, nowMs: number, jobs: readonly RepairJob[]): RepairRevenuePeriod {
  const b = periodBounds(days, today, tz);
  const pickedIn = (from: number, to: number) => jobs.filter((j) => j.pickedUpAt !== null && Date.parse(j.pickedUpAt) >= from && Date.parse(j.pickedUpAt) < to);
  const mine = pickedIn(b.from, nowMs + 1);
  const prev = revenueOf(pickedIn(b.prevFrom, b.from));
  const byType = REPAIR_JOB_TYPES.flatMap((type) => {
    const of = mine.filter((j) => j.type === type);
    if (!of.length) return [];
    const r = revenueOf(of);
    return [{ type, jobs: r.jobs, revenueCents: r.revenueCents, averageCents: r.averageCents }];
  });
  return { days, fromDay: b.fromDay, toDay: today, ...revenueOf(mine), byType, previous: { fromDay: b.prevFromDay, toDay: b.prevToDay, jobs: prev.jobs, revenueCents: prev.revenueCents, averageCents: prev.averageCents }, citation: citeJobs(mine) };
}

interface Sale {
  id: string;
  at: number;
  customer: string;
  totalCents: number;
}

function readSales(events: readonly StoredEvent[], customerOf: (ref: string) => string): Sale[] {
  const out = new Map<string, Sale>();
  for (const raw of events) {
    if (raw.type !== "sale.completed" || payloadGone(raw)) continue;
    const e = durableEvent(raw);
    const p = e.payload as Record<string, unknown>;
    const ref = str(p.customerId);
    const at = Date.parse(e.occurredAt);
    if (!ref || Number.isNaN(at)) continue;
    const id = str(p.saleId) ?? e.id;
    // A sale read again (a later version) keeps its first time and its latest total.
    const before = out.get(id);
    out.set(id, { id, at: before?.at ?? at, customer: customerOf(ref), totalCents: nonNegInt(p.totalCents) ?? 0 });
  }
  return [...out.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

/**
 * Whether a sale counts as a purchase after a pickup: after it and within the window, less a sale on the pickup's store
 * day for exactly the job's value (the repair itself rung up at the register).
 */
function boughtAfter(s: Sale, pickupAt: number, job: RepairJob, tz: string, windowDays: number): boolean {
  if (s.at < pickupAt || s.at > pickupAt + windowDays * DAY_MS) return false;
  return !(job.valueCents !== null && s.totalCents === job.valueCents && localDay(s.at, tz) === localDay(pickupAt, tz));
}

function repairToSale(jobs: readonly RepairJob[], sales: readonly Sale[], customerOf: (ref: string) => string, today: string, tz: string): RepairToSale {
  const toDay = addDays(today, -REPAIR_SALE_WINDOW_DAYS);
  const fromDay = addDays(toDay, -(REPAIR_SALE_COHORT_DAYS - 1));
  const from = Date.parse(dayBounds(fromDay, tz).from);
  const to = Date.parse(dayBounds(toDay, tz).to);
  const byCustomer = new Map<string, Sale[]>();
  for (const s of sales) byCustomer.set(s.customer, [...(byCustomer.get(s.customer) ?? []), s]);
  const withCustomer = jobs.filter((j) => j.customerRef !== null && j.stage !== "cancelled");
  const cohort = withCustomer.filter((j) => j.pickedUpAt !== null && Date.parse(j.pickedUpAt) >= from && Date.parse(j.pickedUpAt) < to);
  const customers = new Map<string, RepairJob[]>();
  for (const j of cohort) {
    const c = customerOf(j.customerRef!);
    customers.set(c, [...(customers.get(c) ?? []), j]);
  }
  let bought = 0;
  const spent = new Set<string>();
  let revenueCents = 0;
  const typeCustomers = new Map<RepairJobType, { customers: Set<string>; bought: Set<string> }>();
  for (const [c, mine] of customers) {
    const theirs = byCustomer.get(c) ?? [];
    let any = false;
    for (const j of mine) {
      const at = Date.parse(j.pickedUpAt!);
      const t = typeCustomers.get(j.type) ?? { customers: new Set<string>(), bought: new Set<string>() };
      typeCustomers.set(j.type, t);
      t.customers.add(c);
      const after = theirs.filter((s) => boughtAfter(s, at, j, tz, REPAIR_SALE_WINDOW_DAYS));
      if (after.length) {
        any = true;
        t.bought.add(c);
      }
      for (const s of after) {
        if (spent.has(s.id)) continue;
        spent.add(s.id);
        revenueCents += s.totalCents;
      }
    }
    if (any) bought++;
  }
  const byType = REPAIR_JOB_TYPES.flatMap((type) => {
    const t = typeCustomers.get(type);
    if (!t) return [];
    const n = t.customers.size;
    return [{ type, customers: n, bought: t.bought.size, rate: n >= REPAIR_SALE_MIN_CUSTOMERS ? Math.round((t.bought.size / n) * 1000) / 1000 : null }];
  });
  const bestTypes = byType
    .filter((r) => r.rate !== null && r.bought > 0)
    .sort((a, b) => b.rate! - a.rate! || b.customers - a.customers || REPAIR_JOB_TYPES.indexOf(a.type) - REPAIR_JOB_TYPES.indexOf(b.type))
    .slice(0, 3)
    .map((r) => r.type);
  const everyone = new Set(withCustomer.map((j) => customerOf(j.customerRef!)));
  const everBought = [...everyone].filter((c) => (byCustomer.get(c) ?? []).length > 0).length;
  return {
    windowDays: REPAIR_SALE_WINDOW_DAYS,
    fromDay,
    toDay,
    customers: customers.size,
    bought,
    rate: customers.size ? Math.round((bought / customers.size) * 1000) / 1000 : null,
    revenueCents,
    overall: { customers: everyone.size, bought: everBought, rate: everyone.size ? Math.round((everBought / everyone.size) * 1000) / 1000 : null },
    byType,
    bestTypes,
    neverBought: { count: everyone.size - everBought, audience: { segmentId: REPAIR_AUDIENCE_SEGMENT, path: `/v1/audiences/${REPAIR_AUDIENCE_SEGMENT}/export.csv` } },
    withoutCustomer: jobs.filter((j) => j.customerRef === null).length,
    citation: citeJobs(cohort),
  };
}

/** The follow-up rule's recommendation for a ticket at a step, the latest raised, or null. */
function recommendationFor(recs: readonly { id: string; createdAt: string }[], ticketId: string, step: "reminder" | "final_notice"): string | null {
  const prefix = `rec_repairs_${step === "reminder" ? "pickup" : "unclaimed"}_${ticketId}_`;
  let best: { id: string; createdAt: string } | null = null;
  for (const r of recs) if (r.id.startsWith(prefix) && (!best || r.createdAt > best.createdAt)) best = r;
  return best?.id ?? null;
}

/** The repair desk as of `now`. Pure: the same input always gives the same desk. */
export function buildRepairDesk(input: RepairDeskInput): RepairDesk {
  const settings = repairDeskSettings(input.settings);
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const links = customerLinks(input.signals);
  const customerOf = (ref: string) => links.find(ref);
  const jobs = readRepairJobs(input.repairs.events).filter((j) => Date.parse(j.receivedAt) <= nowMs);
  const sales = readSales(input.sales.events, customerOf).filter((s) => s.at <= nowMs);

  const openJobs: RepairOpenJob[] = jobs
    .filter((j) => REPAIR_OPEN_STAGES.includes(j.stage))
    .map((j) => {
      const past = j.promisedDay === null ? null : Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${j.promisedDay}T00:00:00Z`)) / DAY_MS);
      return {
        ticketId: j.ticketId,
        number: j.number,
        system: j.system,
        customerRef: j.customerRef,
        type: j.type,
        stage: j.stage,
        receivedAt: j.receivedAt,
        ageDays: Math.floor((nowMs - Date.parse(j.receivedAt)) / DAY_MS),
        promisedDay: j.promisedDay,
        daysPastPromise: past,
        late: past !== null && past > settings.lateGraceDays,
        valueCents: j.valueCents,
        eventIds: j.eventIds,
      };
    })
    .sort((a, b) => b.ageDays - a.ageDays || a.ticketId.localeCompare(b.ticketId));
  const late = openJobs.filter((j) => j.late);
  const byStage = REPAIR_OPEN_STAGES.map((stage) => {
    const of = openJobs.filter((j) => j.stage === stage);
    return { stage, count: of.length, late: of.filter((j) => j.late).length, valueCents: of.reduce((n, j) => n + (j.valueCents ?? 0), 0), jobs: of };
  });

  const recs = input.recommendations ?? [];
  const pickups: RepairPickup[] = jobs
    .filter((j) => j.stage === "ready" && j.finishedAt !== null)
    .map((j) => {
      const daysWaiting = Math.floor((nowMs - Date.parse(j.finishedAt!)) / DAY_MS);
      const step = daysWaiting >= settings.unclaimedDays ? "final_notice" : daysWaiting >= settings.reminderDays ? "reminder" : null;
      return {
        ticketId: j.ticketId,
        number: j.number,
        system: j.system,
        customerRef: j.customerRef,
        type: j.type,
        finishedAt: j.finishedAt!,
        daysWaiting,
        balanceDueCents: j.balanceDueCents,
        followUp: { rule: REPAIR_FOLLOW_UP_RULE, step, recommendationId: step === null ? null : recommendationFor(recs, j.ticketId, step) },
        eventIds: j.eventIds,
      } satisfies RepairPickup;
    })
    .sort((a, b) => (b.balanceDueCents ?? -1) - (a.balanceDueCents ?? -1) || b.daysWaiting - a.daysWaiting || a.ticketId.localeCompare(b.ticketId));

  const missing: string[] = [];
  if (input.repairs.truncated) missing.push(`More than ${REPAIR_MAX_EVENTS} repair events were found and only the first were read, so the oldest jobs may be missing.`);
  if (input.sales.truncated) missing.push(`More than ${REPAIR_MAX_EVENTS} sales were found and only the first were read, so repair to sale may be short.`);
  const unknownStatus = jobs.filter((j) => j.unknownStatus && REPAIR_OPEN_STAGES.includes(j.stage)).length;
  if (unknownStatus) missing.push(`${plural(unknownStatus, "open ticket")} ${unknownStatus === 1 ? "has a status" : "have statuses"} the desk doesn't know, so ${unknownStatus === 1 ? "it is" : "they are"} counted as at the bench.`);
  const noPromise = openJobs.filter((j) => j.promisedDay === null).length;
  if (noPromise) missing.push(`${plural(noPromise, "open job")} ${noPromise === 1 ? "has" : "have"} no promised date, so ${noPromise === 1 ? "it" : "they"} can't be late.`);
  const lateUnknown = late.filter((j) => j.valueCents === null).length;
  if (lateUnknown) missing.push(`${plural(lateUnknown, "late job")} ${lateUnknown === 1 ? "has" : "have"} no estimate or invoice yet, so ${lateUnknown === 1 ? "it isn't" : "they aren't"} in the late value.`);
  const balanceUnknown = pickups.filter((p) => p.balanceDueCents === null).length;
  if (balanceUnknown) missing.push(`${plural(balanceUnknown, "pickup")} waiting ${balanceUnknown === 1 ? "has" : "have"} no estimate or invoice, so ${balanceUnknown === 1 ? "its balance isn't" : "their balances aren't"} known and ${balanceUnknown === 1 ? "isn't" : "aren't"} in the value waiting.`);
  const untyped = jobs.filter((j) => j.typeFrom === "none").length;
  if (untyped) missing.push(`${plural(untyped, "job")} ${untyped === 1 ? "names" : "name"} no job type the desk knows, so ${untyped === 1 ? "it counts" : "they count"} as other.`);

  const desk: Omit<RepairDesk, "text"> = {
    organizationId: input.organizationId,
    generatedAt: iso(nowMs),
    timeZone: tz,
    status: jobs.length ? "ok" : "no_data",
    settings,
    open: {
      count: openJobs.length,
      valueCents: openJobs.reduce((n, j) => n + (j.valueCents ?? 0), 0),
      late: { count: late.length, valueCents: late.reduce((n, j) => n + (j.valueCents ?? 0), 0), valueUnknown: lateUnknown },
      byStage,
    },
    turnaround: { last30: turnaroundPeriod(REPAIR_PERIODS[0], today, tz, nowMs, jobs, settings.lateGraceDays), last90: turnaroundPeriod(REPAIR_PERIODS[1], today, tz, nowMs, jobs, settings.lateGraceDays) },
    pickups: {
      count: pickups.length,
      valueWaitingCents: pickups.reduce((n, p) => n + (p.balanceDueCents ?? 0), 0),
      balanceUnknown,
      reminders: pickups.filter((p) => p.followUp.step === "reminder").length,
      finalNotices: pickups.filter((p) => p.followUp.step === "final_notice").length,
      items: pickups,
    },
    revenue: { last30: revenuePeriod(REPAIR_PERIODS[0], today, tz, nowMs, jobs), last90: revenuePeriod(REPAIR_PERIODS[1], today, tz, nowMs, jobs) },
    repairToSale: repairToSale(jobs, sales, customerOf, today, tz),
    missing,
    notes: [
      `A job is late when it is still open more than ${plural(settings.lateGraceDays, "day")} (REPAIR_LATE_GRACE_DAYS) after its promised day; on time when it was finished on or before that day.`,
      "Turnaround is the days from intake to the job first being ready (or picked up). The 90th percentile is by nearest rank.",
      "A job's type comes from the type its system reports, else a word scan of its type field; its description and notes are never read.",
      "Revenue is counted at pickup, at the job's estimate or its invoice before tax. A RepairShopr job counts as picked up once it is finished and its invoice is paid, or its status says so.",
      `Repair to sale: of the repair customers with a pickup from ${plural(REPAIR_SALE_COHORT_DAYS, "day")} to ${plural(REPAIR_SALE_WINDOW_DAYS, "day")} ago, the share who bought within ${plural(REPAIR_SALE_WINDOW_DAYS, "day")} after one, matched by identity, less a sale on the pickup day for exactly the job's value (the repair rung up at the register).`,
      `Pickups follow the follow-up rule (${REPAIR_FOLLOW_UP_RULE}): a reminder at ${plural(settings.reminderDays, "day")} (REPAIR_PICKUP_REMINDER_DAYS) and a final notice at ${plural(settings.unclaimedDays, "day")} (REPAIR_UNCLAIMED_DAYS). The desk links to the rule's recommendation and words none of its own.`,
      "Read-only: KaratOS changes no ticket and sends nothing. Every next step is a suggestion.",
    ],
  };
  return { ...desk, text: repairDeskText(desk) };
}

// ---------------------------------------------------------------------------
// Words

const ticketName = (j: { number: string | null; ticketId: string }) => `Repair ${j.number ?? j.ticketId}`;
const days1 = (n: number | null) => (n === null ? "no figure" : `${n} ${n === 1 ? "day" : "days"}`);
const rateText = (r: number | null) => (r === null ? "not known" : pctText(r));

/** One late job in a line. */
export function lateJobLine(j: RepairOpenJob): string {
  return `${ticketName(j)} (${REPAIR_JOB_TYPE_WORDS[j.type]}, ${REPAIR_STAGE_WORDS[j.stage]}) was promised by ${j.promisedDay} and is ${plural(j.daysPastPromise ?? 0, "day")} late${j.valueCents === null ? "" : `, ${dollars(j.valueCents)}`}.`;
}

/** One pickup in a line. */
export function pickupLine(p: RepairPickup): string {
  const owed = p.balanceDueCents === null ? "balance not known" : `${dollars(p.balanceDueCents)} due`;
  const step = p.followUp.step === null ? "" : p.followUp.recommendationId ? ` The follow-up rule raised a ${p.followUp.step === "reminder" ? "pickup reminder" : "final notice"} (${p.followUp.recommendationId}).` : ` The follow-up rule's ${p.followUp.step === "reminder" ? "pickup reminder" : "final notice"} is due.`;
  return `${ticketName(p)} (${REPAIR_JOB_TYPE_WORDS[p.type]}) has been ready ${plural(p.daysWaiting, "day")}, ${owed}.${step}`;
}

/** The desk's one short line, for agents and the brief's header. */
export function repairDeskLine(d: Pick<RepairDesk, "open" | "pickups" | "turnaround" | "revenue">): string {
  const t = d.turnaround.last30;
  return `Repairs: ${plural(d.open.count, "open job")}, ${d.open.late.count} late (${dollars(d.open.late.valueCents)}); ${plural(d.pickups.count, "pickup")} waiting with ${dollars(d.pickups.valueWaitingCents)} due; median turnaround ${days1(t.medianDays)} over 30 days, ${rateText(t.onTime.rate)} on time; ${dollars(d.revenue.last30.revenueCents)} repair revenue in 30 days.`;
}

function repairDeskText(d: Omit<RepairDesk, "text">): string {
  if (d.status === "no_data") return "No repair tickets have come in yet, so there is nothing to read repairs from.";
  const lines = [repairDeskLine(d)];
  lines.push(`Open by stage: ${d.open.byStage.map((s) => `${REPAIR_STAGE_WORDS[s.stage]} ${s.count}${s.late ? ` (${s.late} late)` : ""}`).join(", ")}.`);
  const late = d.open.byStage.flatMap((s) => s.jobs).filter((j) => j.late).sort((a, b) => (b.daysPastPromise ?? 0) - (a.daysPastPromise ?? 0) || a.ticketId.localeCompare(b.ticketId));
  if (late.length) lines.push("Late jobs:", ...late.slice(0, REPAIR_TEXT_SHOWN).map((j) => `- ${lateJobLine(j)}`));
  if (d.pickups.items.length) lines.push("Pickups waiting, largest balance first:", ...d.pickups.items.slice(0, REPAIR_TEXT_SHOWN).map((p) => `- ${pickupLine(p)}`));
  for (const t of [d.turnaround.last30, d.turnaround.last90]) {
    lines.push(`Turnaround, last ${t.days} days: ${plural(t.finished, "job")} finished, median ${days1(t.medianDays)}, 90th percentile ${days1(t.p90Days)}, ${rateText(t.onTime.rate)} on time; the ${t.days} days before: ${t.previous.finished} finished, median ${days1(t.previous.medianDays)}, ${rateText(t.previous.onTimeRate)} on time.`);
    if (t.byType.length) lines.push(`  By type: ${t.byType.map((r) => `${REPAIR_JOB_TYPE_WORDS[r.type]} ${days1(r.medianDays)} (${r.finished})`).join(", ")}.`);
  }
  for (const r of [d.revenue.last30, d.revenue.last90]) {
    lines.push(`Repair revenue, last ${r.days} days: ${dollars(r.revenueCents)} from ${plural(r.jobs, "pickup")}, average ${r.averageCents === null ? "no figure" : dollars(r.averageCents)}; the ${r.days} days before: ${dollars(r.previous.revenueCents)} from ${r.previous.jobs}.`);
  }
  const s = d.repairToSale;
  lines.push(`Repair to sale: ${s.bought} of ${plural(s.customers, "repair customer")} with a pickup from ${s.fromDay} to ${s.toDay} bought within ${s.windowDays} days (${rateText(s.rate)}), ${dollars(s.revenueCents)}; against ${rateText(s.overall.rate)} of all ${plural(s.overall.customers, "repair customer")} who ever bought.`);
  if (s.bestTypes.length) lines.push(`  Converts best: ${s.bestTypes.map((t) => REPAIR_JOB_TYPE_WORDS[t]).join(", ")}.`);
  lines.push(`  ${plural(s.neverBought.count, "repair customer")} never bought: the ${s.neverBought.audience.segmentId} audience (GET /v1/audiences).`);
  lines.push(...d.missing);
  return lines.join("\n");
}

/** The brief's Repairs section: shown when jobs are late or pickups are waiting. */
export interface BriefRepairDesk {
  text: string;
  late: number;
  lateValueCents: number;
  pickups: number;
  valueWaitingCents: number;
}

/** The desk as the brief shows it, or null when nothing is late and nothing waits. */
export function briefRepairDesk(d: RepairDesk): BriefRepairDesk | null {
  if (d.status === "no_data" || (!d.open.late.count && !d.pickups.count)) return null;
  const late = d.open.byStage.flatMap((s) => s.jobs).filter((j) => j.late).sort((a, b) => (b.daysPastPromise ?? 0) - (a.daysPastPromise ?? 0) || a.ticketId.localeCompare(b.ticketId));
  const lines = [`${d.open.late.count} late (${dollars(d.open.late.valueCents)}), ${plural(d.pickups.count, "pickup")} waiting with ${dollars(d.pickups.valueWaitingCents)} due.`];
  lines.push(...late.slice(0, REPAIR_TEXT_SHOWN).map((j) => `- ${lateJobLine(j)}`));
  lines.push(...d.pickups.items.slice(0, REPAIR_TEXT_SHOWN).map((p) => `- ${pickupLine(p)}`));
  return { text: lines.join("\n"), late: d.open.late.count, lateValueCents: d.open.late.valueCents, pickups: d.pickups.count, valueWaitingCents: d.pickups.valueWaitingCents };
}

/** What the money list takes: the largest waiting balances the follow-up rule hasn't raised, and the late jobs. */
export interface RepairsForMoneyList {
  pickups: readonly RepairPickup[];
  late: readonly RepairOpenJob[];
  /** The average repair over the last 90 days' pickups, for a late job with no value yet; null with none. */
  averageCents: number | null;
  lateGraceDays: number;
}

export function repairsForMoneyList(d: RepairDesk): RepairsForMoneyList | null {
  if (d.status === "no_data") return null;
  const pickups = d.pickups.items.filter((p) => (p.balanceDueCents ?? 0) > 0 && p.followUp.recommendationId === null).slice(0, REPAIR_MONEY_PICKUPS);
  const late = d.open.byStage
    .flatMap((s) => s.jobs)
    .filter((j) => j.late)
    .sort((a, b) => (b.valueCents ?? -1) - (a.valueCents ?? -1) || (b.daysPastPromise ?? 0) - (a.daysPastPromise ?? 0) || a.ticketId.localeCompare(b.ticketId))
    .slice(0, REPAIR_MONEY_LATE);
  return { pickups, late, averageCents: d.revenue.last90.averageCents, lateGraceDays: d.settings.lateGraceDays };
}

/** A late job's money list key: the ticket and the day it was promised, so a new promise is a new entry. */
export const repairLateRecordId = (j: Pick<RepairOpenJob, "ticketId" | "promisedDay">) => `${j.ticketId}@${j.promisedDay ?? "none"}`;

/** The desk with every customer reference taken off: what an answer or an agent may pass on. */
export function repairsWithoutCustomers(d: RepairDesk): RepairDesk {
  return {
    ...d,
    open: { ...d.open, byStage: d.open.byStage.map((s) => ({ ...s, jobs: s.jobs.map((j) => ({ ...j, customerRef: null })) })) },
    pickups: { ...d.pickups, items: d.pickups.items.map((p) => ({ ...p, customerRef: null })) },
  };
}

// ---------------------------------------------------------------------------
// Ask

function spaced(text: string): string {
  return ` ${repairWords(text.slice(0, 2_000)).join(" ")} `;
}

const REPAIR_ASK_WORDS: ReadonlySet<string> = new Set(["repair", "repairs", "repaired", "turnaround", "pickups", "pickup"]);
const REPAIR_ASK_PHRASES = ["repair desk", "picked up", "ready for pickup", "waiting for pickup", "not picked up", "in the shop for", "resizes", "ring sizing"];
/** Questions about the connector itself, or about leads or a campaign, stay where they were. */
const NOT_REPAIRS = [" repairshopr ", " lead ", " leads ", " inquiry ", " inquiries ", " email ", " text ", " campaign "];

/**
 * True when text asks about repairs as the desk answers them: how repairs are going, which are late, what is waiting to
 * be picked up, turnaround, repair revenue or repair to sale ("how are repairs?", "what repairs are late?"). Plain words,
 * never a pattern.
 */
export function asksRepairs(text: string): boolean {
  const s = spaced(text);
  if (NOT_REPAIRS.some((p) => s.includes(p))) return false;
  if (REPAIR_ASK_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  return s.trim().split(" ").some((w) => REPAIR_ASK_WORDS.has(w));
}

/** Which part a repair question leads with. */
export function repairFocus(text: string): "late" | "pickups" | "turnaround" | "sale" | "all" {
  const s = spaced(text);
  if (s.includes(" late ") || s.includes(" overdue ") || s.includes(" behind ")) return "late";
  if (s.includes(" pickup ") || s.includes(" pickups ") || s.includes(" picked up ") || s.includes(" waiting ")) return "pickups";
  if (s.includes(" turnaround ") || s.includes(" how long ") || s.includes(" on time ")) return "turnaround";
  if (s.includes(" buy ") || s.includes(" bought ") || s.includes(" convert ") || s.includes(" sale ") || s.includes(" sales ")) return "sale";
  return "all";
}

/** The desk's facts for an answer, each cited. Counts and dollars only. */
export function repairFacts(d: RepairDesk): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const facts: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  const open = d.open.byStage.flatMap((s) => s.jobs);
  const late = open.filter((j) => j.late);
  if (open.length) facts.push({ label: "open repair jobs", value: open.length, unit: "count", citation: citeJobs(open) });
  if (late.length) {
    facts.push({ label: "late repair jobs", value: late.length, unit: "count", citation: citeJobs(late) });
    if (d.open.late.valueCents) facts.push({ label: "value of late repair jobs", value: d.open.late.valueCents, unit: "cents", citation: citeJobs(late) });
  }
  if (d.pickups.count) {
    facts.push({ label: "repairs waiting for pickup", value: d.pickups.count, unit: "count", citation: citeJobs(d.pickups.items) });
    if (d.pickups.valueWaitingCents) facts.push({ label: "balance due on repairs waiting for pickup", value: d.pickups.valueWaitingCents, unit: "cents", citation: citeJobs(d.pickups.items) });
  }
  const r = d.revenue.last30;
  if (r.revenueCents) facts.push({ label: "repair revenue, last 30 days", value: r.revenueCents, unit: "cents", citation: r.citation });
  if (d.repairToSale.revenueCents) facts.push({ label: `sales to repair customers within ${d.repairToSale.windowDays} days of a pickup`, value: d.repairToSale.revenueCents, unit: "cents", citation: d.repairToSale.citation });
  return facts;
}

/** The desk's answer text, leading with what the question asks about, with its citation. */
export function repairAnswerText(d: RepairDesk, question: string): string {
  if (d.status === "no_data") return d.text;
  const c = d.turnaround.last90.citation.eventIds.length ? d.turnaround.last90.citation : citeJobs(d.open.byStage.flatMap((s) => s.jobs));
  const tail = c.eventIds.length ? `\nBased on ${cite(c)}.` : "";
  const focus = repairFocus(question);
  const late = d.open.byStage.flatMap((s) => s.jobs).filter((j) => j.late).sort((a, b) => (b.daysPastPromise ?? 0) - (a.daysPastPromise ?? 0) || a.ticketId.localeCompare(b.ticketId));
  if (focus === "late") {
    const head = late.length ? [`${plural(late.length, "repair")} late (${dollars(d.open.late.valueCents)}):`, ...late.slice(0, REPAIR_TEXT_SHOWN * 2).map((j) => `- ${lateJobLine(j)}`)] : [`No open repair is more than ${plural(d.settings.lateGraceDays, "day")} past its promised date.`];
    return [...head, repairDeskLine(d)].join("\n") + tail;
  }
  if (focus === "pickups") {
    const head = d.pickups.count ? [`${plural(d.pickups.count, "repair")} waiting for pickup, ${dollars(d.pickups.valueWaitingCents)} due:`, ...d.pickups.items.slice(0, REPAIR_TEXT_SHOWN * 2).map((p) => `- ${pickupLine(p)}`)] : ["No finished repair is waiting to be picked up."];
    return [...head, repairDeskLine(d)].join("\n") + tail;
  }
  return d.text + tail;
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * Days past its promised day each job finished late in [from, to) came in: what REPAIR_LATE_GRACE_DAYS is suggested
 * from. Pure.
 */
export function repairLatenessSample(events: readonly StoredEvent[], timeZone: string, from: string, to: string): number[] {
  const a = Date.parse(from);
  const b = Date.parse(to);
  return readRepairJobs(events)
    .flatMap((j) => {
      if (j.finishedAt === null || j.promisedDay === null) return [];
      const at = Date.parse(j.finishedAt);
      if (at < a || at >= b) return [];
      const past = Math.round((Date.parse(`${localDay(at, timeZone)}T00:00:00Z`) - Date.parse(`${j.promisedDay}T00:00:00Z`)) / DAY_MS);
      return past > 0 ? [past] : [];
    })
    .sort((x, y) => x - y);
}
