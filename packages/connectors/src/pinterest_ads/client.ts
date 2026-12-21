import { PINTEREST_API_URL, pinterestDayMs, type PinterestTokenStore } from "../pinterest/client.js";

/**
 * A small client for Pinterest's API (v5), for one ad account's campaigns
 * and their analytics by day. Read-only two ways over: the connection holds
 * ads:read (and, at most, user_accounts:read) and nothing else, which the
 * client checks on every token refresh before reading anything; and the
 * only requests it sends are GETs of the ad account, its campaign list and
 * its campaign analytics, for the one ad account in the settings, with
 * parameters it builds and checks itself. It never asks for ads:write.
 *
 * Analytics are totals by campaign and day (spend, impressions, clicks,
 * checkouts and their value), so nothing here names a person. Campaign
 * names are cut short, and one holding an @ is dropped.
 *
 * It shares the store's Pinterest app (PINTEREST_CLIENT_ID and
 * PINTEREST_CLIENT_SECRET) with the organic Pinterest connector and holds a
 * refresh token of its own, since each connection holds its own scopes. The
 * app's id and secret go in a Basic header to the token endpoint, and the
 * access token in a Bearer header, never in a URL.
 */

/** The scope the connection must hold: it reads ad accounts, campaigns and their analytics. */
export const PINTEREST_ADS_SCOPE = "ads:read";
/** Scopes the connection may hold besides ads:read: every one reads, none writes. */
export const PINTEREST_ADS_ALLOWED_SCOPES = [PINTEREST_ADS_SCOPE, "user_accounts:read"] as const;

/** Pinterest's campaign analytics reach back 90 days before today (UTC), at most 90 days a read. */
export const PINTEREST_ADS_LOOKBACK_DAYS = 90;
/** Days one analytics read covers, the most Pinterest allows. */
export const PINTEREST_ADS_MAX_RANGE_DAYS = 90;
/** Campaigns one analytics read asks for, the most Pinterest takes. */
export const PINTEREST_ADS_CAMPAIGNS_PER_READ = 250;
/** Campaigns asked for per page of the list, Pinterest's most. */
export const PINTEREST_ADS_PAGE_SIZE = 250;
/** Campaigns of these statuses can have spend; drafts can't. */
export const PINTEREST_ADS_STATUSES = ["ACTIVE", "PAUSED", "ARCHIVED"] as const;

/**
 * The columns read for each campaign and day: spend, paid impressions and
 * paid Pin clicks, and the checkouts Pinterest attributes to the ads (click,
 * engagement and view) with their value.
 */
export const PINTEREST_ADS_COLUMNS = ["SPEND_IN_MICRO_DOLLAR", "IMPRESSION_1", "CLICKTHROUGH_1", "TOTAL_CHECKOUT", "TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR"] as const;

/**
 * The attribution the analytics are read with, Pinterest's defaults said out
 * loud so a change of default doesn't change the figures: 30 days after a
 * click or an engagement, 1 day after a view, reported on the day of the ad
 * action. Days are UTC, Pinterest's own reporting zone.
 */
export const PINTEREST_ADS_ATTRIBUTION = { click_window_days: "30", engagement_window_days: "30", view_window_days: "1", conversion_report_time: "TIME_OF_AD_ACTION" } as const;

export interface PinterestAdsRange {
  /** First day, YYYY-MM-DD in UTC. */
  startDate: string;
  /** Last day, inclusive. */
  endDate: string;
}

export interface PinterestAdsAnalyticsQuery extends PinterestAdsRange {
  /** Campaign ids, digits, 1 to PINTEREST_ADS_CAMPAIGNS_PER_READ. */
  campaignIds: readonly string[];
}

export interface PinterestAdsClientOptions {
  /** The app's id (PINTEREST_CLIENT_ID), shared with the Pinterest connector. */
  clientId: string;
  /** The app's secret key (PINTEREST_CLIENT_SECRET). */
  clientSecret: string;
  /** Holds this connection's refresh token, which Pinterest replaces on every refresh. */
  tokens: PinterestTokenStore;
  /** The ad account read, digits (PINTEREST_ADS_AD_ACCOUNT_ID). */
  adAccountId: string;
  fetch?: typeof globalThis.fetch;
  /** Waits before retrying; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Times a rate-limited or failed request is retried here before the error goes to runSync. */
  retries?: number;
  /** Milliseconds since the epoch; replaced in tests. */
  clock?: () => number;
}

export class PinterestAdsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PinterestAdsConfigError";
  }
}

/** Pinterest answered with an error. `code` is its error code, when it gives one. */
export class PinterestAdsApiError extends Error {
  readonly status: number;
  readonly code: number | undefined;

  constructor(message: string, status: number, code?: number) {
    super(message);
    this.name = "PinterestAdsApiError";
    this.status = status;
    this.code = code;
  }
}

export interface PinterestAdsClient {
  readonly adAccountId: string;
  /** The ad account: its name, currency and time zone. */
  adAccount(): Promise<Record<string, unknown>>;
  /** One page of the account's campaigns that can have spend. */
  campaigns(bookmark: string | null): Promise<Record<string, unknown>>;
  /** Campaign analytics by day for up to 250 campaigns over a checked range. */
  campaignAnalytics(query: PinterestAdsAnalyticsQuery): Promise<unknown[]>;
}

const AD_ACCOUNT_ID = /^\d{1,18}$/;
const CAMPAIGN_ID = /^\d{1,18}$/;
const BOOKMARK = /^[A-Za-z0-9_=+/-]{1,2048}$/;
/** Printable, no spaces, as each goes in a header. */
const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;
const DAY_MS = 86_400_000;
const ACCESS_RENEW_EARLY_MS = 2 * 60_000;
const MAX_WAIT_S = 64;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const today = (clock: () => number) => new Date(clock()).toISOString().slice(0, 10);

/**
 * The query string for one analytics read, or a PinterestAdsConfigError
 * before anything is sent. This is the allowlist: the fixed columns by day
 * with the fixed attribution, for 1 to 250 campaign ids Pinterest gave, over
 * a range of at most PINTEREST_ADS_MAX_RANGE_DAYS that starts no more than
 * PINTEREST_ADS_LOOKBACK_DAYS before `todayUtc` and doesn't end after it.
 */
export function pinterestAdsAnalyticsParams(query: PinterestAdsAnalyticsQuery, todayUtc: string): URLSearchParams {
  const extra = Object.keys(query ?? {}).filter((k) => !["startDate", "endDate", "campaignIds"].includes(k));
  if (extra.length) throw new PinterestAdsConfigError(`campaign analytics don't take ${extra.slice(0, 3).join(", ")}`);
  const start = pinterestDayMs(query.startDate);
  const end = pinterestDayMs(query.endDate);
  if (Number.isNaN(start) || Number.isNaN(end)) throw new PinterestAdsConfigError("startDate and endDate must be days as YYYY-MM-DD");
  if (end < start || (end - start) / DAY_MS + 1 > PINTEREST_ADS_MAX_RANGE_DAYS) throw new PinterestAdsConfigError(`a read covers 1 to ${PINTEREST_ADS_MAX_RANGE_DAYS} days`);
  const t = pinterestDayMs(todayUtc);
  if (start < t - PINTEREST_ADS_LOOKBACK_DAYS * DAY_MS || end > t) throw new PinterestAdsConfigError(`Pinterest reads campaign analytics from ${PINTEREST_ADS_LOOKBACK_DAYS} days back up to today`);
  const ids = Array.isArray(query.campaignIds) ? query.campaignIds : [];
  if (ids.length < 1 || ids.length > PINTEREST_ADS_CAMPAIGNS_PER_READ || !ids.every((id) => typeof id === "string" && CAMPAIGN_ID.test(id))) {
    throw new PinterestAdsConfigError(`campaignIds must be 1 to ${PINTEREST_ADS_CAMPAIGNS_PER_READ} campaign ids Pinterest gave`);
  }
  const params = new URLSearchParams({ start_date: query.startDate, end_date: query.endDate });
  // An array query parameter is repeated, as the API description has it; columns alone are one comma-separated value.
  for (const id of ids) params.append("campaign_ids", id);
  params.set("columns", PINTEREST_ADS_COLUMNS.join(","));
  params.set("granularity", "DAY");
  for (const [k, v] of Object.entries(PINTEREST_ADS_ATTRIBUTION)) params.set(k, v);
  return params;
}

/** The query string for a page of campaigns, or a PinterestAdsConfigError for a bookmark Pinterest didn't give. */
export function pinterestAdsCampaignParams(bookmark: string | null): URLSearchParams {
  if (bookmark !== null && !(typeof bookmark === "string" && BOOKMARK.test(bookmark))) throw new PinterestAdsConfigError("bookmark must be the one Pinterest returned");
  const params = new URLSearchParams({ page_size: String(PINTEREST_ADS_PAGE_SIZE), order: "ASCENDING" });
  for (const s of PINTEREST_ADS_STATUSES) params.append("entity_statuses", s);
  if (bookmark !== null) params.set("bookmark", bookmark);
  return params;
}

/**
 * What's wrong with the scopes a token holds, or null when it holds ads:read
 * and nothing but read scopes. Pinterest lists them separated by commas or
 * spaces. ads:write, or any scope not allowed, is a problem, as is a token
 * that doesn't say what it holds.
 */
export function pinterestAdsScopeProblem(scope: unknown): string | null {
  if (typeof scope !== "string" || !scope.trim()) return "Pinterest didn't say which scopes the token holds";
  const scopes = scope
    .slice(0, 4096)
    .split(/[\s,]+/)
    .filter(Boolean);
  const allowed = PINTEREST_ADS_ALLOWED_SCOPES as readonly string[];
  const extra = scopes.filter((s) => !allowed.includes(s));
  if (extra.length) return `the Pinterest Ads connection holds more than read access (${extra.slice(0, 5).join(", ").slice(0, 200)})`;
  if (!scopes.includes(PINTEREST_ADS_SCOPE)) return `the Pinterest Ads connection doesn't hold ${PINTEREST_ADS_SCOPE}`;
  return null;
}

/** Pinterest's error code and message, cut short. Error bodies describe the request, never the token. */
function errorOf(body: unknown): { code?: number; message: string } {
  const o = (body && typeof body === "object" ? body : {}) as { code?: unknown; message?: unknown };
  return { ...(typeof o.code === "number" && Number.isInteger(o.code) ? { code: o.code } : {}), message: typeof o.message === "string" ? o.message.slice(0, 200) : "" };
}

export function pinterestAdsClient(options: PinterestAdsClientOptions): PinterestAdsClient {
  const clientId = options.clientId?.trim() ?? "";
  const clientSecret = options.clientSecret?.trim() ?? "";
  if (!CREDENTIAL.test(clientId) || !CREDENTIAL.test(clientSecret)) throw new PinterestAdsConfigError("set PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET");
  const adAccountId = options.adAccountId?.trim() ?? "";
  if (!AD_ACCOUNT_ID.test(adAccountId)) throw new PinterestAdsConfigError("PINTEREST_ADS_AD_ACCOUNT_ID must be the ad account's numeric ID");
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.retries ?? 3;
  const clock = options.clock ?? (() => Date.now());
  const accountUrl = `${PINTEREST_API_URL}/ad_accounts/${adAccountId}`;
  let access: { token: string; expiresAt: number } | null = null;
  let refreshing: Promise<string> | null = null;

  async function refresh(): Promise<string> {
    const refreshToken = (await options.tokens.load()).trim();
    if (!refreshToken) throw new PinterestAdsConfigError("set PINTEREST_ADS_REFRESH_TOKEN");
    const response = await doFetch(`${PINTEREST_API_URL}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown };
    if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
      const { code, message } = errorOf(body);
      const hint = response.status === 401 ? "; check PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET" : response.status === 400 ? "; the refresh token expired or was revoked, so connect the Pinterest ad account again" : "";
      throw new PinterestAdsApiError(`Pinterest turned down the token refresh (HTTP ${response.status}${message ? `: ${message}` : ""})${hint}`, response.status, code);
    }
    // Pinterest's continuous refresh tokens are replaced on every refresh; the old one stops working after a while.
    if (typeof body.refresh_token === "string" && body.refresh_token) await options.tokens.save(body.refresh_token);
    const problem = pinterestAdsScopeProblem(body.scope);
    if (problem) throw new PinterestAdsConfigError(`${problem}; connect it again with only ${PINTEREST_ADS_SCOPE}`);
    const seconds = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
    access = { token: body.access_token, expiresAt: clock() + seconds * 1000 };
    return access.token;
  }

  async function accessToken(): Promise<string> {
    if (access && access.expiresAt - ACCESS_RENEW_EARLY_MS > clock()) return access.token;
    refreshing ??= refresh().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  // GET only, to the three paths of the one ad account, with the token in a header and never in the URL.
  async function get(path: "" | "/campaigns" | "/campaigns/analytics", params: URLSearchParams | null): Promise<unknown> {
    const url = `${accountUrl}${path}${params ? `?${params}` : ""}`;
    let renewed = false;
    for (let attempt = 0; ; ) {
      const response = await doFetch(url, { method: "GET", headers: { accept: "application/json", authorization: `Bearer ${await accessToken()}` } });
      if (response.status === 401 && !renewed) {
        renewed = true;
        access = null;
        continue;
      }
      const answer: unknown = await response.json().catch(() => null);
      const { code, message } = errorOf(answer);
      if (response.status === 429 || response.status >= 500) {
        if (attempt < retries) {
          const after = Number(response.headers.get("retry-after"));
          await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, MAX_WAIT_S) * 1000 : Math.min(1000 * 2 ** attempt, MAX_WAIT_S * 1000));
          attempt++;
          continue;
        }
        const what = response.status === 429 ? "kept rate-limiting the sync; its limits refill within the minute" : `kept failing (HTTP ${response.status})`;
        throw new PinterestAdsApiError(`Pinterest ${what}, and the next sync resumes from the checkpoint`, response.status, code);
      }
      if (!response.ok) {
        const hint =
          response.status === 403
            ? `; the connected Pinterest user needs to own ad account ${adAccountId} or hold the Admin, Analyst or Campaign Manager role on it`
            : response.status === 404
              ? `; check PINTEREST_ADS_AD_ACCOUNT_ID (${adAccountId})`
              : "";
        throw new PinterestAdsApiError(`Pinterest answered HTTP ${response.status}${message ? `: ${message}` : ""}${hint}`, response.status, code);
      }
      if (answer === null || typeof answer !== "object") throw new PinterestAdsApiError("Pinterest did not answer with JSON", response.status);
      return answer;
    }
  }

  const object = (value: unknown, what: string): Record<string, unknown> => {
    if (Array.isArray(value)) throw new PinterestAdsApiError(`Pinterest answered the ${what} with a list`, 200);
    return value as Record<string, unknown>;
  };

  return {
    adAccountId,
    adAccount: async () => object(await get("", null), "ad account"),
    campaigns: async (bookmark) => object(await get("/campaigns", pinterestAdsCampaignParams(bookmark)), "campaign list"),
    async campaignAnalytics(query) {
      const answer = await get("/campaigns/analytics", pinterestAdsAnalyticsParams(query, today(clock)));
      if (!Array.isArray(answer)) throw new PinterestAdsApiError("Pinterest answered campaign analytics without a list of rows", 200);
      return answer;
    },
  };
}
