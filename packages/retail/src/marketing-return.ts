import { durableEvent, payloadGone, type Lead, type StoredEvent } from "@karatos/core";
import { addDays, cite, dayBounds, localDay, type Citation } from "./brief.js";
import { dollars } from "./department.js";
import { isFirstOpenDayOfWeek, SCORECARD_MIN_SAMPLE } from "./lead-scorecard.js";
import type { StoreHours } from "./store-hours.js";

/**
 * Marketing return: which marketing actually brings in sales, so a store can
 * spend where it works. Worked out from what the connectors already read,
 * for the last 7 and 28 whole days against the period before each:
 *
 * - spend, clicks and the platform's own conversions from each ad connector
 *   (Google Ads, Meta Ads, TikTok Ads, Pinterest Ads and Microsoft Ads), per
 *   channel and per campaign;
 * - online orders the store recorded, each credited to one channel from
 *   where its visit came from (the UTM tags, an ad click ID or the referring
 *   site the storefront kept, see the connectors' attribution.ts), with
 *   return on ad spend (ROAS) and cost per order;
 * - Google Analytics 4's purchases and revenue by session source and medium;
 * - the revenue Klaviyo and Mailchimp credit to the campaigns sent in each
 *   period;
 * - the lead desk's leads by the system they came through, with its win rate.
 *
 * Three kinds of figure sit side by side and are never mixed: what the store
 * observed (its own orders, each counted once, under one channel), what each
 * platform reports (its own claim, which overlaps the others': an order can
 * be claimed by Google Ads, Meta Ads and Klaviyo at once) and what web
 * analytics reports. Platform claims are listed one by one and never added
 * up as if they were separate sales.
 *
 * Small samples are said in words: a ROAS or cost per order resting on fewer
 * than MARKETING_MIN_ORDERS orders is shown with that warning, and a channel
 * isn't named best or worst under it. Pure and read-only: nothing here
 * changes a campaign, a budget or anything at a vendor.
 */

/** Ad platforms' daily campaign rows. */
export const MARKETING_AD_TYPES = ["ads.campaign_reported"] as const;
/** Completed sales: online ones are credited to a channel. */
export const MARKETING_SALE_TYPES = ["sale.completed"] as const;
/** Google Analytics 4 traffic rows. */
export const MARKETING_ANALYTICS_TYPES = ["analytics.traffic_reported"] as const;
/** Email and text campaign reports and sends, from Klaviyo and Mailchimp. */
export const MARKETING_EMAIL_TYPES = ["marketing.campaign_metrics_reported", "campaign.sent"] as const;

/** Days read back from yesterday: the last 28 and the 28 before them. */
export const MARKETING_LOOKBACK_DAYS = 56;
/** Orders behind a ROAS or cost per order before it is judged; below it the figure carries a small-sample warning. */
export const MARKETING_MIN_ORDERS = 5;
/** Spend behind a channel, in cents, before its return is judged or called out. */
export const MARKETING_MIN_SPEND_CENTS = 10_000;
/** Days of spend in a row with no order traced to it before a channel is signalled: MARKETING_NO_SALES_DAYS's default. */
export const MARKETING_NO_SALES_DAYS = 7;
/** A channel's return is called a sharp fall when it drops by this share or more against the period before. */
export const MARKETING_DROP_SHARE = 0.5;
/** Most events of each kind read for one report. Past it the report says it is partial. */
export const MARKETING_MAX_EVENTS = 50_000;
/** Campaigns listed per channel in the report; the text names fewer. */
export const MARKETING_CAMPAIGNS_LISTED = 25;
/** Leads behind a win rate before it is shown, as on the lead scorecard. */
export const MARKETING_LEAD_MIN_SAMPLE = SCORECARD_MIN_SAMPLE;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Channels

export type MarketingChannelId =
  | "google_ads"
  | "meta_ads"
  | "tiktok_ads"
  | "pinterest_ads"
  | "microsoft_ads"
  | "other_paid"
  | "email"
  | "sms"
  | "pinterest"
  | "organic_search"
  | "social"
  | "referral"
  | "direct"
  | "unattributed";

export interface MarketingChannelInfo {
  id: MarketingChannelId;
  label: string;
  /** Paid advertising, whose spend an ad connector may report. */
  paid: boolean;
  /** The connector whose `ads.campaign_reported` rows are this channel's spend. */
  adSource?: string;
}

/** Every channel, in the order the report lists them. */
export const MARKETING_CHANNELS: readonly MarketingChannelInfo[] = [
  { id: "google_ads", label: "Google Ads", paid: true, adSource: "google_ads" },
  { id: "meta_ads", label: "Meta Ads", paid: true, adSource: "meta_ads" },
  { id: "tiktok_ads", label: "TikTok Ads", paid: true, adSource: "tiktok_ads" },
  { id: "pinterest_ads", label: "Pinterest Ads", paid: true, adSource: "pinterest_ads" },
  { id: "microsoft_ads", label: "Microsoft Ads", paid: true, adSource: "microsoft_ads" },
  { id: "other_paid", label: "Other paid ads", paid: true },
  { id: "email", label: "Email", paid: false },
  { id: "sms", label: "Text messages", paid: false },
  { id: "pinterest", label: "Pinterest, unpaid", paid: false },
  { id: "organic_search", label: "Search, unpaid", paid: false },
  { id: "social", label: "Social, unpaid", paid: false },
  { id: "referral", label: "Other websites", paid: false },
  { id: "direct", label: "Direct visits", paid: false },
  { id: "unattributed", label: "No visit recorded", paid: false },
];

const CHANNEL = new Map(MARKETING_CHANNELS.map((c) => [c.id, c]));
const channelLabel = (id: MarketingChannelId) => CHANNEL.get(id)!.label;

/** The channel an ad connector's spend belongs to. A connector this module doesn't know counts as other paid ads. */
export function adChannelOf(source: string): MarketingChannelId {
  return MARKETING_CHANNELS.find((c) => c.adSource === source)?.id ?? "other_paid";
}

/** What a platform is called in the text. */
const PLATFORM_LABELS: Readonly<Record<string, string>> = { google_ads: "Google Ads", meta_ads: "Meta Ads", tiktok_ads: "TikTok Ads", pinterest_ads: "Pinterest Ads", microsoft_ads: "Microsoft Ads", klaviyo: "Klaviyo", mailchimp: "Mailchimp", google_analytics: "Google Analytics" };
const platformLabel = (source: string) => PLATFORM_LABELS[source] ?? source;

/** Mediums that mark a paid visit. One starting with "paid" counts too. */
const PAID_MEDIUMS = new Set(["cpc", "ppc", "cpm", "cpv", "cpa", "paid", "ads", "ad", "display", "shopping", "retargeting", "sponsored", "paidsearch", "paidsocial"]);
const EMAIL_MEDIUMS = new Set(["email", "e-mail", "e_mail", "newsletter", "mail"]);
const SMS_MEDIUMS = new Set(["sms", "text", "mms", "text_message"]);
const EMAIL_SOURCES = new Set(["klaviyo", "mailchimp", "newsletter", "email", "omnisend", "drip", "hs_email"]);
const SMS_SOURCES = new Set(["attentive", "postscript", "sms", "smsbump", "klaviyo_sms", "text"]);

type Family = "google" | "bing" | "search" | "meta" | "tiktok" | "pinterest" | "social" | "webmail" | "checkout";
/** Names that say who sent a visit, as a tag's first word or a host name's label. */
const FAMILY_NAMES: readonly [string, Family][] = [
  ["google", "google"],
  ["adwords", "google"],
  ["youtube", "google"],
  ["bing", "bing"],
  ["microsoft", "bing"],
  ["duckduckgo", "search"],
  ["yahoo", "search"],
  ["ecosia", "search"],
  ["baidu", "search"],
  ["yandex", "search"],
  ["brave", "search"],
  ["startpage", "search"],
  ["facebook", "meta"],
  ["fb", "meta"],
  ["instagram", "meta"],
  ["ig", "meta"],
  ["meta", "meta"],
  ["messenger", "meta"],
  ["threads", "meta"],
  ["tiktok", "tiktok"],
  ["pinterest", "pinterest"],
  ["linkedin", "social"],
  ["twitter", "social"],
  ["reddit", "social"],
  ["snapchat", "social"],
];
/** Hosts that are mail readers: a visit from one came from an email. */
const WEBMAIL_HOSTS = ["mail.google.com", "outlook.live.com", "outlook.office.com", "outlook.office365.com", "mail.yahoo.com", "mail.aol.com"];
/** Hosts a shopper passes through to pay: not where the visit came from. */
const CHECKOUT_LABELS = new Set(["paypal", "shopify", "stripe", "klarna", "afterpay", "affirm", "shop", "sezzle", "checkout"]);
const SHORT_HOSTS: Readonly<Record<string, Family>> = { "t.co": "social", "x.com": "social", "pin.it": "pinterest", "lnkd.in": "social", "fb.me": "meta" };

/** The family of a word that names who sent a visit: a bare name ("facebook_feed"), or a host name ("l.facebook.com"). */
export function familyOf(token: string): Family | null {
  const t = token.trim().toLowerCase();
  if (!t) return null;
  if (t.includes(".")) {
    const host = t.startsWith("www.") ? t.slice(4) : t;
    if (WEBMAIL_HOSTS.includes(host)) return "webmail";
    if (SHORT_HOSTS[host]) return SHORT_HOSTS[host]!;
    const labels = host.split(".");
    for (const label of labels) {
      if (CHECKOUT_LABELS.has(label)) return "checkout";
      const known = FAMILY_NAMES.find(([name]) => name === label);
      if (known) return known[1];
    }
    return null;
  }
  // A bare name: the whole word, or its first part before a separator, so "facebook_ads" is Facebook and "fbx" isn't.
  let first = "";
  for (const ch of t) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) first += ch;
    else break;
  }
  return FAMILY_NAMES.find(([name]) => name === first)?.[1] ?? null;
}

/** Where a visit came from, as an order or an analytics row records it. Every field optional, all lowercase. */
export interface VisitSource {
  utmSource?: string;
  utmMedium?: string;
  referrerHost?: string;
  clickId?: string;
  sourceName?: string;
  landingPath?: string;
}

const isPaidMedium = (medium: string) => PAID_MEDIUMS.has(medium) || medium.startsWith("paid") || medium.startsWith("cpc");

/**
 * The one channel a visit is credited to. In order: an ad platform's click ID (gclid, gbraid and wbraid are Google
 * Ads, ttclid TikTok Ads, epik Pinterest Ads, msclkid Microsoft Ads, and the rest other paid ads); an email or text
 * medium or source; the UTM source with a paid medium (Google Ads, Meta Ads, TikTok Ads, Pinterest Ads, Microsoft Ads
 * for Bing or Microsoft, or other paid ads) or without one (search, social, unpaid Pinterest or another website); fbclid alone, which Meta adds to every click, paid or not, as social; the
 * referring site; and a visit with none of these as direct. With nothing at all to go on, the order is unattributed.
 */
export function classifyVisit(v: VisitSource): MarketingChannelId {
  const source = (v.utmSource ?? "").trim().toLowerCase();
  const medium = (v.utmMedium ?? "").trim().toLowerCase();
  const click = (v.clickId ?? "").toLowerCase();
  if (click === "gclid" || click === "gbraid" || click === "wbraid") return "google_ads";
  if (click === "ttclid") return "tiktok_ads";
  if (click === "epik") return "pinterest_ads";
  if (click === "msclkid") return "microsoft_ads";
  if (click === "twclid" || click === "li_fat_id") return "other_paid";
  if (EMAIL_MEDIUMS.has(medium) || EMAIL_SOURCES.has(source)) return "email";
  if (SMS_MEDIUMS.has(medium) || SMS_SOURCES.has(source)) return "sms";
  if (source === "(direct)") return "direct";
  if (source && source !== "(not set)") {
    const family = familyOf(source);
    if (family === "webmail") return "email";
    if (isPaidMedium(medium)) {
      if (family === "google") return "google_ads";
      if (family === "meta") return "meta_ads";
      if (family === "tiktok") return "tiktok_ads";
      if (family === "pinterest") return "pinterest_ads";
      if (family === "bing") return "microsoft_ads";
      return "other_paid";
    }
    if (family === "google" || family === "bing" || family === "search") return "organic_search";
    if (family === "pinterest") return "pinterest";
    if (family === "meta" || family === "tiktok" || family === "social") return "social";
    if (family === "checkout") return "direct";
    return "referral";
  }
  if (medium && isPaidMedium(medium)) return "other_paid";
  if (click === "fbclid") return "social";
  const host = (v.referrerHost ?? "").trim().toLowerCase();
  if (host) {
    const family = familyOf(host.includes(".") ? host : `${host}.invalid`);
    if (family === "webmail") return "email";
    if (family === "google" || family === "bing" || family === "search") return "organic_search";
    if (family === "pinterest") return "pinterest";
    if (family === "meta" || family === "tiktok" || family === "social") return "social";
    if (family !== "checkout") return "referral";
  }
  if (v.landingPath || v.sourceName === "typein" || source === "(direct)") return "direct";
  return "unattributed";
}

/** GA4's channel groups, for a row whose source and medium say nothing. */
const GA4_GROUPS: Readonly<Record<string, MarketingChannelId>> = {
  direct: "direct",
  "organic search": "organic_search",
  "organic social": "social",
  "organic shopping": "organic_search",
  "organic video": "social",
  referral: "referral",
  email: "email",
  sms: "sms",
  "paid other": "other_paid",
  "paid search": "other_paid",
  "paid social": "other_paid",
  "paid shopping": "other_paid",
  "paid video": "other_paid",
  display: "other_paid",
  "cross-network": "other_paid",
};

/** The channel a GA4 traffic row belongs to: its source and medium, or its channel group when they say nothing. */
export function analyticsChannelOf(row: { channel?: string; source?: string; medium?: string }): MarketingChannelId {
  const source = (row.source ?? "").toLowerCase();
  const medium = (row.medium ?? "").toLowerCase();
  if (source === "(direct)" && (medium === "(none)" || medium === "")) return "direct";
  if (source && source !== "(not set)") return classifyVisit({ utmSource: source, ...(medium && medium !== "(none)" && medium !== "(not set)" ? { utmMedium: medium } : {}) });
  return GA4_GROUPS[(row.channel ?? "").toLowerCase()] ?? "unattributed";
}

// ---------------------------------------------------------------------------
// Reading events

const str = (v: unknown, max = 200): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const nonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const nonNeg = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isDayText = (v: unknown): v is string => typeof v === "string" && v.length === 10 && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(Date.parse(`${v}T00:00:00Z`)).toISOString().slice(0, 10) === v;

/** The later of two versions of the same record: the one received last, then the higher id. */
const later = (a: StoredEvent, b: StoredEvent) => (b.receivedAt > a.receivedAt || (b.receivedAt === a.receivedAt && b.id > a.id) ? b : a);

function latestBy(events: readonly StoredEvent[], keyOf: (e: StoredEvent) => string | undefined): { kept: StoredEvent[]; unreadable: number } {
  const latest = new Map<string, StoredEvent>();
  let unreadable = 0;
  for (const event of events) {
    // An event past the retention window is read from the fields it kept (DURABLE_FIELDS).
    const e = durableEvent(event);
    const key = payloadGone(e) ? undefined : keyOf(e);
    if (key === undefined) {
      unreadable++;
      continue;
    }
    const known = latest.get(key);
    latest.set(key, known ? later(known, e) : e);
  }
  return { kept: [...latest.values()], unreadable };
}

/** One campaign's figures for one day, at the latest version the platform reported. */
interface AdDay {
  event: StoredEvent;
  source: string;
  channel: MarketingChannelId;
  campaignId: string;
  campaignName: string | null;
  day: string;
  spendCents: number;
  clicks: number;
  impressions: number;
  conversions: number;
  valueCents: number;
  currency: string | null;
}

function adDays(events: readonly StoredEvent[]): { rows: AdDay[]; unreadable: number } {
  const accountOf = (p: Record<string, unknown>) => str(p.accountId) ?? str(p.customerId) ?? "";
  const { kept, unreadable } = latestBy(events, (e) => {
    const p = e.payload;
    if (!isDayText(p.day) || !str(p.campaignId) || nonNegInt(p.costCents) === undefined) return undefined;
    return `${e.source}\u0000${accountOf(p)}\u0000${p.campaignId as string}\u0000${p.day}`;
  });
  const rows = kept.map((e) => {
    const p = e.payload;
    return {
      event: e,
      source: e.source,
      channel: adChannelOf(e.source),
      campaignId: p.campaignId as string,
      campaignName: str(p.campaignName) ?? null,
      day: p.day as string,
      spendCents: p.costCents as number,
      clicks: nonNegInt(p.clicks) ?? 0,
      impressions: nonNegInt(p.impressions) ?? 0,
      conversions: nonNeg(p.conversions) ?? 0,
      valueCents: nonNegInt(p.conversionValueCents) ?? 0,
      currency: str(p.currency) ?? null,
    };
  });
  return { rows, unreadable };
}

/** One online order, credited to the channel its visit came from. */
interface OrderCredit {
  event: StoredEvent;
  day: string;
  cents: number;
  channel: MarketingChannelId;
  /** True when the order carries where its visit came from at all. */
  recorded: boolean;
  utmCampaign: string | null;
}

/**
 * The channel an online sale is credited to, from where its visit came from (the attribution the storefront kept), and
 * whether it carries a visit at all: without one it is unattributed. Customer value credits a customer's first order
 * with the same channel, so the two reports never disagree about an order.
 */
export function saleVisitChannel(payload: Record<string, unknown>): { channel: MarketingChannelId; recorded: boolean } {
  const a = isObject(payload.attribution) ? payload.attribution : null;
  const visit: VisitSource = a
    ? Object.fromEntries(
        (["utmSource", "utmMedium", "referrerHost", "clickId", "sourceName", "landingPath"] as const).flatMap((k) => (str(a[k]) ? [[k, str(a[k])!.toLowerCase()]] : [])),
      )
    : {};
  // The storefront's own name for where it was placed says nothing about the visit, so alone it isn't a record of one.
  const recorded = Object.keys(visit).some((k) => k !== "sourceName") || visit.sourceName === "typein";
  return { channel: recorded ? classifyVisit(visit) : "unattributed", recorded };
}

/** One day of one campaign's ad spend, at the latest version the platform reported, credited to its channel. */
export interface AdSpendDay {
  channel: MarketingChannelId;
  source: string;
  day: string;
  spendCents: number;
  eventId: string;
}

/** Every campaign day's spend, each counted once at its latest version, with the rows that couldn't be read counted. */
export function adSpendDays(events: readonly StoredEvent[]): { rows: AdSpendDay[]; unreadable: number } {
  const { rows, unreadable } = adDays(events);
  return { rows: rows.map((r) => ({ channel: r.channel, source: r.source, day: r.day, spendCents: r.spendCents, eventId: r.event.id })), unreadable };
}

/** A channel's name as the reports write it. */
export const marketingChannelLabel = (id: MarketingChannelId): string => channelLabel(id);

function orderCredits(events: readonly StoredEvent[], timeZone: string): { orders: OrderCredit[]; unreadable: number; storeSales: number } {
  const orders: OrderCredit[] = [];
  let unreadable = 0;
  let storeSales = 0;
  const seen = new Set<string>();
  for (const event of events) {
    const e = durableEvent(event);
    const p = e.payload;
    const cents = nonNegInt(p.totalCents);
    if (payloadGone(e) || cents === undefined || !str(p.saleId)) {
      unreadable++;
      continue;
    }
    if (p.channel !== "online") {
      storeSales++;
      continue;
    }
    // A sale is keyed by its order, so it is one event; the same order seen twice is counted once.
    const key = `${e.source}\u0000${p.saleId as string}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const a = isObject(p.attribution) ? p.attribution : null;
    const { channel, recorded } = saleVisitChannel(p);
    orders.push({ event: e, day: localDay(Date.parse(e.occurredAt), timeZone), cents, channel, recorded, utmCampaign: a ? (str(a.utmCampaign)?.toLowerCase() ?? null) : null });
  }
  return { orders, unreadable, storeSales };
}

interface AnalyticsRow {
  event: StoredEvent;
  day: string;
  channel: MarketingChannelId;
  sessions: number;
  purchases: number;
  revenueCents: number;
}

function analyticsRows(events: readonly StoredEvent[]): { rows: AnalyticsRow[]; unreadable: number; thresholded: boolean } {
  const { kept, unreadable } = latestBy(events, (e) => {
    const p = e.payload;
    if (!isDayText(p.day)) return undefined;
    return [str(p.propertyId) ?? "", p.day, str(p.channel) ?? "", str(p.source) ?? "", str(p.medium) ?? ""].join("\u0000");
  });
  const rows = kept.map((e) => {
    const p = e.payload;
    return {
      event: e,
      day: p.day as string,
      channel: analyticsChannelOf({ ...(str(p.channel) ? { channel: str(p.channel)! } : {}), ...(str(p.source) ? { source: str(p.source)! } : {}), ...(str(p.medium) ? { medium: str(p.medium)! } : {}) }),
      sessions: nonNegInt(p.sessions) ?? 0,
      purchases: nonNegInt(p.purchases) ?? 0,
      // GA4 revenue can be negative after refunds; it is taken as reported.
      revenueCents: typeof p.revenueCents === "number" && Number.isSafeInteger(p.revenueCents) ? p.revenueCents : 0,
    };
  });
  return { rows, unreadable, thresholded: kept.some((e) => e.payload.thresholded === true) };
}

/** One email or text campaign: when it was sent, and what its platform credits to it. */
interface EmailCampaign {
  source: string;
  campaignId: string;
  name: string | null;
  channel: "email" | "sms";
  day: string;
  conversions: number;
  valueCents: number;
  events: StoredEvent[];
}

function emailCampaigns(events: readonly StoredEvent[], timeZone: string): { campaigns: EmailCampaign[]; unreadable: number; undated: number } {
  // When each campaign was first reported sent, and its name.
  const sent = new Map<string, { at: string; name: string | null; event: StoredEvent }>();
  for (const event of events) {
    const e = durableEvent(event);
    if (e.type !== "campaign.sent" || payloadGone(e)) continue;
    const id = str(e.payload.campaignId);
    if (!id) continue;
    const key = `${e.source}\u0000${id}`;
    const known = sent.get(key);
    if (!known || e.occurredAt < known.at) sent.set(key, { at: e.occurredAt, name: str(e.payload.name) ?? known?.name ?? null, event: e });
  }
  const metrics = events.filter((e) => e.type === "marketing.campaign_metrics_reported");
  const { kept, unreadable } = latestBy(metrics, (e) => {
    const p = e.payload;
    const id = str(p.campaignId);
    if (!id) return undefined;
    return [e.source, id, str(p.messageId) ?? "", str(p.channel) ?? "", typeof p.year === "number" ? String(p.year) : ""].join("\u0000");
  });
  const by = new Map<string, EmailCampaign>();
  let undated = 0;
  for (const e of kept) {
    const p = e.payload;
    const id = p.campaignId as string;
    const channel = p.channel === "sms" ? "sms" : p.channel === "email" ? "email" : null;
    if (!channel) continue;
    const s = sent.get(`${e.source}\u0000${id}`);
    const at = s?.at ?? str(p.from);
    if (!at || Number.isNaN(Date.parse(at))) {
      undated++;
      continue;
    }
    const key = `${e.source}\u0000${id}\u0000${channel}`;
    const c = by.get(key) ?? { source: e.source, campaignId: id, name: s?.name ?? null, channel, day: localDay(Date.parse(at), timeZone), conversions: 0, valueCents: 0, events: s ? [s.event] : [] };
    c.conversions += nonNegInt(p.conversions) ?? 0;
    c.valueCents += nonNegInt(p.revenueCents) ?? 0;
    c.events.push(e);
    by.set(key, c);
  }
  return { campaigns: [...by.values()], unreadable, undated };
}

// ---------------------------------------------------------------------------
// Figures

/** What each platform's own report spent, for its return in the text, rounded once from the unrounded figure. */
const PLATFORM_SPEND = new WeakMap<PlatformReported, number>();

/** A ratio to two places, or null without a denominator. */
const ratio = (top: number, bottom: number) => (bottom > 0 ? Math.round((top / bottom) * 100) / 100 : null);
const perEach = (cents: number, count: number) => (count > 0 ? Math.round(cents / count) : null);

/** What the store observed: its own online orders credited to the channel, each counted once. */
export interface StoreObserved {
  orders: number;
  revenueCents: number;
  /** Revenue over spend; null without spend. */
  roas: number | null;
  /** Spend over orders; null without spend or orders. */
  costPerOrderCents: number | null;
  /** Fewer than MARKETING_MIN_ORDERS orders behind the figures. */
  smallSample: boolean;
}

/** What one platform reports for itself: its own conversions and their value. A claim, overlapping other platforms'. */
export interface PlatformReported {
  source: string;
  label: string;
  conversions: number;
  valueCents: number;
  roas: number | null;
  costPerConversionCents: number | null;
}

/** What Google Analytics 4 reports for the channel's sessions. */
export interface AnalyticsReported {
  sessions: number;
  purchases: number;
  revenueCents: number;
  roas: number | null;
}

/** The lead desk's leads that came through the platform's own apps, and what each cost at most. */
export interface ChannelLeads {
  /** The lead sources counted, as the lead desk names them. */
  sources: string[];
  leads: number;
  won: number;
  winRate: number | null;
  /** Spend over leads: every lead through those apps counts, ad or not, so the real cost per lead from ads is at least this. */
  spendPerLeadCents: number | null;
}

export interface CampaignReturn {
  source: string;
  campaignId: string;
  name: string | null;
  spendCents: number;
  clicks: number;
  impressions: number;
  platform: { conversions: number; valueCents: number; roas: number | null; costPerConversionCents: number | null };
  /** Orders whose UTM campaign tag is the campaign's name or ID. */
  store: StoreObserved;
}

export interface ChannelReturn {
  channel: MarketingChannelId;
  label: string;
  paid: boolean;
  /** Spend the ad connectors reported; null when none reports spend for this channel. */
  spendCents: number | null;
  clicks: number;
  store: StoreObserved;
  /** Each platform's own report, one entry per platform, never added together. */
  platforms: PlatformReported[];
  analytics: AnalyticsReported | null;
  leads: ChannelLeads | null;
  campaigns: CampaignReturn[];
}

export interface LeadSourceReturn {
  /** The system the lead came through, as the lead desk names it (Instagram, web form, Gmail). */
  source: string;
  /** The paid channel whose platform this source belongs to, when it does. */
  channel: MarketingChannelId | null;
  leads: number;
  won: number;
  /** Won over leads, held back under MARKETING_LEAD_MIN_SAMPLE leads. */
  winRate: number | null;
  wonCents: number;
}

export interface MarketingTotals {
  spendCents: number;
  onlineOrders: number;
  onlineRevenueCents: number;
  /** Online orders that carry where their visit came from. */
  recordedOrders: number;
  /** Online orders credited to a paid channel with spend, and their revenue. */
  paidOrders: number;
  paidRevenueCents: number;
  /** Paid revenue over spend: the store's own return on its ads. */
  paidRoas: number | null;
  costPerPaidOrderCents: number | null;
  leads: number | null;
  leadsWon: number | null;
}

export interface MarketingPeriod {
  label: string;
  fromDay: string;
  toDay: string;
  days: number;
  totals: MarketingTotals;
  /** Every channel with spend, orders, a platform report, analytics or leads, in MARKETING_CHANNELS order. */
  channels: ChannelReturn[];
  /** Most leads first. Null without a lead desk. */
  leadSources: LeadSourceReturn[] | null;
  /** Each platform's own claim on sales in the period, listed apart: they overlap, so they are never added up. */
  platformClaims: { source: string; label: string; valueCents: number }[];
  citation: Citation;
}

export interface MarketingComparison {
  current: MarketingPeriod;
  previous: MarketingPeriod;
}

/** A paid channel spending day after day with no order the store can trace to it. */
export interface NoSalesRun {
  channel: MarketingChannelId;
  label: string;
  /** Days in a row, ending yesterday, with spend and no order traced to the channel. */
  days: number;
  fromDay: string;
  toDay: string;
  spendCents: number;
  /** What the platform itself reports over those days, as its claim. */
  platformConversions: number;
  platformValueCents: number;
  eventIds: string[];
}

export interface MarketingCallouts {
  best: { channel: MarketingChannelId; label: string; roas: number; orders: number; spendCents: number } | null;
  worst: { channel: MarketingChannelId; label: string; roas: number; orders: number; spendCents: number } | null;
  /** Channels and campaigns with spend over the last 28 days and no order the store can trace to them. */
  spendWithoutSales: { channel: MarketingChannelId; label: string; campaign: string | null; spendCents: number; platformConversions: number }[];
  /** Channels whose return fell by MARKETING_DROP_SHARE or more against the 28 days before. */
  sharpDrops: { channel: MarketingChannelId; label: string; roas: number; previousRoas: number; change: number }[];
  /** True when the platforms' own claims come to more than the store took online: they overlap. */
  claimsOverlap: boolean;
  text: string[];
}

export interface MarketingSettings {
  /** The store's time zone. */
  timeZone: string;
  /** MARKETING_NO_SALES_DAYS. */
  noSalesDays?: number;
}

export interface MarketingInput {
  organizationId: string;
  generatedAt: string;
  settings: MarketingSettings;
  ads: { events: readonly StoredEvent[]; truncated: boolean };
  sales: { events: readonly StoredEvent[]; truncated: boolean };
  analytics: { events: readonly StoredEvent[]; truncated: boolean };
  email: { events: readonly StoredEvent[]; truncated: boolean };
  /** The lead desk's leads; absent without a lead desk. */
  leads?: readonly Lead[];
}

export interface MarketingReturn {
  organizationId: string;
  generatedAt: string;
  timeZone: string;
  /** no_data: nothing to go on; no_spend: orders or email but no ad spend; ok otherwise. */
  status: "ok" | "no_spend" | "no_data";
  /** What fed the report: the ad connectors, storefronts, analytics and email tools with data, and whether leads were read. */
  sources: { ads: string[]; storefronts: string[]; analytics: string[]; email: string[]; leads: boolean };
  settings: { noSalesDays: number; minOrders: number; minSpendCents: number; dropShare: number; lookbackDays: number };
  /** Share of online orders over the lookback that carry where their visit came from; null without online orders. */
  attributionCoverage: number | null;
  last7: MarketingComparison;
  last28: MarketingComparison;
  callouts: MarketingCallouts;
  /** Paid channels spending MARKETING_NO_SALES_DAYS days or more in a row with no order traced to them. */
  noSales: NoSalesRun[];
  /** What each kind of figure means. */
  basis: { store: string; platform: string; analytics: string; leads: string };
  /** What is missing or partial, in words. */
  missing: string[];
  notes: string[];
  text: string;
}

const LEAD_SOURCE_CHANNEL: Readonly<Record<string, MarketingChannelId>> = { instagram: "meta_ads", messenger: "meta_ads", whatsapp: "meta_ads", facebook: "meta_ads", tiktok: "tiktok_ads" };
/** The paid channel whose platform a lead source belongs to: Instagram, Messenger, WhatsApp and Facebook are Meta's; TikTok is TikTok's. */
export const leadSourceChannel = (source: string): MarketingChannelId | null => LEAD_SOURCE_CHANNEL[source.trim().toLowerCase()] ?? null;

/** A campaign name or tag, compared without case, spacing or the marks that join words. */
function campaignKey(value: string): string {
  let out = "";
  for (const ch of value.toLowerCase()) if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) out += ch;
  return out;
}

/** The digits at the end of a connector's campaign reference (google_ads:campaign:123 is 123). */
const campaignDigits = (ref: string) => ref.slice(ref.lastIndexOf(":") + 1);

interface Prepared {
  ads: AdDay[];
  orders: OrderCredit[];
  analytics: AnalyticsRow[];
  email: EmailCampaign[];
  leads: readonly Lead[] | null;
  timeZone: string;
}

function storeObserved(orders: readonly OrderCredit[], spend: number | null): StoreObserved {
  const revenueCents = orders.reduce((n, o) => n + o.cents, 0);
  return {
    orders: orders.length,
    revenueCents,
    roas: spend ? ratio(revenueCents, spend) : null,
    costPerOrderCents: spend ? perEach(spend, orders.length) : null,
    smallSample: orders.length < MARKETING_MIN_ORDERS,
  };
}

function period(data: Prepared, fromDay: string, toDay: string, label: string): MarketingPeriod {
  const inDays = (day: string) => day >= fromDay && day <= toDay;
  const ads = data.ads.filter((r) => inDays(r.day));
  const orders = data.orders.filter((o) => inDays(o.day));
  const analytics = data.analytics.filter((r) => inDays(r.day));
  const email = data.email.filter((c) => inDays(c.day));
  const from = dayBounds(fromDay, data.timeZone).from;
  const to = dayBounds(toDay, data.timeZone).to;
  const leads = data.leads ? data.leads.filter((l) => l.firstSeenAt >= from && l.firstSeenAt < to) : null;

  // Leads by the system they came through.
  let leadSources: LeadSourceReturn[] | null = null;
  if (leads) {
    const by = new Map<string, Lead[]>();
    for (const l of leads) by.set(l.source, [...(by.get(l.source) ?? []), l]);
    leadSources = [...by.entries()]
      .map(([source, list]) => {
        const won = list.filter((l) => l.won !== null);
        return {
          source,
          channel: leadSourceChannel(source),
          leads: list.length,
          won: won.length,
          winRate: list.length >= MARKETING_LEAD_MIN_SAMPLE ? ratio(won.length, list.length) : null,
          wonCents: won.reduce((n, l) => n + (l.won!.cents ?? 0), 0),
        };
      })
      .sort((a, b) => b.leads - a.leads || a.source.localeCompare(b.source));
  }

  const channels: ChannelReturn[] = [];
  for (const info of MARKETING_CHANNELS) {
    const chAds = ads.filter((r) => r.channel === info.id);
    const chOrders = orders.filter((o) => o.channel === info.id);
    const chAnalytics = analytics.filter((r) => r.channel === info.id);
    const chEmail = email.filter((c) => c.channel === info.id);
    const chLeads = leadSources?.filter((s) => s.channel === info.id) ?? [];
    if (!chAds.length && !chOrders.length && !chAnalytics.length && !chEmail.length && !chLeads.length) continue;
    const spend = chAds.length ? chAds.reduce((n, r) => n + r.spendCents, 0) : null;
    const platforms: PlatformReported[] = [];
    for (const source of [...new Set([...chAds.map((r) => r.source), ...chEmail.map((c) => c.source)])].sort()) {
      const rows = chAds.filter((r) => r.source === source);
      const mails = chEmail.filter((c) => c.source === source);
      const conversions = Math.round((rows.reduce((n, r) => n + r.conversions, 0) + mails.reduce((n, c) => n + c.conversions, 0)) * 100) / 100;
      const valueCents = rows.reduce((n, r) => n + r.valueCents, 0) + mails.reduce((n, c) => n + c.valueCents, 0);
      const platformSpend = rows.reduce((n, r) => n + r.spendCents, 0);
      const platform: PlatformReported = {
        source,
        label: platformLabel(source),
        conversions,
        valueCents,
        roas: rows.length ? ratio(valueCents, platformSpend) : null,
        costPerConversionCents: rows.length && conversions > 0 ? Math.round(platformSpend / conversions) : null,
      };
      PLATFORM_SPEND.set(platform, platformSpend);
      platforms.push(platform);
    }
    // Campaigns: ad campaigns by spend, then email campaigns by what their platform credits them.
    const campaigns: CampaignReturn[] = [];
    const byCampaign = new Map<string, AdDay[]>();
    for (const r of chAds) byCampaign.set(`${r.source}\u0000${r.campaignId}`, [...(byCampaign.get(`${r.source}\u0000${r.campaignId}`) ?? []), r]);
    const matches = (name: string | null, id: string) => {
      const keys = new Set([campaignKey(campaignDigits(id)), ...(name ? [campaignKey(name)] : [])].filter(Boolean));
      return chOrders.filter((o) => o.utmCampaign !== null && keys.has(campaignKey(o.utmCampaign)));
    };
    for (const rows of byCampaign.values()) {
      const first = rows[0]!;
      const name = rows.map((r) => r.campaignName).find((n) => n !== null) ?? null;
      const s = rows.reduce((n, r) => n + r.spendCents, 0);
      const conv = Math.round(rows.reduce((n, r) => n + r.conversions, 0) * 100) / 100;
      const value = rows.reduce((n, r) => n + r.valueCents, 0);
      campaigns.push({
        source: first.source,
        campaignId: first.campaignId,
        name,
        spendCents: s,
        clicks: rows.reduce((n, r) => n + r.clicks, 0),
        impressions: rows.reduce((n, r) => n + r.impressions, 0),
        platform: { conversions: conv, valueCents: value, roas: ratio(value, s), costPerConversionCents: conv > 0 ? Math.round(s / conv) : null },
        store: storeObserved(matches(name, first.campaignId), s),
      });
    }
    campaigns.sort((a, b) => b.spendCents - a.spendCents || a.campaignId.localeCompare(b.campaignId));
    const mailCampaigns = chEmail
      .map((c) => ({
        source: c.source,
        campaignId: c.campaignId,
        name: c.name,
        spendCents: 0,
        clicks: 0,
        impressions: 0,
        platform: { conversions: c.conversions, valueCents: c.valueCents, roas: null, costPerConversionCents: null },
        store: storeObserved(matches(c.name, c.campaignId), null),
      }))
      .sort((a, b) => b.platform.valueCents - a.platform.valueCents || a.campaignId.localeCompare(b.campaignId));
    const leadList = chLeads.length
      ? {
          sources: chLeads.map((s) => s.source),
          leads: chLeads.reduce((n, s) => n + s.leads, 0),
          won: chLeads.reduce((n, s) => n + s.won, 0),
          winRate: null as number | null,
          spendPerLeadCents: null as number | null,
        }
      : null;
    if (leadList) {
      leadList.winRate = leadList.leads >= MARKETING_LEAD_MIN_SAMPLE ? ratio(leadList.won, leadList.leads) : null;
      leadList.spendPerLeadCents = spend ? perEach(spend, leadList.leads) : null;
    }
    const gaRevenue = chAnalytics.reduce((n, r) => n + r.revenueCents, 0);
    channels.push({
      channel: info.id,
      label: info.label,
      paid: info.paid,
      spendCents: spend,
      clicks: chAds.reduce((n, r) => n + r.clicks, 0),
      store: storeObserved(chOrders, spend),
      platforms,
      analytics: chAnalytics.length
        ? { sessions: chAnalytics.reduce((n, r) => n + r.sessions, 0), purchases: chAnalytics.reduce((n, r) => n + r.purchases, 0), revenueCents: gaRevenue, roas: spend ? ratio(gaRevenue, spend) : null }
        : null,
      leads: leadList,
      campaigns: [...campaigns, ...mailCampaigns].slice(0, MARKETING_CAMPAIGNS_LISTED),
    });
  }

  const spendCents = ads.reduce((n, r) => n + r.spendCents, 0);
  const paidWithSpend = new Set(channels.filter((c) => c.spendCents !== null).map((c) => c.channel));
  const paidOrders = orders.filter((o) => paidWithSpend.has(o.channel));
  const paidRevenueCents = paidOrders.reduce((n, o) => n + o.cents, 0);
  const claims = new Map<string, number>();
  for (const c of channels) for (const p of c.platforms) claims.set(p.source, (claims.get(p.source) ?? 0) + p.valueCents);
  const citedEvents = [...ads.map((r) => r.event), ...orders.map((o) => o.event), ...analytics.map((r) => r.event), ...email.flatMap((c) => c.events)];
  return {
    label,
    fromDay,
    toDay,
    days: Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS) + 1,
    totals: {
      spendCents,
      onlineOrders: orders.length,
      onlineRevenueCents: orders.reduce((n, o) => n + o.cents, 0),
      recordedOrders: orders.filter((o) => o.recorded).length,
      paidOrders: paidOrders.length,
      paidRevenueCents,
      paidRoas: ratio(paidRevenueCents, spendCents),
      costPerPaidOrderCents: spendCents ? perEach(spendCents, paidOrders.length) : null,
      leads: leads ? leads.length : null,
      leadsWon: leads ? leads.filter((l) => l.won !== null).length : null,
    },
    channels,
    leadSources,
    platformClaims: [...claims.entries()].filter(([, v]) => v > 0).map(([source, valueCents]) => ({ source, label: platformLabel(source), valueCents })).sort((a, b) => b.valueCents - a.valueCents || a.source.localeCompare(b.source)),
    citation: { eventIds: [...new Set(citedEvents.map((e) => e.id))], systems: [...new Set(citedEvents.map((e) => e.source))].sort() },
  };
}

// ---------------------------------------------------------------------------
// Callouts and the no-sales run

/** A channel whose return can be judged: spend of at least MARKETING_MIN_SPEND_CENTS and enough orders behind it. */
const judged = (c: ChannelReturn) => c.spendCents !== null && c.spendCents >= MARKETING_MIN_SPEND_CENTS && c.store.roas !== null && !c.store.smallSample;

export function marketingCallouts(last28: MarketingComparison): MarketingCallouts {
  const now = last28.current;
  const text: string[] = [];
  const ranked = now.channels.filter(judged).sort((a, b) => b.store.roas! - a.store.roas! || a.channel.localeCompare(b.channel));
  const pick = (c: ChannelReturn | undefined) => (c ? { channel: c.channel, label: c.label, roas: c.store.roas!, orders: c.store.orders, spendCents: c.spendCents! } : null);
  const best = ranked.length >= 2 ? pick(ranked[0]) : null;
  const worst = ranked.length >= 2 ? pick(ranked.at(-1)) : null;
  if (best && worst) {
    const top = ranked[0]!;
    const low = ranked.at(-1)!;
    text.push(`Best return: ${best.label}, ${times(top.store.revenueCents, top.spendCents!)} on ${dollars(best.spendCents)} (${plural(best.orders, "order")} the store traced to it).`);
    text.push(`Lowest return: ${worst.label}, ${times(low.store.revenueCents, low.spendCents!)} on ${dollars(worst.spendCents)} (${plural(worst.orders, "order")}).`);
  } else if (now.channels.some((c) => c.spendCents !== null)) {
    text.push(
      ranked.length === 1
        ? `Only ${ranked[0]!.label} has enough spend and orders to judge (${dollars(MARKETING_MIN_SPEND_CENTS)} and ${MARKETING_MIN_ORDERS} orders), so there is nothing to rank it against yet.`
        : `No paid channel has both ${dollars(MARKETING_MIN_SPEND_CENTS)} of spend and ${MARKETING_MIN_ORDERS} orders traced to it in these 28 days, so none is named best or worst yet.`,
    );
  }

  const spendWithoutSales: MarketingCallouts["spendWithoutSales"] = [];
  for (const c of now.channels) {
    if (c.spendCents === null || c.spendCents < MARKETING_MIN_SPEND_CENTS) continue;
    if (c.store.orders === 0) {
      spendWithoutSales.push({ channel: c.channel, label: c.label, campaign: null, spendCents: c.spendCents, platformConversions: c.platforms.reduce((n, p) => n + p.conversions, 0) });
      continue;
    }
    for (const k of c.campaigns) {
      if (k.spendCents >= MARKETING_MIN_SPEND_CENTS && k.store.orders === 0 && k.platform.conversions === 0) {
        spendWithoutSales.push({ channel: c.channel, label: c.label, campaign: k.name ?? k.campaignId, spendCents: k.spendCents, platformConversions: 0 });
      }
    }
  }
  for (const s of spendWithoutSales) {
    const claim = s.platformConversions > 0 ? ` ${s.label} itself reports ${num(s.platformConversions)} ${s.platformConversions === 1 ? "conversion" : "conversions"}, which the store's orders don't show.` : "";
    text.push(
      s.campaign
        ? `Spend with no sales: ${s.label} campaign "${s.campaign}" spent ${dollars(s.spendCents)} with no order traced to it and none reported by ${s.label}.`
        : `Spend with no sales: ${s.label} spent ${dollars(s.spendCents)} with no order the store can trace to it.${claim}`,
    );
  }

  const sharpDrops: MarketingCallouts["sharpDrops"] = [];
  for (const c of now.channels) {
    const before = last28.previous.channels.find((p) => p.channel === c.channel);
    if (!before || !judged(c) || !judged(before)) continue;
    const change = Math.round(((c.store.roas! - before.store.roas!) / before.store.roas!) * 100) / 100;
    if (change > -MARKETING_DROP_SHARE) continue;
    sharpDrops.push({ channel: c.channel, label: c.label, roas: c.store.roas!, previousRoas: before.store.roas!, change });
    text.push(`Return fell sharply: ${c.label}, ${times(c.store.revenueCents, c.spendCents!)} against ${times(before.store.revenueCents, before.spendCents!)} in the 28 days before (${Math.round(-change * 100)}% lower).`);
  }

  const claimed = now.platformClaims.reduce((n, c) => n + c.valueCents, 0);
  const claimsOverlap = now.platformClaims.length > 1 && claimed > now.totals.onlineRevenueCents;
  if (claimsOverlap) {
    text.push(
      `The platforms' own claims overlap: ${now.platformClaims.map((c) => `${c.label} claims ${dollars(c.valueCents)}`).join(", ")}, against ${dollars(now.totals.onlineRevenueCents)} the store took online in all. Each counts sales another counts too, so they aren't added up.`,
    );
  }
  return { best, worst, spendWithoutSales, sharpDrops, claimsOverlap, text };
}

/**
 * Paid channels that have spent every day for at least `minDays` days in a row, ending yesterday, with no order the
 * store can trace to them. Empty when no online order in the lookback says where its visit came from, since then no
 * channel could have one traced to it.
 */
function noSalesRuns(ads: readonly AdDay[], orders: readonly OrderCredit[], yesterday: string, minDays: number): NoSalesRun[] {
  if (!orders.some((o) => o.recorded)) return [];
  const runs: NoSalesRun[] = [];
  for (const info of MARKETING_CHANNELS.filter((c) => c.paid)) {
    const rows = ads.filter((r) => r.channel === info.id);
    if (!rows.length) continue;
    let days = 0;
    let spend = 0;
    let conversions = 0;
    let value = 0;
    const ids: string[] = [];
    for (let d = yesterday; days < MARKETING_LOOKBACK_DAYS; d = addDays(d, -1)) {
      const today = rows.filter((r) => r.day === d);
      const daySpend = today.reduce((n, r) => n + r.spendCents, 0);
      if (daySpend === 0 || orders.some((o) => o.day === d && o.channel === info.id)) break;
      days++;
      spend += daySpend;
      conversions += today.reduce((n, r) => n + r.conversions, 0);
      value += today.reduce((n, r) => n + r.valueCents, 0);
      ids.push(...today.map((r) => r.event.id));
    }
    if (days >= minDays) {
      runs.push({ channel: info.id, label: info.label, days, fromDay: addDays(yesterday, -(days - 1)), toDay: yesterday, spendCents: spend, platformConversions: Math.round(conversions * 100) / 100, platformValueCents: value, eventIds: ids });
    }
  }
  return runs;
}

/**
 * Every run of days a paid channel spent with no order traced to it, from `fromDay` through `toDay`, for threshold
 * calibration (MARKETING_NO_SALES_DAYS): `ended` when an order traced to the channel ended it, so the spend did bring a
 * sale after that many days; a day without spend, or the end of the period, ends a run without one. Empty when no
 * online order in the period says where its visit came from.
 */
export function noSalesRunLengths(adEvents: readonly StoredEvent[], saleEvents: readonly StoredEvent[], timeZone: string, fromDay: string, toDay: string): { channel: MarketingChannelId; days: number; ended: boolean }[] {
  const ads = adDays(adEvents).rows.filter((r) => r.day >= fromDay && r.day <= toDay);
  const orders = orderCredits(saleEvents, timeZone).orders.filter((o) => o.day >= fromDay && o.day <= toDay);
  if (!orders.some((o) => o.recorded)) return [];
  const out: { channel: MarketingChannelId; days: number; ended: boolean }[] = [];
  for (const info of MARKETING_CHANNELS.filter((c) => c.paid)) {
    const spendDays = new Set(ads.filter((r) => r.channel === info.id && r.spendCents > 0).map((r) => r.day));
    if (!spendDays.size) continue;
    const orderDays = new Set(orders.filter((o) => o.channel === info.id).map((o) => o.day));
    let run = 0;
    for (let d = fromDay; d <= toDay; d = addDays(d, 1)) {
      if (orderDays.has(d)) {
        if (run > 0) out.push({ channel: info.id, days: run, ended: true });
        run = 0;
      } else if (spendDays.has(d)) run++;
      else {
        if (run > 0) out.push({ channel: info.id, days: run, ended: false });
        run = 0;
      }
    }
    if (run > 0) out.push({ channel: info.id, days: run, ended: false });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ""));
/**
 * A return as the text shows it, to one place, rounded once from revenue over spend. Never from a ROAS already
 * rounded to two places: 2.054 is 2.05 there, and 2.05 rounded again (in binary, just under 2.05) shows 2.0x, not 2.1x.
 */
export const times = (revenueCents: number, spendCents: number) => `${(Math.round((revenueCents * 10) / spendCents) / 10).toFixed(1)}x`;

function storeText(s: StoreObserved, spend: number | null): string {
  if (s.orders === 0) return spend ? "the store traced no orders to it" : "no orders";
  const base = `the store traced ${plural(s.orders, "order")} for ${dollars(s.revenueCents)}`;
  if (spend === null || s.roas === null) return base;
  const figures = `${times(s.revenueCents, spend)}, ${dollars(s.costPerOrderCents!)} an order`;
  return `${base} (${figures}${s.smallSample ? `; only ${plural(s.orders, "order")}, too few to judge` : ""})`;
}

function platformText(p: PlatformReported, spend: number | null): string {
  const what = p.source === "klaviyo" || p.source === "mailchimp" ? "credits" : "reports";
  const value = `${num(p.conversions)} ${p.conversions === 1 ? "conversion" : "conversions"} worth ${dollars(p.valueCents)}`;
  return `${p.label} ${what} ${value}${spend !== null && p.roas !== null ? ` (${times(p.valueCents, PLATFORM_SPEND.get(p) ?? spend)})` : ""}`;
}

function channelText(c: ChannelReturn): string {
  const parts = [c.spendCents !== null ? `${dollars(c.spendCents)} spent; ${storeText(c.store, c.spendCents)}` : storeText(c.store, null)];
  for (const p of c.platforms) parts.push(platformText(p, c.spendCents));
  if (c.analytics) parts.push(`Google Analytics shows ${plural(c.analytics.purchases, "purchase")} for ${dollars(c.analytics.revenueCents)}`);
  if (c.leads) {
    const cost = c.leads.spendPerLeadCents !== null ? `, ${dollars(c.leads.spendPerLeadCents)} of spend a lead at most` : "";
    parts.push(`${plural(c.leads.leads, "lead")} through ${c.leads.sources.join(", ")} (${c.leads.won} won${cost})`);
  }
  return `${c.label}: ${parts.join("; ")}.`;
}

function leadsText(sources: readonly LeadSourceReturn[]): string {
  if (!sources.length) return "Leads: none in.";
  const shown = sources.slice(0, 6).map((s) => `${s.source} ${s.leads} (${s.won} won${s.winRate !== null ? `, ${Math.round(s.winRate * 100)}%` : ""})`);
  return `Leads by where they came in: ${shown.join(", ")}${sources.length > 6 ? `, and ${sources.length - 6} more` : ""}.`;
}

function totalsText(p: MarketingPeriod): string {
  const t = p.totals;
  const spend = p.channels.filter((c) => c.spendCents !== null);
  const lines: string[] = [];
  if (t.spendCents > 0) {
    const split = spend.length > 1 ? ` (${spend.map((c) => `${c.label} ${dollars(c.spendCents!)}`).join(", ")})` : ` on ${spend[0]!.label}`;
    const traced = t.paidOrders ? `${plural(t.paidOrders, "order")} for ${dollars(t.paidRevenueCents)}, ${times(t.paidRevenueCents, t.spendCents)} what was spent` : "none";
    lines.push(`Ad spend ${dollars(t.spendCents)}${split}. Online orders the store traced to those ads: ${traced}.`);
  } else {
    lines.push("No ad spend reported.");
  }
  lines.push(
    t.onlineOrders
      ? `Online in all: ${plural(t.onlineOrders, "order")} for ${dollars(t.onlineRevenueCents)}, ${t.recordedOrders} of them with the visit recorded.`
      : "No online orders.",
  );
  return lines.join(" ");
}

/** The report's one short line, for a brief day that isn't the week's first. */
export function marketingLine(r: MarketingReturn): string {
  const t = r.last7.current.totals;
  const runs = r.noSales.map((n) => ` ${n.label} has spent ${dollars(n.spendCents)} over ${plural(n.days, "day")} with no order traced to it.`).join("");
  if (t.spendCents === 0) return `Marketing, last 7 days: no ad spend reported; ${plural(t.onlineOrders, "online order")}, ${t.recordedOrders} with the visit recorded.${runs}`;
  const traced = t.paidOrders ? `${plural(t.paidOrders, "order")} traced to them for ${dollars(t.paidRevenueCents)} (${times(t.paidRevenueCents, t.spendCents)})` : "no orders traced to them";
  return `Marketing, last 7 days: ${dollars(t.spendCents)} on ads, ${traced}.${runs}`;
}

/** The report as the weekly brief shows it: the last 7 days against the 7 before, then the 28-day callouts. */
export function marketingWeekly(r: MarketingReturn): string {
  const w = r.last7;
  const lines = [`Last 7 days (${w.current.fromDay} to ${w.current.toDay}): ${totalsText(w.current)}`];
  const prev = w.previous.totals;
  lines.push(prev.spendCents > 0 || prev.onlineOrders > 0 ? `The 7 days before: ${totalsText(w.previous)}` : "The 7 days before: nothing to compare with.");
  for (const c of w.current.channels.filter((c) => c.spendCents !== null)) lines.push(channelText(c));
  lines.push(...r.callouts.text);
  for (const n of r.noSales) lines.push(noSalesText(n));
  return lines.join("\n");
}

export function noSalesText(n: NoSalesRun): string {
  const claim = n.platformConversions > 0 ? ` ${n.label} itself reports ${num(n.platformConversions)} conversions in those days.` : "";
  return `${n.label} has spent ${dollars(n.spendCents)} over the last ${plural(n.days, "day")} (${n.fromDay} to ${n.toDay}) with no order the store can trace to it.${claim} KaratOS changes no spend: pausing or adjusting it is done in ${n.label}.`;
}

function reportText(r: Omit<MarketingReturn, "text">): string {
  if (r.status === "no_data") return ["Marketing return: nothing to go on yet.", ...r.missing].join("\n");
  const p = r.last28.current;
  const lines = [`Marketing return, last 28 days (${p.fromDay} to ${p.toDay}, whole days to yesterday):`, totalsText(p)];
  for (const c of p.channels) lines.push(channelText(c));
  const before = r.last28.previous;
  const compared = p.channels
    .filter((c) => c.store.roas !== null)
    .flatMap((c) => {
      const b = before.channels.find((x) => x.channel === c.channel);
      return b && b.store.roas !== null ? [`${c.label} ${times(c.store.revenueCents, c.spendCents!)} from ${times(b.store.revenueCents, b.spendCents!)}`] : [];
    });
  if (compared.length) lines.push(`Against the 28 days before, return the store traced: ${compared.join("; ")}.`);
  if (p.leadSources) lines.push(leadsText(p.leadSources));
  lines.push(...r.callouts.text);
  for (const n of r.noSales) lines.push(noSalesText(n));
  lines.push(`Last 7 days: ${totalsText(r.last7.current)}`);
  lines.push(...r.missing);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// The report

/**
 * The report as of `generatedAt`. Pure: the same events, leads and settings give the same report. Periods are whole
 * store days ending yesterday, since today's spend and orders are still coming in.
 */
export function buildMarketingReturn(input: MarketingInput): MarketingReturn {
  const nowMs = Date.parse(input.generatedAt);
  if (Number.isNaN(nowMs)) throw new RangeError("generatedAt must be a time");
  const tz = input.settings.timeZone;
  const noSalesDays = input.settings.noSalesDays ?? MARKETING_NO_SALES_DAYS;
  if (!Number.isInteger(noSalesDays) || noSalesDays < 1 || noSalesDays > MARKETING_LOOKBACK_DAYS) throw new RangeError(`noSalesDays must be a whole number from 1 to ${MARKETING_LOOKBACK_DAYS}`);
  const today = localDay(nowMs, tz);
  const yesterday = addDays(today, -1);
  const firstDay = addDays(today, -MARKETING_LOOKBACK_DAYS);

  const ads = adDays(input.ads.events);
  const orders = orderCredits(input.sales.events, tz);
  const analytics = analyticsRows(input.analytics.events);
  const email = emailCampaigns(input.email.events, tz);
  const within = (day: string) => day >= firstDay && day <= yesterday;
  const data: Prepared = {
    ads: ads.rows.filter((r) => within(r.day)),
    orders: orders.orders.filter((o) => within(o.day)),
    analytics: analytics.rows.filter((r) => within(r.day)),
    email: email.campaigns.filter((c) => within(c.day)),
    leads: input.leads ?? null,
    timeZone: tz,
  };
  const make = (from: string, to: string, label: string) => period(data, from, to, label);
  const span = (from: string, to: string) => `${from} to ${to}`;
  const last7: MarketingComparison = { current: make(addDays(today, -7), yesterday, "last 7 days"), previous: make(addDays(today, -14), addDays(today, -8), "the 7 days before") };
  const last28: MarketingComparison = { current: make(addDays(today, -28), yesterday, "last 28 days"), previous: make(firstDay, addDays(today, -29), "the 28 days before") };
  for (const c of [last7, last28]) {
    c.current.label = `${c.current.label} (${span(c.current.fromDay, c.current.toDay)})`;
    c.previous.label = `${c.previous.label} (${span(c.previous.fromDay, c.previous.toDay)})`;
  }

  const sources = {
    ads: [...new Set(data.ads.map((r) => r.source))].sort(),
    storefronts: [...new Set(data.orders.map((o) => o.event.source))].sort(),
    analytics: [...new Set(data.analytics.map((r) => r.event.source))].sort(),
    email: [...new Set(data.email.map((c) => c.source))].sort(),
    leads: input.leads !== undefined,
  };
  const recorded = data.orders.filter((o) => o.recorded).length;
  const coverage = data.orders.length ? Math.round((recorded / data.orders.length) * 100) / 100 : null;

  const missing: string[] = [];
  if (!sources.ads.length) missing.push(`No ad platform has reported spend for the last ${MARKETING_LOOKBACK_DAYS} days: connect Google Ads, Meta Ads, TikTok Ads, Pinterest Ads or Microsoft Advertising to see what ads return.`);
  if (!data.orders.length) missing.push(`No online orders in the last ${MARKETING_LOOKBACK_DAYS} days, so the store has no sales of its own to trace to a channel.`);
  else if (recorded === 0) missing.push(`None of the ${plural(data.orders.length, "online order")} says where its visit came from, so no order can be traced to a channel: Shopify and WooCommerce record it; other storefronts don't give it.`);
  else if (coverage! < 0.5) missing.push(`Only ${Math.round(coverage! * 100)}% of online orders say where their visit came from, so the orders traced to each channel are a floor.`);
  const without = sources.storefronts.filter((s) => !data.orders.some((o) => o.event.source === s && o.recorded));
  if (recorded > 0 && without.length) missing.push(`Orders from ${without.join(", ")} don't say where their visit came from and are listed as no visit recorded.`);
  if (!sources.analytics.length) missing.push("Google Analytics isn't connected, so there is no analytics view beside the store's own figures.");
  if (!sources.email.length) missing.push("No email tool (Klaviyo, Mailchimp) has reported campaign revenue, so email and text show only the orders the store traced to them.");
  if (input.leads === undefined) missing.push("The lead desk isn't set up, so leads aren't counted by where they came in.");
  if (input.ads.truncated || input.sales.truncated || input.analytics.truncated || input.email.truncated) missing.push(`More than ${MARKETING_MAX_EVENTS} records of one kind were in the period; only the first were read, so the figures are a floor.`);
  const unreadable = ads.unreadable + orders.unreadable + analytics.unreadable + email.unreadable + email.undated;
  if (unreadable) missing.push(`${plural(unreadable, "record")} couldn't be read (raw data cleared, or not in the expected shape) and ${unreadable === 1 ? "is" : "are"} left out.`);
  if (analytics.thresholded) missing.push("Google Analytics withheld some rows to protect small groups of visitors, so its figures are a floor.");
  const currencies = new Set(data.ads.map((r) => r.currency).filter((c): c is string => c !== null));
  if (currencies.size > 1) missing.push(`Ad accounts report in more than one currency (${[...currencies].sort().join(", ")}); figures are added as given, without converting.`);

  const status: MarketingReturn["status"] = !sources.ads.length && !data.orders.length && !sources.email.length ? "no_data" : sources.ads.length ? "ok" : "no_spend";
  const report: Omit<MarketingReturn, "text"> = {
    organizationId: input.organizationId,
    generatedAt: new Date(nowMs).toISOString(),
    timeZone: tz,
    status,
    sources,
    settings: { noSalesDays, minOrders: MARKETING_MIN_ORDERS, minSpendCents: MARKETING_MIN_SPEND_CENTS, dropShare: MARKETING_DROP_SHARE, lookbackDays: MARKETING_LOOKBACK_DAYS },
    attributionCoverage: coverage,
    last7,
    last28,
    callouts: marketingCallouts(last28),
    noSales: noSalesRuns(data.ads, data.orders, yesterday, noSalesDays),
    basis: {
      store: "Store observed: the store's own online orders, each credited to one channel from where its visit came from (UTM tags, an ad click ID or the referring site), so no order is counted twice.",
      platform: "Platform reported: what each ad platform or email tool says it brought in, by its own attribution. Platforms overlap: one order can be claimed by several, so their claims are listed apart and never added up.",
      analytics: "Analytics reported: Google Analytics 4's purchases and revenue for sessions from the channel, by its own last-click attribution.",
      leads: "Leads: the lead desk's leads by the system they came through, with how many were won. Spend per lead counts every lead through a platform's own apps, from an ad or not, so the cost of a lead from ads is at least that.",
    },
    missing,
    notes: [
      "Periods are whole days on the store's clock, ending yesterday: today's spend and orders are still coming in.",
      `Return (ROAS) is revenue over spend. A ROAS or cost per order resting on fewer than ${MARKETING_MIN_ORDERS} orders is marked too few to judge, and a channel needs ${dollars(MARKETING_MIN_SPEND_CENTS)} of spend and ${MARKETING_MIN_ORDERS} orders to be named best or worst.`,
      "Ad platforms keep crediting sales to a click for days after it, so their figures for the last few days can still rise. Each platform's day is its account's own calendar day.",
      "Revenue is each order's total as the storefront recorded it, before refunds. Email and text campaigns count in the period they were sent, with everything their platform has credited to them since.",
      "KaratOS only reads: it never changes a campaign, a budget or a bid. Ad write actions stay behind the write gate, turned down unless an instance turns them on by name.",
    ],
  };
  return { ...report, text: reportText(report) };
}

/**
 * One period's figures, any whole store days `fromDay` through `toDay`, read the way the report reads its last 7 and
 * 28 days: ad spend, the store's own online orders traced to each channel, analytics and email campaigns. For reports
 * that set a past period beside now, such as the season plan's last season against the last 28 days.
 */
export function buildMarketingPeriod(input: Pick<MarketingInput, "ads" | "sales" | "analytics" | "email" | "leads"> & { timeZone: string }, fromDay: string, toDay: string, label: string): MarketingPeriod {
  const tz = input.timeZone;
  const within = (day: string) => day >= fromDay && day <= toDay;
  const data: Prepared = {
    ads: adDays(input.ads.events).rows.filter((r) => within(r.day)),
    orders: orderCredits(input.sales.events, tz).orders.filter((o) => within(o.day)),
    analytics: analyticsRows(input.analytics.events).rows.filter((r) => within(r.day)),
    email: emailCampaigns(input.email.events, tz).campaigns.filter((c) => within(c.day)),
    leads: input.leads ?? null,
    timeZone: tz,
  };
  return period(data, fromDay, toDay, `${label} (${fromDay} to ${toDay})`);
}

/** The brief's marketing section: weekly on the store's first open day of the week, otherwise one line. */
export interface BriefMarketingReturn {
  weekly: boolean;
  text: string;
  last7: MarketingTotals;
  last28: MarketingTotals;
  callouts: MarketingCallouts;
  noSales: NoSalesRun[];
}

/** The report as the brief for `date` shows it, or null when there is nothing to go on, so a store without ads or online orders isn't told so daily. */
export function briefMarketingReturn(r: MarketingReturn, date: string, hours: StoreHours): BriefMarketingReturn | null {
  if (r.status === "no_data") return null;
  const weekly = isFirstOpenDayOfWeek(date, hours);
  return { weekly, text: weekly ? marketingWeekly(r) : marketingLine(r), last7: r.last7.current.totals, last28: r.last28.current.totals, callouts: r.callouts, noSales: r.noSales };
}

/** Words that make a question one about marketing return, read as whole words or phrases. */
const MARKETING_WORDS = [
  "ad",
  "ads",
  "advert",
  "adverts",
  "advertising",
  "advertisement",
  "advertisements",
  "adwords",
  "roas",
  "marketing",
  "campaign",
  "campaigns",
  "utm",
  "utms",
  "ad spend",
  "cost per order",
  "cost per lead",
  "cost per acquisition",
  "cost per sale",
  "cpa",
  "return on ad spend",
];

/** Text as plain words padded with spaces: letters and digits kept, every run of anything else one space. */
function spacedWords(text: string): string {
  let spaced = " ";
  for (const ch of text.slice(0, 2_000).toLowerCase()) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) spaced += ch;
    else if (!spaced.endsWith(" ")) spaced += " ";
  }
  return spaced.endsWith(" ") ? spaced : `${spaced} `;
}

/**
 * True when text asks about marketing and what it brings in ("is our advertising working?", "which ads bring
 * sales?", "ROAS on Meta", "cost per lead"), as plain words, never a pattern.
 */
export function asksMarketingReturn(text: string): boolean {
  const spaced = spacedWords(text);
  return MARKETING_WORDS.some((w) => spaced.includes(` ${w} `));
}

/** The report's facts for an answer: spend, orders traced to ads and their revenue, each cited. */
export function marketingFacts(r: MarketingReturn): { label: string; value: number; unit: "count" | "cents"; citation: Citation }[] {
  const p = r.last28.current;
  if (!p.citation.eventIds.length) return [];
  return [
    { label: "ad spend, last 28 days", value: p.totals.spendCents, unit: "cents", citation: p.citation },
    { label: "online orders traced to ads, last 28 days", value: p.totals.paidOrders, unit: "count", citation: p.citation },
    { label: "revenue from orders traced to ads, last 28 days", value: p.totals.paidRevenueCents, unit: "cents", citation: p.citation },
  ];
}

/** The report's text with its 28-day citation, for an answer. */
export function marketingAnswerText(r: MarketingReturn): string {
  const c = r.last28.current.citation;
  return c.eventIds.length ? `${r.text}\nBased on ${cite(c)}.` : r.text;
}

/** The instants a report's reads cover: from the lookback's first day to the end of today, with a day either side for ad accounts' own calendars. */
export function marketingWindow(now: Date, timeZone: string): { from: string; to: string } {
  const today = localDay(now.getTime(), timeZone);
  return { from: new Date(Date.parse(dayBounds(addDays(today, -MARKETING_LOOKBACK_DAYS), timeZone).from) - DAY_MS).toISOString(), to: new Date(Date.parse(dayBounds(today, timeZone).to) + DAY_MS).toISOString() };
}
