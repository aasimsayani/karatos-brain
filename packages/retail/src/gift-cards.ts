import type { Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { addDays, cite, localDay, type Citation } from "./brief.js";
import { dollars, value } from "./department.js";
import { customerLinks } from "./departments/customer-match.js";
import { stableDigest } from "./lead-desk.js";

/**
 * The gift card desk: turning gift cards sold (most of them in the holidays)
 * into visits and sales. Read from what the store and point-of-sale
 * connectors already bring in:
 *
 * - cards sold: a sale's gift card lines (`sale.completed` lines marked
 *   `giftCard`, from Shopify's `isGiftCard`, Square's `GIFT_CARD` line items,
 *   Lightspeed X-Series lines with a gift card number and a point-of-sale
 *   export's gift card column) and Squarespace's `GIFT_CARD` order lines;
 * - cards redeemed: a sale paid (in part) with a gift card, kept as its
 *   `sale.credit_redeemed` signal, which outlasts raw-data retention, with the
 *   sale's total, so what the customer spent above the card is measured.
 *
 * Most platforms don't say which card paid for which sale without a gift card
 * scope the connectors don't ask for, so each redemption is matched to a card
 * by the best evidence there is, in order: the same card (a point-of-sale
 * export's card number, kept only as a keyed reference), the card's known
 * recipient, its buyer, and otherwise the oldest card with a balance
 * ("allocated", as unredeemed balances are usually aged when cards can't be
 * told apart). Every figure says how its cards were matched.
 *
 * Read-only: nothing is issued, adjusted, deactivated or sent; the gift card
 * writes the connectors declare stay behind the write gate. Outstanding
 * balances are a liability on the store's books, and how long a balance can
 * stay on them before unclaimed property (escheat) rules apply varies by
 * state: that is for the store's accountant, not this desk. Pure: the server
 * reads the data. See docs/gift-cards.md.
 */

// ---------------------------------------------------------------------------
// Settings

/** Sales: gift card lines sold, and the totals of the visits a card paid for. */
export const GIFT_CARD_SALE_TYPES = ["sale.completed"] as const;
/** Orders: Squarespace's, whose lines say GIFT_CARD (its orders say nothing of how they were paid). */
export const GIFT_CARD_ORDER_TYPES = ["order.updated"] as const;
/** Gift card spend on a sale (with its card reference when the system gives one), and the identity links. */
export const GIFT_CARD_SIGNAL_KINDS = ["sale.credit_redeemed", "customer.identity", "customer.touch"] as const;
/** Days unredeemed before a card is worth a nudge: GIFT_CARD_NUDGE_DAYS's default. */
export const GIFT_CARD_NUDGE_DAYS = 30;
/** GIFT_CARD_NUDGE_DAYS's bounds. */
export const GIFT_CARD_NUDGE_DAYS_RANGE = { min: 7, max: 180 } as const;
/** Days of sales read: three years, so most cards still out are seen being sold. */
export const GIFT_CARD_HISTORY_DAYS = 1096;
/** Most events of each kind one read takes. */
export const GIFT_CARD_MAX_EVENTS = 50_000;
/** Months shown for cards sold and redemption by issue month, the latest last. */
export const GIFT_CARD_MONTHS_SHOWN = 13;
/** The holiday window, store-local days, each year: from November 15 to December 31. */
export const GIFT_CARD_HOLIDAY = { from: { month: 11, day: 15 }, to: { month: 12, day: 31 } } as const;
/** Holiday seasons shown, the latest first. */
export const GIFT_CARD_SEASONS_SHOWN = 3;
/** Cards that reached the nudge age unredeemed, and were followed long enough after, before the store's own late redemption rate is used. */
export const GIFT_CARD_MIN_CARDS = 10;
/** Redemption visits with a known total before the store's own spend over the card is used. */
export const GIFT_CARD_MIN_VISITS = 10;
/** Days after the nudge age a card is followed to see whether it was redeemed later anyway. */
export const GIFT_CARD_LATE_WINDOW_DAYS = 90;
/** Age buckets of the outstanding balance, in days since the card was sold: each up to and including `to`. */
export const GIFT_CARD_AGE_BUCKETS = [
  { id: "0_30", label: "0 to 30 days", to: 30 },
  { id: "31_90", label: "31 to 90 days", to: 90 },
  { id: "91_180", label: "91 to 180 days", to: 180 },
  { id: "181_365", label: "181 days to a year", to: 365 },
  { id: "over_365", label: "over a year", to: null },
] as const;
export type GiftCardAgeBucket = (typeof GIFT_CARD_AGE_BUCKETS)[number]["id"];
/** Cards past the nudge age the money list takes, the biggest balance first. */
export const GIFT_CARD_MONEY_TOP = 10;
/** Cards the text and the brief list. */
export const GIFT_CARD_TEXT_SHOWN = 5;
/** Event ids cited per item, at most. */
const CITED = 20;

export interface GiftCardSettings {
  /** GIFT_CARD_NUDGE_DAYS. */
  nudgeDays: number;
}

export function giftCardSettings(settings: Partial<GiftCardSettings> = {}): GiftCardSettings {
  const nudgeDays = settings.nudgeDays ?? GIFT_CARD_NUDGE_DAYS;
  if (!Number.isInteger(nudgeDays) || nudgeDays < GIFT_CARD_NUDGE_DAYS_RANGE.min || nudgeDays > GIFT_CARD_NUDGE_DAYS_RANGE.max) {
    throw new RangeError(`GIFT_CARD_NUDGE_DAYS must be a whole number from ${GIFT_CARD_NUDGE_DAYS_RANGE.min} to ${GIFT_CARD_NUDGE_DAYS_RANGE.max}`);
  }
  return { nudgeDays };
}

// ---------------------------------------------------------------------------
// Rates

export type GiftCardRateName = "giftCardNudge";

export interface GiftCardRate {
  rate: number;
  label: string;
  from: "store" | "default";
}

/** The named planning rates, until the store's own history can say. */
export const GIFT_CARD_RATES: Readonly<Record<GiftCardRateName, GiftCardRate>> = {
  giftCardNudge: { rate: 0.25, label: "of gift cards unredeemed past the nudge age are redeemed once the holder is reminded (a planning figure)", from: "default" },
};
/** The planning figure for what a recipient spends above the card on the visit, as a share of the card. */
export const GIFT_CARD_UPLIFT_PLANNING = { rate: 0.4, label: "spent above the card's value on a redemption visit (a planning figure)", from: "default" as const };

// ---------------------------------------------------------------------------
// Which systems say what

/** What each connector says about gift cards: whether it shows cards sold, and cards spent. Anything not listed says neither. */
export const GIFT_CARD_SYSTEMS: Readonly<Record<string, { name: string; sold: boolean; redeemed: boolean; how: string }>> = {
  shopify: { name: "Shopify", sold: true, redeemed: true, how: "order lines marked isGiftCard; gift card payments from the order's transactions (gateway gift_card)" },
  square: { name: "Square", sold: true, redeemed: true, how: "order line items of type GIFT_CARD; tenders of type SQUARE_GIFT_CARD" },
  lightspeed: { name: "Lightspeed X-Series", sold: true, redeemed: true, how: "sale lines with a gift card number (the number isn't kept); payments of a type the store named for gift cards" },
  inventory_pos: { name: "point-of-sale exports", sold: true, redeemed: true, how: "the export's gift card columns: the card a line sells, its recipient, the card that paid and how much" },
  sftp_exports: { name: "point-of-sale exports over SFTP", sold: true, redeemed: true, how: "the export's gift card columns: the card a line sells, its recipient, the card that paid and how much" },
  squarespace: { name: "Squarespace", sold: true, redeemed: false, how: "order lines of type GIFT_CARD; its orders don't say how they were paid" },
  woocommerce: { name: "WooCommerce", sold: false, redeemed: true, how: "only an order whose payment method says gift (gift cards are an extension, not in the core REST API)" },
  bigcommerce: { name: "BigCommerce", sold: false, redeemed: true, how: "only an order whose payment method says gift; gift certificates aren't read" },
  clover: { name: "Clover", sold: false, redeemed: true, how: "only a payment whose tender says gift" },
};

/** Sales systems the instance can connect that show no gift cards at all. */
export const GIFT_CARD_BLIND_SYSTEMS: Readonly<Record<string, string>> = {
  lightspeed_r: "Lightspeed R-Series",
  wix: "Wix",
  etsy: "Etsy",
  amazon: "Amazon",
  ebay: "eBay",
  whatnot: "Whatnot",
  watchtraderhub: "WatchTraderHub",
  cin7: "Cin7",
  acumatica_jewelshop: "Acumatica JewelShop",
};

// ---------------------------------------------------------------------------
// Reading

export type GiftCardMatch = "card" | "recipient" | "buyer" | "allocated";

/** One gift card sold, as the desk reads it. */
export interface GiftCardRecord {
  /** `gc_` and a digest of its system and card (its reference, or its sale and line): the same every time it is read. */
  id: string;
  system: string;
  saleId: string;
  issuedAt: string;
  /** Store-local day it was sold. */
  issuedDay: string;
  channel: string;
  amountCents: number;
  /** The keyed reference of the card itself, when the system gives one (a point-of-sale export's card number, keyed); never the number. */
  cardRef: string | null;
  /** The buyer's customer reference on the sale, before identity matching. */
  buyerRef: string | null;
  buyer: string | null;
  /** The recipient's customer reference, when the system says who the card is for. */
  recipientRef: string | null;
  recipient: string | null;
  /** In the holiday window (November 15 to December 31). */
  holiday: boolean;
  eventIds: string[];
}

/** One visit paid in part with a gift card. */
export interface GiftCardRedemption {
  saleId: string;
  system: string;
  at: number;
  customerRef: string | null;
  customer: string | null;
  cardRef: string | null;
  /** Gift card spend on the sale. */
  amountCents: number;
  /** The sale's total, or null when the sale itself wasn't read. */
  totalCents: number | null;
  /** What the customer spent above the card: total − card − any gift card bought in the same sale, never below 0; null without a total. */
  overCents: number | null;
  eventIds: string[];
}

const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObject) : []);
const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 10_000) / 10_000 : null);

/** True when a store-local YYYY-MM-DD day is in the holiday window. */
export function inHolidayWindow(day: string): boolean {
  const md = Number(day.slice(5, 7)) * 100 + Number(day.slice(8, 10));
  return md >= GIFT_CARD_HOLIDAY.from.month * 100 + GIFT_CARD_HOLIDAY.from.day && md <= GIFT_CARD_HOLIDAY.to.month * 100 + GIFT_CARD_HOLIDAY.to.day;
}

/** The median of a list, rounded to one decimal; null when empty. */
export function giftCardMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const m = s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  return Math.round(m * 10) / 10;
}

/** The p-th percentile (0 to 1) by nearest rank; null when empty. */
export function giftCardPercentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
}

function readable(events: readonly StoredEvent[], type: string): StoredEvent[] {
  return events
    .filter((e) => e.type === type)
    .map((e) => durableEvent(e))
    .filter((e) => !payloadGone(e) && !Number.isNaN(Date.parse(e.occurredAt)))
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id));
}

interface SaleFacts {
  saleId: string;
  system: string;
  at: number;
  totalCents: number | null;
  /** Gift cards bought in the same sale. */
  giftCardCents: number;
  customerRef: string | null;
  channel: string;
  payments: { method: string; amountCents: number; cardRef: string | null }[] | null;
  eventId: string;
}

/**
 * Every gift card sold, oldest first: each gift card line of a sale (a line of 2 is two cards), each sale once by its
 * id (the latest version, at its first time), and each paid Squarespace order's GIFT_CARD lines.
 */
export function readGiftCards(events: readonly StoredEvent[], timeZone: string, customerOf: (ref: string) => string = (r) => r): { cards: GiftCardRecord[]; sales: Map<string, SaleFacts> } {
  const sales = new Map<string, SaleFacts>();
  const cards = new Map<string, GiftCardRecord>();
  const first = new Map<string, number>();
  for (const e of readable(events, "sale.completed")) {
    const p = e.payload;
    const saleId = str(p.saleId);
    if (!saleId) continue;
    const at = Date.parse(e.occurredAt);
    const firstAt = Math.min(first.get(saleId) ?? at, at);
    first.set(saleId, firstAt);
    const customerRef = str(p.customerId);
    const channel = str(p.channel, 40) ?? e.source;
    const payments = Array.isArray(p.payments) ? list(p.payments).map((pay) => ({ method: str(pay.method, 40) ?? "other", amountCents: nonNegInt(pay.amountCents) ?? 0, cardRef: str(pay.giftCardRef, 128) })) : null;
    let giftCardCents = 0;
    // A sale sent again is the same sale: its cards are replaced by the latest version's.
    for (const [k, c] of cards) if (c.system === e.source && c.saleId === saleId) cards.delete(k);
    list(p.lines).forEach((l, part) => {
      if (l.giftCard !== true) return;
      const quantity = nonNegInt(l.quantity) ?? 0;
      const unit = nonNegInt(l.unitPriceCents);
      if (!quantity || unit === null) return;
      const total = Math.max(0, unit * quantity - (nonNegInt(l.discountCents) ?? 0));
      giftCardCents += total;
      const cardRef = quantity === 1 ? str(l.giftCardRef, 128) : null;
      const recipientRef = str(l.recipientId, 128);
      const day = localDay(firstAt, timeZone);
      for (let i = 0; i < quantity; i++) {
        // The cents split evenly, the first cards taking any odd cent.
        const amountCents = Math.floor(total / quantity) + (i < total % quantity ? 1 : 0);
        const key = cardRef ? `${e.source}\u0000card\u0000${cardRef}` : `${e.source}\u0000${saleId}\u0000${part}\u0000${i}`;
        cards.set(key, {
          id: `gc_${stableDigest(key)}`,
          system: e.source,
          saleId,
          issuedAt: iso(firstAt),
          issuedDay: day,
          channel,
          amountCents,
          cardRef,
          buyerRef: customerRef,
          buyer: customerRef ? customerOf(customerRef) : null,
          recipientRef,
          recipient: recipientRef ? customerOf(recipientRef) : null,
          holiday: inHolidayWindow(day),
          eventIds: [e.id],
        });
      }
    });
    sales.set(saleId, { saleId, system: e.source, at: firstAt, totalCents: nonNegInt(p.totalCents), giftCardCents, customerRef, channel, payments, eventId: e.id });
  }
  // Squarespace: an order's latest version, paid and not a test, its GIFT_CARD lines.
  const orders = new Map<string, StoredEvent>();
  for (const e of readable(events, "order.updated")) {
    const p = e.payload;
    const id = str(p.orderId);
    if (!id || !list(p.lines).some((l) => l.type === "GIFT_CARD")) continue;
    orders.set(`${e.source}\u0000${id}`, e);
  }
  for (const e of orders.values()) {
    const p = e.payload;
    if (p.testMode === true || str(p.payment)?.toUpperCase() !== "PAID") continue;
    const at = Date.parse(str(p.createdAt) ?? e.occurredAt) || Date.parse(e.occurredAt);
    const day = localDay(at, timeZone);
    const customerRef = str(p.customerId);
    const orderId = str(p.orderId)!;
    list(p.lines).forEach((l, part) => {
      if (l.type !== "GIFT_CARD") return;
      const quantity = nonNegInt(l.quantity) ?? 0;
      const unit = nonNegInt(l.unitPriceCents);
      if (!quantity || unit === null) return;
      for (let i = 0; i < quantity; i++) {
        const key = `${e.source}\u0000${orderId}\u0000${part}\u0000${i}`;
        cards.set(key, {
          id: `gc_${stableDigest(key)}`,
          system: e.source,
          saleId: orderId,
          issuedAt: iso(at),
          issuedDay: day,
          channel: "online",
          amountCents: unit,
          cardRef: null,
          buyerRef: customerRef,
          buyer: customerRef ? customerOf(customerRef) : null,
          recipientRef: null,
          recipient: null,
          holiday: inHolidayWindow(day),
          eventIds: [e.id],
        });
      }
    });
  }
  return { cards: [...cards.values()].sort((a, b) => a.issuedAt.localeCompare(b.issuedAt) || a.id.localeCompare(b.id)), sales };
}

/**
 * Every visit a gift card paid for, oldest first: from the `sale.credit_redeemed` signals (each by its subject once, the
 * latest), with the sale's total and gift cards bought in it; a sale read with gift card payments and no signal (before
 * the signal existed) from its own payments.
 */
export function readRedemptions(signals: readonly Signal[], sales: ReadonlyMap<string, SaleFacts>, customerOf: (ref: string) => string = (r) => r): GiftCardRedemption[] {
  const parts = new Map<string, Signal>();
  for (const s of signals) {
    if (s.kind !== "sale.credit_redeemed") continue;
    const seen = parts.get(s.subject.id);
    if (!seen || Date.parse(s.observedAt) >= Date.parse(seen.observedAt)) parts.set(s.subject.id, s);
  }
  const bySale = new Map<string, { at: number; customerRef: string | null; cardRef: string | null; cents: number; eventIds: string[] }>();
  for (const s of parts.values()) {
    const v = value<{ saleId?: unknown; customerId?: unknown; amountCents?: unknown; giftCardRef?: unknown }>(s);
    const saleId = str(v.saleId);
    const cents = nonNegInt(v.amountCents);
    const at = Date.parse(s.observedAt);
    if (!saleId || cents === null || Number.isNaN(at)) continue;
    const row = bySale.get(saleId) ?? { at, customerRef: str(v.customerId), cardRef: null, cents: 0, eventIds: [] };
    row.at = Math.min(row.at, at);
    row.cents += cents;
    row.cardRef ??= str(v.giftCardRef, 128);
    row.customerRef ??= str(v.customerId);
    for (const id of s.derivedFromEventIds) if (!row.eventIds.includes(id)) row.eventIds.push(id);
    bySale.set(saleId, row);
  }
  for (const s of sales.values()) {
    if (bySale.has(s.saleId) || !s.payments) continue;
    const cards = s.payments.filter((p) => p.method === "gift_card" && p.amountCents > 0);
    if (!cards.length) continue;
    bySale.set(s.saleId, { at: s.at, customerRef: s.customerRef, cardRef: cards.find((c) => c.cardRef)?.cardRef ?? null, cents: cards.reduce((n, c) => n + c.amountCents, 0), eventIds: [s.eventId] });
  }
  return [...bySale.entries()]
    .map(([saleId, r]) => {
      const sale = sales.get(saleId);
      const totalCents = sale?.totalCents ?? null;
      return {
        saleId,
        system: sale?.system ?? "unknown",
        at: sale ? Math.min(sale.at, r.at) : r.at,
        customerRef: r.customerRef,
        customer: r.customerRef ? customerOf(r.customerRef) : null,
        cardRef: r.cardRef,
        amountCents: r.cents,
        totalCents,
        overCents: totalCents === null ? null : Math.max(0, totalCents - r.cents - (sale?.giftCardCents ?? 0)),
        eventIds: r.eventIds.slice(0, CITED),
      };
    })
    .sort((a, b) => a.at - b.at || a.saleId.localeCompare(b.saleId));
}

// ---------------------------------------------------------------------------
// Matching redemptions to cards

/** One card's ledger: what was spent from it, when it was first used, and how its redemptions were matched. */
export interface GiftCardLedger {
  card: GiftCardRecord;
  redeemedCents: number;
  balanceCents: number;
  firstRedeemedAt: number | null;
  /** How its first redemption was matched; null when never redeemed. */
  matchedBy: GiftCardMatch | null;
  /** The visits it paid for, by sale id. */
  sales: string[];
}

export interface GiftCardMatching {
  ledgers: GiftCardLedger[];
  /** Redemptions or parts of them no card read could take: cards sold before the history read or in a system not connected. */
  unmatched: { redemptions: number; cents: number };
  byMethod: Record<GiftCardMatch, number>;
}

/**
 * Matches each redemption, oldest first, to the cards sold before it: the same card by its reference; else the oldest
 * card with a balance whose recipient is the customer; else whose buyer is; else (allocated) the oldest card with a
 * balance and no card reference whose recipient isn't someone else, from the same system first, spilling into the next
 * oldest. A redemption that names a card nobody read sold is unmatched. Pure.
 */
export function matchRedemptions(cards: readonly GiftCardRecord[], redemptions: readonly GiftCardRedemption[], nowMs: number): GiftCardMatching {
  const ledgers = cards.map((card) => ({ card, redeemedCents: 0, balanceCents: card.amountCents, firstRedeemedAt: null as number | null, matchedBy: null as GiftCardMatch | null, sales: [] as string[] }));
  const byRef = new Map<string, GiftCardLedger>();
  for (const l of ledgers) if (l.card.cardRef) byRef.set(`${l.card.system}\u0000${l.card.cardRef}`, l);
  const unmatched = { redemptions: 0, cents: 0 };
  const byMethod: Record<GiftCardMatch, number> = { card: 0, recipient: 0, buyer: 0, allocated: 0 };
  const apply = (l: GiftCardLedger, cents: number, r: GiftCardRedemption, how: GiftCardMatch) => {
    const take = Math.min(cents, l.balanceCents);
    l.balanceCents -= take;
    l.redeemedCents += take;
    if (l.firstRedeemedAt === null) {
      l.firstRedeemedAt = r.at;
      l.matchedBy = how;
      byMethod[how]++;
    }
    if (!l.sales.includes(r.saleId)) l.sales.push(r.saleId);
    return cents - take;
  };
  const open = (r: GiftCardRedemption) => ledgers.filter((l) => l.balanceCents > 0 && Date.parse(l.card.issuedAt) <= r.at);
  for (const r of redemptions) {
    if (r.at > nowMs || r.amountCents <= 0) continue;
    let left = r.amountCents;
    if (r.cardRef) {
      const l = byRef.get(`${r.system}\u0000${r.cardRef}`);
      if (l && Date.parse(l.card.issuedAt) <= r.at) left = apply(l, left, r, "card");
      else {
        // A card the store's system names that nobody read being sold: from before the history read.
        unmatched.redemptions++;
        unmatched.cents += left;
        continue;
      }
    } else if (r.customer !== null) {
      const recipient = open(r).find((l) => l.card.recipient === r.customer && l.card.cardRef === null);
      const buyer = recipient ? undefined : open(r).find((l) => l.card.buyer === r.customer && l.card.cardRef === null && (l.card.recipient === null || l.card.recipient === r.customer));
      if (recipient) left = apply(recipient, left, r, "recipient");
      else if (buyer) left = apply(buyer, left, r, "buyer");
    }
    if (left > 0 && !r.cardRef) {
      const pool = open(r).filter((l) => l.card.cardRef === null && (l.card.recipient === null || r.customer === null || l.card.recipient === r.customer));
      const ordered = [...pool.filter((l) => l.card.system === r.system), ...pool.filter((l) => l.card.system !== r.system)];
      for (const l of ordered) {
        if (left <= 0) break;
        left = apply(l, left, r, "allocated");
      }
    }
    if (left > 0) {
      unmatched.redemptions++;
      unmatched.cents += left;
    }
  }
  return { ledgers, unmatched, byMethod };
}

// ---------------------------------------------------------------------------
// The desk

export interface GiftCardPeriodRow {
  key: string;
  cards: number;
  valueCents: number;
}

export interface GiftCardSeason {
  /** The year the season ends in. */
  season: string;
  fromDay: string;
  toDay: string;
  /** True while the window is under way. */
  inProgress: boolean;
  cards: number;
  valueCents: number;
  /** Of the cards sold in that calendar year, the share sold in the window; null with none. */
  shareOfYear: number | null;
}

export interface GiftCardMonthRow {
  month: string;
  issued: number;
  issuedCents: number;
  /** Cards with any redemption. */
  redeemed: number;
  redeemedCents: number;
  /** redeemed / issued. */
  rate: number | null;
  /** redeemedCents / issuedCents. */
  valueRate: number | null;
}

export interface GiftCardItem {
  id: string;
  system: string;
  issuedAt: string;
  issuedDay: string;
  ageDays: number;
  channel: string;
  amountCents: number;
  balanceCents: number;
  holiday: boolean;
  /** The keyed reference of whoever holds it (the recipient, or the buyer), never a name or a contact detail; null when the sale names no one. */
  holderRef: string | null;
  holderKnown: "recipient" | "buyer" | null;
  cardRef: string | null;
  /** balance × (1 + spend over the card) × the nudge rate, to the cent. */
  valueCents: number;
  formula: string;
  why: string;
  nextStep: string;
  eventIds: string[];
}

export interface GiftCardNudgeValue {
  balanceCents: number;
  /** The share of the balance expected to be redeemed once nudged. */
  rate: number;
  rateLabel: string;
  rateFrom: "store" | "default";
  /** What a redemption visit brings above the card, as a share of the card. */
  uplift: number;
  upliftLabel: string;
  upliftFrom: "store" | "default";
  /** balance × rate × (1 + uplift): the card redeemed and the spend above it. */
  valueCents: number;
  /** balance × rate × uplift: only the spend above the card, the money not already paid. */
  newMoneyCents: number;
  formula: string;
}

export interface GiftCardDesk {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  status: "ok" | "no_data";
  settings: GiftCardSettings;
  rates: Record<GiftCardRateName, GiftCardRate>;
  issued: {
    last30: { cards: number; valueCents: number };
    last90: { cards: number; valueCents: number };
    last365: { cards: number; valueCents: number };
    byMonth: GiftCardPeriodRow[];
    /** Over the last year. */
    byChannel: GiftCardPeriodRow[];
    holidays: GiftCardSeason[];
    citation: Citation;
  };
  outstanding: {
    cards: number;
    balanceCents: number;
    buckets: { id: GiftCardAgeBucket; label: string; cards: number; balanceCents: number }[];
    /** Of the balance, the part on cards sold in a holiday window. */
    holidayBalanceCents: number;
    citation: Citation;
  };
  redemption: {
    byIssueMonth: GiftCardMonthRow[];
    /** Every card read: redeemed (any) over sold. */
    overall: { issued: number; redeemed: number; rate: number | null; issuedCents: number; redeemedCents: number; valueRate: number | null };
    byMethod: Record<GiftCardMatch, number>;
    unmatched: { redemptions: number; cents: number };
  };
  spendOver: {
    /** Redemption visits in the last year with a known total. */
    visits: number;
    /** Of those, the visits where the customer spent above the card. */
    visitsOver: number;
    medianCents: number | null;
    totalCents: number;
    cardCents: number;
    /** totalCents / cardCents: what a visit brings above the card, per dollar of card. */
    ratio: number | null;
    citation: Citation;
  };
  daysToFirst: {
    cards: number;
    median: number | null;
    p75: number | null;
    /** From cards matched by their card, recipient or buyer only, not allocated. */
    observed: { cards: number; median: number | null };
  };
  unredeemed: {
    days: number;
    /** Never redeemed and at least `days` old. */
    cards: number;
    balanceCents: number;
    holiday: { cards: number; balanceCents: number };
    /** Of them, with a holder the store knows (recipient or buyer). */
    holderKnown: number;
    items: GiftCardItem[];
  };
  nudge: GiftCardNudgeValue;
  coverage: {
    /** Connected systems and what each says about gift cards. */
    systems: { id: string; name: string; sold: boolean; redeemed: boolean; how: string }[];
    /** Connected sales systems that say nothing about gift cards. */
    blind: string[];
  };
  missing: string[];
  notes: string[];
  text: string;
}

export interface GiftCardInput {
  organizationId: string;
  timeZone: string;
  now: string;
  /** GIFT_CARD_SALE_TYPES and GIFT_CARD_ORDER_TYPES over GIFT_CARD_HISTORY_DAYS. */
  events: readonly StoredEvent[];
  truncated?: boolean;
  /** GIFT_CARD_SIGNAL_KINDS. */
  signals: readonly Signal[];
  /** ENABLED_INTEGRATIONS, to say which connected systems show gift cards. */
  connected?: readonly string[];
  settings?: Partial<GiftCardSettings>;
}

/** What the desk is built from, read once: the cards, the redemptions and each card's ledger. */
export function readGiftCardFacts(input: Pick<GiftCardInput, "events" | "signals" | "now" | "timeZone">) {
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be a time");
  const links = customerLinks(input.signals);
  const customerOf = (ref: string) => links.find(ref);
  const { cards: all, sales } = readGiftCards(input.events, input.timeZone, customerOf);
  const cards = all.filter((c) => Date.parse(c.issuedAt) <= nowMs);
  const redemptions = readRedemptions(input.signals, sales, customerOf).filter((r) => r.at <= nowMs);
  const matching = matchRedemptions(cards, redemptions, nowMs);
  return { nowMs, cards, sales, redemptions, matching, customerOf };
}

const monthOf = (day: string) => day.slice(0, 7);
const ageOf = (issuedAt: string, nowMs: number) => Math.max(0, Math.floor((nowMs - Date.parse(issuedAt)) / DAY_MS));

/** The last `n` months, oldest first, ending with the month of `today`. */
function lastMonths(today: string, n: number): string[] {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1;
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.UTC(y, m - (n - 1 - i), 1));
    return d.toISOString().slice(0, 7);
  });
}

/**
 * The store's own figures for what a nudge is worth, or the named planning figures: the late redemption rate (of the
 * cards that reached `nudgeDays` unredeemed and were followed GIFT_CARD_LATE_WINDOW_DAYS more, the share redeemed after)
 * with GIFT_CARD_MIN_CARDS of them, and the spend over the card with GIFT_CARD_MIN_VISITS visits.
 */
export function nudgeRates(ledgers: readonly GiftCardLedger[], spend: { visits: number; ratio: number | null }, nudgeDays: number, nowMs: number): { rate: GiftCardRate; uplift: { rate: number; label: string; from: "store" | "default" }; reached: number; later: number } {
  const reached = ledgers.filter((l) => {
    const issued = Date.parse(l.card.issuedAt);
    if (nowMs - issued < (nudgeDays + GIFT_CARD_LATE_WINDOW_DAYS) * DAY_MS) return false;
    return l.firstRedeemedAt === null || l.firstRedeemedAt - issued >= nudgeDays * DAY_MS;
  });
  const later = reached.filter((l) => l.firstRedeemedAt !== null && l.firstRedeemedAt - Date.parse(l.card.issuedAt) <= (nudgeDays + GIFT_CARD_LATE_WINDOW_DAYS) * DAY_MS).length;
  const rate: GiftCardRate =
    reached.length >= GIFT_CARD_MIN_CARDS
      ? { rate: Math.round((later / reached.length) * 10_000) / 10_000, label: `of this store's cards still unredeemed at ${nudgeDays} days were redeemed in the ${GIFT_CARD_LATE_WINDOW_DAYS} days after (${later} of ${reached.length})`, from: "store" }
      : GIFT_CARD_RATES.giftCardNudge;
  const uplift =
    spend.visits >= GIFT_CARD_MIN_VISITS && spend.ratio !== null
      ? { rate: spend.ratio, label: `spent above the card on this store's redemption visits in the last year (${spend.visits} visits)`, from: "store" as const }
      : GIFT_CARD_UPLIFT_PLANNING;
  return { rate, uplift, reached: reached.length, later };
}

function itemOf(l: GiftCardLedger, nowMs: number, rate: GiftCardRate, uplift: { rate: number }, nudgeDays: number): GiftCardItem {
  const c = l.card;
  const age = ageOf(c.issuedAt, nowMs);
  const holderRef = c.recipientRef ?? c.buyerRef;
  const holderKnown = c.recipientRef ? "recipient" : c.buyerRef ? "buyer" : null;
  const base = Math.round(l.balanceCents * (1 + uplift.rate));
  const valueCents = Math.round(base * rate.rate);
  return {
    id: c.id,
    system: c.system,
    issuedAt: c.issuedAt,
    issuedDay: c.issuedDay,
    ageDays: age,
    channel: c.channel,
    amountCents: c.amountCents,
    balanceCents: l.balanceCents,
    holiday: c.holiday,
    holderRef,
    holderKnown,
    cardRef: c.cardRef,
    valueCents,
    formula: `${dollars(l.balanceCents)} balance × (1 + ${pctText(uplift.rate)} spend over the card) × ${pctText(rate.rate)} (${rate.label}) = ${dollars(valueCents)}`,
    why: `A ${dollars(c.amountCents)} gift card sold ${c.issuedDay}${c.holiday ? " in the holidays" : ""} (${c.channel}), unredeemed for ${plural(age, "day")}, past the ${nudgeDays}-day nudge age.`,
    nextStep:
      holderKnown === "recipient"
        ? "Remind the recipient of their balance and invite them in, from the store's own email or text tool; KaratOS sends nothing."
        : holderKnown === "buyer"
          ? "Thank the buyer and ask them to remind whoever they gave it to that it's waiting; KaratOS sends nothing."
          : "The sale names no customer: put a gift card reminder at the counter and in the next email to the store's list.",
    eventIds: c.eventIds.slice(0, CITED),
  };
}

/** The gift card desk as of `now`. Pure: the same input always gives the same desk. */
export function buildGiftCardDesk(input: GiftCardInput): GiftCardDesk {
  const settings = giftCardSettings(input.settings);
  const { nowMs, cards, redemptions, matching } = readGiftCardFacts(input);
  const tz = input.timeZone;
  const today = localDay(nowMs, tz);
  const { ledgers, unmatched, byMethod } = matching;
  const cardCite = (ls: readonly GiftCardLedger[]): Citation => ({ eventIds: [...new Set(ls.flatMap((l) => l.card.eventIds))].slice(0, CITED), systems: [...new Set(ls.map((l) => l.card.system))].sort() });

  // Cards sold.
  const since = (days: number) => {
    const from = addDays(today, -(days - 1));
    const ls = cards.filter((c) => c.issuedDay >= from);
    return { cards: ls.length, valueCents: ls.reduce((n, c) => n + c.amountCents, 0) };
  };
  const months = lastMonths(today, GIFT_CARD_MONTHS_SHOWN);
  const byMonth = months.map((m) => {
    const ls = cards.filter((c) => monthOf(c.issuedDay) === m);
    return { key: m, cards: ls.length, valueCents: ls.reduce((n, c) => n + c.amountCents, 0) };
  });
  const yearFrom = addDays(today, -364);
  const channels = new Map<string, GiftCardPeriodRow>();
  for (const c of cards) {
    if (c.issuedDay < yearFrom) continue;
    const row = channels.get(c.channel) ?? { key: c.channel, cards: 0, valueCents: 0 };
    row.cards++;
    row.valueCents += c.amountCents;
    channels.set(c.channel, row);
  }
  const thisYear = Number(today.slice(0, 4));
  const fromOf = (y: number) => `${y}-${String(GIFT_CARD_HOLIDAY.from.month).padStart(2, "0")}-${String(GIFT_CARD_HOLIDAY.from.day).padStart(2, "0")}`;
  const toOf = (y: number) => `${y}-${String(GIFT_CARD_HOLIDAY.to.month).padStart(2, "0")}-${String(GIFT_CARD_HOLIDAY.to.day).padStart(2, "0")}`;
  const latestSeason = today >= fromOf(thisYear) ? thisYear : thisYear - 1;
  const holidays: GiftCardSeason[] = Array.from({ length: GIFT_CARD_SEASONS_SHOWN }, (_, i) => {
    const y = latestSeason - i;
    const ls = cards.filter((c) => c.issuedDay >= fromOf(y) && c.issuedDay <= toOf(y));
    const year = cards.filter((c) => c.issuedDay.startsWith(`${y}-`));
    return { season: String(y), fromDay: fromOf(y), toDay: toOf(y), inProgress: today >= fromOf(y) && today <= toOf(y), cards: ls.length, valueCents: ls.reduce((n, c) => n + c.amountCents, 0), shareOfYear: ratio(ls.length, year.length) };
  });

  // Outstanding balance.
  const open = ledgers.filter((l) => l.balanceCents > 0);
  const buckets = GIFT_CARD_AGE_BUCKETS.map((b, i) => {
    const lower = i === 0 ? -1 : GIFT_CARD_AGE_BUCKETS[i - 1]!.to!;
    const ls = open.filter((l) => {
      const age = ageOf(l.card.issuedAt, nowMs);
      return age > lower && (b.to === null || age <= b.to);
    });
    return { id: b.id, label: b.label, cards: ls.length, balanceCents: ls.reduce((n, l) => n + l.balanceCents, 0) };
  });

  // Redemption by issue month.
  const byIssueMonth = months.map((m) => {
    const ls = ledgers.filter((l) => monthOf(l.card.issuedDay) === m);
    const redeemed = ls.filter((l) => l.firstRedeemedAt !== null);
    const issuedCents = ls.reduce((n, l) => n + l.card.amountCents, 0);
    const redeemedCents = ls.reduce((n, l) => n + l.redeemedCents, 0);
    return { month: m, issued: ls.length, issuedCents, redeemed: redeemed.length, redeemedCents, rate: ratio(redeemed.length, ls.length), valueRate: ratio(redeemedCents, issuedCents) };
  });
  const allIssuedCents = ledgers.reduce((n, l) => n + l.card.amountCents, 0);
  const allRedeemedCents = ledgers.reduce((n, l) => n + l.redeemedCents, 0);
  const everRedeemed = ledgers.filter((l) => l.firstRedeemedAt !== null);

  // Spend over the card, on the last year's redemption visits with a known total.
  const visits = redemptions.filter((r) => r.overCents !== null && r.at > nowMs - 365 * DAY_MS);
  const overTotal = visits.reduce((n, r) => n + r.overCents!, 0);
  const cardCents = visits.reduce((n, r) => n + r.amountCents, 0);
  const medianOver = giftCardMedian(visits.map((r) => r.overCents!));
  const spendOver = {
    visits: visits.length,
    visitsOver: visits.filter((r) => r.overCents! > 0).length,
    medianCents: medianOver === null ? null : Math.round(medianOver),
    totalCents: overTotal,
    cardCents,
    ratio: ratio(overTotal, cardCents),
    citation: { eventIds: [...new Set(visits.flatMap((r) => r.eventIds))].slice(0, CITED), systems: [...new Set(visits.map((r) => r.system))].sort() },
  };

  // Days to first redemption.
  const days = everRedeemed.map((l) => Math.floor((l.firstRedeemedAt! - Date.parse(l.card.issuedAt)) / DAY_MS));
  const observed = everRedeemed.filter((l) => l.matchedBy !== "allocated").map((l) => Math.floor((l.firstRedeemedAt! - Date.parse(l.card.issuedAt)) / DAY_MS));

  // Unredeemed past the nudge age, and what nudging them is worth.
  const { rate, uplift } = nudgeRates(ledgers, spendOver, settings.nudgeDays, nowMs);
  const rates: Record<GiftCardRateName, GiftCardRate> = { giftCardNudge: rate };
  const stale = ledgers.filter((l) => l.firstRedeemedAt === null && l.balanceCents > 0 && ageOf(l.card.issuedAt, nowMs) >= settings.nudgeDays);
  const items = stale.map((l) => itemOf(l, nowMs, rate, uplift, settings.nudgeDays)).sort((a, b) => b.balanceCents - a.balanceCents || a.issuedAt.localeCompare(b.issuedAt) || a.id.localeCompare(b.id));
  const staleBalance = stale.reduce((n, l) => n + l.balanceCents, 0);
  const nudgeValue = Math.round(staleBalance * rate.rate * (1 + uplift.rate));
  const newMoney = Math.round(staleBalance * rate.rate * uplift.rate);
  const nudge: GiftCardNudgeValue = {
    balanceCents: staleBalance,
    rate: rate.rate,
    rateLabel: rate.label,
    rateFrom: rate.from,
    uplift: uplift.rate,
    upliftLabel: uplift.label,
    upliftFrom: uplift.from,
    valueCents: nudgeValue,
    newMoneyCents: newMoney,
    formula: `${dollars(staleBalance)} unredeemed past ${settings.nudgeDays} days × ${pctText(rate.rate)} (${rate.label}) × (1 + ${pctText(uplift.rate)} ${uplift.label}) = ${dollars(nudgeValue)}, of which ${dollars(newMoney)} is spend above the cards`,
  };

  // Which connected systems say what.
  const connected = [...new Set(input.connected ?? [])].sort();
  const systems = connected.flatMap((id) => (GIFT_CARD_SYSTEMS[id] ? [{ id, ...GIFT_CARD_SYSTEMS[id]! }] : []));
  const blind = connected.flatMap((id) => (GIFT_CARD_BLIND_SYSTEMS[id] ? [GIFT_CARD_BLIND_SYSTEMS[id]!] : []));
  const missing: string[] = [];
  if (input.truncated) missing.push(`More than ${GIFT_CARD_MAX_EVENTS} events were found and only the first were read, so the oldest figures may be short.`);
  if (blind.length) missing.push(`${blind.join(", ")} ${blind.length === 1 ? "doesn't" : "don't"} say when a gift card is sold or spent, so cards sold or redeemed there aren't counted.`);
  const soldOnly = systems.filter((s) => s.sold && !s.redeemed).map((s) => s.name);
  if (soldOnly.length) missing.push(`${soldOnly.join(", ")} ${soldOnly.length === 1 ? "says" : "say"} when a card is sold but not when one is spent, so its cards look unredeemed until spent somewhere that says so.`);
  const spentOnly = systems.filter((s) => !s.sold && s.redeemed).map((s) => s.name);
  if (spentOnly.length) missing.push(`${spentOnly.join(", ")} ${spentOnly.length === 1 ? "says" : "say"} when a card is spent but not when one is sold, so ${spentOnly.length === 1 ? "its" : "their"} redemptions count toward spend over the card and match cards sold elsewhere only.`);
  if (unmatched.redemptions) missing.push(`${plural(unmatched.redemptions, "redemption")} (${dollars(unmatched.cents)}) matched no card sold in the ${GIFT_CARD_HISTORY_DAYS} days read: cards sold before then, or in a system that isn't connected. The outstanding balance doesn't include those cards.`);
  if (byMethod.allocated) missing.push(`${plural(byMethod.allocated, "card")} ${byMethod.allocated === 1 ? "was" : "were"} matched to ${byMethod.allocated === 1 ? "its" : "their"} first redemption by allocation (oldest card with a balance first), as the systems don't say which card paid; days to first redemption is also given from the other cards alone.`);

  const desk: Omit<GiftCardDesk, "text"> = {
    organizationId: input.organizationId,
    generatedAt: iso(nowMs),
    timeZone: tz,
    status: cards.length || redemptions.length ? "ok" : "no_data",
    settings,
    rates,
    issued: {
      last30: since(30),
      last90: since(90),
      last365: since(365),
      byMonth,
      byChannel: [...channels.values()].sort((a, b) => b.valueCents - a.valueCents || a.key.localeCompare(b.key)),
      holidays,
      citation: cardCite(ledgers.filter((l) => l.card.issuedDay >= yearFrom)),
    },
    outstanding: { cards: open.length, balanceCents: open.reduce((n, l) => n + l.balanceCents, 0), buckets, holidayBalanceCents: open.filter((l) => l.card.holiday).reduce((n, l) => n + l.balanceCents, 0), citation: cardCite(open) },
    redemption: {
      byIssueMonth,
      overall: { issued: ledgers.length, redeemed: everRedeemed.length, rate: ratio(everRedeemed.length, ledgers.length), issuedCents: allIssuedCents, redeemedCents: allRedeemedCents, valueRate: ratio(allRedeemedCents, allIssuedCents) },
      byMethod,
      unmatched,
    },
    spendOver,
    daysToFirst: { cards: days.length, median: giftCardMedian(days), p75: giftCardPercentile(days, 0.75), observed: { cards: observed.length, median: giftCardMedian(observed) } },
    unredeemed: {
      days: settings.nudgeDays,
      cards: stale.length,
      balanceCents: staleBalance,
      holiday: { cards: stale.filter((l) => l.card.holiday).length, balanceCents: stale.filter((l) => l.card.holiday).reduce((n, l) => n + l.balanceCents, 0) },
      holderKnown: items.filter((i) => i.holderKnown !== null).length,
      items,
    },
    nudge,
    coverage: { systems, blind },
    missing,
    notes: [
      `A gift card is counted when it is sold (a sale's gift card line) and redeemed when a sale is paid with one. A redemption is matched to its card by the card itself where the system names it, else the card's recipient, else its buyer, else the oldest card with a balance.`,
      "Spend over the card is the sale's total less the gift card spent on it (and any gift card bought in the same sale), on redemption visits in the last year: the measured uplift.",
      `Unredeemed past the nudge age: never redeemed and ${settings.nudgeDays} days old or more (GIFT_CARD_NUDGE_DAYS). The value of nudging is their balance × the redemption rate after a reminder × (1 + the spend over the card): the store's own figures with enough history, else the named planning figures.`,
      "An outstanding gift card balance is a liability on the store's books until it is spent. How long it can stay there before unclaimed property (escheat) rules apply varies by state; this is information only, not legal or accounting advice.",
      "Read-only: KaratOS never issues, reloads, adjusts or deactivates a card, and sends nothing. Every next step is a suggestion.",
    ],
  };
  return { ...desk, text: giftCardDeskText(desk) };
}

// ---------------------------------------------------------------------------
// Words

/** The desk's one short line, for agents and the brief's header. */
export function giftCardDeskLine(d: Pick<GiftCardDesk, "issued" | "outstanding" | "unredeemed" | "nudge" | "spendOver" | "redemption">): string {
  const over = d.spendOver.medianCents === null ? "no redemption visit with a known total yet" : `median spend over the card ${dollars(d.spendOver.medianCents)} on ${plural(d.spendOver.visits, "visit")} (${dollars(d.spendOver.totalCents)} in all)`;
  const rate = d.redemption.overall.rate === null ? "" : `; ${pctText(d.redemption.overall.rate)} of cards redeemed`;
  return `Gift cards: ${plural(d.issued.last365.cards, "card")} sold in the last year (${dollars(d.issued.last365.valueCents)}); ${dollars(d.outstanding.balanceCents)} outstanding on ${plural(d.outstanding.cards, "card")}${rate}; ${over}; ${plural(d.unredeemed.cards, "card")} unredeemed past ${d.unredeemed.days} days (${dollars(d.unredeemed.balanceCents)}), about ${dollars(d.nudge.valueCents)} to nudge.`;
}

function giftCardDeskText(d: Omit<GiftCardDesk, "text">): string {
  if (d.status === "no_data") return "No gift card has been sold or spent in what has come in, so there is nothing to read gift cards from.";
  const lines = [giftCardDeskLine(d)];
  const season = holidayLine(d);
  if (season) lines.push(season);
  lines.push(`Outstanding by age: ${d.outstanding.buckets.map((b) => `${b.label} ${dollars(b.balanceCents)} (${b.cards})`).join(", ")}.`);
  const months = d.redemption.byIssueMonth.filter((m) => m.issued > 0).slice(-6);
  if (months.length) lines.push(`Redeemed by month sold: ${months.map((m) => `${m.month} ${m.redeemed} of ${m.issued}`).join(", ")}.`);
  if (d.daysToFirst.median !== null) lines.push(`Days to first redemption: median ${d.daysToFirst.median}, three in four within ${d.daysToFirst.p75} (${plural(d.daysToFirst.cards, "card")}).`);
  if (d.unredeemed.items.length) lines.push("Unredeemed past the nudge age:", ...d.unredeemed.items.slice(0, GIFT_CARD_TEXT_SHOWN).map((i) => `- ${i.why} ${i.nextStep}`));
  lines.push(`Value of nudging: ${d.nudge.formula}.`);
  lines.push(...d.missing);
  return lines.join("\n");
}

/** The latest holiday season in a line, or null with none sold. */
export function holidayLine(d: Pick<GiftCardDesk, "issued">): string | null {
  const s = d.issued.holidays[0];
  if (!s || !s.cards) return null;
  const share = s.shareOfYear === null ? "" : `, ${pctText(s.shareOfYear)} of the year's cards`;
  return `Holiday ${s.season} (${s.fromDay} to ${s.toDay}${s.inProgress ? ", under way" : ""}): ${plural(s.cards, "card")} sold, ${dollars(s.valueCents)}${share}.`;
}

/** The brief's Gift cards section. */
export interface BriefGiftCards {
  text: string;
  /** Holiday cards unredeemed past the nudge age. */
  holidayCards: number;
  holidayBalanceCents: number;
  cards: number;
  balanceCents: number;
  valueCents: number;
}

/** The desk as the brief shows it: only when cards sold in a holiday window are unredeemed past the nudge age; else null. */
export function briefGiftCards(d: GiftCardDesk): BriefGiftCards | null {
  if (d.status === "no_data" || !d.unredeemed.holiday.cards) return null;
  const lines = [
    `${plural(d.unredeemed.holiday.cards, "holiday gift card")} (${dollars(d.unredeemed.holiday.balanceCents)}) ${d.unredeemed.holiday.cards === 1 ? "is" : "are"} still unredeemed past ${d.unredeemed.days} days; ${plural(d.unredeemed.cards, "card")} in all (${dollars(d.unredeemed.balanceCents)}), about ${dollars(d.nudge.valueCents)} to nudge (${d.nudge.formula}).`,
    ...d.unredeemed.items.filter((i) => i.holiday).slice(0, 3).map((i) => `- ${i.why} ${i.nextStep}`),
  ];
  if (d.unredeemed.holderKnown) lines.push(`${plural(d.unredeemed.holderKnown, "of them has", "of them have")} a holder the store knows: the "gift card holders yet to visit" audience lists those who agreed to hear from the store.`);
  return { text: lines.join("\n"), holidayCards: d.unredeemed.holiday.cards, holidayBalanceCents: d.unredeemed.holiday.balanceCents, cards: d.unredeemed.cards, balanceCents: d.unredeemed.balanceCents, valueCents: d.nudge.valueCents };
}

/** What the money list takes: the biggest cards past the nudge age, with the rate they were valued with. */
export interface GiftCardsForMoneyList {
  items: readonly GiftCardItem[];
  rate: GiftCardRate;
  uplift: number;
}

export function giftCardsForMoneyList(d: GiftCardDesk): GiftCardsForMoneyList | null {
  if (d.status === "no_data") return null;
  return { items: d.unredeemed.items.slice(0, GIFT_CARD_MONEY_TOP), rate: d.rates.giftCardNudge, uplift: d.nudge.uplift };
}

/** One card a known holder hasn't spent, for audiences: who holds it, since when, and its balance with the spend over it. */
export interface GiftCardHolding {
  /** The holder's keyed customer reference (the recipient's), before identity matching. */
  holderRef: string;
  cardId: string;
  issuedAt: number;
  /** When it was first spent, or null. Audiences read the holding as of a moment, and take it only while unspent. */
  firstRedeemedAt: number | null;
  /** Its value while unspent: the card's amount (until its first redemption, its balance is all of it). */
  balanceCents: number;
  /** balance × (1 + the spend over the card): what a visit to spend it is worth. */
  visitCents: number;
  upliftLabel: string;
  eventIds: string[];
}

/**
 * Cards whose recipient is known, for the "gift card holders yet to visit" audience: each with when it was first spent,
 * so the audience can be read as of any moment. A card known only by its buyer isn't the buyer's to spend, so it isn't
 * listed.
 */
export function giftCardHoldings(input: Pick<GiftCardInput, "events" | "signals" | "now" | "timeZone">): GiftCardHolding[] {
  const { matching, redemptions, nowMs } = readGiftCardFacts(input);
  const visits = redemptions.filter((r) => r.overCents !== null && r.at > nowMs - 365 * DAY_MS);
  const over = visits.reduce((n, r) => n + r.overCents!, 0);
  const card = visits.reduce((n, r) => n + r.amountCents, 0);
  const { uplift } = nudgeRates(matching.ledgers, { visits: visits.length, ratio: ratio(over, card) }, GIFT_CARD_NUDGE_DAYS, nowMs);
  return matching.ledgers
    .filter((l) => l.card.recipientRef !== null)
    .map((l) => ({
      holderRef: l.card.recipientRef!,
      cardId: l.card.id,
      issuedAt: Date.parse(l.card.issuedAt),
      firstRedeemedAt: l.firstRedeemedAt,
      balanceCents: l.card.amountCents,
      visitCents: Math.round(l.card.amountCents * (1 + uplift.rate)),
      upliftLabel: `${pctText(uplift.rate)} ${uplift.label}`,
      eventIds: l.card.eventIds.slice(0, CITED),
    }));
}

// ---------------------------------------------------------------------------
// Ask

function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
    else if (ch === "'" || ch === "\u2019") continue;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

const GIFT_CARD_PHRASES = ["gift card", "gift cards", "giftcard", "giftcards", "gift certificate", "gift certificates", "gift voucher", "gift vouchers", "egift", "e gift"];

/** True when text asks about gift cards ("how are gift cards doing?", "how much gift card balance is outstanding?"). Plain words, never a pattern. */
export function asksGiftCards(text: string): boolean {
  const s = spaced(text);
  return GIFT_CARD_PHRASES.some((p) => s.includes(` ${p} `));
}

/** True when the question is about the balance still out: the answer leads with it. */
export function asksGiftCardBalance(text: string): boolean {
  const s = spaced(text);
  return [" balance ", " balances ", " outstanding ", " liability ", " owe ", " unredeemed ", " unspent "].some((w) => s.includes(w));
}

/** The desk's facts for an answer, each cited. */
export function giftCardFacts(d: GiftCardDesk): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const facts: { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] = [];
  if (d.issued.citation.eventIds.length) {
    facts.push({ label: "gift cards sold, last 365 days", value: d.issued.last365.cards, unit: "count", citation: d.issued.citation });
    facts.push({ label: "gift card value sold, last 365 days", value: d.issued.last365.valueCents, unit: "cents", citation: d.issued.citation });
  }
  if (d.outstanding.citation.eventIds.length) {
    facts.push({ label: "gift cards with a balance outstanding", value: d.outstanding.cards, unit: "count", citation: d.outstanding.citation });
    facts.push({ label: "gift card balance outstanding", value: d.outstanding.balanceCents, unit: "cents", citation: d.outstanding.citation });
  }
  if (d.spendOver.citation.eventIds.length) facts.push({ label: "spend above the card on redemption visits, last 365 days", value: d.spendOver.totalCents, unit: "cents", citation: d.spendOver.citation });
  return facts;
}

/** The answer text: the balance first when asked about it, the whole desk otherwise, with its citation. */
export function giftCardAnswerText(d: GiftCardDesk, question: string): string {
  if (d.status === "no_data") return d.text;
  const c = d.outstanding.citation.eventIds.length ? d.outstanding.citation : d.issued.citation;
  const tail = c.eventIds.length ? `\nBased on ${cite(c)}.` : "";
  if (asksGiftCardBalance(question)) {
    return [
      `${dollars(d.outstanding.balanceCents)} of gift card balance is outstanding on ${plural(d.outstanding.cards, "card")} (${dollars(d.outstanding.holidayBalanceCents)} of it on holiday cards).`,
      `By age: ${d.outstanding.buckets.map((b) => `${b.label} ${dollars(b.balanceCents)}`).join(", ")}.`,
      `${plural(d.unredeemed.cards, "card")} never redeemed past ${d.unredeemed.days} days (${dollars(d.unredeemed.balanceCents)}); nudging them is worth about ${dollars(d.nudge.valueCents)}.`,
      "An outstanding balance is a liability on the books; escheat (unclaimed property) rules vary by state. Information only, not legal advice.",
      ...d.missing,
    ].join("\n") + tail;
  }
  return d.text + tail;
}

/** The desk with every holder's and card's reference taken off: what an answer or an agent may pass on. */
export function giftCardsWithoutCustomers(d: GiftCardDesk): GiftCardDesk {
  return { ...d, unredeemed: { ...d.unredeemed, items: d.unredeemed.items.map((i) => ({ ...i, holderRef: null, cardRef: null })) } };
}

// ---------------------------------------------------------------------------
// Calibration

/**
 * Days from each card's sale to its first redemption, for cards sold in [from, to) and matched by their card,
 * recipient or buyer (an allocated match says nothing of when that card was spent): what GIFT_CARD_NUDGE_DAYS is
 * suggested from. Pure.
 */
export function daysToFirstRedemption(events: readonly StoredEvent[], signals: readonly Signal[], from: string, to: string, now: string, timeZone: string): number[] {
  const { matching } = readGiftCardFacts({ events, signals, now, timeZone });
  const lo = Date.parse(from);
  const hi = Date.parse(to);
  return matching.ledgers
    .filter((l) => l.firstRedeemedAt !== null && l.matchedBy !== "allocated" && Date.parse(l.card.issuedAt) >= lo && Date.parse(l.card.issuedAt) < hi)
    .map((l) => Math.floor((l.firstRedeemedAt! - Date.parse(l.card.issuedAt)) / DAY_MS))
    .sort((a, b) => a - b);
}
