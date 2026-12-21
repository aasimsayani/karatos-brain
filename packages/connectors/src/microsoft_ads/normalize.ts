import { createHash } from "node:crypto";

/**
 * Turns Microsoft Advertising campaign performance rows into Brain A
 * events, one per campaign and day: `ads.campaign_reported`, the same event
 * Google Ads, Meta Ads, TikTok Ads and Pinterest Ads give, with the
 * campaign's name and status and the day's spend, impressions, clicks,
 * conversions and revenue.
 *
 * Microsoft keeps attributing conversions to a click for weeks after it, so
 * the last days are read again on each sync. Each row is keyed by its day,
 * its campaign and a digest of its numbers: a revised row is stored as a new
 * version, an unchanged one is a duplicate.
 *
 * Days are in the report's time zone. Money is in cents of the account's
 * currency; Microsoft writes it as a decimal. A row without a campaign ID or
 * a day that reads is dead-lettered listing what was wrong.
 */

/** The raw event the pipeline receives; organizationId and source are added by runSync. */
export interface MicrosoftAdsEvent {
  id: string;
  type: string;
  occurredAt: string | undefined;
  receivedAt: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
}

export interface MicrosoftAdsContext {
  accountId: string;
  /** The report's time zone, as Microsoft names it. */
  timeZone: string;
  receivedAt: string;
}

export const MICROSOFT_ADS_EVENTS = { campaign: "ads.campaign_reported" } as const;

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 16);
const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));

/** A report's day, YYYY-MM-DD, or undefined when it isn't a real day. */
export function microsoftAdsDay(value: unknown): string | undefined {
  const t = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return undefined;
  const ms = Date.parse(`${t}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === t ? t : undefined;
}

/** A decimal as the report writes it, with or without thousands separators, as [whole part, fraction digits]. */
function decimal(value: unknown): [string, string] | undefined {
  let t = typeof value === "string" ? value.trim() : "";
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) t = t.split(",").join("");
  const m = /^(\d{1,15})(?:\.(\d{1,12}))?$/.exec(t);
  return m ? [m[1]!, m[2] ?? ""] : undefined;
}

/** A whole count (impressions, clicks). Undefined for a fraction or anything else. */
export function microsoftAdsCount(value: unknown): number | undefined {
  const d = decimal(value);
  return d && /^0*$/.test(d[1]) ? Number(d[0]) : undefined;
}

/** Conversions, which can be fractional, to two places. */
export function microsoftAdsConversions(value: unknown): number | undefined {
  const d = decimal(value);
  return d ? Math.round(Number(`${d[0]}.${d[1] || "0"}`) * 100) / 100 : undefined;
}

/** A non-negative amount in cents, read digit by digit and rounded half up. */
export function microsoftAdsCents(value: unknown): number | undefined {
  const d = decimal(value);
  if (!d || d[0].length > 13) return undefined;
  const fraction = d[1].padEnd(3, "0");
  return Number(d[0]) * 100 + Number(fraction.slice(0, 2)) + (Number(fraction[2]) >= 5 ? 1 : 0);
}

/** A campaign name, cut short; dropped if it holds an @. */
export function microsoftAdsLabel(value: unknown): string | undefined {
  const t = typeof value === "string" ? value.trim() : "";
  return t && !t.includes("@") ? t.slice(0, 200) : undefined;
}

/** One report row as `ads.campaign_reported`. */
export function microsoftAdsCampaignEvent(row: Readonly<Record<string, string>>, ctx: MicrosoftAdsContext): MicrosoftAdsEvent {
  const day = microsoftAdsDay(row.TimePeriod);
  const campaignId = typeof row.CampaignId === "string" && /^\d{1,19}$/.test(row.CampaignId.trim()) ? row.CampaignId.trim() : undefined;
  const otherAccount = typeof row.AccountId === "string" && row.AccountId.trim() !== "" && row.AccountId.trim() !== ctx.accountId;
  const problems = [...(campaignId ? [] : ["row has no campaign ID that reads"]), ...(day ? [] : ["row has no day that reads"]), ...(otherAccount ? ["row is for another account"] : [])];
  const account = `microsoft_ads:account:${ctx.accountId}`;
  const status = typeof row.CampaignStatus === "string" && /^[A-Za-z]{1,40}$/.test(row.CampaignStatus.trim()) ? row.CampaignStatus.trim() : undefined;
  const currency = typeof row.CurrencyCode === "string" && /^[A-Z]{3}$/.test(row.CurrencyCode.trim()) ? row.CurrencyCode.trim() : undefined;
  const payload = problems.length
    ? { accountId: account, problems }
    : defined({
        accountId: account,
        day,
        campaignId: `microsoft_ads:campaign:${campaignId}`,
        campaignName: microsoftAdsLabel(row.CampaignName),
        status,
        impressions: microsoftAdsCount(row.Impressions),
        clicks: microsoftAdsCount(row.Clicks),
        costCents: microsoftAdsCents(row.Spend),
        conversions: microsoftAdsConversions(row.ConversionsQualified),
        conversionValueCents: microsoftAdsCents(row.Revenue),
        currency,
        timeZone: ctx.timeZone,
      });
  const key = problems.length ? `microsoft_ads:unreadable_campaign:${ctx.accountId}:${digest(row)}` : `microsoft_ads:campaign:${ctx.accountId}:${day}:${campaignId}:${digest(payload)}`;
  return { id: key.replace(/:/g, "_"), type: MICROSOFT_ADS_EVENTS.campaign, occurredAt: day && `${day}T00:00:00.000Z`, receivedAt: ctx.receivedAt, idempotencyKey: key, payload };
}
