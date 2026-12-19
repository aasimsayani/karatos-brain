import { sha256Json, type Lead, type StoredEvent } from "@karatos/core";
import { addDays } from "../src/index.js";

/**
 * A store's last eight weeks of ad spend, online orders with where each visit came from, analytics, an email
 * campaign and leads, built by hand so every figure in the tests can be worked out on paper. Every name, id and
 * reference is made up.
 *
 * The report is as of Saturday 2026-12-19, 14:00 in New York, so its periods are:
 * last 7 days 2026-12-12 to 2026-12-18, the 7 before 2026-12-05 to 2026-12-11,
 * last 28 days 2026-11-21 to 2026-12-18, the 28 before 2026-10-24 to 2026-11-20.
 */
export const ORG = "marketing-test";
export const TZ = "America/New_York";
export const NOW = "2026-12-19T19:00:00.000Z";

let n = 0;
export function stored(type: string, source: string, occurredAt: string, payload: Record<string, unknown>, extra: { receivedAt?: string; id?: string; cleared?: boolean } = {}): StoredEvent {
  n++;
  const id = extra.id ?? `ev_${source}_${n}`;
  return {
    id,
    organizationId: ORG,
    source,
    type,
    occurredAt,
    receivedAt: extra.receivedAt ?? occurredAt,
    idempotencyKey: `${source}:${id}`,
    payload: extra.cleared ? {} : payload,
    sourceRef: { system: source, recordId: id },
    payloadSha256: sha256Json(payload),
    payloadClearedAt: extra.cleared ? occurredAt : null,
  };
}

/** Every day from `from` through `to`. */
export function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** One campaign's day as an ad connector writes it: dated at midnight UTC of the account's day. */
export function adDay(source: string, campaign: string, name: string, day: string, costCents: number, conversions: number, valueCents: number, receivedAt?: string): StoredEvent {
  const account = source === "google_ads" ? { customerId: `${source}:customer:1234567890` } : { accountId: `${source}:account:1234567890` };
  return stored(
    "ads.campaign_reported",
    source,
    `${day}T00:00:00.000Z`,
    { ...account, day, campaignId: `${source}:campaign:${campaign}`, campaignName: name, impressions: 1000, clicks: 40, costCents, conversions, conversionValueCents: valueCents, currency: "USD" },
    { receivedAt: receivedAt ?? `${addDays(day, 1)}T06:00:00.000Z` },
  );
}

let sales = 0;
/** An online sale at 10:00 in New York on a day, with where its visit came from. */
export function sale(day: string, cents: number, attribution: Record<string, string> | null, source = "shopify", channel = "online"): StoredEvent {
  sales++;
  return stored("sale.completed", source, `${day}T15:00:00.000Z`, {
    saleId: `${source}:order:${5000 + sales}`,
    channel,
    lines: [{ sku: "SKU-TEST-0001", quantity: 1, unitPriceCents: cents, discountCents: 0 }],
    totalCents: cents,
    payments: [{ method: "card", amountCents: cents }],
    ...(attribution ? { attribution } : {}),
  });
}

export const GOOGLE = { utmSource: "google", utmMedium: "cpc", utmCampaign: "bridal search", landingPath: "/collections/bridal" };
export const GCLID = { clickId: "gclid", landingPath: "/products/solitaire" };
export const META = { utmSource: "facebook", utmMedium: "paid", utmCampaign: "holiday reels", landingPath: "/collections/gifts" };
export const EMAIL = { utmSource: "klaviyo", utmMedium: "email", utmCampaign: "december-drop", landingPath: "/collections/new" };

const LAST28_GOOGLE = ["2026-11-22", "2026-11-25", "2026-11-29", "2026-12-02", "2026-12-06", "2026-12-10", "2026-12-15", "2026-12-16"];
const PREV28_GOOGLE = ["2026-10-25", "2026-10-28", "2026-11-01", "2026-11-04", "2026-11-08", "2026-11-12", "2026-11-15", "2026-11-19"];
const LAST28_META = ["2026-11-23", "2026-11-27", "2026-12-01", "2026-12-05", "2026-12-09", "2026-12-17"];
const PREV28_META = ["2026-10-24", "2026-10-26", "2026-10-29", "2026-10-31", "2026-11-03", "2026-11-06", "2026-11-09", "2026-11-12", "2026-11-16", "2026-11-20"];

export function fixtureAds(): StoredEvent[] {
  const out: StoredEvent[] = [];
  // Google Ads: $50 a day for all 56 days; it reports half a conversion worth $200 a day.
  for (const d of days("2026-10-24", "2026-12-18")) {
    if (d === "2026-12-18") {
      // Reported twice: first $40, then revised to $50. Only the later version counts.
      out.push(adDay("google_ads", "111", "Bridal Search", d, 4000, 0.5, 20000, "2026-12-18T20:00:00.000Z"));
      out.push(adDay("google_ads", "111", "Bridal Search", d, 5000, 0.5, 20000, "2026-12-19T08:00:00.000Z"));
    } else out.push(adDay("google_ads", "111", "Bridal Search", d, 5000, 0.5, 20000));
  }
  // Meta Ads: $30 a day for all 56 days; it reports one purchase worth $150 a day.
  for (const d of days("2026-10-24", "2026-12-18")) out.push(adDay("meta_ads", "222", "Holiday Reels", d, 3000, 1, 15000));
  // TikTok Ads: $20 a day for the last 10 days, and it reports nothing back.
  for (const d of days("2026-12-09", "2026-12-18")) out.push(adDay("tiktok_ads", "333", "Gift Ideas", d, 2000, 0, 0));
  // A TikTok row that didn't read, as the connector writes one: left out and counted.
  out.push(stored("ads.campaign_reported", "tiktok_ads", "2026-12-10T00:00:00.000Z", { accountId: "tiktok_ads:account:1234567890", problems: ["row has no day that reads"] }));
  return out;
}

export function fixtureSales(): StoredEvent[] {
  return [
    // Google: five tagged with the campaign, three with only Google's click ID; $500 each, both periods.
    ...LAST28_GOOGLE.map((d, i) => sale(d, 50_000, i < 5 ? GOOGLE : GCLID)),
    ...PREV28_GOOGLE.map((d) => sale(d, 50_000, GOOGLE)),
    // Meta: six at $300 in the last 28 days, ten at $400 in the 28 before.
    ...LAST28_META.map((d) => sale(d, 30_000, META)),
    ...PREV28_META.map((d) => sale(d, 40_000, META)),
    // Email: three at $200, two tagged with the campaign's name.
    sale("2026-12-02", 20_000, EMAIL),
    sale("2026-12-03", 20_000, { ...EMAIL, utmCampaign: "winback" }),
    sale("2026-12-13", 20_000, EMAIL),
    // Unpaid search, from Google's results page: two at $100.
    sale("2026-11-30", 10_000, { referrerHost: "google.com", landingPath: "/" }),
    sale("2026-12-14", 10_000, { referrerHost: "google.com", landingPath: "/" }),
    // Direct: a visit with no tags and no referrer.
    sale("2026-12-12", 15_000, { landingPath: "/", sourceName: "web" }),
    // A storefront that doesn't record the visit: two at $250.
    sale("2026-11-26", 25_000, null, "woocommerce"),
    sale("2026-12-18", 25_000, null, "woocommerce"),
    // In the store: not online, so never credited to a channel.
    sale("2026-12-15", 90_000, null, "shopify", "store"),
  ];
}

export function fixtureAnalytics(): StoredEvent[] {
  const row = (day: string, source: string, medium: string, channel: string, purchases: number, revenueCents: number, receivedAt: string) =>
    stored("analytics.traffic_reported", "google_analytics", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:123456", day, channel, source, medium, sessions: 40, purchases, revenueCents, currency: "USD" }, { receivedAt });
  return [
    // Revised as late hits came in: 2 purchases, then 3. Only the later counts.
    row("2026-12-10", "google", "cpc", "Paid Search", 2, 100_000, "2026-12-11T06:00:00.000Z"),
    row("2026-12-10", "google", "cpc", "Paid Search", 3, 150_000, "2026-12-12T06:00:00.000Z"),
    row("2026-12-11", "(direct)", "(none)", "Direct", 1, 15_000, "2026-12-12T06:00:00.000Z"),
  ];
}

export function fixtureEmail(): StoredEvent[] {
  return [
    stored("campaign.sent", "klaviyo", "2026-12-01T16:00:00.000Z", { campaignId: "klaviyo:campaign:K1", name: "December Drop", channel: "email", costCents: 0 }),
    // The email message's figures, reported twice as orders came in: $600, then $900. Only the later counts.
    stored("marketing.campaign_metrics_reported", "klaviyo", "2026-12-05T12:00:00.000Z", { campaignId: "klaviyo:campaign:K1", messageId: "klaviyo:campaign_message:M1", channel: "email", year: 2026, conversions: 2, revenueCents: 60_000 }, { receivedAt: "2026-12-05T12:00:00.000Z" }),
    stored("marketing.campaign_metrics_reported", "klaviyo", "2026-12-18T12:00:00.000Z", { campaignId: "klaviyo:campaign:K1", messageId: "klaviyo:campaign_message:M1", channel: "email", year: 2026, conversions: 3, revenueCents: 90_000 }, { receivedAt: "2026-12-18T12:00:00.000Z" }),
    // Its text message: one conversion, $120.
    stored("marketing.campaign_metrics_reported", "klaviyo", "2026-12-18T12:00:00.000Z", { campaignId: "klaviyo:campaign:K1", messageId: "klaviyo:campaign_message:M2", channel: "sms", year: 2026, conversions: 1, revenueCents: 12_000 }),
  ];
}

export function leadOf(id: string, source: string, day: string, won: number | null): Lead {
  const first = `${day}T15:00:00.000Z`;
  return {
    id: `lead_${id}`,
    organizationId: ORG,
    customerRef: `form_customer:${id}`,
    knownCustomer: true,
    priorSpendCents: 0,
    source,
    channel: null,
    sources: [source],
    kind: "other",
    kindReason: "test",
    status: won === null ? "replied" : "won",
    statusReason: "test",
    firstSeenAt: first,
    inquiries: 1,
    replyDueAt: first,
    firstReplyAt: first,
    firstReplyBusinessHours: 0,
    pastDue: false,
    waitingBusinessHours: 0,
    lastCustomerAt: first,
    lastStoreAt: first,
    awaitingAnswerSince: null,
    followUp: null,
    won: won === null ? null : { kind: "sale", recordId: `sale:${id}`, cents: won, at: `${addDays(day, 2)}T15:00:00.000Z` },
    closedAt: null,
    closedBy: null,
    closeNote: null,
    pastDueSignaledAt: null,
    eventIds: [`ev_lead_${id}`],
    updatedAt: first,
  };
}

/** Six Instagram leads in the last 28 days, two won at $500; three from the web form, one won. */
export function fixtureLeads(): Lead[] {
  return [
    ...["2026-11-24", "2026-11-28", "2026-12-03", "2026-12-08", "2026-12-12", "2026-12-16"].map((d, i) => leadOf(`ig${i}`, "Instagram", d, i < 2 ? 50_000 : null)),
    ...["2026-11-25", "2026-12-04", "2026-12-14"].map((d, i) => leadOf(`web${i}`, "web form", d, i === 0 ? 120_000 : null)),
  ];
}

export const read = (events: StoredEvent[]) => ({ events, truncated: false });
