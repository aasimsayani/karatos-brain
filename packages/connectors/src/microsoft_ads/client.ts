import { parseCsv } from "../files/csv.js";
import { openZip, ZipError } from "../files/zip.js";
import type { QuickBooksTokenStore } from "../quickbooks/client.js";

/**
 * A small client for Microsoft Advertising's Reporting service (Bing Ads
 * API v13, REST), for one ad account's campaign performance by day.
 *
 * Microsoft offers one scope for the API, msads.manage, and it can change
 * campaigns, so the scope alone can't keep the connection read-only. The
 * client does instead: it sends only three kinds of request, each built
 * from one fixed report for the one account in the settings: submit the
 * report (GenerateReport/Submit), poll it (GenerateReport/Poll) and download
 * the zip file the poll points to, plus the OAuth token refresh. It never
 * calls the Campaign Management, Bulk or Customer Management services. The
 * setup guide asks for a user with the Viewer role, which Microsoft
 * documents as read-only, so Microsoft itself would turn down a change if
 * one were ever sent.
 *
 * The report is campaign totals by day (spend, impressions, clicks,
 * conversions, revenue), so nothing here names a person. Campaign names are
 * cut short, and one holding an @ is dropped.
 *
 * The access token, the developer token and the ids go in headers, never in
 * a URL. The download URL is signed by Microsoft and on a host Microsoft
 * says may change, so nothing of the store's goes to it: no header but
 * accept, and only over https.
 */

/** Microsoft identity platform's token endpoint for work, school and personal accounts. */
export const MICROSOFT_ADS_TOKEN_URL = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
/** The Bing Ads API's only scope. It can read and change an account; the client only reads. */
export const MICROSOFT_ADS_SCOPE = "https://ads.microsoft.com/msads.manage";
/** The same scope, as the Microsoft Advertising app's id names it. */
export const MICROSOFT_ADS_SCOPE_BY_APP_ID = "d42ffc93-c136-491d-b4fd-6f18168c68fd/msads.manage";
/** Scopes a token may hold besides msads.manage: a refresh token and sign-in. */
export const MICROSOFT_ADS_IDENTITY_SCOPES = ["offline_access", "openid", "profile", "email"] as const;

export const MICROSOFT_ADS_HOSTS = {
  production: "https://reporting.api.bingads.microsoft.com/Reporting/v13",
  sandbox: "https://reporting.api.sandbox.bingads.microsoft.com/Reporting/v13",
} as const;
export type MicrosoftAdsEnvironment = keyof typeof MICROSOFT_ADS_HOSTS;

/** Longest date range one report covers, so a report stays small and a resumed sync repeats little. */
export const MICROSOFT_ADS_MAX_RANGE_DAYS = 31;

/** The one report the connector reads: each campaign's figures by day. */
export const MICROSOFT_ADS_COLUMNS = ["TimePeriod", "AccountId", "CampaignId", "CampaignName", "CampaignStatus", "CurrencyCode", "Impressions", "Clicks", "Spend", "ConversionsQualified", "Revenue"] as const;

/** Microsoft's report time zones (ReportTimeZone). Without one, Microsoft reports in PacificTimeUSCanadaTijuana. */
export const MICROSOFT_ADS_TIME_ZONES: readonly string[] = [
  "Nukualofa", "FijiKamchatkaMarshallIsland", "AucklandWellington", "MagadanSolomonIslandNewCaledonia", "Vladivostok", "Hobart", "GuamPortMoresby", "CanberraMelbourneSydney", "Brisbane", "Darwin", "Adelaide", "Yakutsk", "Seoul",
  "OsakaSapporoTokyo", "Taipei", "Perth", "KualaLumpurSingapore", "IrkutskUlaanBataar", "BeijingChongqingHongKongUrumqi", "Krasnoyarsk", "BangkokHanoiJakarta", "Rangoon", "SriJayawardenepura", "AstanaDhaka", "AlmatyNovosibirsk",
  "Kathmandu", "ChennaiKolkataMumbaiNewDelhi", "IslandamabadKarachiTashkent", "Ekaterinburg", "Kabul", "BakuTbilisiYerevan", "AbuDhabiMuscat", "Tehran", "Nairobi", "MoscowStPetersburgVolgograd", "KuwaitRiyadh", "Baghdad", "Jerusalem",
  "HelsinkiKyivRigaSofiaTallinnVilnius", "HararePretoria", "Cairo", "Bucharest", "AthensIslandanbulMinsk", "WestCentralAfrica", "SarajevoSkopjeWarsawZagreb", "BrusselsCopenhagenMadridParis", "BelgradeBratislavaBudapestLjubljanaPrague",
  "AmsterdamBerlinBernRomeStockholmVienna", "CasablancaMonrovia", "GreenwichMeanTimeDublinEdinburghLisbonLondon", "Azores", "CapeVerdeIsland", "MidAtlantic", "Brasilia", "BuenosAiresGeorgetown", "Greenland", "Newfoundland",
  "AtlanticTimeCanada", "CaracasLaPaz", "Santiago", "BogotaLimaQuito", "EasternTimeUSCanada", "IndianaEast", "CentralAmerica", "CentralTimeUSCanada", "GuadalajaraMexicoCityMonterrey", "Saskatchewan", "Arizona", "ChihuahuaLaPazMazatlan",
  "MountainTimeUSCanada", "PacificTimeUSCanadaTijuana", "Alaska", "Hawaii", "MidwayIslandandSamoa", "InternationalDateLineWest",
];
export const MICROSOFT_ADS_DEFAULT_TIME_ZONE = "PacificTimeUSCanadaTijuana";

/** Codes Microsoft gives for credentials that are wrong for the environment, or a user without access to the account. */
export const MICROSOFT_ADS_CREDENTIAL_CODES: readonly number[] = [105, 106];
/** The code Microsoft gives when a request is rate-limited (CallRateExceeded); it asks for a 60-second wait. */
export const MICROSOFT_ADS_RATE_LIMIT_CODE = 117;

/** Waits between polls of a report, in milliseconds; past the last, the next sync asks again. */
export const MICROSOFT_ADS_POLL_WAITS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15_000, 15_000, 15_000, 30_000, 30_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000];
/** The most bytes a downloaded report may have. */
export const MICROSOFT_ADS_MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;

export type MicrosoftAdsTokenStore = QuickBooksTokenStore;

export interface MicrosoftAdsRange {
  /** First day, YYYY-MM-DD, in the report's time zone. */
  start: string;
  /** Last day, inclusive. */
  end: string;
}

export interface MicrosoftAdsClientOptions {
  /** The Microsoft Entra app's Application (client) ID (MICROSOFT_ADS_CLIENT_ID). */
  clientId: string;
  /** The app's client secret (MICROSOFT_ADS_CLIENT_SECRET): a web app, so a refresh token works from any host. */
  clientSecret: string;
  /** Holds the refresh token, which Microsoft may replace on a refresh. */
  tokens: MicrosoftAdsTokenStore;
  /** The developer token (MICROSOFT_ADS_DEVELOPER_TOKEN). */
  developerToken: string;
  /** The manager account (customer) the user works from, digits (MICROSOFT_ADS_CUSTOMER_ID). */
  customerId: string;
  /** The ad account read, digits: its identifier, not its account number (MICROSOFT_ADS_ACCOUNT_ID). */
  accountId: string;
  /** production (the default) or sandbox (MICROSOFT_ADS_ENVIRONMENT). */
  environment?: string | undefined;
  /** The report's time zone, one of MICROSOFT_ADS_TIME_ZONES (MICROSOFT_ADS_REPORT_TIME_ZONE). */
  reportTimeZone?: string | undefined;
  fetch?: typeof globalThis.fetch;
  /** Waits before retrying and between polls; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Times a rate-limited or failed request is retried here before the error goes to runSync. */
  retries?: number;
  /** Waits between polls; MICROSOFT_ADS_POLL_WAITS_MS unless given. */
  pollWaitsMs?: readonly number[];
  /** Milliseconds since the epoch; replaced in tests. */
  clock?: () => number;
}

export class MicrosoftAdsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MicrosoftAdsConfigError";
  }
}

/** Microsoft answered with an error. `code` is the numeric code in its answer, when it gives one. */
export class MicrosoftAdsApiError extends Error {
  readonly status: number;
  readonly code: number | undefined;

  constructor(message: string, status: number, code?: number) {
    super(message);
    this.name = "MicrosoftAdsApiError";
    this.status = status;
    this.code = code;
  }
}

export interface MicrosoftAdsReport {
  /** The report's rows, each by column name, as text. */
  rows: Record<string, string>[];
}

export interface MicrosoftAdsClient {
  readonly accountId: string;
  readonly baseUrl: string;
  /** Submits the fixed report for a checked range, polls it and reads the file. */
  report(range: MicrosoftAdsRange): Promise<MicrosoftAdsReport>;
}

const ID = /^\d{1,19}$/;
/** Printable, no spaces, as each goes in a header. */
const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;
const REPORT_ID = /^[\x21-\x7e]{1,40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const ACCESS_RENEW_EARLY_MS = 2 * 60_000;
const MAX_WAIT_MS = 64_000;
const RATE_LIMIT_WAIT_MS = 60_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A YYYY-MM-DD day as epoch milliseconds, or NaN when it isn't a real day. */
export function microsoftAdsDayMs(value: unknown): number {
  if (typeof value !== "string" || !DAY.test(value)) return Number.NaN;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : Number.NaN;
}

const dateOf = (day: string) => ({ Day: Number(day.slice(8, 10)), Month: Number(day.slice(5, 7)), Year: Number(day.slice(0, 4)) });

/**
 * The GenerateReport/Submit body for one range, or a MicrosoftAdsConfigError
 * before anything is sent. This is the allowlist: the campaign performance
 * report by day with the fixed columns, for the one account, over a checked
 * range of at most MICROSOFT_ADS_MAX_RANGE_DAYS, as CSV with the column
 * names and without Microsoft's header and footer lines.
 */
export function microsoftAdsReportBody(accountId: string, range: MicrosoftAdsRange, timeZone = MICROSOFT_ADS_DEFAULT_TIME_ZONE): { ReportRequest: Record<string, unknown> } {
  const extra = Object.keys(range ?? {}).filter((k) => !["start", "end"].includes(k));
  if (extra.length) throw new MicrosoftAdsConfigError(`the report doesn't take ${extra.slice(0, 3).join(", ")}`);
  const start = microsoftAdsDayMs(range.start);
  const end = microsoftAdsDayMs(range.end);
  if (Number.isNaN(start) || Number.isNaN(end)) throw new MicrosoftAdsConfigError("start and end must be days as YYYY-MM-DD");
  if (end < start || (end - start) / DAY_MS + 1 > MICROSOFT_ADS_MAX_RANGE_DAYS) throw new MicrosoftAdsConfigError(`a report covers 1 to ${MICROSOFT_ADS_MAX_RANGE_DAYS} days`);
  if (!MICROSOFT_ADS_TIME_ZONES.includes(timeZone)) throw new MicrosoftAdsConfigError("MICROSOFT_ADS_REPORT_TIME_ZONE must be one of Microsoft's report time zones, such as EasternTimeUSCanada");
  return {
    ReportRequest: {
      ExcludeColumnHeaders: false,
      ExcludeReportFooter: true,
      ExcludeReportHeader: true,
      Format: "Csv",
      ReportName: "KaratOS campaign performance by day",
      // Today is still running, and Microsoft won't take a complete-data report that includes it; recent days are read again.
      ReturnOnlyCompleteData: false,
      Type: "CampaignPerformanceReportRequest",
      Aggregation: "Daily",
      Columns: [...MICROSOFT_ADS_COLUMNS],
      Scope: { AccountIds: [accountId] },
      Time: { CustomDateRangeStart: dateOf(range.start), CustomDateRangeEnd: dateOf(range.end), ReportTimeZone: timeZone },
    },
  };
}

/**
 * What's wrong with the scopes a token holds, or null when it holds
 * msads.manage and, at most, the sign-in and offline scopes. Any other scope
 * is a problem, as is a token that doesn't say what it holds.
 */
export function microsoftAdsScopeProblem(scope: unknown): string | null {
  if (typeof scope !== "string" || !scope.trim()) return "Microsoft didn't say which scopes the token holds";
  const scopes = scope.slice(0, 4096).split(" ").filter(Boolean);
  const ads = [MICROSOFT_ADS_SCOPE, MICROSOFT_ADS_SCOPE_BY_APP_ID];
  const known = [...ads, ...MICROSOFT_ADS_IDENTITY_SCOPES] as readonly string[];
  const extra = scopes.filter((s) => !known.includes(s));
  if (extra.length) return `the Microsoft Advertising connection holds more than the Microsoft Advertising scope (${extra.slice(0, 5).join(", ").slice(0, 200)})`;
  // Compared whole, scope by scope: a scope is a name, not a URL to match inside.
  if (!scopes.some((s) => ads.includes(s))) return `the Microsoft Advertising connection doesn't hold ${MICROSOFT_ADS_SCOPE}`;
  return null;
}

/**
 * The first numeric error code in Microsoft's answer: an operation error's,
 * a batch error's, or the answer's own. Microsoft's messages are never put
 * in an error here, only the code, since they can describe the request.
 */
export function microsoftAdsErrorCode(body: unknown): number | undefined {
  const o = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  for (const list of [o.OperationErrors, o.BatchErrors, o.Errors]) {
    if (!Array.isArray(list)) continue;
    const code = ((list[0] ?? {}) as Record<string, unknown>).Code;
    if (typeof code === "number" && Number.isSafeInteger(code)) return code;
  }
  return typeof o.Code === "number" && Number.isSafeInteger(o.Code) ? o.Code : undefined;
}

/** Reads the downloaded file: a zip archive holding one CSV, with the column names on its first line. */
export function microsoftAdsReportRows(bytes: Uint8Array): Record<string, string>[] {
  let zip;
  try {
    zip = openZip(bytes);
  } catch (error) {
    throw new MicrosoftAdsApiError(`Microsoft's report file couldn't be read: ${error instanceof ZipError ? error.message : "not a zip archive"}`, 200);
  }
  const csvs = zip.names.filter((n) => !n.endsWith("/"));
  if (csvs.length !== 1) throw new MicrosoftAdsApiError(`Microsoft's report file holds ${csvs.length} files, not one`, 200);
  let table;
  try {
    table = parseCsv(zip.text(csvs[0]!) ?? "");
  } catch {
    // The parser's message can quote the file; this one doesn't.
    throw new MicrosoftAdsApiError("Microsoft's report isn't CSV that reads", 200);
  }
  // A file with nothing in it is a report without rows.
  if (!table.headers.length) return [];
  const missing = MICROSOFT_ADS_COLUMNS.filter((c) => !table.headers.includes(c));
  if (missing.length) throw new MicrosoftAdsApiError(`Microsoft's report lacks the columns ${missing.slice(0, 5).join(", ")}`, 200);
  return table.rows.map((r) => r.values);
}

export function microsoftAdsClient(options: MicrosoftAdsClientOptions): MicrosoftAdsClient {
  const clientId = options.clientId?.trim() ?? "";
  const clientSecret = options.clientSecret?.trim() ?? "";
  if (!CREDENTIAL.test(clientId) || !CREDENTIAL.test(clientSecret)) throw new MicrosoftAdsConfigError("set MICROSOFT_ADS_CLIENT_ID and MICROSOFT_ADS_CLIENT_SECRET");
  const developerToken = options.developerToken?.trim() ?? "";
  if (!CREDENTIAL.test(developerToken)) throw new MicrosoftAdsConfigError("set MICROSOFT_ADS_DEVELOPER_TOKEN");
  const customerId = options.customerId?.trim() ?? "";
  if (!ID.test(customerId)) throw new MicrosoftAdsConfigError("MICROSOFT_ADS_CUSTOMER_ID must be the manager account's numeric ID (cid)");
  const accountId = options.accountId?.trim() ?? "";
  if (!ID.test(accountId)) throw new MicrosoftAdsConfigError("MICROSOFT_ADS_ACCOUNT_ID must be the ad account's numeric ID (aid), not its account number");
  const environment = options.environment?.trim().toLowerCase() || "production";
  if (environment !== "production" && environment !== "sandbox") throw new MicrosoftAdsConfigError("MICROSOFT_ADS_ENVIRONMENT must be production or sandbox");
  const timeZone = options.reportTimeZone?.trim() || MICROSOFT_ADS_DEFAULT_TIME_ZONE;
  if (!MICROSOFT_ADS_TIME_ZONES.includes(timeZone)) throw new MicrosoftAdsConfigError("MICROSOFT_ADS_REPORT_TIME_ZONE must be one of Microsoft's report time zones, such as EasternTimeUSCanada");
  const baseUrl = MICROSOFT_ADS_HOSTS[environment];
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const retries = options.retries ?? 3;
  const pollWaits = options.pollWaitsMs ?? MICROSOFT_ADS_POLL_WAITS_MS;
  const clock = options.clock ?? (() => Date.now());
  let access: { token: string; expiresAt: number } | null = null;
  let refreshing: Promise<string> | null = null;

  async function refresh(): Promise<string> {
    const refreshToken = (await options.tokens.load()).trim();
    if (!refreshToken) throw new MicrosoftAdsConfigError("set MICROSOFT_ADS_REFRESH_TOKEN");
    const response = await doFetch(MICROSOFT_ADS_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: refreshToken, scope: `${MICROSOFT_ADS_SCOPE} offline_access` }).toString(),
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown; error?: unknown };
    if (!response.ok || typeof body.access_token !== "string" || !body.access_token) {
      const code = typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : undefined;
      const hint =
        code === "invalid_grant" ? "; the refresh token expired or was revoked, so connect Microsoft Advertising again" : code === "invalid_client" ? "; check MICROSOFT_ADS_CLIENT_ID and MICROSOFT_ADS_CLIENT_SECRET" : "";
      throw new MicrosoftAdsApiError(`Microsoft turned down the token refresh (HTTP ${response.status}${code ? `, ${code}` : ""})${hint}`, response.status);
    }
    // Microsoft may issue a new refresh token on a refresh; the old one is then to be discarded.
    if (typeof body.refresh_token === "string" && body.refresh_token) await options.tokens.save(body.refresh_token);
    const problem = microsoftAdsScopeProblem(body.scope);
    if (problem) throw new MicrosoftAdsConfigError(`${problem}; connect it again with only ${MICROSOFT_ADS_SCOPE} and offline_access`);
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

  /** A POST to one of the two Reporting operations, with the credentials in headers, retried while Microsoft is busy. */
  async function call(operation: "Submit" | "Poll", payload: unknown): Promise<Record<string, unknown>> {
    const url = `${baseUrl}/GenerateReport/${operation}`;
    const body = JSON.stringify(payload);
    let renewed = false;
    for (let attempt = 0; ; ) {
      const response = await doFetch(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${await accessToken()}`,
          developertoken: developerToken,
          customerid: customerId,
          customeraccountid: accountId,
        },
        body,
      });
      if (response.status === 401 && !renewed) {
        renewed = true;
        access = null;
        continue;
      }
      const answer: unknown = await response.json().catch(() => null);
      const code = microsoftAdsErrorCode(answer);
      if (code !== undefined && MICROSOFT_ADS_CREDENTIAL_CODES.includes(code)) {
        const why = code === 105 ? "the access token or developer token isn't valid for the " + environment + " environment" : `the connected user can't reach customer ${customerId} and account ${accountId}`;
        throw new MicrosoftAdsConfigError(`Microsoft Advertising turned down the ${operation.toLowerCase()} (code ${code}): ${why}`);
      }
      const limited = response.status === 429 || code === MICROSOFT_ADS_RATE_LIMIT_CODE;
      if (limited || response.status >= 500) {
        if (attempt < retries) {
          await sleep(limited ? RATE_LIMIT_WAIT_MS : Math.min(1000 * 2 ** attempt, MAX_WAIT_MS));
          attempt++;
          continue;
        }
        const what = limited ? "kept rate-limiting the sync" : "kept failing";
        throw new MicrosoftAdsApiError(`Microsoft Advertising ${what} (${code === undefined ? `HTTP ${response.status}` : `code ${code}`}); the next sync resumes from the checkpoint`, response.status, code);
      }
      if (!response.ok) throw new MicrosoftAdsApiError(`Microsoft Advertising answered HTTP ${response.status}${code === undefined ? "" : ` (code ${code})`} for the report ${operation.toLowerCase()}`, response.status, code);
      if (!answer || typeof answer !== "object" || Array.isArray(answer)) throw new MicrosoftAdsApiError(`Microsoft Advertising answered the report ${operation.toLowerCase()} without JSON`, response.status);
      return answer as Record<string, unknown>;
    }
  }

  async function download(url: string): Promise<Uint8Array> {
    for (let attempt = 0; ; attempt++) {
      // Nothing of the store's goes with it: the URL is Microsoft's signed link, valid for five minutes.
      const response = await doFetch(url, { method: "GET", headers: { accept: "application/zip, application/octet-stream" } });
      if (response.status >= 500 && attempt < retries) {
        await sleep(Math.min(1000 * 2 ** attempt, MAX_WAIT_MS));
        continue;
      }
      if (!response.ok) throw new MicrosoftAdsApiError(`Microsoft's report download answered HTTP ${response.status}; the next sync asks again`, response.status);
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MICROSOFT_ADS_MAX_DOWNLOAD_BYTES) throw new MicrosoftAdsApiError("Microsoft's report file is larger than the connector reads", response.status);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MICROSOFT_ADS_MAX_DOWNLOAD_BYTES) throw new MicrosoftAdsApiError("Microsoft's report file is larger than the connector reads", response.status);
      return bytes;
    }
  }

  return {
    accountId,
    baseUrl,
    async report(range) {
      const submitted = await call("Submit", microsoftAdsReportBody(accountId, range, timeZone));
      const id = submitted.ReportRequestId;
      if (typeof id !== "string" || !REPORT_ID.test(id)) throw new MicrosoftAdsApiError("Microsoft Advertising answered the report submit without a report request id", 200);
      for (let poll = 0; ; poll++) {
        const status = ((await call("Poll", { ReportRequestId: id })).ReportRequestStatus ?? {}) as Record<string, unknown>;
        if (status.Status === "Success") {
          // Microsoft gives no URL when the report has no rows.
          const link = status.ReportDownloadUrl;
          if (link === null || link === undefined || link === "") return { rows: [] };
          let parsed: URL | null = null;
          try {
            parsed = typeof link === "string" ? new URL(link) : null;
          } catch {
            parsed = null;
          }
          if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) throw new MicrosoftAdsApiError("Microsoft Advertising gave a report download link that isn't https", 200);
          return { rows: microsoftAdsReportRows(await download(parsed.href)) };
        }
        if (status.Status === "Error") throw new MicrosoftAdsApiError("Microsoft Advertising couldn't build the report; the next sync asks for it again", 200);
        if (status.Status !== "Pending") throw new MicrosoftAdsApiError("Microsoft Advertising answered the report poll without a status it documents", 200);
        if (poll >= pollWaits.length) throw new MicrosoftAdsApiError("Microsoft Advertising's report was still pending; the next sync resumes from the checkpoint and asks again", 200);
        await sleep(pollWaits[poll]!);
      }
    },
  };
}
