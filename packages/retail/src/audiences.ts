import type { Signal, StoredEvent } from "@karatos/core";
import { durableEvent, payloadGone } from "@karatos/core";
import { localDay, wallClock, type Citation } from "./brief.js";
import { ASSUMPTIONS, dollars, value } from "./department.js";
import { VIP_LIFETIME_CENTS } from "./departments/clienteling.js";
import { customerRefsOf } from "./departments/customer-match.js";
import { backInStockAt, BRIDAL_WORDS, hasWord, nextDate } from "./money-list.js";
import type { PaceRead } from "./sales-pace.js";
import { categoryWords, followOnDue, followOnPairs, pairingCategories, pairingSettings, visitsFromSignals, type PairingSettings, type PairingVisit } from "./pairings.js";
import { GIFT_CARD_RATES, type GiftCardHolding } from "./gift-cards.js";

/**
 * Audiences: the store's own customers grouped into ready-to-use campaign
 * segments, each with a plain description, its size, an estimated value (a
 * base times a named rate, as the money list values its entries), a short
 * campaign theme and the best send window. Worked out from what the instance
 * already keeps: sales (by the purchase signals that outlast retention),
 * bridal pieces in the catalog, occasions, wish lists and stock, abandoned
 * checkouts with a customer, repair tickets, customer profiles and consent,
 * gift cards whose recipient is known and still unspent (the gift card desk),
 * and the email and text tools' campaign sends.
 *
 * - Anyone whose consent is tracked and who agreed to neither email nor text
 *   marketing is left out, and so is anyone with an open complaint or a
 *   refund in the last 90 days, and anyone a campaign reached in the last
 *   AUDIENCE_COOLDOWN_DAYS (from Mailchimp's audiences and Attentive's
 *   one-time sends; Klaviyo's figures don't say who a campaign reached).
 * - Afterwards: when a later campaign reaches people who were in a segment on
 *   the day it went out, and they buy within AUDIENCE_RESULT_DAYS, the segment
 *   says how many converted and what they spent.
 *
 * KaratOS never sends a campaign and never pushes a list into an email or text
 * tool: the store exports a segment (customers' contact details, as the store's
 * own systems sent them, only for those who agreed) and sends it itself. Pure:
 * the server reads the data. See docs/audiences.md.
 */

// ---------------------------------------------------------------------------
// Settings and rates

/** Days after a campaign reached a customer before they are in another audience: AUDIENCE_COOLDOWN_DAYS's default. */
export const AUDIENCE_COOLDOWN_DAYS = 14;
export const AUDIENCE_COOLDOWN_DAYS_RANGE = { min: 1, max: 90 } as const;
/** Days after a campaign within which a purchase counts as that campaign's conversion. */
export const AUDIENCE_RESULT_DAYS = 14;
/** Days of campaign sends whose results a segment shows. */
export const AUDIENCE_RESULTS_LOOKBACK_DAYS = 90;
/** At most this many campaign sends are measured, the latest first. */
export const AUDIENCE_RESULTS_MAX_SENDS = 40;
/** Days of campaign sends read: the results' window, and the longest cooldown. */
export const AUDIENCE_SEND_DAYS = Math.max(AUDIENCE_RESULTS_LOOKBACK_DAYS + AUDIENCE_RESULT_DAYS, AUDIENCE_COOLDOWN_DAYS_RANGE.max);
/** Days of sales read: three years, for lifetime spend, bridal purchases and anniversaries. */
export const AUDIENCE_HISTORY_DAYS = 1096;
/** Days without a purchase before a best customer is lapsed: twelve months. */
export const AUDIENCE_LAPSED_DAYS = 365;
/** An engagement ring bought this many days ago or more, and no more than AUDIENCE_BRIDAL_MAX_DAYS: one to eighteen months. */
export const AUDIENCE_BRIDAL_MIN_DAYS = 30;
export const AUDIENCE_BRIDAL_MAX_DAYS = 548;
/** Days ahead an anniversary or an occasion is in its audience. */
export const AUDIENCE_AHEAD_DAYS = 30;
/** A wish-listed piece back in stock in the last this many days. */
export const AUDIENCE_BACK_IN_STOCK_DAYS = 14;
/** Days of stock readings read to see a piece come back. */
export const AUDIENCE_STOCK_DAYS = 60;
/** An abandoned checkout in the last this many days. */
export const AUDIENCE_VIEWED_DAYS = 30;
/** A first and only purchase this many days ago, from MIN to MAX. */
export const AUDIENCE_FIRST_MIN_DAYS = 30;
export const AUDIENCE_FIRST_MAX_DAYS = 90;
/** A refund or return in the last this many days keeps a customer out; tickets this old or newer are read. */
export const AUDIENCE_REFUND_DAYS = 90;
export const AUDIENCE_TICKET_DAYS = 180;
/** Sales in the last year needed before the send window is the store's own. */
export const AUDIENCE_WINDOW_MIN_SALES = 20;
/** Members a segment lists in the report; the export takes them all. */
export const AUDIENCE_MEMBERS_SHOWN = 500;
/** A wedding band's base when the catalog has no priced band, in cents: a planning figure. */
export const AUDIENCE_BAND_DEFAULT_CENTS = 150_000;
/** Event and signal ids cited per member, and per segment. */
const CITED = 20;

/** The event types and signal kinds audiences read. */
/** inventory.received gives the category a point of sale files a piece under, which ready_for_next_piece pairs by. */
export const AUDIENCE_PRODUCT_TYPES = ["product.updated", "inventory.counted", "inventory.received"] as const;
export const AUDIENCE_CHECKOUT_TYPES = ["checkout.abandoned"] as const;
export const AUDIENCE_RETURN_TYPES = ["sale.returned", "payment.refund_updated"] as const;
export const AUDIENCE_ORDER_TYPES = ["order.updated"] as const;
export const AUDIENCE_TICKET_TYPES = ["communication.ticket_updated"] as const;
export const AUDIENCE_CONSENT_TYPES = ["marketing.consent_changed"] as const;
/** Campaign sends: Mailchimp's campaigns and audience members, Attentive's messages, and every tool's campaign.sent. */
export const AUDIENCE_SEND_TYPES = ["marketing.campaign_updated", "marketing.group_membership_seen", "communication.message_logged", "campaign.sent"] as const;
/** Where contact details are read for the export: customer profiles as the store's own systems sent them. Never kept by retention. */
export const AUDIENCE_CONTACT_TYPES = ["customer.profile_updated"] as const;
export const AUDIENCE_SIGNAL_KINDS = ["customer.profile", "customer.occasion", "customer.wishlist", "repair.ticket"] as const;
export const AUDIENCE_SALE_SIGNAL_KINDS = ["sale.customer_purchase", "sale.line"] as const;

/** One rate a segment's value is worked out with. Planning figures until the store's own campaigns can say. */
export interface AudienceRate {
  rate: number;
  label: string;
  from: "store" | "default";
}

export type AudienceRateName = "winBackCampaign" | "bridalFollowOn" | "anniversaryCampaign" | "occasionCampaign" | "backInStockCampaign" | "browseRecovery" | "repairToSale" | "secondPurchase" | "nextPiece" | "giftCardReminder";

export const AUDIENCE_RATES: Readonly<Record<AudienceRateName, AudienceRate>> = {
  winBackCampaign: { rate: 0.03, label: "of lapsed best customers sent a win-back campaign buy again", from: "default" },
  bridalFollowOn: { rate: 0.08, label: "of recent engagement ring buyers sent a wedding band campaign buy a band", from: "default" },
  anniversaryCampaign: { rate: 0.06, label: "of bridal customers sent an anniversary campaign buy an anniversary gift", from: "default" },
  occasionCampaign: { rate: 0.08, label: "of customers sent a campaign before an occasion they recorded buy for it", from: "default" },
  backInStockCampaign: { rate: 0.15, label: "of customers told a wish-listed piece is back buy it", from: "default" },
  browseRecovery: { rate: 0.05, label: "of customers who left a checkout and are sent a reminder campaign come back and buy", from: "default" },
  repairToSale: { rate: 0.02, label: "of repair-only customers sent a campaign make a first purchase", from: "default" },
  secondPurchase: { rate: 0.04, label: "of first-time buyers sent a second-purchase campaign buy again", from: "default" },
  // Each member is valued at their own pair's measured follow-on rate (see pairings.ts); this stands only with no member.
  nextPiece: { rate: 0.1, label: "of customers inside a follow-on pair's typical window buy the next piece", from: "default" },
  // The gift card desk's nudge rate (see gift-cards.ts): a planning figure until the store's own cards can say.
  giftCardReminder: { rate: GIFT_CARD_RATES.giftCardNudge.rate, label: "of gift card holders reminded of their balance come in to spend it", from: "default" },
};

export const AUDIENCE_SEGMENT_IDS = [
  "lapsed_best_customers",
  "bridal_follow_on",
  "anniversaries_next_30_days",
  "occasions_next_30_days",
  "back_in_stock_wish_lists",
  "viewed_not_bought",
  "repair_never_bought",
  "second_purchase",
  "ready_for_next_piece",
  "gift_card_holders_yet_to_visit",
] as const;
export type AudienceSegmentId = (typeof AUDIENCE_SEGMENT_IDS)[number];

/** Why one customer is in a segment, as the export's reason_code says it. */
export const AUDIENCE_REASON_CODES = [
  "lapsed_12_months",
  "engagement_ring_no_band",
  "bridal_anniversary",
  "occasion_birthday",
  "occasion_anniversary",
  "occasion_engagement",
  "occasion_graduation",
  "occasion_other",
  "wish_list_back_in_stock",
  "checkout_left",
  "repair_only",
  "first_purchase",
  "follow_on_due",
  "gift_card_unspent",
] as const;
export type AudienceReasonCode = (typeof AUDIENCE_REASON_CODES)[number];

interface SegmentSpec {
  name: string;
  description: string;
  theme: string;
  rateName: AudienceRateName;
  /** When to send, before the store's own best time is added. */
  timing: string;
  /** Whether the store's busiest day and hours are added to the timing. */
  storeSlot: boolean;
  readFrom: string;
}

export const AUDIENCE_SEGMENTS: Readonly<Record<AudienceSegmentId, SegmentSpec>> = {
  lapsed_best_customers: {
    name: "Lapsed best customers",
    description: `Customers who have spent ${dollars(VIP_LIFETIME_CENTS)} or more with the store and haven't bought in 12 months or more.`,
    theme: "We miss you: what's new since your last visit, and an invitation back",
    rateName: "winBackCampaign",
    timing: "Any week, away from a big sale",
    storeSlot: true,
    readFrom: "sale.completed, by the purchase signals that outlast raw-data retention: lifetime spend and the last purchase",
  },
  bridal_follow_on: {
    name: "Bridal follow-on",
    description: "Customers who bought an engagement ring 1 to 18 months ago and no wedding band since.",
    theme: "Wedding bands to match their engagement ring",
    rateName: "bridalFollowOn",
    timing: "Any week",
    storeSlot: true,
    readFrom: "sale.completed lines of pieces whose product.updated title, type or tags say engagement or solitaire, and none since that say wedding or band",
  },
  anniversaries_next_30_days: {
    name: "Anniversaries in the next 30 days",
    description: "Customers whose engagement ring or wedding band purchase has its anniversary (one year or more) in the next 30 days.",
    theme: "Anniversary gifts for the year ahead",
    rateName: "anniversaryCampaign",
    timing: "About 10 days before each anniversary",
    storeSlot: true,
    readFrom: "sale.completed of a piece whose product.updated title, type or tags say engagement, bridal, wedding or solitaire",
  },
  occasions_next_30_days: {
    name: "Occasions in the next 30 days",
    description: "Customers with a birthday, anniversary or other occasion they recorded in the next 30 days, who agreed to hear from the store.",
    theme: "Gift ideas for the occasion coming up",
    rateName: "occasionCampaign",
    timing: "About 10 days before each occasion",
    storeSlot: true,
    readFrom: "customer.occasion_recorded, only for customers whose consent to marketing is on record",
  },
  back_in_stock_wish_lists: {
    name: "Back-in-stock wish lists",
    description: `Customers with a wish-listed piece that came back in stock in the last ${AUDIENCE_BACK_IN_STOCK_DAYS} days and hasn't been bought by them since.`,
    theme: "Back in stock: the piece on their wish list",
    rateName: "backInStockCampaign",
    timing: "Within 2 days, before the piece sells again",
    storeSlot: false,
    readFrom: "wishlist.item_added and stock readings from product.updated and inventory.counted",
  },
  viewed_not_bought: {
    name: "Viewed but not bought",
    description: `Customers the storefront knows who left a checkout in the last ${AUDIENCE_VIEWED_DAYS} days and haven't bought since. Google Analytics' product views name no customer, so only checkouts with a customer record count.`,
    theme: "Still thinking it over? The pieces they looked at",
    rateName: "browseRecovery",
    timing: "Within a week of the visit",
    storeSlot: false,
    readFrom: "checkout.abandoned from the storefront (Shopify, Wix) with a customer record, not completed",
  },
  repair_never_bought: {
    name: "Repair customers who've never bought",
    description: "Customers who brought a piece in for repair and have never bought from the store.",
    theme: "Thanks for trusting us with your repair: see what's new",
    rateName: "repairToSale",
    timing: "Any week",
    storeSlot: true,
    readFrom: "repair.received (point-of-sale exports, RepairShopr, repair forms) with a customer, and no sale.completed from them",
  },
  second_purchase: {
    name: "First-time buyers 30 to 90 days ago",
    description: `Customers whose first and only purchase was ${AUDIENCE_FIRST_MIN_DAYS} to ${AUDIENCE_FIRST_MAX_DAYS} days ago: the second-purchase push.`,
    theme: "Pieces that go with their first purchase",
    rateName: "secondPurchase",
    timing: "About 45 to 60 days after the first purchase",
    storeSlot: true,
    readFrom: "sale.completed, by the purchase signals: one purchase, 30 to 90 days ago",
  },
  ready_for_next_piece: {
    name: "Ready for the next piece",
    description: "Customers who bought the first piece of a follow-on pair the store's own sales show (an engagement ring then a wedding band, a pendant then earrings, a ring then another) and not yet the second, inside the typical days between the two.",
    theme: "The piece that goes with what they bought",
    rateName: "nextPiece",
    timing: "Inside each member's typical follow-on window",
    storeSlot: true,
    readFrom: "sale.completed, by the purchase signals, over PAIRING_WINDOW_DAYS: follow-on pairs by category with PAIRING_MIN_ORDERS or more customers (see pairings), categories as catalog gaps places them",
  },
  gift_card_holders_yet_to_visit: {
    name: "Gift card holders yet to visit",
    description: "Customers someone gave a gift card to, the recipient known to the store, who haven't spent it or bought anything since, and who agreed to hear from the store.",
    theme: "Your gift card is waiting: come in and find something you love",
    rateName: "giftCardReminder",
    timing: "Any week, and soon after the holidays while the gift is fresh",
    storeSlot: true,
    readFrom: "the gift card desk: sale.completed gift card lines whose recipient is known, not yet redeemed (sale.credit_redeemed), only for recipients whose consent to marketing is on record",
  },
};

export interface AudienceSettings {
  /** AUDIENCE_COOLDOWN_DAYS: days after a campaign reached a customer before they are in another audience. */
  cooldownDays: number;
}

export function audienceSettings(settings: Partial<AudienceSettings> = {}): AudienceSettings {
  const out = { cooldownDays: settings.cooldownDays ?? AUDIENCE_COOLDOWN_DAYS };
  if (!Number.isInteger(out.cooldownDays) || out.cooldownDays < AUDIENCE_COOLDOWN_DAYS_RANGE.min || out.cooldownDays > AUDIENCE_COOLDOWN_DAYS_RANGE.max) {
    throw new RangeError(`cooldownDays must be a whole number from ${AUDIENCE_COOLDOWN_DAYS_RANGE.min} to ${AUDIENCE_COOLDOWN_DAYS_RANGE.max}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Input and output

export interface AudienceInput {
  organizationId: string;
  timeZone: string;
  /** When the report is worked out, ISO 8601. */
  now: string;
  /** AUDIENCE_SALE_SIGNAL_KINDS: each sale's customer and total, and its lines. */
  sales: readonly Signal[];
  salesTruncated?: boolean;
  /** AUDIENCE_SIGNAL_KINDS. */
  signals: readonly Signal[];
  /** AUDIENCE_PRODUCT_TYPES over AUDIENCE_HISTORY_DAYS: bridal pieces, prices and stock readings. */
  products: PaceRead;
  /** AUDIENCE_CHECKOUT_TYPES over AUDIENCE_VIEWED_DAYS. */
  checkouts?: PaceRead;
  /** AUDIENCE_RETURN_TYPES and AUDIENCE_ORDER_TYPES over AUDIENCE_REFUND_DAYS. */
  returns?: PaceRead;
  orders?: PaceRead;
  /** AUDIENCE_TICKET_TYPES over AUDIENCE_TICKET_DAYS. */
  tickets?: PaceRead;
  /** AUDIENCE_CONSENT_TYPES over AUDIENCE_HISTORY_DAYS. */
  consents?: PaceRead;
  /** AUDIENCE_SEND_TYPES over AUDIENCE_SEND_DAYS (memberships over AUDIENCE_HISTORY_DAYS). */
  sends?: PaceRead;
  /** Gift cards whose recipient is known (see gift-cards.ts giftCardHoldings), for the gift card holders segment. Absent: none. */
  giftCards?: readonly GiftCardHolding[];
  /** The customer a reference belongs to, from identity matching. Absent: each reference is its own customer. */
  customerOf?: (ref: string) => string;
  settings?: Partial<AudienceSettings>;
  /** Members each segment lists: AUDIENCE_MEMBERS_SHOWN unless given (the export asks for all). */
  membersShown?: number;
  /** PAIRING_MIN_ORDERS and PAIRING_WINDOW_DAYS, for ready_for_next_piece. Absent: 5 and 365. */
  pairing?: Partial<PairingSettings>;
}

export interface AudienceMember {
  /** The customer as identity matching knows them: one keyed reference that stands for every linked one. Never a name. */
  customer: string;
  reason: AudienceReasonCode;
  why: string;
  baseCents: number;
  valueCents: number;
  /** Their consent to email and to text marketing, as the latest record of each says; null when none says. */
  consent: { email: boolean | null; sms: boolean | null };
  eventIds: string[];
  signalIds: string[];
  /** For ready_for_next_piece: the pair (categories), the measured rate the member is valued at, and the typical window. */
  next?: { from: string; to: string; rate: number; boughtOn: string; dueFrom: string; dueTo: string };
}

export const AUDIENCE_EXCLUSIONS = ["no_consent", "complaint", "refund", "recently_sent"] as const;
export type AudienceExclusion = (typeof AUDIENCE_EXCLUSIONS)[number];

/** How a segment's members did after a later campaign reached them. */
export interface AudienceResults {
  /** Campaign sends that reached at least one customer who was in the segment the day it went out. */
  campaigns: number;
  /** Customers reached, once per campaign. */
  reached: number;
  /** Of those, how many bought within AUDIENCE_RESULT_DAYS of the campaign. */
  converted: number;
  /** What they spent in those days, each purchase counted once, for the latest campaign before it. */
  revenueCents: number;
  /** Reached customers whose AUDIENCE_RESULT_DAYS haven't ended yet, so may still convert. */
  stillOpen: number;
  windowDays: number;
  systems: string[];
  citation: Citation;
}

export interface AudienceSegment {
  id: AudienceSegmentId;
  name: string;
  description: string;
  /** Customers in it after the exclusions. */
  size: number;
  /** The sum of the members' bases, in cents. */
  baseCents: number;
  rateName: AudienceRateName;
  rate: number;
  rateLabel: string;
  rateFrom: AudienceRate["from"];
  /** The sum of each member's base × the rate, rounded to the cent per member. */
  valueCents: number;
  formula: string;
  /** A short campaign theme only: KaratOS writes no copy and sends nothing. */
  campaign: { theme: string };
  sendWindow: { when: string; why: string; from: "store" | "default" };
  /** Customers who met the segment's own rules and were left out, by why (the first that applies). */
  excluded: Record<AudienceExclusion, number>;
  /** Members, the most valuable first, at most membersShown. */
  members: AudienceMember[];
  membersShown: number;
  /** Later campaigns' results, or null when no campaign that says who it reached has been read. */
  results: AudienceResults | null;
  readFrom: string;
  citation: Citation;
  text: string;
}

export interface AudienceSends {
  /** Campaign sends read that say who they reached (Mailchimp campaigns to an audience, Attentive one-time messages). */
  campaigns: number;
  /** Customers reached in the last cooldownDays, so left out of every audience. */
  recentlyReached: number;
  systems: string[];
  /** Klaviyo (or another tool's) campaigns sent that don't say who they reached, in the read window. */
  withoutRecipients: number;
}

export interface Audiences {
  organizationId: string;
  timeZone: string;
  generatedAt: string;
  status: "ok" | "no_data";
  settings: AudienceSettings & { resultDays: number };
  /** Every segment, biggest value first. */
  segments: AudienceSegment[];
  /** Customers in at least one segment. */
  customers: number;
  /** Of those, the customers whose consent to email or text marketing is on record (a consent record says yes or no). */
  consentKnown: number;
  /** The sum of the segments' values: a customer in two segments counts in both. */
  totalValueCents: number;
  sends: AudienceSends;
  rates: Record<AudienceRateName, AudienceRate>;
  notes: string[];
  text: string;
}

// ---------------------------------------------------------------------------
// Helpers

const DAY_MS = 86_400_000;
const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const nonNegInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pctText = (r: number) => `${Math.round(r * 1000) / 10}%`;
const sortedUnique = (list: readonly string[]) => [...new Set(list)].sort();
const daysFrom = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Lowercase letters and digits, every other run as one underscore: a status as one word to compare. */
function wordOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let out = "";
  for (const ch of v.slice(0, 60).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (out && !out.endsWith("_")) out += "_";
  }
  while (out.endsWith("_")) out = out.slice(0, -1);
  return out || null;
}

/** Each event's durable view, its payload readable, oldest first. */
function readable(read: PaceRead | undefined): StoredEvent[] {
  return (read?.events ?? [])
    .map((e) => durableEvent(e))
    .filter((e) => !payloadGone(e) && !Number.isNaN(Date.parse(e.occurredAt)))
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id));
}

/** A segment's id: one of the fixed ids. */
export const isAudienceSegmentId = (id: string): id is AudienceSegmentId => (AUDIENCE_SEGMENT_IDS as readonly string[]).includes(id);

/** Words that make a piece an engagement ring, and a wedding band, in its title, product type or tags. */
export const ENGAGEMENT_WORDS: ReadonlySet<string> = new Set(["engagement", "solitaire"]);
export const BAND_WORDS: ReadonlySet<string> = new Set(["wedding", "band", "bands"]);

interface SaleRow {
  id: string;
  at: number;
  cents: number;
  customer: string | null;
  skus: string[];
}

/** Each sale once, from its signals: the purchase (customer and total) and its lines (SKUs), joined by the event they came from. */
function readSales(signals: readonly Signal[], customerOf: (ref: string) => string): SaleRow[] {
  const lines = new Map<string, Set<string>>();
  for (const s of signals) {
    if (s.kind !== "sale.line") continue;
    const event = s.derivedFromEventIds[0];
    const sku = str(value<{ sku?: unknown }>(s).sku);
    if (!event || !sku) continue;
    const set = lines.get(event) ?? new Set<string>();
    set.add(sku);
    lines.set(event, set);
  }
  const out = new Map<string, SaleRow>();
  for (const s of signals) {
    if (s.kind !== "sale.customer_purchase") continue;
    const v = value<{ saleId?: unknown; totalCents?: unknown }>(s);
    const event = s.derivedFromEventIds[0] ?? s.id;
    const cents = nonNegInt(v.totalCents);
    const at = Date.parse(s.observedAt);
    if (cents === null || Number.isNaN(at)) continue;
    // A sale sent again under its own id is the same sale: the later one stands.
    out.set(str(v.saleId) ?? event, { id: event, at, cents, customer: customerOf(s.subject.id), skus: [...(lines.get(event) ?? [])] });
  }
  return [...out.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}

interface Piece {
  title: string | null;
  priceCents: number | null;
  bridal: boolean;
  engagement: boolean;
  band: boolean;
  readings: { at: number; onHand: number; eventId: string }[];
}

function readPieces(read: PaceRead): Map<string, Piece> {
  const pieces = new Map<string, Piece>();
  const piece = (sku: string) => {
    let p = pieces.get(sku);
    if (!p) pieces.set(sku, (p = { title: null, priceCents: null, bridal: false, engagement: false, band: false, readings: [] }));
    return p;
  };
  for (const e of readable(read)) {
    const at = Date.parse(e.occurredAt);
    const p = e.payload;
    if (e.type === "product.updated") {
      const words = [str(p.title) ?? "", str(p.productType) ?? "", ...(Array.isArray(p.tags) ? (p.tags as unknown[]).flatMap((t) => str(t) ?? []) : [])].join(" ");
      const engagement = hasWord(words, ENGAGEMENT_WORDS);
      const band = !engagement && hasWord(words, BAND_WORDS);
      const bridal = engagement || band || hasWord(words, BRIDAL_WORDS);
      for (const v of Array.isArray(p.variants) ? (p.variants as unknown[]) : []) {
        if (!isObject(v)) continue;
        const sku = str(v.sku);
        if (!sku) continue;
        const line = piece(sku);
        line.title = str(p.title) ?? line.title;
        line.priceCents = nonNegInt(v.priceCents) ?? line.priceCents;
        line.bridal ||= bridal;
        line.engagement ||= engagement;
        line.band ||= band;
        const q = typeof v.inventoryQuantity === "number" && Number.isSafeInteger(v.inventoryQuantity) ? v.inventoryQuantity : null;
        if (q !== null) line.readings.push({ at, onHand: q, eventId: e.id });
      }
    } else if (e.type === "inventory.counted") {
      const sku = str(p.sku);
      if (!sku) continue;
      const line = piece(sku);
      line.title ??= str(p.title);
      const q = typeof p.onHand === "number" && Number.isSafeInteger(p.onHand) ? p.onHand : null;
      if (q !== null) line.readings.push({ at, onHand: q, eventId: e.id });
    }
  }
  return pieces;
}

/** One statement of a customer's consent: to email marketing, text marketing, or marketing in general. */
interface ConsentStatement {
  at: number;
  channel: "any" | "email" | "sms";
  agreed: boolean;
}

/** Each customer's consent to email and to text marketing as of `asOf`: the latest statement of each, a general one counting for email. */
function consentAt(statements: readonly ConsentStatement[] | undefined, asOf: number): { email: boolean | null; sms: boolean | null } {
  let email: ConsentStatement | null = null;
  let sms: ConsentStatement | null = null;
  for (const s of statements ?? []) {
    if (s.at > asOf) continue;
    if ((s.channel === "any" || s.channel === "email") && (!email || s.at >= email.at)) email = s;
    if (s.channel === "sms" && (!sms || s.at >= sms.at)) sms = s;
  }
  return { email: email?.agreed ?? null, sms: sms?.agreed ?? null };
}

/** True when consent is tracked for the customer and they agreed to neither channel. */
const withoutConsent = (c: { email: boolean | null; sms: boolean | null }) => (c.email !== null || c.sms !== null) && c.email !== true && c.sms !== true;

const DECLINED_CONSENT = new Set(["unsubscribed", "suppressed", "never_subscribed"]);
const GIVEN_CONSENT = new Set(["subscribed", "unsuppressed"]);

function readConsent(signals: readonly Signal[], consents: PaceRead | undefined, customerOf: (ref: string) => string): Map<string, ConsentStatement[]> {
  const out = new Map<string, ConsentStatement[]>();
  const add = (customer: string, s: ConsentStatement) => out.set(customer, [...(out.get(customer) ?? []), s]);
  for (const s of signals) {
    if (s.kind !== "customer.profile") continue;
    const agreed = value<{ marketingConsent?: unknown }>(s).marketingConsent;
    const at = Date.parse(s.observedAt);
    if (typeof agreed === "boolean" && !Number.isNaN(at)) add(customerOf(s.subject.id), { at, channel: "any", agreed });
  }
  for (const e of readable(consents)) {
    const p = e.payload;
    // A transactional subscription (order updates) isn't consent to marketing.
    if (wordOf(p.subscriptionType) === "transactional") continue;
    const channel = wordOf(p.channel);
    const consent = wordOf(p.consent);
    if ((channel !== "email" && channel !== "sms") || consent === null) continue;
    const agreed = GIVEN_CONSENT.has(consent) ? true : DECLINED_CONSENT.has(consent) ? false : null;
    const refs = customerRefsOf(p, ["profileRef", "contactRefs"]);
    if (agreed === null || !refs.length) continue;
    add(customerOf(refs[0]!), { at: Date.parse(str(p.changedAt) ?? e.occurredAt) || Date.parse(e.occurredAt), channel, agreed });
  }
  return out;
}

const CLOSED_TICKETS = new Set(["closed", "solved", "resolved"]);
const FAILED_REFUNDS = new Set(["failed", "canceled", "cancelled", "voided", "declined"]);
const TICKET_REF_FIELDS = ["customerId", "customerRef", "profileRef", "contactRefs", "customerRefs", "requester"];

/** Customers with a help desk ticket still open, and customers refunded or returning something in the last AUDIENCE_REFUND_DAYS. */
function readTrouble(input: AudienceInput, sales: readonly SaleRow[], nowMs: number, customerOf: (ref: string) => string): { complaint: Set<string>; refund: Set<string> } {
  const complaint = new Set<string>();
  const refund = new Set<string>();
  const tickets = new Map<string, StoredEvent>();
  for (const e of readable(input.tickets)) {
    const id = str(e.payload.ticketId);
    if (id && Date.parse(e.occurredAt) <= nowMs) tickets.set(`${e.source}\u0000${id}`, e);
  }
  for (const e of tickets.values()) {
    const p = e.payload;
    if (p.spam === true || p.trashed === true) continue;
    const status = wordOf(p.status);
    if (status !== null && CLOSED_TICKETS.has(status)) continue;
    for (const ref of customerRefsOf(p, TICKET_REF_FIELDS)) complaint.add(customerOf(ref));
  }
  const since = nowMs - AUDIENCE_REFUND_DAYS * DAY_MS;
  const saleCustomer = new Map<string, string>();
  for (const s of sales) if (s.customer !== null) saleCustomer.set(s.id, s.customer);
  const saleIds = new Map<string, string>();
  for (const s of input.sales) {
    if (s.kind !== "sale.customer_purchase") continue;
    const id = str(value<{ saleId?: unknown }>(s).saleId);
    if (id) saleIds.set(id, customerOf(s.subject.id));
  }
  const orderCustomer = new Map<string, string>();
  for (const e of readable(input.orders)) {
    const id = str(e.payload.orderId);
    const customer = str(e.payload.customerId);
    if (id && customer) orderCustomer.set(id, customerOf(customer));
    const financial = wordOf(e.payload.financialStatus);
    const at = Date.parse(e.occurredAt);
    if (customer && at >= since && at <= nowMs && financial !== null && financial.includes("refund")) refund.add(customerOf(customer));
  }
  for (const e of readable(input.returns)) {
    const at = Date.parse(e.occurredAt);
    if (at < since || at > nowMs) continue;
    const p = e.payload;
    if (e.type === "payment.refund_updated" && FAILED_REFUNDS.has(wordOf(p.status) ?? "")) continue;
    const id = str(p.saleId) ?? str(p.orderId);
    const direct = str(p.customerId);
    const customer = direct !== null ? customerOf(direct) : id === null ? null : (saleIds.get(id) ?? saleCustomer.get(id) ?? orderCustomer.get(id) ?? null);
    if (customer !== null) refund.add(customer);
  }
  return { complaint, refund };
}

/** One campaign send that says who it reached. */
interface Send {
  key: string;
  system: string;
  at: number;
  recipients: Set<string>;
  eventIds: string[];
}

/**
 * Campaign sends that say who they reached: a Mailchimp campaign sent to an audience reached the members seen in that
 * audience; an Attentive one-time (campaign) message reached its subscriber. Klaviyo's figures (and any other tool's
 * campaign.sent) are counted without recipients.
 */
function readSends(read: PaceRead | undefined, nowMs: number, customerOf: (ref: string) => string): { sends: Send[]; withoutRecipients: { at: number }[] } {
  const events = readable(read);
  const members = new Map<string, Set<string>>();
  for (const e of events) {
    if (e.type !== "marketing.group_membership_seen") continue;
    const group = str(e.payload.groupId);
    const ref = customerRefsOf(e.payload, ["profileRef"])[0];
    if (!group || !ref) continue;
    const set = members.get(group) ?? new Set<string>();
    set.add(customerOf(ref));
    members.set(group, set);
  }
  const campaigns = new Map<string, StoredEvent>();
  for (const e of events) {
    if (e.type !== "marketing.campaign_updated") continue;
    const id = str(e.payload.campaignId);
    if (id) campaigns.set(id, e);
  }
  const sends: Send[] = [];
  const withRecipients = new Set<string>();
  for (const [id, e] of campaigns) {
    const p = e.payload;
    const sentAt = Date.parse(str(p.sentAt) ?? "");
    const list = str(p.listId);
    const status = wordOf(p.status);
    if (Number.isNaN(sentAt) || sentAt > nowMs || list === null || (status !== null && status !== "sent")) continue;
    withRecipients.add(id);
    sends.push({ key: id, system: e.source, at: sentAt, recipients: new Set(members.get(list) ?? []), eventIds: [e.id] });
  }
  const attentive = new Map<string, Send>();
  for (const e of events) {
    if (e.type !== "communication.message_logged") continue;
    const p = e.payload;
    if (wordOf(p.system) !== "attentive" || wordOf(p.direction) !== "outbound" || wordOf(p.status) !== "sent") continue;
    const type = wordOf(p.messageType) ?? "";
    if (type !== "one_time" && !type.includes("campaign")) continue;
    const key = str(p.campaignMessageId) ?? str(p.messageId);
    const at = Date.parse(e.occurredAt);
    const refs = customerRefsOf(p, ["contactRef", "customerRefs"]);
    if (!key || !refs.length || at > nowMs) continue;
    const send = attentive.get(key) ?? { key, system: e.source, at, recipients: new Set<string>(), eventIds: [] };
    send.at = Math.min(send.at, at);
    send.recipients.add(customerOf(refs[0]!));
    if (send.eventIds.length < CITED) send.eventIds.push(e.id);
    attentive.set(key, send);
  }
  sends.push(...attentive.values());
  const withoutRecipients: { at: number }[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (e.type !== "campaign.sent") continue;
    const id = str(e.payload.campaignId) ?? e.id;
    const at = Date.parse(e.occurredAt);
    if (withRecipients.has(id) || seen.has(id) || at > nowMs || e.source === "attentive" || e.source === "mailchimp") continue;
    seen.add(id);
    withoutRecipients.push({ at });
  }
  return { sends: sends.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key)), withoutRecipients };
}

interface Checkout {
  id: string;
  createdAt: number;
  completed: boolean;
  customer: string;
  cents: number;
  skus: string[];
  eventId: string;
}

function readCheckouts(read: PaceRead | undefined, customerOf: (ref: string) => string): Checkout[] {
  const latest = new Map<string, StoredEvent>();
  for (const e of readable(read)) {
    const id = str(e.payload.checkoutId);
    if (id) latest.set(id, e);
  }
  return [...latest.entries()].flatMap(([id, e]) => {
    const p = e.payload;
    const customer = str(p.customerId);
    const createdAt = Date.parse(str(p.createdAt) ?? e.occurredAt);
    if (!customer || Number.isNaN(createdAt)) return [];
    const lines = Array.isArray(p.lines) ? (p.lines as unknown[]).filter(isObject) : [];
    return [{ id, createdAt, completed: str(p.completedAt) !== null, customer: customerOf(customer), cents: nonNegInt(p.totalCents) ?? 0, skus: lines.flatMap((l) => str(l.sku) ?? []), eventId: e.id }];
  });
}

// ---------------------------------------------------------------------------
// The segments' own rules, as of a moment

interface Draft {
  customer: string;
  reason: AudienceReasonCode;
  why: string;
  baseCents: number;
  eventIds: string[];
  signalIds: string[];
  /** A rate of the member's own, in place of the segment's (ready_for_next_piece: their pair's measured rate). */
  rate?: number;
  next?: AudienceMember["next"];
}

interface Prepared {
  tz: string;
  sales: SaleRow[];
  pieces: Map<string, Piece>;
  bandBase: { cents: number; label: string };
  signals: readonly Signal[];
  consent: Map<string, ConsentStatement[]>;
  checkouts: Checkout[];
  giftCards: readonly GiftCardHolding[];
  customerOf: (ref: string) => string;
  visits: PairingVisit[];
  pairing: PairingSettings;
}

function prepare(input: AudienceInput): Prepared {
  const customerOf = input.customerOf ?? ((ref: string) => ref);
  const pieces = readPieces(input.products);
  const bands = [...pieces.values()].filter((p) => p.band && p.priceCents !== null && p.priceCents > 0).map((p) => p.priceCents!);
  const bandAverage = bands.length ? Math.round(bands.reduce((n, c) => n + c, 0) / bands.length) : null;
  return {
    tz: input.timeZone,
    sales: readSales(input.sales, customerOf),
    pieces,
    bandBase:
      bandAverage !== null
        ? { cents: bandAverage, label: `the average price of the store's wedding bands (${dollars(bandAverage)} over ${plural(bands.length, "piece")})` }
        : { cents: AUDIENCE_BAND_DEFAULT_CENTS, label: `a typical wedding band (${dollars(AUDIENCE_BAND_DEFAULT_CENTS)}), as no priced band is in the catalog` },
    signals: input.signals,
    consent: readConsent(input.signals, input.consents, customerOf),
    checkouts: readCheckouts(input.checkouts, customerOf),
    giftCards: input.giftCards ?? [],
    customerOf,
    // The purchases as pairings read them, each piece in the category catalog gaps gives it.
    visits: visitsFromSignals(input.sales, input.timeZone, pairingCategories(input.products, input.now).categoryOf, customerOf),
    pairing: pairingSettings(input.pairing ?? {}),
  };
}

/** Who meets each segment's own rules at `asOf`, before any exclusion: each customer once per segment. */
function criteria(d: Prepared, asOf: number): Map<AudienceSegmentId, Map<string, Draft>> {
  const out = new Map<AudienceSegmentId, Map<string, Draft>>(AUDIENCE_SEGMENT_IDS.map((id) => [id, new Map<string, Draft>()]));
  const put = (segment: AudienceSegmentId, draft: Draft) => {
    const m = out.get(segment)!;
    const seen = m.get(draft.customer);
    // One entry per customer: the most valuable reason stands.
    if (!seen || draft.baseCents * (draft.rate ?? 1) > seen.baseCents * (seen.rate ?? 1)) m.set(draft.customer, draft);
  };
  const tz = d.tz;
  const today = localDay(asOf, tz);
  const sales = d.sales.filter((s) => s.at <= asOf);
  const byCustomer = new Map<string, SaleRow[]>();
  for (const s of sales) if (s.customer !== null) byCustomer.set(s.customer, [...(byCustomer.get(s.customer) ?? []), s]);
  const lastYear = sales.filter((s) => s.at > asOf - 365 * DAY_MS);
  const storeAverage = lastYear.length ? Math.round(lastYear.reduce((n, s) => n + s.cents, 0) / lastYear.length) : null;
  const averageFor = (customer: string): { cents: number; label: string } => {
    const list = byCustomer.get(customer);
    if (list?.length) {
      const avg = Math.round(list.reduce((n, s) => n + s.cents, 0) / list.length);
      return { cents: avg, label: `their average order (${dollars(avg)} over ${plural(list.length, "order")})` };
    }
    if (storeAverage !== null) return { cents: storeAverage, label: `the store's average order over the last year (${dollars(storeAverage)})` };
    return { cents: ASSUMPTIONS.averageOrderCents.likely, label: `a typical jewelry order (${dollars(ASSUMPTIONS.averageOrderCents.likely)})` };
  };
  const dayOf = (ms: number) => localDay(ms, tz);
  const cite = (list: readonly SaleRow[]) => list.map((s) => s.id).slice(-CITED);

  for (const [customer, list] of byCustomer) {
    const spent = list.reduce((n, s) => n + s.cents, 0);
    const last = list.at(-1)!;
    const idle = Math.floor((asOf - last.at) / DAY_MS);
    // Lapsed best customers.
    if (spent >= VIP_LIFETIME_CENTS && idle >= AUDIENCE_LAPSED_DAYS) {
      const avg = Math.round(spent / list.length);
      put("lapsed_best_customers", { customer, reason: "lapsed_12_months", why: `Spent ${dollars(spent)} over ${plural(list.length, "order")}; last bought ${dayOf(last.at)}, ${idle} days ago.`, baseCents: avg, eventIds: cite(list), signalIds: [] });
    }
    // Bridal follow-on: the latest engagement ring 1 to 18 months ago, and no band since.
    const rings = list.filter((s) => s.skus.some((sku) => d.pieces.get(sku)?.engagement));
    const ring = rings.at(-1);
    if (ring) {
      const age = Math.floor((asOf - ring.at) / DAY_MS);
      const bandSince = list.some((s) => s.at >= ring.at && s.skus.some((sku) => d.pieces.get(sku)?.band));
      if (age >= AUDIENCE_BRIDAL_MIN_DAYS && age <= AUDIENCE_BRIDAL_MAX_DAYS && !bandSince) {
        const sku = ring.skus.find((x) => d.pieces.get(x)?.engagement)!;
        const title = d.pieces.get(sku)?.title ?? sku;
        put("bridal_follow_on", { customer, reason: "engagement_ring_no_band", why: `Bought ${title} (${sku}) on ${dayOf(ring.at)}, ${age} days ago, and no wedding band since.`, baseCents: d.bandBase.cents, eventIds: [ring.id], signalIds: [] });
      }
    }
    // Anniversaries of a bridal purchase in the next 30 days.
    for (const s of list) {
      const bridal = s.skus.find((sku) => d.pieces.get(sku)?.bridal);
      if (!bridal) continue;
      const day = dayOf(s.at);
      const next = nextDate(today, Number(day.slice(5, 7)), Number(day.slice(8, 10)));
      const years = Number(next.slice(0, 4)) - Number(day.slice(0, 4));
      const ahead = daysFrom(today, next);
      if (years < 1 || ahead > AUDIENCE_AHEAD_DAYS) continue;
      const base = averageFor(customer);
      put("anniversaries_next_30_days", {
        customer,
        reason: "bridal_anniversary",
        why: `${years === 1 ? "One year" : `${years} years`} on ${next} since they bought ${d.pieces.get(bridal)?.title ?? bridal} (${day}), ${ahead === 0 ? "today" : `in ${plural(ahead, "day")}`}.`,
        baseCents: base.cents,
        eventIds: [s.id],
        signalIds: [],
      });
    }
    // First-time buyers 30 to 90 days ago.
    if (list.length === 1) {
      const age = Math.floor((asOf - last.at) / DAY_MS);
      if (age >= AUDIENCE_FIRST_MIN_DAYS && age <= AUDIENCE_FIRST_MAX_DAYS) {
        put("second_purchase", { customer, reason: "first_purchase", why: `Their first and only purchase, ${dollars(last.cents)}, was on ${dayOf(last.at)}, ${age} days ago.`, baseCents: last.cents, eventIds: [last.id], signalIds: [] });
      }
    }
  }

  // Occasions in the next 30 days, only with consent on record.
  for (const s of d.signals) {
    if (s.kind !== "customer.occasion" || Date.parse(s.observedAt) > asOf) continue;
    const o = value<{ customerId?: unknown; occasion?: unknown; month?: unknown; day?: unknown }>(s);
    const customer = d.customerOf(str(o.customerId) ?? s.subject.id);
    const month = nonNegInt(o.month);
    const day = nonNegInt(o.day);
    if (month === null || day === null || month < 1 || month > 12 || day < 1 || day > 31) continue;
    const c = consentAt(d.consent.get(customer), asOf);
    if (c.email !== true && c.sms !== true) continue;
    const next = nextDate(today, month, day);
    const ahead = daysFrom(today, next);
    if (ahead > AUDIENCE_AHEAD_DAYS) continue;
    const kind = wordOf(o.occasion);
    const reason: AudienceReasonCode = kind === "birthday" || kind === "anniversary" || kind === "engagement" || kind === "graduation" ? `occasion_${kind}` : "occasion_other";
    put("occasions_next_30_days", { customer, reason, why: `Their ${kind ?? "occasion"} is on ${next}, ${ahead === 0 ? "today" : `in ${plural(ahead, "day")}`}.`, baseCents: averageFor(customer).cents, eventIds: s.derivedFromEventIds.slice(0, CITED), signalIds: [s.id] });
  }

  // A wish-listed piece back in stock in the last 14 days that they haven't bought since.
  for (const w of d.signals) {
    if (w.kind !== "customer.wishlist" || Date.parse(w.observedAt) > asOf) continue;
    const v = value<{ customerId?: unknown; sku?: unknown }>(w);
    const sku = str(v.sku);
    if (!sku) continue;
    const customer = d.customerOf(str(v.customerId) ?? w.subject.id);
    const piece = d.pieces.get(sku);
    const back = piece ? backInStockAt(piece.readings.filter((r) => r.at <= asOf && r.at > asOf - AUDIENCE_STOCK_DAYS * DAY_MS)) : null;
    if (!piece || !back || back.at < asOf - AUDIENCE_BACK_IN_STOCK_DAYS * DAY_MS || !piece.priceCents) continue;
    const wishedAt = Date.parse(w.observedAt);
    if ((byCustomer.get(customer) ?? []).some((s) => s.at >= wishedAt && s.skus.includes(sku))) continue;
    const name = piece.title ? `${piece.title} (${sku})` : sku;
    put("back_in_stock_wish_lists", { customer, reason: "wish_list_back_in_stock", why: `${name}, on their wish list since ${dayOf(wishedAt)}, came back in stock on ${dayOf(back.at)}.`, baseCents: piece.priceCents, eventIds: [...w.derivedFromEventIds, ...back.eventIds].slice(0, CITED), signalIds: [w.id] });
  }

  // Viewed but not bought: a checkout left in the last 30 days, with no purchase since.
  for (const c of d.checkouts) {
    if (c.completed || c.createdAt > asOf || c.createdAt < asOf - AUDIENCE_VIEWED_DAYS * DAY_MS) continue;
    if ((byCustomer.get(c.customer) ?? []).some((s) => s.at >= c.createdAt)) continue;
    put("viewed_not_bought", { customer: c.customer, reason: "checkout_left", why: `Left a ${dollars(c.cents)} checkout${c.skus.length ? ` (${c.skus.slice(0, 3).join(", ")})` : ""} on ${dayOf(c.createdAt)} and hasn't bought since.`, baseCents: c.cents, eventIds: [c.eventId], signalIds: [] });
  }

  // Gift card holders yet to visit: a card whose recipient is known, unspent at asOf, no purchase by them since it was
  // sold, and only with their consent on record, as occasions are.
  for (const g of d.giftCards) {
    if (g.issuedAt > asOf || (g.firstRedeemedAt !== null && g.firstRedeemedAt <= asOf) || g.balanceCents <= 0) continue;
    const customer = d.customerOf(g.holderRef);
    const c = consentAt(d.consent.get(customer), asOf);
    if (c.email !== true && c.sms !== true) continue;
    if ((byCustomer.get(customer) ?? []).some((s) => s.at >= g.issuedAt)) continue;
    const age = Math.floor((asOf - g.issuedAt) / DAY_MS);
    put("gift_card_holders_yet_to_visit", {
      customer,
      reason: "gift_card_unspent",
      why: `Was given a ${dollars(g.balanceCents)} gift card on ${dayOf(g.issuedAt)}, ${plural(age, "day")} ago, and hasn't spent it or been in since.`,
      baseCents: g.visitCents,
      eventIds: g.eventIds,
      signalIds: [],
    });
  }

  // Repair customers who have never bought.
  for (const s of d.signals) {
    if (s.kind !== "repair.ticket" || Date.parse(s.observedAt) > asOf) continue;
    const ref = str(value<{ customerId?: unknown }>(s).customerId);
    if (!ref) continue;
    const customer = d.customerOf(ref);
    if (byCustomer.has(customer)) continue;
    const base = storeAverage !== null ? storeAverage : ASSUMPTIONS.averageOrderCents.likely;
    put("repair_never_bought", { customer, reason: "repair_only", why: `Brought a piece in for repair on ${dayOf(Date.parse(s.observedAt))} and has never bought from the store.`, baseCents: base, eventIds: s.derivedFromEventIds.slice(0, CITED), signalIds: [s.id] });
  }

  // Ready for the next piece: follow-on pairs measured from the store's own sales as of this moment, and the customers
  // inside a pair's typical window who haven't bought its second piece (see pairings.ts).
  const pairs = followOnPairs(d.visits, today, d.pairing).pairs;
  for (const due of followOnDue(d.visits, pairs, today, d.pairing.windowDays)) {
    put("ready_for_next_piece", {
      customer: due.customer,
      reason: "follow_on_due",
      why: due.why,
      baseCents: due.baseCents,
      rate: due.rate,
      next: { from: due.from, to: due.to, rate: due.rate, boughtOn: due.boughtOn, dueFrom: due.dueFrom, dueTo: due.dueTo },
      eventIds: due.eventIds,
      signalIds: [],
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The send window

function sendWindow(spec: SegmentSpec, sales: readonly SaleRow[], nowMs: number, tz: string): AudienceSegment["sendWindow"] {
  const recent = sales.filter((s) => s.at <= nowMs && s.at > nowMs - 365 * DAY_MS);
  if (!spec.storeSlot) return { when: spec.timing, why: "When this segment's reason is fresh; the day matters less than reaching them quickly.", from: "default" };
  if (recent.length < AUDIENCE_WINDOW_MIN_SALES) {
    return { when: `${spec.timing}, on a Tuesday or Thursday, 10:00 to 12:00 store time`, why: `A planning figure: the store has ${plural(recent.length, "sale")} in the last year, and ${AUDIENCE_WINDOW_MIN_SALES} are needed before its own busiest day and hours can say.`, from: "default" };
  }
  const days = new Array<number>(7).fill(0);
  const blocks = new Array<number>(12).fill(0);
  for (const s of recent) {
    const wall = wallClock(s.at, tz);
    days[new Date(Date.parse(`${wall.slice(0, 10)}T00:00:00Z`)).getUTCDay()]!++;
    blocks[Math.floor(Number(wall.slice(11, 13)) / 2)]!++;
  }
  const day = days.indexOf(Math.max(...days));
  const block = blocks.indexOf(Math.max(...blocks));
  const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;
  return {
    when: `${spec.timing}, on a ${WEEKDAYS[day]}, ${hh(block * 2)} to ${hh(block * 2 + 2)} store time`,
    why: `When this store's customers buy most: ${days[day]} of its ${recent.length} sales in the last year were on a ${WEEKDAYS[day]}, and ${blocks[block]} between ${hh(block * 2)} and ${hh(block * 2 + 2)}.`,
    from: "store",
  };
}

// ---------------------------------------------------------------------------
// Building the report

export function buildAudiences(input: AudienceInput): Audiences {
  const settings = audienceSettings(input.settings ?? {});
  const nowMs = Date.parse(input.now);
  if (Number.isNaN(nowMs)) throw new RangeError("now must be an ISO 8601 instant");
  const shown = Math.max(0, input.membersShown ?? AUDIENCE_MEMBERS_SHOWN);
  const d = prepare(input);
  const trouble = readTrouble(input, d.sales, nowMs, d.customerOf);
  const { sends, withoutRecipients } = readSends(input.sends, nowMs, d.customerOf);
  const cooldownFrom = nowMs - settings.cooldownDays * DAY_MS;
  const recentlyReached = new Set<string>();
  for (const s of sends) if (s.at > cooldownFrom && s.at <= nowMs) for (const r of s.recipients) recentlyReached.add(r);
  const sendSystems = sortedUnique(sends.map((s) => s.system));
  const rates: Record<AudienceRateName, AudienceRate> = { ...AUDIENCE_RATES };

  // Later campaigns: who was in each segment the moment each one went out, and who of them bought within 14 days.
  const measured = sends.filter((s) => s.at > nowMs - AUDIENCE_RESULTS_LOOKBACK_DAYS * DAY_MS && s.recipients.size > 0).slice(-AUDIENCE_RESULTS_MAX_SENDS);
  const pairs = new Map<AudienceSegmentId, { customer: string; at: number; send: Send }[]>(AUDIENCE_SEGMENT_IDS.map((id) => [id, []]));
  const memo = new Map<number, Map<AudienceSegmentId, Map<string, Draft>>>();
  for (const send of measured) {
    let then = memo.get(send.at);
    if (!then) memo.set(send.at, (then = criteria(d, send.at)));
    for (const id of AUDIENCE_SEGMENT_IDS) for (const r of send.recipients) if (then.get(id)!.has(r)) pairs.get(id)!.push({ customer: r, at: send.at, send });
  }
  const purchases = new Map<string, SaleRow[]>();
  for (const s of d.sales) if (s.customer !== null && s.at <= nowMs) purchases.set(s.customer, [...(purchases.get(s.customer) ?? []), s]);
  const resultsOf = (id: AudienceSegmentId): AudienceResults | null => {
    if (!sends.length) return null;
    const list = pairs.get(id)!;
    const converted = new Set<number>();
    let revenue = 0;
    const eventIds: string[] = [];
    for (const [customer, bought] of purchases) {
      const mine = list.map((p, i) => ({ ...p, i })).filter((p) => p.customer === customer);
      if (!mine.length) continue;
      for (const sale of bought) {
        // Each purchase counts once, for the latest campaign before it within the window.
        const hit = mine.filter((p) => sale.at > p.at && sale.at <= p.at + AUDIENCE_RESULT_DAYS * DAY_MS).sort((a, b) => b.at - a.at)[0];
        if (!hit) continue;
        converted.add(hit.i);
        revenue += sale.cents;
        if (eventIds.length < CITED) eventIds.push(sale.id);
      }
    }
    const used = [...new Set(list.map((p) => p.send))];
    return {
      campaigns: used.length,
      reached: list.length,
      converted: converted.size,
      revenueCents: revenue,
      stillOpen: list.filter((p, i) => !converted.has(i) && p.at + AUDIENCE_RESULT_DAYS * DAY_MS > nowMs).length,
      windowDays: AUDIENCE_RESULT_DAYS,
      systems: sortedUnique(used.map((s) => s.system)),
      citation: { eventIds: [...new Set([...used.flatMap((s) => s.eventIds), ...eventIds])].slice(0, CITED), systems: sortedUnique(used.map((s) => s.system)) },
    };
  };

  const now = criteria(d, nowMs);
  const all = new Set<string>();
  // Of them, those whose consent to email or text marketing is on record, for readiness: how far consent is tracked.
  const consentKnown = new Set<string>();
  const segments: AudienceSegment[] = AUDIENCE_SEGMENT_IDS.map((id) => {
    const spec = AUDIENCE_SEGMENTS[id];
    const r = rates[spec.rateName];
    const excluded = Object.fromEntries(AUDIENCE_EXCLUSIONS.map((x) => [x, 0])) as Record<AudienceExclusion, number>;
    const members: AudienceMember[] = [];
    for (const draft of now.get(id)!.values()) {
      const consent = consentAt(d.consent.get(draft.customer), nowMs);
      const reason: AudienceExclusion | null = withoutConsent(consent)
        ? "no_consent"
        : trouble.complaint.has(draft.customer)
          ? "complaint"
          : trouble.refund.has(draft.customer)
            ? "refund"
            : recentlyReached.has(draft.customer)
              ? "recently_sent"
              : null;
      if (reason) {
        excluded[reason]++;
        continue;
      }
      members.push({ customer: draft.customer, reason: draft.reason, why: draft.why, baseCents: draft.baseCents, valueCents: Math.round(draft.baseCents * (draft.rate ?? r.rate)), consent, eventIds: draft.eventIds, signalIds: draft.signalIds, ...(draft.next ? { next: draft.next } : {}) });
    }
    members.sort((a, b) => b.valueCents - a.valueCents || a.customer.localeCompare(b.customer));
    for (const m of members) {
      all.add(m.customer);
      if (m.consent.email !== null || m.consent.sms !== null) consentKnown.add(m.customer);
    }
    const baseCents = members.reduce((n, m) => n + m.baseCents, 0);
    const valueCents = members.reduce((n, m) => n + m.valueCents, 0);
    const window = sendWindow(spec, d.sales, nowMs, d.tz);
    const citation: Citation = { eventIds: [...new Set(members.flatMap((m) => m.eventIds))].slice(0, CITED), systems: [] };
    // Ready for the next piece: each member at their own pair's measured rate, so the segment's rate is what they come to.
    const own = id === "ready_for_next_piece" && members.length > 0 && baseCents > 0;
    const rate = own ? { rate: Math.round((valueCents / baseCents) * 10_000) / 10_000, label: "the measured follow-on rate of each member's pair, as the formula sets out", from: "store" as const } : r;
    if (own) rates.nextPiece = rate;
    const out: Omit<AudienceSegment, "text"> = {
      id,
      name: spec.name,
      description: spec.description,
      size: members.length,
      baseCents,
      rateName: spec.rateName,
      rate: rate.rate,
      rateLabel: rate.label,
      rateFrom: rate.from,
      valueCents,
      formula: own ? nextPieceFormula(members, valueCents) : `${dollars(baseCents)} (the members' bases: ${segmentBaseWords(id, d.bandBase.label)}) × ${pctText(r.rate)} (${r.label}) = ${dollars(valueCents)}`,
      campaign: { theme: spec.theme },
      sendWindow: window,
      excluded,
      members: members.slice(0, shown),
      membersShown: Math.min(shown, members.length),
      results: resultsOf(id),
      readFrom: spec.readFrom,
      citation,
    };
    return { ...out, text: segmentLine(out) };
  });
  segments.sort((a, b) => b.valueCents - a.valueCents || b.size - a.size || AUDIENCE_SEGMENT_IDS.indexOf(a.id) - AUDIENCE_SEGMENT_IDS.indexOf(b.id));

  const notes = [
    "Each value is an expected value: the members' bases times a named rate, as the money list values its entries. Rates marked default are planning figures until the store's own campaigns can say.",
    "Left out of every segment: customers whose consent is on record and who agreed to neither email nor text marketing, anyone with an open help desk ticket, anyone refunded or returning something in the last 90 days, and anyone a campaign reached in the last AUDIENCE_COOLDOWN_DAYS.",
    "KaratOS sends nothing and pushes no list into an email or text tool: export a segment and send it from the store's own tool. The store is responsible for what it sends.",
  ];
  if (!sends.length) notes.push("No campaign send that says who it reached has been read (Mailchimp campaigns to an audience, Attentive one-time messages), so nobody is left out for a recent campaign and no segment has results yet.");
  if (withoutRecipients.length) notes.push(`${plural(withoutRecipients.length, "campaign")} from Klaviyo or another tool ${withoutRecipients.length === 1 ? "was" : "were"} read without who ${withoutRecipients.length === 1 ? "it" : "they"} reached (Klaviyo's figures are per message, not per person), so ${withoutRecipients.length === 1 ? "it keeps" : "they keep"} nobody out and ${withoutRecipients.length === 1 ? "counts" : "count"} in no segment's results.`);
  if (input.salesTruncated || input.products.truncated || input.sends?.truncated) notes.push("More records were found than were read, so a segment may be missing some customers.");
  const status: Audiences["status"] = d.sales.length || input.signals.length || d.checkouts.length ? "ok" : "no_data";
  const report: Omit<Audiences, "text"> = {
    organizationId: input.organizationId,
    timeZone: input.timeZone,
    generatedAt: new Date(nowMs).toISOString(),
    status,
    settings: { ...settings, resultDays: AUDIENCE_RESULT_DAYS },
    segments,
    customers: all.size,
    consentKnown: consentKnown.size,
    totalValueCents: segments.reduce((n, s) => n + s.valueCents, 0),
    sends: { campaigns: sends.length, recentlyReached: recentlyReached.size, systems: sendSystems, withoutRecipients: withoutRecipients.length },
    rates,
    notes,
  };
  return { ...report, text: audiencesText(report) };
}

/** Members × the follow-on rate × the next piece's average price, pair by pair. */
function nextPieceFormula(members: readonly AudienceMember[], valueCents: number): string {
  const by = new Map<string, { from: string; to: string; rate: number; base: number; n: number }>();
  for (const m of members) {
    if (!m.next) continue;
    const k = `${m.next.from}\u0000${m.next.to}`;
    const row = by.get(k) ?? { from: m.next.from, to: m.next.to, rate: m.next.rate, base: m.baseCents, n: 0 };
    row.n++;
    by.set(k, row);
  }
  const parts = [...by.values()]
    .sort((a, b) => b.n * b.rate * b.base - a.n * a.rate * a.base || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map((p) => `${p.n} × ${pctText(p.rate)} × ${dollars(p.base)} (${categoryWords(p.from)} → ${p.from === p.to ? "another " : ""}${categoryWords(p.to)})`);
  return `${parts.join(" + ")} = ${dollars(valueCents)}: members × their pair's measured follow-on rate × the next piece's average price`;
}

function segmentBaseWords(id: AudienceSegmentId, bandLabel: string): string {
  switch (id) {
    case "bridal_follow_on":
      return bandLabel;
    case "back_in_stock_wish_lists":
      return "the price of each wish-listed piece";
    case "viewed_not_bought":
      return "each checkout's total";
    case "second_purchase":
      return "each first purchase";
    case "repair_never_bought":
      return "the store's average order";
    case "gift_card_holders_yet_to_visit":
      return "each card's balance with the spend over the card a redemption visit brings";
    default:
      return "each customer's average order";
  }
}

// ---------------------------------------------------------------------------
// In words

const customers = (n: number) => plural(n, "customer");

export function segmentLine(s: Pick<AudienceSegment, "name" | "size" | "valueCents" | "campaign" | "sendWindow" | "results">): string {
  const results = s.results && s.results.reached ? ` After later campaigns: ${s.results.converted} of ${s.results.reached} reached bought within ${s.results.windowDays} days, ${dollars(s.results.revenueCents)}.` : "";
  return `${s.name}: ${customers(s.size)}, about ${dollars(s.valueCents)}. Campaign: ${s.campaign.theme}. Send: ${s.sendWindow.when}.${results}`;
}

function audiencesText(r: Omit<Audiences, "text">): string {
  if (r.status === "no_data") return "Audiences: nothing has synced yet: no sales, customers, repairs or checkouts have come in, so there is no one to group.";
  return [
    `Audiences as of ${r.generatedAt.slice(0, 10)}: ${customers(r.customers)} in ${plural(r.segments.filter((s) => s.size > 0).length, "segment")}, about ${dollars(r.totalValueCents)} across them. KaratOS sends nothing; export a segment and send it from the store's own email or text tool.`,
    ...r.segments.map((s) => `- ${s.text}`),
  ].join("\n");
}

/** The report without any segment's members or their citations: what an answer that can be passed on (ask) carries. */
export function audiencesWithoutMembers(r: Audiences): Audiences {
  return { ...r, segments: r.segments.map((s) => ({ ...s, members: [], membersShown: 0 })) };
}

/** Sizes and values only, for the Slack agents: never a customer. */
export function audiencesSummary(r: { generatedAt: string; customers: number | null; totalValueCents: number | null; segments: readonly { id: string; name: string; size: number | null; valueCents: number | null; campaign: { theme: string }; sendWindow: { when: string } }[] }): string {
  return [
    `Audiences as of ${r.generatedAt} (sizes and values only; KaratOS sends no campaign, every next step is a suggestion): ${r.customers === null ? "not connected" : `${customers(r.customers)}, about ${dollars(r.totalValueCents ?? 0)} across the segments`}.`,
    ...r.segments.map((s) => `- ${s.name} (${s.id}): ${s.size === null ? "not connected" : customers(s.size)}${s.valueCents === null ? "" : `, about ${dollars(s.valueCents)}`}; campaign: ${s.campaign.theme}; send: ${s.sendWindow.when}.`),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The brief: on Mondays, the two biggest segments by value.

export interface BriefAudiences {
  /** The morning the brief is read: a Monday. */
  date: string;
  top: { id: AudienceSegmentId; name: string; size: number; valueCents: number }[];
  text: string;
}

/** True when a YYYY-MM-DD day is a Monday. */
export const isMonday = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`)).getUTCDay() === 1;

/** The brief's audiences line for the morning it is read, or null when that isn't a Monday or no segment has anyone in it. */
export function briefAudiences(r: Audiences, readOn: string): BriefAudiences | null {
  if (!isMonday(readOn) || r.status === "no_data") return null;
  // Audiences are worked out as of now, so only a brief read this week or next names them: an older one has none.
  const ahead = daysFrom(localDay(Date.parse(r.generatedAt), r.timeZone), readOn);
  if (ahead < -6 || ahead > 7) return null;
  const top = r.segments.filter((s) => s.size > 0 && s.valueCents > 0).slice(0, 2);
  if (!top.length) return null;
  const words = top.map((s) => `${s.name} (${customers(s.size)}, about ${dollars(s.valueCents)})`);
  return {
    date: readOn,
    top: top.map((s) => ({ id: s.id, name: s.name, size: s.size, valueCents: s.valueCents })),
    text: `The ${top.length === 2 ? "two biggest audiences" : "biggest audience"} by value this week: ${words.join(" and ")}. Export one at GET /v1/audiences/<id>/export.csv and send it from your own email or text tool; KaratOS sends nothing.`,
  };
}

// ---------------------------------------------------------------------------
// The money list: one entry, to send the biggest segment's campaign.

export interface AudienceForMoneyList {
  segment: Pick<AudienceSegment, "id" | "name" | "size" | "baseCents" | "rate" | "rateLabel" | "rateFrom" | "valueCents" | "campaign" | "sendWindow" | "citation">;
}

/** The biggest segment by value, for the money list, or null when none has anyone in it. */
export function audienceForMoneyList(r: Audiences): AudienceForMoneyList | null {
  const top = r.segments.find((s) => s.size > 0 && s.valueCents > 0);
  return top ? { segment: { id: top.id, name: top.name, size: top.size, baseCents: top.baseCents, rate: top.rate, rateLabel: top.rateLabel, rateFrom: top.rateFrom, valueCents: top.valueCents, campaign: top.campaign, sendWindow: top.sendWindow, citation: top.citation } } : null;
}

// ---------------------------------------------------------------------------
// Ask

function spaced(text: string): string {
  let out = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    const keep = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
    if (keep) out += ch;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.endsWith(" ") ? out : `${out} `;
}

const AUDIENCE_PHRASES = ["win back", "winback", "win them back", "re engage", "reengage", "audiences", "audience", "segments", "segment", "email list", "mailing list", "who to email", "who to text", "campaign list"];
const AUDIENCE_ASKERS = ["who", "which customers", "which people", "what customers", "who else"];
const AUDIENCE_SEND_WORDS = ["email", "e mail", "text", "sms", "mail", "market to", "send a campaign", "send to", "reach out to", "target"];

/** True when text asks who to email or text, or which customers to win back ("who should we email?", "which customers should we win back?"). */
export function asksAudiences(text: string): boolean {
  const s = spaced(text);
  if (AUDIENCE_PHRASES.some((p) => s.includes(` ${p} `))) return true;
  return AUDIENCE_ASKERS.some((p) => s.includes(` ${p} `)) && AUDIENCE_SEND_WORDS.some((p) => s.includes(` ${p} `));
}

// ---------------------------------------------------------------------------
// The export

/** The export's columns: only what a campaign tool needs to match a customer, and why they are in it. */
export const AUDIENCE_EXPORT_COLUMNS = ["email", "phone", "first_name", "segment_id", "reason_code"] as const;

/** A customer's contact details as the store's own systems sent them on a profile. */
export interface AudienceContact {
  email: string | null;
  phone: string | null;
  firstName: string | null;
}

/** An email address that reads as one: letters, digits and . _ % + - before one @, a dotted host after, nothing a spreadsheet could take for a formula. A scan, never a pattern. */
export function cleanEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.length < 3 || t.length > 254) return null;
  const at = t.indexOf("@");
  // No @ at all; a second @, an empty name or an empty host fail the checks below.
  if (at < 0) return null;
  const first = t[0]!;
  if (!((first >= "a" && first <= "z") || (first >= "A" && first <= "Z") || (first >= "0" && first <= "9"))) return null;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (i === at) continue;
    const ok = (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "." || ch === "-" || (i < at && (ch === "_" || ch === "%" || ch === "+"));
    if (!ok) return null;
  }
  const host = t.slice(at + 1);
  if (!host.includes(".") || host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;
  return t;
}

/** A phone number as stored, when it reads as one: an optional leading +, then digits, spaces, dots, dashes and brackets, with 7 to 15 digits. */
export function cleanPhone(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || t.length > 32) return null;
  let digits = 0;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (ch >= "0" && ch <= "9") digits++;
    else if (ch === "+" && i === 0) continue;
    else if (ch !== " " && ch !== "-" && ch !== "." && ch !== "(" && ch !== ")") return null;
  }
  return digits >= 7 && digits <= 15 ? t : null;
}

/** A first name as stored, when it is one: letters (any script), spaces, apostrophes and hyphens, starting with a letter, at most 60 characters. */
export function cleanFirstName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t || t.length > 60) return null;
  const letter = (ch: string) => ch.toLowerCase() !== ch.toUpperCase();
  if (!letter(t[0]!)) return null;
  for (const ch of t) if (!letter(ch) && ch !== " " && ch !== "'" && ch !== "-") return null;
  return t;
}

/**
 * Each customer's contact details, from the latest customer profiles that carry them (email, phone, firstName), as the
 * store's own systems sent them. Only raw payloads are read: a profile retention cleared gives nothing, as its details
 * are gone. The connectors never keep a customer's email address, phone number or name, so a customer known only
 * through them has no contact details here.
 */
export function audienceContacts(read: PaceRead, customerOf: (ref: string) => string = (r) => r): Map<string, AudienceContact> {
  const out = new Map<string, AudienceContact & { at: number }>();
  const events = [...read.events].filter((e) => e.payloadClearedAt === null).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || a.id.localeCompare(b.id));
  for (const e of events) {
    const p = e.payload;
    const id = str(p.customerId);
    if (!id) continue;
    const email = cleanEmail(p.email);
    const phone = cleanPhone(p.phone);
    const firstName = cleanFirstName(p.firstName);
    if (!email && !phone && !firstName) continue;
    const customer = customerOf(id);
    const seen = out.get(customer);
    out.set(customer, { email: email ?? seen?.email ?? null, phone: phone ?? seen?.phone ?? null, firstName: firstName ?? seen?.firstName ?? null, at: Date.parse(e.occurredAt) });
  }
  return new Map([...out].map(([k, v]) => [k, { email: v.email, phone: v.phone, firstName: v.firstName }]));
}

/** A CSV field: quoted when it holds a comma, a quote or a line break. The cleaned fields never start with a formula character. */
function csvField(v: string | null): string {
  if (v === null) return "";
  return v.includes(",") || v.includes('"') || v.includes("\n") || v.includes("\r") ? `"${v.replaceAll('"', '""')}"` : v;
}

export interface AudienceExport {
  segmentId: AudienceSegmentId;
  /** Rows in the file, not counting the header. */
  rows: number;
  /** Members left out because no email address or phone number they agreed to be reached at is on file. */
  withoutContact: number;
  csv: string;
}

/**
 * One segment as a CSV a campaign tool can import: one row per customer with only email and/or phone as stored, a
 * first name if stored, the segment id and the reason code. An email address goes in only when the customer hasn't
 * opted out of email marketing; a phone number only when they agreed to text marketing (consent to texts must be
 * express). A member with neither is left out. Members are already only customers who agreed, where consent is tracked.
 */
export function audienceExport(segment: Pick<AudienceSegment, "id" | "members">, contacts: ReadonlyMap<string, AudienceContact>): AudienceExport {
  const lines = [AUDIENCE_EXPORT_COLUMNS.join(",")];
  let withoutContact = 0;
  for (const m of segment.members) {
    const c = contacts.get(m.customer);
    const email = c?.email && m.consent.email !== false ? c.email : null;
    const phone = c?.phone && m.consent.sms === true ? c.phone : null;
    if (!email && !phone) {
      withoutContact++;
      continue;
    }
    lines.push([email, phone, c?.firstName ?? null, segment.id, m.reason].map(csvField).join(","));
  }
  return { segmentId: segment.id, rows: lines.length - 1, withoutContact, csv: `${lines.join("\r\n")}\r\n` };
}

/** Days between campaigns that reached the same customer, for threshold calibration of AUDIENCE_COOLDOWN_DAYS: each repeat send in [from, to). */
export function campaignGaps(read: PaceRead, from: string, to: string, customerOf: (ref: string) => string = (r) => r): number[] {
  const toMs = Date.parse(to);
  const { sends } = readSends(read, toMs, customerOf);
  const fromMs = Date.parse(from);
  const last = new Map<string, number>();
  const gaps: number[] = [];
  for (const s of sends) {
    for (const r of s.recipients) {
      const before = last.get(r);
      if (before !== undefined && s.at >= fromMs && s.at < toMs && s.at > before) gaps.push(Math.round(((s.at - before) / DAY_MS) * 10) / 10);
      last.set(r, s.at);
    }
  }
  return gaps;
}

/** A segment's stable id for the money list: the same segment in the same week gives the same key. */
export const audienceMoneyKey = (id: AudienceSegmentId, weekStart: string) => `${id}:${weekStart}`;

