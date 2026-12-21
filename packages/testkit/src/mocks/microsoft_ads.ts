import { createHash } from "node:crypto";
import { fixtureBuilder } from "../fixtures.js";
import { checkDocMock, docMockFetch, type DocMock, type DocMockFetch, type DocMockModule, type DocMockResponse } from "../doc-mock.js";
import { syntheticZip } from "../office.js";

/**
 * Microsoft Advertising's Reporting service (Bing Ads API v13, REST) and the
 * Microsoft identity platform's token refresh, built from Microsoft's
 * reference and guides. Data is synthetic.
 *
 * Docs facts the mock relies on:
 * - Refresh: POST login.microsoftonline.com/common/oauth2/v2.0/token with
 *   client_id, client_secret (a web app), grant_type=refresh_token,
 *   refresh_token and scope https://ads.microsoft.com/msads.manage (with
 *   offline_access); answers access_token, refresh_token and expires_in. A
 *   refresh token that lapsed answers invalid_grant.
 * - GenerateReport/Submit takes the Authorization (Bearer), DeveloperToken,
 *   CustomerId and CustomerAccountId headers and a ReportRequest whose Type
 *   names the report (CampaignPerformanceReportRequest), with Aggregation,
 *   Columns (TimePeriod among them for anything but Summary), Scope
 *   (AccountIds), Time (CustomDateRangeStart and CustomDateRangeEnd as Day,
 *   Month and Year, or PredefinedTime, never both, and ReportTimeZone),
 *   Format, ExcludeColumnHeaders, ExcludeReportHeader, ExcludeReportFooter
 *   and ReturnOnlyCompleteData, which can't be true for a range that holds
 *   today (code 2004). It answers ReportRequestId.
 * - GenerateReport/Poll takes ReportRequestId and answers
 *   ReportRequestStatus: Status Pending, Success or Error, and on Success a
 *   ReportDownloadUrl, which is nil when the report has no rows. The URL's
 *   domain may change; the file is a zip archive.
 * - A daily report's TimePeriod is yyyy-mm-dd.
 * - Code 105 is credentials wrong for the environment, 106 a user without
 *   access to the account, 117 CallRateExceeded (wait 60 seconds).
 */
const TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0";
const API = "https://reporting.api.bingads.microsoft.com/Reporting/v13";
/** Where the mock's report files are served: Microsoft says not to depend on the domain, so it is a test one. */
export const MICROSOFT_ADS_MOCK_DOWNLOAD = "https://reports-download.example.test/report";
const DOCS = {
  tokens: "https://learn.microsoft.com/en-us/advertising/guides/authentication-oauth-get-tokens?view=bingads-13",
  submit: "https://learn.microsoft.com/en-us/advertising/reporting-service/submitgeneratereport",
  poll: "https://learn.microsoft.com/en-us/advertising/reporting-service/pollgeneratereport?view=bingads-13",
  download: "https://learn.microsoft.com/en-us/advertising/reporting-service/reportrequeststatus?view=bingads-13",
} as const;
export const MICROSOFT_ADS_DOC_PAGES = DOCS;
const SCOPE = "https://ads.microsoft.com/msads.manage";
const KNOWN_COLUMNS = ["TimePeriod", "AccountId", "AccountName", "CampaignId", "CampaignName", "CampaignStatus", "CurrencyCode", "Impressions", "Clicks", "Spend", "ConversionsQualified", "Conversions", "Revenue", "AllRevenue"];
const AGGREGATIONS = ["Summary", "Hourly", "Daily", "Weekly", "Monthly", "Yearly", "HourOfDay", "DayOfWeek", "WeeklyStartingMonday"];

/** A day of one campaign's figures, written as the report writes them. */
export interface MicrosoftAdsMockRow {
  date: string;
  campaignId: string;
  values: Record<string, string>;
}

const CAMPAIGNS = [
  ["804000001", "Test bridal search", "Active"],
  ["804000002", "Test brand terms", "Paused"],
] as const;

/** Day n after 2026-10-01, alternating two campaigns. */
export const microsoftAdsRow = fixtureBuilder<MicrosoftAdsMockRow>((n) => {
  const [campaignId, name, status] = CAMPAIGNS[(n - 1) % CAMPAIGNS.length]!;
  return {
    date: new Date(Date.parse("2026-10-01T00:00:00Z") + Math.floor((n - 1) / CAMPAIGNS.length) * 86_400_000).toISOString().slice(0, 10),
    campaignId,
    values: { CampaignName: name, CampaignStatus: status, CurrencyCode: "USD", Impressions: String(800 * n), Clicks: String(25 * n), Spend: `${11 * n}.50`, ConversionsQualified: n % 2 ? "1.00" : "0.00", Revenue: n % 2 ? "640.00" : "0.00" },
  };
});

export interface MicrosoftAdsMockData {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  developerToken: string;
  customerId: string;
  accountId: string;
  /** The day the mock takes as today, YYYY-MM-DD. */
  today: string;
  rows?: MicrosoftAdsMockRow[];
  /** Polls that answer Pending before a report is ready. */
  pendingPolls?: number;
  /** The next reports answer Error. */
  failReports?: number;
  /** How many of the next Reporting calls answer code 117. */
  rateLimited?: number;
  /** Scope the token answer says it holds; msads.manage unless given. */
  scope?: string;
  /** Answer a new refresh token on each refresh. */
  rotate?: boolean;
}

export interface MicrosoftAdsMock {
  oauth: DocMock;
  api: DocMock;
  files: DocMock;
  fetch: DocMockFetch;
  readonly refreshes: number;
  /** Every report submitted: its request. */
  readonly submitted: Record<string, unknown>[];
  /** How many polls were answered. */
  readonly polls: number;
  /** Each download: whether it carried any credential header. */
  readonly downloads: { credentials: boolean }[];
  revokeAccessTokens(): void;
}

const fault = (status: number, code: number, errorCode: string, message: string): DocMockResponse => ({
  status,
  body: { TrackingId: "00000000-0000-0000-0000-00000000test", Type: "ApiFaultDetail", OperationErrors: [{ Code: code, ErrorCode: errorCode, Message: message }], BatchErrors: [] },
});
const dayOf = (d: unknown): string | null => {
  const o = (d ?? {}) as Record<string, unknown>;
  if (![o.Day, o.Month, o.Year].every((n) => Number.isInteger(n))) return null;
  const s = `${String(o.Year).padStart(4, "0")}-${String(o.Month).padStart(2, "0")}-${String(o.Day).padStart(2, "0")}`;
  return new Date(Date.parse(`${s}T00:00:00Z`)).toISOString().slice(0, 10) === s ? s : null;
};
const quote = (v: string) => `"${v.split('"').join('""')}"`;

export function microsoftAdsDocMock(data: MicrosoftAdsMockData): MicrosoftAdsMock {
  let refreshes = 0;
  let issued = 0;
  let polls = 0;
  let pending = 0;
  let failing = data.failReports ?? 0;
  const access = new Set<string>();
  const submitted: Record<string, unknown>[] = [];
  const downloads: { credentials: boolean }[] = [];
  const reports = new Map<string, { file: Uint8Array | null; polls: number; failed: boolean }>();

  const oauth = checkDocMock({
    integration: "microsoft_ads",
    baseUrl: TOKEN_URL,
    source: { url: DOCS.tokens, title: "Microsoft Advertising: Request access and refresh tokens", retrievedOn: "2026-12-21", version: "v13" },
    assumptions: ["The token answer's scope names msads.manage as https://ads.microsoft.com/msads.manage", "A new refresh token comes back on a refresh only sometimes"],
    routes: [
      {
        method: "POST",
        path: "/token",
        documentedAt: DOCS.tokens,
        respond(request) {
          refreshes++;
          const form = new URLSearchParams(request.body);
          if (form.get("client_id") !== data.clientId || form.get("client_secret") !== data.clientSecret) return { status: 401, body: { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." } };
          if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== data.refreshToken) return { status: 400, body: { error: "invalid_grant", error_description: "The user could not be authenticated or the grant is expired." } };
          if (!(form.get("scope") ?? "").split(" ").includes(SCOPE)) return { status: 400, body: { error: "invalid_scope", error_description: "The provided value for the input parameter 'scope' is not valid." } };
          const token = `msads_AT_${++issued}`;
          access.add(token);
          if (data.rotate) data.refreshToken = `msads_RT_${issued}`;
          return { status: 200, body: { token_type: "Bearer", scope: data.scope ?? SCOPE, expires_in: 3599, ext_expires_in: 3599, access_token: token, ...(data.rotate ? { refresh_token: data.refreshToken } : {}) } };
        },
      },
    ],
  });

  /** The credential headers on a Reporting call, or the fault Microsoft gives. */
  function denied(request: { headers: Headers }): DocMockResponse | null {
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (!access.has(bearer) || request.headers.get("developertoken") !== data.developerToken) return fault(401, 105, "InvalidCredentials", "Authentication failed. Either supplied credentials are invalid or the account is inactive.");
    if (request.headers.get("customerid") !== data.customerId || request.headers.get("customeraccountid") !== data.accountId) return fault(403, 106, "UserIsNotAuthorized", "The user does not represent a authorized developer.");
    if (data.rateLimited) {
      data.rateLimited--;
      return fault(429, 117, "CallRateExceeded", "You have exceeded the number of calls that you are allowed to make in a minute.");
    }
    return null;
  }

  function file(columns: string[], start: string, end: string): Uint8Array | null {
    const rows = (data.rows ?? []).filter((r) => r.date >= start && r.date <= end).sort((a, b) => a.date.localeCompare(b.date) || a.campaignId.localeCompare(b.campaignId));
    if (!rows.length) return null;
    const value = (r: MicrosoftAdsMockRow, c: string) => (c === "TimePeriod" ? r.date : c === "AccountId" ? data.accountId : c === "CampaignId" ? r.campaignId : (r.values[c] ?? ""));
    const csv = [columns.map(quote).join(","), ...rows.map((r) => columns.map((c) => quote(value(r, c))).join(","))].join("\r\n");
    return syntheticZip([{ name: `${createHash("sha256").update(csv).digest("hex").slice(0, 12)}.csv`, data: `\ufeff${csv}\r\n` }]);
  }

  const api = checkDocMock({
    integration: "microsoft_ads",
    baseUrl: API,
    source: { url: DOCS.submit, title: "Microsoft Advertising Reporting: SubmitGenerateReport", retrievedOn: "2026-12-21", version: "v13" },
    auth: "bearer",
    assumptions: [
      "REST errors answer an ApiFaultDetail with OperationErrors, each with a numeric Code",
      "Credentials wrong for the environment answer HTTP 401, a user without access 403, and a rate limit 429",
      "The report file holds one CSV, with a byte-order mark, every value quoted",
      "Rows list by day, then campaign",
    ],
    routes: [
      {
        method: "POST",
        path: "/GenerateReport/Submit",
        documentedAt: DOCS.submit,
        respond(request) {
          const no = denied(request);
          if (no) return no;
          let body: Record<string, unknown>;
          try {
            body = JSON.parse(request.body) as Record<string, unknown>;
          } catch {
            return fault(400, 100, "NullRequest", "The request message is null.");
          }
          const r = (body.ReportRequest ?? null) as Record<string, unknown> | null;
          if (!r) return fault(400, 100, "NullRequest", "The request message is null.");
          submitted.push(r);
          if (r.Type !== "CampaignPerformanceReportRequest") return fault(400, 2001, "InvalidReportType", "The report request type is not valid.");
          if (!AGGREGATIONS.includes(r.Aggregation as string)) return fault(400, 2005, "InvalidAggregation", "The aggregation is not valid.");
          const columns = r.Columns;
          if (!Array.isArray(columns) || !columns.length || !columns.every((c) => KNOWN_COLUMNS.includes(c as string))) return fault(400, 2007, "InvalidColumns", "The report columns are not valid.");
          if (r.Aggregation !== "Summary" && !columns.includes("TimePeriod")) return fault(400, 2008, "TimePeriodColumnMissing", "The TimePeriod column is required.");
          if (r.Format !== undefined && r.Format !== "Csv" && r.Format !== "Tsv") return fault(400, 2009, "InvalidFormat", "The report format is not valid.");
          const ids = ((r.Scope ?? {}) as Record<string, unknown>).AccountIds;
          if (!Array.isArray(ids) || ids.length !== 1 || String(ids[0]) !== data.accountId) return fault(400, 2010, "InvalidAccountIds", "The account identifiers in the scope are not valid.");
          const time = (r.Time ?? {}) as Record<string, unknown>;
          const start = dayOf(time.CustomDateRangeStart);
          const end = dayOf(time.CustomDateRangeEnd);
          if (time.PredefinedTime !== undefined && (start || end)) return fault(400, 2012, "InvalidTime", "Specify a custom date range or a predefined time, not both.");
          if (!start || !end || end < start) return fault(400, 2012, "InvalidCustomDateRange", "The custom date range is not valid.");
          if (r.ReturnOnlyCompleteData === true && end >= data.today) return fault(400, 2004, "NoCompleteDataAvaliable", "The report data is not complete for the requested time.");
          const zone = time.ReportTimeZone;
          if (zone !== undefined && (typeof zone !== "string" || !/^[A-Za-z]{4,60}$/.test(zone))) return fault(400, 2013, "InvalidReportTimeZone", "The report time zone is not valid.");
          const id = `${submitted.length}${createHash("sha256").update(request.body).digest("hex").slice(0, 10)}`;
          const failed = failing > 0;
          if (failed) failing--;
          reports.set(id, { file: file(columns as string[], start, end), polls: 0, failed });
          pending = data.pendingPolls ?? 0;
          return { status: 200, body: { ReportRequestId: id } };
        },
      },
      {
        method: "POST",
        path: "/GenerateReport/Poll",
        documentedAt: DOCS.poll,
        respond(request) {
          const no = denied(request);
          if (no) return no;
          polls++;
          const id = (JSON.parse(request.body || "{}") as { ReportRequestId?: unknown }).ReportRequestId;
          const report = typeof id === "string" ? reports.get(id) : undefined;
          if (!report) return fault(400, 2003, "InvalidReportId", "The report request identifier is not valid.");
          if (pending > 0) {
            pending--;
            return { status: 200, body: { ReportRequestStatus: { ReportDownloadUrl: null, Status: "Pending" } } };
          }
          if (report.failed) return { status: 200, body: { ReportRequestStatus: { ReportDownloadUrl: null, Status: "Error" } } };
          return { status: 200, body: { ReportRequestStatus: { ReportDownloadUrl: report.file ? `${MICROSOFT_ADS_MOCK_DOWNLOAD}/${id}.zip?sv=test&sig=synthetic` : null, Status: "Success" } } };
        },
      },
    ],
  });

  const files = checkDocMock({
    integration: "microsoft_ads",
    baseUrl: MICROSOFT_ADS_MOCK_DOWNLOAD,
    source: { url: DOCS.download, title: "Microsoft Advertising Reporting: ReportRequestStatus", retrievedOn: "2026-12-21", version: "v13" },
    assumptions: ["The download needs no credentials: the URL is signed"],
    routes: [
      {
        method: "GET",
        path: "/{file}",
        documentedAt: DOCS.download,
        respond(request, params) {
          downloads.push({ credentials: ["authorization", "developertoken", "customerid", "customeraccountid"].some((h) => request.headers.has(h)) });
          const report = reports.get(params.file!.replace(/\.zip$/, ""));
          if (!report?.file || request.url.searchParams.get("sig") !== "synthetic") return { status: 403, text: "AuthenticationFailed", headers: { "content-type": "application/xml" } };
          return { status: 200, bytes: report.file, headers: { "content-type": "application/x-zip-compressed" } };
        },
      },
    ],
  });

  const mocks = [
    { base: TOKEN_URL, fetch: docMockFetch(oauth) },
    { base: API, fetch: docMockFetch(api) },
    { base: MICROSOFT_ADS_MOCK_DOWNLOAD, fetch: docMockFetch(files) },
  ];
  const calls: { method: string; url: string }[] = [];
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      // Routed by exact origin and path, so a look-alike host goes to the Reporting mock and is turned down there.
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
    files,
    fetch,
    get refreshes() {
      return refreshes;
    },
    submitted,
    get polls() {
      return polls;
    },
    downloads,
    revokeAccessTokens: () => access.clear(),
  };
}

export default {
  integration: "microsoft_ads",
  covers: "Microsoft Advertising's Reporting service (Bing Ads API v13, REST) report submit, poll and download with the Microsoft identity platform's token refresh, enforcing the client credentials, the scope, the developer token, customer and account headers, the report type, columns, scope, custom range, complete-data rule and the zip file",
  watchPages: [DOCS.tokens, DOCS.submit, DOCS.poll, DOCS.download],
  docMocks: () => {
    const mock = microsoftAdsDocMock({ clientId: "", clientSecret: "", refreshToken: "", developerToken: "", customerId: "1", accountId: "1", today: "2026-12-21" });
    return [mock.oauth, mock.api, mock.files];
  },
} satisfies DocMockModule;
