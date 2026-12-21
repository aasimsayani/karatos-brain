import { createHash } from "node:crypto";
import { fixtureBuilder } from "../fixtures.js";
import { checkDocMock, docMockFetch, type DocMock, type DocMockFetch, type DocMockModule, type DocMockResponse } from "../doc-mock.js";

/**
 * Pinterest's API (v5) for ads reporting: the ad account, its campaign list
 * and campaign analytics, with the OAuth refresh, built from Pinterest's
 * OpenAPI description (v5.32.0) and its ads reporting guide. Data is
 * synthetic.
 *
 * Docs facts the mock relies on:
 * - GET /ad_accounts/{ad_account_id} answers the ad account (id, name,
 *   currency, time_zone); an unknown one answers 404 with code and message
 *   ("AdAccount not found."). Needs ads:read.
 * - GET /ad_accounts/{ad_account_id}/campaigns takes page_size (1 to 250),
 *   order, bookmark and entity_statuses (repeated; ACTIVE and PAUSED unless
 *   given) and answers items and bookmark, null on the last page.
 * - GET /ad_accounts/{ad_account_id}/campaigns/analytics takes start_date and
 *   end_date (UTC; no more than 90 days back from today, end no more than 90
 *   days past start), campaign_ids (1 to 250, repeated), columns (one
 *   comma-separated value), granularity (TOTAL, DAY, HOUR, WEEK, MONTH),
 *   click_window_days and engagement_window_days (0, 1, 7, 14, 30, 60),
 *   view_window_days and conversion_report_time; it answers a list, one
 *   object per campaign and day with CAMPAIGN_ID, DATE and each column.
 *   Money columns are micros of the ad account's currency.
 * - Writes (POST and PATCH of campaigns) need ads:write. The mock counts
 *   each, so a test can show the connector never sends one.
 * - Refresh: POST /oauth/token with Basic client credentials answers a new
 *   access token, the scopes it holds and a new continuous refresh token.
 */
const API = "https://api.pinterest.com/v5";
const SPEC = "https://raw.githubusercontent.com/pinterest/api-description/main/v5/openapi.json";
const GUIDE = "https://developers.pinterest.com/docs/api-features/ads-reporting/";
const DAY_MS = 86_400_000;
/** The columns the mock knows; a column outside them is turned down. */
export const PINTEREST_ADS_MOCK_COLUMNS = ["SPEND_IN_MICRO_DOLLAR", "IMPRESSION_1", "CLICKTHROUGH_1", "TOTAL_CHECKOUT", "TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR", "PAID_IMPRESSION", "TOTAL_CLICKTHROUGH", "CAMPAIGN_NAME"] as const;
const WINDOWS = ["0", "1", "7", "14", "30", "60"];
const STATUSES = ["ACTIVE", "PAUSED", "ARCHIVED", "DRAFT", "DELETED_DRAFT"];

/** A campaign as Pinterest lists it, trimmed to the fields the mock knows. */
export interface PinterestAdsMockCampaign {
  id: string;
  name: string;
  status: string;
  objective_type: string;
}

/** A day of one campaign's analytics, by column. */
export interface PinterestAdsMockRow {
  date: string;
  campaignId: string;
  metrics: Record<string, number>;
}

export const PINTEREST_ADS_MOCK_CAMPAIGNS: readonly PinterestAdsMockCampaign[] = [
  { id: "626736533506", name: "Test bridal boards", status: "ACTIVE", objective_type: "WEB_CONVERSION" },
  { id: "626736533507", name: "Test engagement ring shopping", status: "PAUSED", objective_type: "CATALOG_SALES" },
];

/** Day n after 2026-10-01, alternating the two campaigns. */
export const pinterestAdsRow = fixtureBuilder<PinterestAdsMockRow>((n) => {
  const c = PINTEREST_ADS_MOCK_CAMPAIGNS[(n - 1) % PINTEREST_ADS_MOCK_CAMPAIGNS.length]!;
  return {
    date: new Date(Date.parse("2026-10-01T00:00:00Z") + Math.floor((n - 1) / PINTEREST_ADS_MOCK_CAMPAIGNS.length) * DAY_MS).toISOString().slice(0, 10),
    campaignId: c.id,
    metrics: {
      SPEND_IN_MICRO_DOLLAR: 12_250_000 * n,
      IMPRESSION_1: 3000 * n,
      CLICKTHROUGH_1: 40 * n,
      TOTAL_CHECKOUT: n % 2 ? 1 : 0,
      TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: n % 2 ? 950_000_000 : 0,
      PAID_IMPRESSION: 3000 * n,
      TOTAL_CLICKTHROUGH: 55 * n,
    },
  };
});

export interface PinterestAdsMockData {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** The one ad account the user can see, digits. */
  adAccountId: string;
  /** The day the mock takes as today, YYYY-MM-DD in UTC. */
  today: string;
  /** The ad account's currency; USD unless given. */
  currency?: string;
  campaigns?: PinterestAdsMockCampaign[];
  rows?: PinterestAdsMockRow[];
  /** Scopes the connection holds. Defaults to ads:read. */
  scopes?: string[];
  /** Campaigns per page the mock caps at, below the page size asked for, to exercise paging. */
  pageCap?: number;
  /** How many of the next API calls answer 429. */
  rateLimited?: number;
  /** How many of the next API calls answer 503. */
  unavailable?: number;
}

export interface PinterestAdsMock {
  oauth: DocMock;
  api: DocMock;
  fetch: DocMockFetch;
  readonly refreshes: number;
  /** The path and query of every API read, in order. */
  readonly reads: { path: string; query: URLSearchParams }[];
  /** How many writes were asked for. */
  readonly writes: number;
  revokeAccessTokens(): void;
}

const pinError = (status: number, code: number, message: string): DocMockResponse => ({ status, body: { code, message } });
const bookmarkOf = (key: string, offset: number) => Buffer.from(`${createHash("sha256").update(key).digest("hex").slice(0, 8)}:${offset}`).toString("base64url");
const dayMs = (d: string | null) => (d !== null && /^\d{4}-\d{2}-\d{2}$/.test(d) ? Date.parse(`${d}T00:00:00Z`) : Number.NaN);

export function pinterestAdsDocMock(data: PinterestAdsMockData): PinterestAdsMock {
  let refreshes = 0;
  let issued = 0;
  let writes = 0;
  const access = new Set<string>();
  const reads: { path: string; query: URLSearchParams }[] = [];
  const scopes = () => data.scopes ?? ["ads:read"];

  const oauth = checkDocMock({
    integration: "pinterest_ads",
    baseUrl: `${API}/oauth`,
    source: { url: SPEC, title: "Pinterest REST API v5 OpenAPI description", retrievedOn: "2026-12-21", version: "v5.32.0" },
    auth: "basic",
    assumptions: ["A refresh answers access_token, expires_in, scope and a new continuous refresh_token", "scope lists the connection's scopes, separated by commas", "A refresh token that was replaced or revoked answers 400"],
    routes: [
      {
        method: "POST",
        path: "/token",
        documentedAt: SPEC,
        respond(request) {
          refreshes++;
          const form = new URLSearchParams(request.body);
          if (request.headers.get("authorization") !== `Basic ${Buffer.from(`${data.clientId}:${data.clientSecret}`).toString("base64")}`) return pinError(401, 2, "Authentication failed.");
          if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== data.refreshToken) return pinError(400, 1, "Invalid refresh token.");
          const token = `pina_ADS${++issued}`;
          access.add(token);
          data.refreshToken = `pinr_ADS${issued}`;
          return { status: 200, body: { access_token: token, token_type: "bearer", expires_in: 2_592_000, scope: scopes().join(","), refresh_token: data.refreshToken, refresh_token_expires_in: 5_184_000, response_type: "refresh_token" } };
        },
      },
    ],
  });

  /** Checks shared by every API call: the token, its scopes, the account and the limits. */
  function denied(request: { headers: Headers }, params: Record<string, string>, needs: string): DocMockResponse | null {
    if (!access.has(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "")) return pinError(401, 2, "Authentication failed.");
    if (!scopes().includes(needs)) return pinError(403, 29, "You are not permitted to access that resource.");
    if (data.rateLimited) {
      data.rateLimited--;
      return pinError(429, 8, "You have exceeded your rate limit. Try again later.");
    }
    if (data.unavailable) {
      data.unavailable--;
      return pinError(503, 3, "Service unavailable.");
    }
    if (params.ad_account_id !== data.adAccountId) return pinError(404, 2, "AdAccount not found.");
    return null;
  }

  const campaigns = () => data.campaigns ?? [...PINTEREST_ADS_MOCK_CAMPAIGNS];
  const write = (request: { headers: Headers }, params: Record<string, string>): DocMockResponse => {
    writes++;
    return denied(request, params, "ads:write") ?? { status: 200, body: { items: [] } };
  };

  const api = checkDocMock({
    integration: "pinterest_ads",
    baseUrl: API,
    source: { url: SPEC, title: "Pinterest REST API v5 OpenAPI description", retrievedOn: "2026-12-21", version: "v5.32.0" },
    auth: "bearer",
    assumptions: [
      "Analytics answer only the campaign days that have figures, ordered by campaign and day",
      "A campaign id the account doesn't hold is left out of the analytics, not turned down",
      "Analytics days are UTC without reporting_timezone",
      "A bookmark is good only for the list it came from",
    ],
    routes: [
      {
        method: "GET",
        path: "/ad_accounts/{ad_account_id}",
        documentedAt: SPEC,
        respond(request, params) {
          const no = denied(request, params, "ads:read");
          if (no) return no;
          reads.push({ path: "/ad_accounts/{id}", query: new URL(request.url).searchParams });
          return { status: 200, body: { id: data.adAccountId, name: "Test Jewelers ads", currency: data.currency ?? "USD", country: "US", time_zone: "America/New_York", permissions: ["ANALYST"] } };
        },
      },
      {
        method: "GET",
        path: "/ad_accounts/{ad_account_id}/campaigns",
        documentedAt: SPEC,
        respond(request, params) {
          const no = denied(request, params, "ads:read");
          if (no) return no;
          const q = new URL(request.url).searchParams;
          reads.push({ path: "/ad_accounts/{id}/campaigns", query: q });
          const size = Number(q.get("page_size") ?? 25);
          if (!Number.isInteger(size) || size < 1 || size > 250) return pinError(400, 1, "Invalid parameters.");
          const statuses = q.getAll("entity_statuses");
          if (!statuses.every((s) => STATUSES.includes(s))) return pinError(400, 1, "Invalid parameters.");
          const wanted = statuses.length ? statuses : ["ACTIVE", "PAUSED"];
          const order = q.get("order") ?? "ASCENDING";
          if (order !== "ASCENDING" && order !== "DESCENDING") return pinError(400, 1, "Invalid parameters.");
          const list = campaigns()
            .filter((c) => wanted.includes(c.status))
            .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1) * (order === "ASCENDING" ? 1 : -1));
          const key = [...q.entries()].filter(([k]) => k !== "bookmark").join("&");
          let offset = 0;
          const bookmark = q.get("bookmark");
          if (bookmark !== null) {
            const parts = Buffer.from(bookmark, "base64url").toString().split(":");
            if (parts.length !== 2 || bookmark !== bookmarkOf(key, Number(parts[1]))) return pinError(400, 1, "Invalid bookmark.");
            offset = Number(parts[1]);
          }
          const take = Math.min(size, data.pageCap ?? size);
          const items = list.slice(offset, offset + take).map((c) => ({ ...c, ad_account_id: data.adAccountId, daily_spend_cap: 50_000_000 }));
          return { status: 200, body: { items, bookmark: offset + take < list.length ? bookmarkOf(key, offset + take) : null } };
        },
      },
      {
        method: "GET",
        path: "/ad_accounts/{ad_account_id}/campaigns/analytics",
        documentedAt: GUIDE,
        respond(request, params) {
          const no = denied(request, params, "ads:read");
          if (no) return no;
          const q = new URL(request.url).searchParams;
          reads.push({ path: "/ad_accounts/{id}/campaigns/analytics", query: q });
          const start = dayMs(q.get("start_date"));
          const end = dayMs(q.get("end_date"));
          const today = dayMs(data.today);
          if (Number.isNaN(start) || Number.isNaN(end) || end < start) return pinError(400, 1, "Invalid parameters.");
          if (start < today - 90 * DAY_MS) return pinError(400, 1, "Parameter 'start_date' cannot be more than 90 days back from today.");
          if (end - start > 90 * DAY_MS) return pinError(400, 1, "Parameter 'end_date' cannot be more than 90 days past start_date.");
          const ids = q.getAll("campaign_ids");
          if (ids.length < 1 || ids.length > 250 || !ids.every((id) => /^\d{1,18}$/.test(id))) return pinError(400, 1, "Invalid parameters.");
          if (q.getAll("columns").length !== 1) return pinError(400, 1, "Invalid parameters.");
          const columns = (q.get("columns") ?? "").split(",");
          if (!columns.every((c) => (PINTEREST_ADS_MOCK_COLUMNS as readonly string[]).includes(c))) return pinError(400, 1, "Invalid parameters.");
          const granularity = q.get("granularity");
          if (granularity !== "DAY") return pinError(400, 1, granularity === null ? "Missing granularity." : "The mock answers granularity DAY only.");
          for (const k of ["click_window_days", "engagement_window_days", "view_window_days"]) if (q.has(k) && !WINDOWS.includes(q.get(k)!)) return pinError(400, 1, "Invalid parameters.");
          const report = q.get("conversion_report_time");
          if (report !== null && report !== "TIME_OF_AD_ACTION" && report !== "TIME_OF_CONVERSION") return pinError(400, 1, "Invalid parameters.");
          const held = new Set(campaigns().map((c) => c.id));
          const rows = (data.rows ?? [])
            .filter((r) => ids.includes(r.campaignId) && held.has(r.campaignId) && dayMs(r.date) >= start && dayMs(r.date) <= end)
            .sort((a, b) => a.campaignId.localeCompare(b.campaignId) || a.date.localeCompare(b.date));
          const name = (id: string) => campaigns().find((c) => c.id === id)?.name;
          return {
            status: 200,
            body: rows.map((r) => ({ CAMPAIGN_ID: r.campaignId, DATE: r.date, ...Object.fromEntries(columns.map((c) => [c, c === "CAMPAIGN_NAME" ? name(r.campaignId) : (r.metrics[c] ?? 0)])) })),
          };
        },
      },
      { method: "POST", path: "/ad_accounts/{ad_account_id}/campaigns", documentedAt: SPEC, respond: write },
      { method: "PATCH", path: "/ad_accounts/{ad_account_id}/campaigns", documentedAt: SPEC, respond: write },
    ],
  });

  const mocks = [
    { base: `${API}/oauth`, fetch: docMockFetch(oauth) },
    { base: API, fetch: docMockFetch(api) },
  ];
  const calls: { method: string; url: string }[] = [];
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // Routed by exact origin and path, so a look-alike host goes to the API mock and is turned down there.
      const target = mocks.find((m) => url.origin === new URL(m.base).origin && url.pathname.startsWith(new URL(m.base).pathname)) ?? mocks[1]!;
      const response = await target.fetch(input, init);
      calls.push(...target.fetch.calls.slice(-1));
      return response;
    },
    { calls },
  );

  return {
    oauth,
    api,
    fetch,
    get refreshes() {
      return refreshes;
    },
    reads,
    get writes() {
      return writes;
    },
    revokeAccessTokens: () => access.clear(),
  };
}

export default {
  integration: "pinterest_ads",
  covers: "Pinterest's API v5 ad account, campaign list and campaign analytics with its OAuth refresh, enforcing the client credentials, ads:read, the one ad account, the 90-day analytics window, 250 campaigns a read, columns, granularity, attribution windows, page sizes and bookmarks tied to their list",
  watchPages: [SPEC, GUIDE],
  docMocks: () => {
    const mock = pinterestAdsDocMock({ clientId: "", clientSecret: "", refreshToken: "", adAccountId: "1", today: "2026-12-21" });
    return [mock.oauth, mock.api];
  },
} satisfies DocMockModule;
