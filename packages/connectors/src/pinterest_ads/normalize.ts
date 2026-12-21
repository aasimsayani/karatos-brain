import { createHash } from "node:crypto";

/**
 * Turns Pinterest campaign analytics into Brain A events, one per campaign
 * and day: `ads.campaign_reported`, the same event Google Ads, Meta Ads and
 * TikTok Ads give, with the campaign's name, status and objective, and the
 * day's spend, paid impressions, paid Pin clicks, checkouts and checkout
 * value as Pinterest attributes them.
 *
 * Pinterest keeps attributing checkouts to an ad for up to 30 days after it
 * is clicked, so the last weeks are read again on each sync. Each row is
 * keyed by its day, its campaign and a digest of its numbers: a revised row
 * is stored as a new version, an unchanged one is a duplicate.
 *
 * Days are UTC, Pinterest's reporting zone. Money is in cents of the ad
 * account's currency; Pinterest gives it in micros (millionths). A row
 * without a campaign ID or a day that reads is dead-lettered listing what
 * was wrong.
 */

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface PinterestAdsEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

/** What the connector knows of a campaign from the list, by its id. */
export interface PinterestAdsCampaign {
  name: string | undefined;
  status: string | undefined;
  objective: string | undefined;
}

export interface PinterestAdsContext {
  adAccountId: string;
  /** The ad account's currency, ISO 4217, when it said. */
  currency: string | undefined;
  /** The campaigns listed this pass, by id. */
  campaigns: ReadonlyMap<string, PinterestAdsCampaign>;
  receivedAt: string;
}

export const PINTEREST_ADS_EVENTS = { campaign: "ads.campaign_reported" } as const;

export class PinterestAdsShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinterestAdsShapeError";
  }
}

// Anything but an object reads as a record without the fields asked for.
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const ENUM = /^[A-Z][A-Z_]{0,39}$/;
const enumOf = (v: unknown) => (typeof v === "string" && ENUM.test(v) ? v : undefined);
const idOf = (v: unknown) => (typeof v === "string" && /^\d{1,18}$/.test(v) ? v : typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? String(v) : undefined);

/** A YYYY-MM-DD day, or undefined when it isn't a real day. */
export function pinterestAdsDay(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value ? value : undefined;
}

/** A non-negative number Pinterest wrote as a JSON number or a decimal string. Undefined for anything else. */
function amount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 && value <= 1e18 ? value : undefined;
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,12})?$/.test(value)) return undefined;
  return Number(value);
}

/** A count: a whole number, or a fraction Pinterest reports for modelled conversions, to two places. */
export function pinterestAdsCount(value: unknown): number | undefined {
  const n = amount(value);
  return n === undefined ? undefined : Math.round(n * 100) / 100;
}

/** A whole count (impressions, clicks). Undefined for a fraction. */
export function pinterestAdsWhole(value: unknown): number | undefined {
  const n = amount(value);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
}

/** Micros (millionths of the currency) as cents, rounding half up. */
export function pinterestAdsMicrosToCents(value: unknown): number | undefined {
  const n = amount(value);
  return n === undefined ? undefined : Math.round(n / 10_000);
}

/** A campaign name, cut short; dropped if it holds an @. */
export function pinterestAdsLabel(value: unknown): string | undefined {
  const t = typeof value === "string" ? value.trim() : "";
  return t && !t.includes("@") ? t.slice(0, 200) : undefined;
}

/** A page of the campaign list. A body that isn't one throws, so a sync never skips campaigns unseen. */
export function pinterestAdsCampaignPage(body: unknown): { campaigns: Map<string, PinterestAdsCampaign>; bookmark: string | undefined } {
  const b = obj(body);
  if (!Array.isArray(b.items)) throw new PinterestAdsShapeError("Pinterest answered the campaign list without a list of items");
  const campaigns = new Map<string, PinterestAdsCampaign>();
  for (const raw of b.items) {
    const c = obj(raw);
    const id = idOf(c.id);
    if (id) campaigns.set(id, { name: pinterestAdsLabel(c.name), status: enumOf(c.status), objective: enumOf(c.objective_type) });
  }
  const bookmark = typeof b.bookmark === "string" && b.bookmark ? b.bookmark : undefined;
  return { campaigns, bookmark };
}

/** The ad account's currency, when it gives a three-letter code other than UNK. */
export function pinterestAdsCurrency(account: unknown): string | undefined {
  const c = obj(account).currency;
  return typeof c === "string" && /^[A-Z]{3}$/.test(c) && c !== "UNK" ? c : undefined;
}

/** One analytics row as `ads.campaign_reported`. */
export function pinterestAdsCampaignEvent(raw: unknown, ctx: PinterestAdsContext): PinterestAdsEvent {
  const r = obj(raw);
  const day = pinterestAdsDay(r.DATE);
  const campaignId = idOf(r.CAMPAIGN_ID);
  const problems = [...(campaignId ? [] : ["row has no campaign ID that reads"]), ...(day ? [] : ["row has no day that reads"])];
  const account = `pinterest_ads:account:${ctx.adAccountId}`;
  const known = campaignId ? ctx.campaigns.get(campaignId) : undefined;
  const payload = problems.length
    ? { accountId: account, problems }
    : defined({
        accountId: account,
        day,
        campaignId: `pinterest_ads:campaign:${campaignId}`,
        campaignName: known?.name,
        status: known?.status,
        objective: known?.objective,
        impressions: pinterestAdsWhole(r.IMPRESSION_1),
        clicks: pinterestAdsWhole(r.CLICKTHROUGH_1),
        costCents: pinterestAdsMicrosToCents(r.SPEND_IN_MICRO_DOLLAR),
        conversions: pinterestAdsCount(r.TOTAL_CHECKOUT),
        conversionValueCents: pinterestAdsMicrosToCents(r.TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR),
        currency: ctx.currency,
        timeZone: "UTC",
      });
  const key = problems.length ? `pinterest_ads:unreadable_campaign:${ctx.adAccountId}:${digest(raw)}` : `pinterest_ads:campaign:${ctx.adAccountId}:${day}:${campaignId}:${digest(payload)}`;
  return { id: key.replace(/:/g, "_"), type: PINTEREST_ADS_EVENTS.campaign, occurredAt: day && `${day}T00:00:00.000Z`, receivedAt: ctx.receivedAt, idempotencyKey: key, payload };
}
