import type { EventEnvelope, Lead, LeadKind, LeadStatus, LeadWin, Signal } from "@karatos/core";
import { dollars, extractor, signalFrom, value } from "./department.js";
import { customerLinks, customerRefsOf, MAX_REFS_PER_RECORD, type CustomerTouch } from "./departments/customer-match.js";
import { addBusinessHours, businessHoursBetween, STORE_HOURS, type StoreHours } from "./store-hours.js";

/**
 * The lead desk, worked out from what the instance already keeps: no new
 * vendor scope and no new connector permission. A lead is a conversation a
 * customer starts:
 *
 * - a message they send (Messenger, Instagram, WhatsApp, email, a text),
 *   from the `customer.touch` signals customer matching keeps;
 * - a website form they submit, an inbound call nobody picked up, or an
 *   appointment they book themselves, kept here as `lead.inquiry`.
 *
 * Each one resolves to a customer through the same reference links the
 * awaiting-reply rule uses, so a form, an Instagram message and a text from
 * the same person are one lead. A customer who writes while a conversation
 * with the store is still going (any message either way in the last
 * LEAD_NEW_AFTER_DAYS) adds to it rather than starting a new one.
 *
 * Where a lead stands:
 * - waiting: nobody has answered yet. Its reply is due LEAD_REPLY_TARGET_HOURS
 *   of the store's open hours after it was first seen, and it is past due after.
 * - replied: the store answered (or the customer booked a time themselves).
 * - gone_quiet: the store spoke last and the customer hasn't answered in
 *   LEAD_QUIET_DAYS; a follow-up is suggested to staff.
 * - won: a sale, a custom order or a payment (a deposit) from the customer
 *   came in after the lead started, within LEAD_WON_WITHIN_DAYS.
 * - closed: a person closed it, or it went LEAD_CLOSE_AFTER_DAYS with no word
 *   either way after the store replied.
 *
 * Message text is never kept by any connector, so what a lead is about comes
 * from what forms, bookings and orders do keep (see inferLeadKind). KaratOS
 * reads and reports only: nothing here drafts or sends anything to a customer.
 */

/** Open hours from first seen by which a new lead should have its first reply: LEAD_REPLY_TARGET_HOURS's default. */
export const LEAD_REPLY_TARGET_HOURS = 2;
/** Days without a word from the customer, after the store answered, before a lead has gone quiet: LEAD_QUIET_DAYS's default. */
export const LEAD_QUIET_DAYS = 3;
/** Days of quiet in a conversation after which a customer writing again starts a new lead. */
export const LEAD_NEW_AFTER_DAYS = 30;
/** Days with no word either way, after the store replied, before a lead is closed on its own. */
export const LEAD_CLOSE_AFTER_DAYS = 30;
/** Days after a lead starts within which a sale, custom order or payment counts as winning it. */
export const LEAD_WON_WITHIN_DAYS = 90;
/** Leads first seen longer ago than this are no longer worked out from signals; saved ones stay as they were. */
export const LEAD_LOOKBACK_DAYS = 60;
/** The signal kinds the lead desk reads. */
export const LEAD_SIGNAL_KINDS = ["customer.touch", "customer.identity", "lead.inquiry", "lead.payment", "sale.customer_purchase", "custom.order"] as const;
/** The signal the desk writes when a lead first goes past due. */
export const LEAD_PAST_DUE_SIGNAL = "lead.past_due";

const DAY_MS = 86_400_000;

export interface LeadDeskSettings {
  /** When the store is open, for the reply clock. */
  storeHours?: StoreHours;
  /** LEAD_REPLY_TARGET_HOURS: open hours to the first reply. */
  replyTargetHours?: number;
  /** LEAD_QUIET_DAYS: days without a word from the customer before a replied lead has gone quiet. */
  quietDays?: number;
  newAfterDays?: number;
  closeAfterDays?: number;
  wonWithinDays?: number;
  lookbackDays?: number;
}

type Required_ = Required<LeadDeskSettings>;

/** The settings with every default filled in, checked. */
export function leadDeskSettings(settings: LeadDeskSettings = {}): Required_ {
  const s: Required_ = {
    storeHours: settings.storeHours ?? STORE_HOURS,
    replyTargetHours: settings.replyTargetHours ?? LEAD_REPLY_TARGET_HOURS,
    quietDays: settings.quietDays ?? LEAD_QUIET_DAYS,
    newAfterDays: settings.newAfterDays ?? LEAD_NEW_AFTER_DAYS,
    closeAfterDays: settings.closeAfterDays ?? LEAD_CLOSE_AFTER_DAYS,
    wonWithinDays: settings.wonWithinDays ?? LEAD_WON_WITHIN_DAYS,
    lookbackDays: settings.lookbackDays ?? LEAD_LOOKBACK_DAYS,
  };
  if (!(s.replyTargetHours > 0)) throw new RangeError("the lead reply target must be more than 0 hours");
  for (const [name, days] of [
    ["quiet", s.quietDays],
    ["new-lead", s.newAfterDays],
    ["close", s.closeAfterDays],
    ["won", s.wonWithinDays],
    ["lookback", s.lookbackDays],
  ] as const) {
    if (!(days >= 1)) throw new RangeError(`the lead ${name} limit must be at least 1 day`);
  }
  if (s.closeAfterDays <= s.quietDays) throw new RangeError("a lead must go quiet before it is closed: the close limit must be more than the quiet limit");
  return s;
}

// ---------------------------------------------------------------------------
// Signals

/** What a `lead.inquiry` signal keeps: an inquiry that isn't a message. Never the customer's own words. */
export type LeadInquiry = {
  recordId: string;
  origin: "form" | "appointment" | "missed_call";
  system: string;
  channel: string;
  refs: string[];
  /** A form's kind, such as custom_order_request or repair_intake. */
  formKind?: string;
  /** A form's item type, as the form's profile maps it. */
  itemType?: string;
  /** True when a form gave a budget. */
  budget?: boolean;
  /**
   * The budget a form stated, in cents: its amount, or the lowest figure of the range it chose (statedBudgetCents).
   * Absent when it gave none, or a range with no floor ("under $2,000"). A number only, never the customer's words.
   */
  budgetCents?: number;
  /** A booking's kind, such as custom_design or appraisal. */
  appointmentKind?: string;
  /** A booking's type name, when it names no person. */
  title?: string;
};

/** What a `lead.payment` signal keeps: money from a customer that can win a lead. */
export type LeadPayment = {
  recordId: string;
  kind: "payment" | "sale";
  cents: number | null;
  refs: string[];
};

const short = (v: unknown, max = 80) => (typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : undefined);
const cents = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** Leaves out fields that are undefined, so stored values stay small. */
const defined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

function inquirySignal(event: EventEnvelope, inquiry: LeadInquiry, observedAt = event.occurredAt): Signal[] {
  if (inquiry.refs.length === 0 || inquiry.refs.length > MAX_REFS_PER_RECORD) return [];
  return [{ ...signalFrom(event, "lead.inquiry", { kind: "lead_inquiry", id: inquiry.recordId }, defined(inquiry)), observedAt }];
}

/** The most a stated budget is taken at, in cents: $10,000,000, the most a form's amount is kept at. */
export const STATED_BUDGET_MAX_CENTS = 1_000_000_000;

/**
 * The lowest dollar figure in a form's budget label, in cents: "$3,000 - $5,000" is 300000, "$2k-$5k" 200000,
 * "10k+" and "Over $10,000" 1000000. Null with no figure, or when the label sets only a ceiling ("under $2,000",
 * "up to $1,500", "less than", "below", "<"). Read as plain characters, never by pattern.
 */
export function budgetRangeFloorCents(label: string): number | null {
  const text = label.slice(0, 200).toLowerCase().trim();
  for (const ceiling of ["under", "up to", "less than", "below", "<", "max", "no more than"]) if (text.startsWith(ceiling)) return null;
  let lowest: number | null = null;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch < "0" || ch > "9") {
      i++;
      continue;
    }
    let digits = "";
    let seenPoint = false;
    while (i < text.length) {
      const c = text[i]!;
      if (c >= "0" && c <= "9") digits += c;
      else if (c === "," && i + 1 < text.length && text[i + 1]! >= "0" && text[i + 1]! <= "9") {
        // A thousands separator: skipped.
      } else if (c === "." && !seenPoint && i + 1 < text.length && text[i + 1]! >= "0" && text[i + 1]! <= "9") {
        seenPoint = true;
        digits += c;
      } else break;
      i++;
    }
    let amount = Number(digits);
    if (text[i] === "k") amount *= 1_000;
    else if (text[i] === "m" && (i + 1 >= text.length || text[i + 1]! < "a" || text[i + 1]! > "z")) amount *= 1_000_000;
    if (Number.isFinite(amount) && (lowest === null || amount < lowest)) lowest = amount;
  }
  if (lowest === null || lowest <= 0) return null;
  return Math.min(STATED_BUDGET_MAX_CENTS, Math.round(lowest * 100));
}

/** A form's stated budget in cents: its amount (whole dollars), else the floor of its range. Null when it stated none. */
export function statedBudgetCents(amount: unknown, range: unknown): number | null {
  if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) return Math.min(STATED_BUDGET_MAX_CENTS, Math.round(amount * 100));
  return typeof range === "string" ? budgetRangeFloorCents(range) : null;
}

/** Order statuses that mean money came in: Shopify's paid and part-paid (a deposit). */
const PAID_ORDER = new Set(["PAID", "PARTIALLY_PAID"]);

/** Keeps the inquiries that aren't messages, and payments that can win a lead, as references and categories only. */
export const leadDeskExtractor = extractor("lead-desk", (event) => {
  const p = event.payload;
  switch (event.type) {
    case "forms.submission_received": {
      const recordId = short(p.submissionId, 200);
      if (!recordId) return [];
      return inquirySignal(
        event,
        defined({
          recordId,
          origin: "form" as const,
          system: "web form",
          channel: "web_form",
          refs: customerRefsOf(p),
          formKind: short(p.kind),
          itemType: short(p.itemType),
          budget: p.budgetAmount !== undefined || p.budgetRange !== undefined ? true : undefined,
          budgetCents: statedBudgetCents(p.budgetAmount, p.budgetRange) ?? undefined,
        }) as LeadInquiry,
      );
    }
    case "appointment.booked": {
      const recordId = short(p.appointmentId, 200);
      if (!recordId || p.canceled === true) return [];
      // A booking is dated when it starts, which may be weeks ahead; it was made no later than it reached the instance.
      const observedAt = event.receivedAt < event.occurredAt ? event.receivedAt : event.occurredAt;
      const system = short(p.system) ?? event.source;
      return inquirySignal(
        event,
        defined({ recordId: `appointment:${recordId}`, origin: "appointment" as const, system, channel: "booking", refs: customerRefsOf(p), appointmentKind: short(p.kind), title: short(p.title) }) as LeadInquiry,
        observedAt,
      );
    }
    case "communication.call_logged": {
      // An inbound call nobody picked up is someone asking; one picked up is a conversation customer matching keeps.
      const recordId = short(p.callId, 200);
      if (!recordId || p.direction !== "inbound" || p.missed !== true) return [];
      const refs = customerRefsOf(p, ["contactRef", "customerRefs"]);
      return inquirySignal(event, { recordId, origin: "missed_call", system: short(p.system) ?? event.source, channel: "missed_call", refs });
    }
    case "payment.charge_updated": {
      const recordId = short(p.chargeId, 200);
      const status = typeof p.status === "string" ? p.status.toLowerCase() : "";
      const amount = cents(p.capturedCents) || cents(p.amountCents);
      if (!recordId || !(status === "succeeded" || p.paid === true) || !amount) return [];
      const refs = customerRefsOf(p);
      if (refs.length === 0 || refs.length > MAX_REFS_PER_RECORD) return [];
      return [signalFrom(event, "lead.payment", { kind: "lead_payment", id: recordId }, { recordId, kind: "payment", cents: amount, refs })];
    }
    case "order.updated": {
      const recordId = short(p.orderId, 200);
      if (!recordId || !PAID_ORDER.has(String(p.financialStatus)) || p.cancelledAt) return [];
      const refs = customerRefsOf(p);
      if (refs.length === 0 || refs.length > MAX_REFS_PER_RECORD) return [];
      return [signalFrom(event, "lead.payment", { kind: "lead_payment", id: recordId }, { recordId, kind: "sale", cents: cents(p.totalCents), refs })];
    }
    default:
      return [];
  }
});

// ---------------------------------------------------------------------------
// What a lead is about

/** Words that say what a lead is about, tried kind by kind in this order. Matched as plain lowercase text, never as patterns. */
export const LEAD_KIND_WORDS: readonly [LeadKind, readonly string[]][] = [
  ["appraisal", ["apprais", "valuation", "insurance"]],
  ["repair", ["repair", "resiz", "sizing", "solder", "prong", "restring", "fix", "broken", "watch battery", "clean"]],
  ["custom_design", ["custom", "design", "bespoke", "cad", "remake", "redesign", "reset"]],
  ["purchase_question", ["engagement", "bridal", "wedding", "price", "availability", "in stock", "gift", "buy", "purchase"]],
];

const FORM_KINDS: Readonly<Record<string, LeadKind>> = { custom_order_request: "custom_design", repair_intake: "repair" };
const APPOINTMENT_KINDS: Readonly<Record<string, LeadKind>> = { custom_design: "custom_design", repair: "repair", appraisal: "appraisal", bridal: "purchase_question" };

/**
 * What a lead is probably about, from its inquiries, and the rule that said so. Tried in order, the first that
 * any inquiry meets wins: a form's stated kind (a custom order request or a repair intake); a booking's kind; a
 * word in a form's item type or a booking's name (LEAD_KIND_WORDS); a form that gave a budget, which is a
 * purchase question. Anything else is other: messages keep no text, so a lead of messages alone can't say.
 */
export function inferLeadKind(inquiries: readonly LeadInquiry[]): { kind: LeadKind; reason: string } {
  for (const i of inquiries) {
    const kind = i.formKind === undefined ? undefined : FORM_KINDS[i.formKind];
    if (kind) return { kind, reason: `the web form was a ${i.formKind!.replaceAll("_", " ")}` };
  }
  for (const i of inquiries) {
    const kind = i.appointmentKind === undefined ? undefined : APPOINTMENT_KINDS[i.appointmentKind];
    if (kind) return { kind, reason: `the ${i.system} booking was a ${i.appointmentKind!.replaceAll("_", " ")} appointment` };
  }
  for (const [kind, words] of LEAD_KIND_WORDS) {
    for (const i of inquiries) {
      for (const [field, text] of [
        ["item type", i.itemType],
        ["booking name", i.title],
      ] as const) {
        const lower = text?.toLowerCase();
        const word = lower === undefined ? undefined : words.find((w) => lower.includes(w));
        if (word) return { kind, reason: `the ${field} "${text}" mentions ${word}` };
      }
    }
  }
  if (inquiries.some((i) => i.budget)) return { kind: "purchase_question", reason: "the web form gave a budget" };
  return { kind: "other", reason: inquiries.length ? "nothing the inquiry kept says what it is about" : "messages keep no text, so nothing says what it is about" };
}

// ---------------------------------------------------------------------------
// Working out the leads

/** A stable digest of text, as 16 hex characters (two 32-bit FNV-1a passes). */
function digest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x01000193 + 2) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** A stable 16-hex-character digest of text, for ids that must read the same every time they are worked out. */
export const stableDigest = (text: string): string => digest(text);

/** A lead's id: the same customer and first inquiry always give the same id. */
export const leadId = (customer: string, firstRecordId: string) => `lead_${digest(`${customer}\u0000${firstRecordId}`)}`;

type Item =
  | { at: string; type: "ask" | "book"; system: string; channel: string | null; recordId: string; inquiry: LeadInquiry | null; signal: Signal }
  | { at: string; type: "answer"; system: string; signal: Signal }
  | { at: string; type: "buy"; win: LeadWin; signal: Signal };

/** Same-time items in the order they happened: the customer first, then the store's answer, then a sale. */
const ITEM_ORDER = { ask: 0, book: 0, answer: 1, buy: 2 } as const;

interface Draft {
  customer: string;
  first: Extract<Item, { type: "ask" | "book" }>;
  inquiries: LeadInquiry[];
  count: number;
  sources: Set<string>;
  lastCustomerAt: string;
  lastCustomerSystem: string;
  firstReplyAt: string | null;
  lastStoreAt: string | null;
  lastStoreSystem: string | null;
  awaitingSince: string | null;
  /** When the customer first booked a time themselves, which answers their need for a first reply. */
  bookedAt: string | null;
  won: LeadWin | null;
  signals: Signal[];
}

const touchSystem = (t: CustomerTouch) => t.system ?? t.channel ?? "an unnamed channel";
const iso = (ms: number) => new Date(ms).toISOString();
const later = (a: string, b: string) => Date.parse(a) - Date.parse(b);

/** Every customer's items, in order, keyed by the customer each resolves to. */
function itemsByCustomer(signals: readonly Signal[], nowMs: number) {
  const links = customerLinks(signals);
  const items = new Map<string, Item[]>();
  const known = new Set<string>();
  const emailOnly = new Map<string, boolean>();
  const add = (refs: readonly string[], item: Item) => {
    for (const c of new Set(refs.map((r) => links.find(r)))) items.set(c, [...(items.get(c) ?? []), item]);
  };
  const inquiries = new Map<string, Signal>();
  const touches = new Map<string, Signal>();
  const wins = new Map<string, { signal: Signal; refs: string[]; win: LeadWin }>();
  for (const s of signals) {
    if (Date.parse(s.observedAt) > nowMs) continue;
    if (s.kind === "customer.identity") for (const r of value<{ refs: string[] }>(s).refs) known.add(links.find(r));
    else if (s.kind === "customer.touch") {
      // Each status of a record replaces the one before: a text queued and then undelivered is no answer.
      const id = s.subject.id;
      const prior = touches.get(id);
      if (!prior || s.observedAt >= prior.observedAt) touches.set(id, s);
    } else if (s.kind === "lead.inquiry") {
      // An inquiry counts from the first time it was seen.
      const prior = inquiries.get(s.subject.id);
      if (!prior || s.observedAt < prior.observedAt) inquiries.set(s.subject.id, s);
    } else if (s.kind === "lead.payment" || s.kind === "sale.customer_purchase" || s.kind === "custom.order") {
      const win = winOf(s);
      if (win && !wins.has(`${win.win.kind}:${win.win.recordId}`)) wins.set(`${win.win.kind}:${win.win.recordId}`, { signal: s, ...win });
    }
  }
  for (const s of touches.values()) {
    const t = value<CustomerTouch>(s);
    if (t.role === "neither") continue;
    const item: Item =
      t.role === "asked"
        ? { at: s.observedAt, type: "ask", system: touchSystem(t), channel: t.channel, recordId: t.recordId, inquiry: null, signal: s }
        : { at: s.observedAt, type: "answer", system: touchSystem(t), signal: s };
    add(t.refs, item);
    for (const c of new Set(t.refs.map((r) => links.find(r)))) emailOnly.set(c, (emailOnly.get(c) ?? true) && t.channel === "email");
  }
  for (const s of inquiries.values()) {
    const i = value<LeadInquiry>(s);
    add(i.refs, { at: s.observedAt, type: i.origin === "appointment" ? "book" : "ask", system: i.system, channel: i.channel, recordId: i.recordId, inquiry: i, signal: s });
    // A form, a booking or a missed call isn't email, so the customer behind it isn't left out as email only.
    for (const r of i.refs) emailOnly.set(links.find(r), false);
  }
  for (const w of wins.values()) {
    add(w.refs, { at: w.signal.observedAt, type: "buy", win: w.win, signal: w.signal });
    for (const r of w.refs) known.add(links.find(r));
  }
  for (const list of items.values()) list.sort((a, b) => later(a.at, b.at) || ITEM_ORDER[a.type] - ITEM_ORDER[b.type]);
  return { items, known, emailOnly };
}

/** The win a purchase, custom order or payment signal stands for, and whose it is. */
function winOf(s: Signal): { refs: string[]; win: LeadWin } | null {
  if (s.kind === "sale.customer_purchase") {
    const v = value<{ saleId: string; totalCents: number }>(s);
    return { refs: [s.subject.id], win: { kind: "sale", recordId: v.saleId, cents: cents(v.totalCents), at: s.observedAt } };
  }
  if (s.kind === "custom.order") {
    const v = value<{ orderId: string; customerId: string; quotedCents: number }>(s);
    return { refs: [v.customerId], win: { kind: "custom_order", recordId: v.orderId, cents: cents(v.quotedCents), at: s.observedAt } };
  }
  const v = value<LeadPayment>(s);
  return { refs: v.refs, win: { kind: v.kind === "sale" ? "sale" : "payment", recordId: v.recordId, cents: v.cents, at: s.observedAt } };
}

function draftsOf(customer: string, items: readonly Item[], s: Required_): Draft[] {
  const drafts: Draft[] = [];
  let current: Draft | null = null;
  let lastAt: string | null = null;
  for (const item of items) {
    const quiet = lastAt === null || later(item.at, lastAt) >= s.newAfterDays * DAY_MS;
    if (item.type === "answer") {
      // The store writing after a long quiet starts a conversation of its own, not part of the old lead.
      if (quiet) current = null;
      if (current) {
        current.firstReplyAt ??= item.at;
        current.lastStoreAt = item.at;
        current.lastStoreSystem = item.system;
        current.awaitingSince = null;
        current.signals.push(item.signal);
      }
    } else if (item.type === "buy") {
      if (current && !current.won && later(item.at, current.first.at) >= 0 && later(item.at, current.first.at) <= s.wonWithinDays * DAY_MS) {
        current.won = item.win;
        current.signals.push(item.signal);
      }
      // A purchase isn't a conversation: it neither starts nor keeps one going.
      continue;
    } else {
      if (quiet || current?.won) {
        current = {
          customer,
          first: item,
          inquiries: item.inquiry ? [item.inquiry] : [],
          count: 1,
          sources: new Set([item.system]),
          lastCustomerAt: item.at,
          lastCustomerSystem: item.system,
          firstReplyAt: null,
          lastStoreAt: null,
          lastStoreSystem: null,
          awaitingSince: null,
          bookedAt: item.type === "book" ? item.at : null,
          won: null,
          signals: [item.signal],
        };
        drafts.push(current);
      } else if (current) {
        current.count += 1;
        if (item.inquiry) current.inquiries.push(item.inquiry);
        current.sources.add(item.system);
        current.lastCustomerAt = item.at;
        current.lastCustomerSystem = item.system;
        if (item.type === "book") current.bookedAt ??= item.at;
        else if (current.lastStoreAt !== null && current.awaitingSince === null) current.awaitingSince = item.at;
        current.signals.push(item.signal);
      }
      // Otherwise the customer is answering a conversation the store started: that isn't a new inquiry.
    }
    lastAt = item.at;
  }
  return drafts;
}

const KIND_WORDS: Readonly<Record<LeadKind, string>> = {
  custom_design: "custom design",
  repair: "repair",
  appraisal: "appraisal",
  purchase_question: "purchase question",
  other: "general",
};

/** The lead's kind as words, such as "custom design". */
export const leadKindWords = (kind: LeadKind) => KIND_WORDS[kind];

const shownTime = (isoTime: string) => `${isoTime.slice(0, 10)} ${isoTime.slice(11, 16)} UTC`;
const hoursText = (h: number) => {
  const rounded = Math.round(h * 10) / 10;
  return `${rounded} business ${rounded === 1 ? "hour" : "hours"}`;
};
const winText = (w: LeadWin) =>
  `${w.kind === "custom_order" ? "a custom order" : w.kind === "sale" ? "a sale" : "a payment"} (${w.recordId})${w.cents !== null ? ` of ${dollars(w.cents)}` : ""} on ${shownTime(w.at)}`;

function leadOf(d: Draft, organizationId: string, nowIso: string, s: Required_, known: boolean, priorSpendCents: number): Lead {
  const nowMs = Date.parse(nowIso);
  const selfBooked = d.first.type === "book";
  const { kind, reason } = inferLeadKind(d.inquiries);
  const replyDueAt = selfBooked ? null : addBusinessHours(d.first.at, s.replyTargetHours, s.storeHours);
  const lastActivity = [d.lastCustomerAt, d.lastStoreAt ?? d.lastCustomerAt].sort().at(-1)!;
  const storeSpokeLast = d.lastStoreAt !== null && d.awaitingSince === null;
  const quietSince = storeSpokeLast ? d.lastStoreAt! : null;
  let status: LeadStatus;
  let statusReason: string;
  let closedAt: string | null = null;
  if (d.won) {
    status = "won";
    statusReason = `won by ${winText(d.won)}`;
  } else if (d.firstReplyAt === null && d.bookedAt === null) {
    status = "waiting";
    statusReason = "nobody has answered yet";
  } else if (nowMs - Date.parse(lastActivity) >= s.closeAfterDays * DAY_MS) {
    status = "closed";
    statusReason = `no word either way for ${s.closeAfterDays} days`;
    closedAt = iso(Date.parse(lastActivity) + s.closeAfterDays * DAY_MS);
  } else if (quietSince !== null && nowMs - Date.parse(quietSince) >= s.quietDays * DAY_MS) {
    status = "gone_quiet";
    statusReason = `no word from the customer for ${Math.floor((nowMs - Date.parse(quietSince)) / DAY_MS)} days since the store answered on ${shownTime(quietSince)}`;
  } else {
    status = "replied";
    statusReason = d.firstReplyAt
      ? d.awaitingSince
        ? `the store first answered on ${shownTime(d.firstReplyAt)}; the customer wrote again on ${shownTime(d.awaitingSince)} and is waiting on an answer`
        : `the store first answered on ${shownTime(d.firstReplyAt)}`
      : `the customer booked an appointment themselves on ${shownTime(d.bookedAt!)}`;
  }
  const waiting = status === "waiting";
  const followUp =
    (status === "replied" || status === "gone_quiet") && quietSince !== null
      ? {
          dueAt: iso(Date.parse(quietSince) + s.quietDays * DAY_MS),
          suggestion: `No word from the customer since the store answered on ${d.lastStoreSystem ?? "its last channel"} on ${shownTime(quietSince)}. Follow up on ${d.lastCustomerSystem}, where they wrote last, about their ${KIND_WORDS[kind]} inquiry.`,
        }
      : null;
  const eventIds = [...new Set(d.signals.flatMap((x) => x.derivedFromEventIds))];
  return {
    id: leadId(d.customer, d.first.recordId),
    organizationId,
    customerRef: d.customer,
    knownCustomer: known,
    priorSpendCents,
    source: d.first.system,
    channel: d.first.channel,
    sources: [...d.sources].sort(),
    kind,
    kindReason: reason,
    status,
    statusReason,
    firstSeenAt: d.first.at,
    inquiries: d.count,
    replyDueAt,
    firstReplyAt: d.firstReplyAt,
    firstReplyBusinessHours: d.firstReplyAt === null ? null : businessHoursBetween(d.first.at, d.firstReplyAt, s.storeHours),
    pastDue: waiting && replyDueAt !== null && nowMs >= Date.parse(replyDueAt),
    waitingBusinessHours: waiting ? businessHoursBetween(d.first.at, nowIso, s.storeHours) : 0,
    lastCustomerAt: d.lastCustomerAt,
    lastStoreAt: d.lastStoreAt,
    awaitingAnswerSince: status === "replied" ? d.awaitingSince : null,
    followUp,
    won: d.won,
    closedAt,
    closedBy: closedAt ? "auto" : null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds,
    updatedAt: nowIso,
  };
}

/**
 * Every lead first seen in the last `lookbackDays`, worked out from the signals as of `now`, latest first seen
 * first. Pure: the same signals and time always give the same leads. Email from an address nothing else says is a
 * customer (no profile, form, booking or purchase) is left out, as the awaiting-reply rule does, since email alone
 * also brings newsletters, receipts and vendors.
 */
export function detectLeads(signals: readonly Signal[], organizationId: string, now: string, settings: LeadDeskSettings = {}): Lead[] {
  const s = leadDeskSettings(settings);
  const nowMs = Date.parse(now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const since = nowMs - s.lookbackDays * DAY_MS;
  const { items, known, emailOnly } = itemsByCustomer(signals, nowMs);
  const leads: Lead[] = [];
  for (const [customer, list] of items) {
    const isKnown = known.has(customer);
    if (emailOnly.get(customer) === true && !isKnown) continue;
    for (const d of draftsOf(customer, list, s)) {
      if (Date.parse(d.first.at) < since) continue;
      const prior = list.filter((i): i is Extract<Item, { type: "buy" }> => i.type === "buy" && i.win.kind === "sale" && later(i.at, d.first.at) < 0);
      leads.push(leadOf(d, organizationId, now, s, isKnown, prior.reduce((n, i) => n + (i.win.cents ?? 0), 0)));
    }
  }
  return leads.sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Reporting

/** A lead as the brief, ask and Slack show it: what it is, where it stands, and the events behind it. */
export interface LeadLine {
  id: string;
  kind: LeadKind;
  source: string;
  status: LeadStatus;
  firstSeenAt: string;
  replyDueAt: string | null;
  waitingBusinessHours: number;
  followUp: string | null;
  text: string;
  eventIds: string[];
}

export interface LeadDeskSummary {
  /** When the summary was worked out. */
  at: string;
  replyTargetHours: number;
  quietDays: number;
  counts: Record<LeadStatus, number>;
  /** How many waiting leads are past due, listed or not. */
  pastDueCount: number;
  /** Waiting past their reply time, longest wait first. */
  pastDue: LeadLine[];
  /** Waiting, not yet due, due soonest first. */
  dueSoon: LeadLine[];
  /** Gone quiet, with a suggested follow-up, longest quiet first. */
  goneQuiet: LeadLine[];
  /** Leads beyond the ones listed, across the three lists. */
  more: number;
  /** One line per list, for a brief or a Slack answer. */
  text: string;
}

/** How many leads each summary list shows. */
export const LEAD_LINES_SHOWN = 10;

function who(lead: Lead): string {
  if (lead.priorSpendCents > 0) return `a past customer who has spent ${dollars(lead.priorSpendCents)}`;
  return lead.knownCustomer ? "a known customer" : "a new contact";
}

/** One line about a lead, naming no customer: what it is, who in general terms, where, and what to do. */
export function leadLine(lead: Lead): LeadLine {
  const what = `${KIND_WORDS[lead.kind]} lead from ${who(lead)} on ${lead.source}, first seen ${shownTime(lead.firstSeenAt)}`;
  let state: string;
  if (lead.status === "waiting") {
    state = lead.pastDue
      ? `waiting ${hoursText(lead.waitingBusinessHours)} with no reply, past due since ${shownTime(lead.replyDueAt!)}`
      : lead.replyDueAt
        ? `waiting ${hoursText(lead.waitingBusinessHours)}, reply due by ${shownTime(lead.replyDueAt)}`
        : `waiting ${hoursText(lead.waitingBusinessHours)}`;
  } else state = lead.statusReason;
  const follow = lead.status === "gone_quiet" && lead.followUp ? lead.followUp.suggestion : null;
  return {
    id: lead.id,
    kind: lead.kind,
    source: lead.source,
    status: lead.status,
    firstSeenAt: lead.firstSeenAt,
    replyDueAt: lead.replyDueAt,
    waitingBusinessHours: lead.waitingBusinessHours,
    followUp: follow,
    text: `${what}: ${state}.${follow ? ` ${follow}` : ""} {${lead.id}}`,
    eventIds: lead.eventIds,
  };
}

/** The leads that need someone, as the brief and Slack say it. */
export function summarizeLeads(leads: readonly Lead[], at: string, settings: Pick<LeadDeskSettings, "replyTargetHours" | "quietDays"> = {}): LeadDeskSummary {
  const replyTargetHours = settings.replyTargetHours ?? LEAD_REPLY_TARGET_HOURS;
  const quietDays = settings.quietDays ?? LEAD_QUIET_DAYS;
  const counts = { waiting: 0, replied: 0, gone_quiet: 0, won: 0, closed: 0 } as Record<LeadStatus, number>;
  for (const l of leads) counts[l.status] += 1;
  const waiting = leads.filter((l) => l.status === "waiting");
  const pastDue = waiting.filter((l) => l.pastDue).sort((a, b) => b.waitingBusinessHours - a.waitingBusinessHours || a.firstSeenAt.localeCompare(b.firstSeenAt));
  const dueSoon = waiting.filter((l) => !l.pastDue).sort((a, b) => (a.replyDueAt ?? "~").localeCompare(b.replyDueAt ?? "~") || a.id.localeCompare(b.id));
  const goneQuiet = leads.filter((l) => l.status === "gone_quiet").sort((a, b) => (a.lastStoreAt ?? "").localeCompare(b.lastStoreAt ?? "") || a.id.localeCompare(b.id));
  const shown = (list: Lead[]) => list.slice(0, LEAD_LINES_SHOWN).map(leadLine);
  const more = [pastDue, dueSoon, goneQuiet].reduce((n, l) => n + Math.max(0, l.length - LEAD_LINES_SHOWN), 0);
  const summary = { at, replyTargetHours, quietDays, counts, pastDueCount: pastDue.length, pastDue: shown(pastDue), dueSoon: shown(dueSoon), goneQuiet: shown(goneQuiet), more };
  return { ...summary, text: leadDeskText(summary) };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The summary as plain text: the counts, then each list. */
export function leadDeskText(s: Omit<LeadDeskSummary, "text">): string {
  const open = s.counts.waiting + s.counts.replied + s.counts.gone_quiet;
  const total = open + s.counts.won + s.counts.closed;
  if (total === 0) return "No leads: no new inquiries have come in through the connected forms, messages, calls or bookings.";
  const lines = [
    `${plural(open, "open lead")}: ${s.counts.waiting} waiting for a first reply (${s.pastDueCount} past the ${plural(s.replyTargetHours, "business hour")} target), ${s.counts.replied} replied, ${s.counts.gone_quiet} gone quiet; ${s.counts.won} won and ${s.counts.closed} closed.`,
  ];
  if (s.pastDue.length) lines.push("Past due, answer these first:", ...s.pastDue.map((l) => `- ${l.text}`));
  if (s.dueSoon.length) lines.push("Waiting, not yet due:", ...s.dueSoon.map((l) => `- ${l.text}`));
  if (s.goneQuiet.length) lines.push(`Gone quiet (no word for ${plural(s.quietDays, "day")} after the store answered), follow up:`, ...s.goneQuiet.map((l) => `- ${l.text}`));
  if (s.more) lines.push(`and ${s.more} more.`);
  return lines.join("\n");
}

/** Words that make a question one about leads. */
const LEAD_WORDS = new Set(["lead", "leads", "inquiry", "inquiries", "enquiry", "enquiries", "prospect", "prospects"]);

/** True when text names leads or inquiries as a word ("what leads are waiting?"), read letter by letter, never by pattern. */
export function mentionsLeads(text: string): boolean {
  let word = "";
  for (const ch of `${text.slice(0, 2_000).toLowerCase()} `) {
    if (ch >= "a" && ch <= "z") {
      word += ch;
      continue;
    }
    if (LEAD_WORDS.has(word)) return true;
    word = "";
  }
  return false;
}
