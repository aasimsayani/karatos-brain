import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, WriteGate, WritesDisabledError, runSync, writePolicy, type SourceBatch } from "@karatos/core";
import { MICROSOFT_ADS_MOCK_DOWNLOAD, TEST_ORG, assertSynthetic, checkConnectorSync, microsoftAdsDocMock, microsoftAdsRow, syntheticZip, testPipeline, type MicrosoftAdsMock, type MicrosoftAdsMockData } from "@karatos/connector-testkit";
import {
  MICROSOFT_ADS_COLUMNS,
  MICROSOFT_ADS_DEFAULT_TIME_ZONE,
  MICROSOFT_ADS_HOSTS,
  MICROSOFT_ADS_MAX_DOWNLOAD_BYTES,
  MICROSOFT_ADS_MAX_RANGE_DAYS,
  MICROSOFT_ADS_POLL_WAITS_MS,
  MICROSOFT_ADS_REVISIT_DAYS,
  MICROSOFT_ADS_SCOPE,
  MICROSOFT_ADS_TIME_ZONES,
  MICROSOFT_ADS_TOKEN_URL,
  MICROSOFT_ADS_WRITES,
  MicrosoftAdsApiError,
  MicrosoftAdsConfigError,
  memoryTokenStore,
  microsoftAdsCampaignEvent,
  microsoftAdsCents,
  microsoftAdsClient,
  microsoftAdsConnector,
  microsoftAdsConversions,
  microsoftAdsCount,
  microsoftAdsDay,
  microsoftAdsDayMs,
  microsoftAdsErrorCode,
  microsoftAdsLabel,
  microsoftAdsReportBody,
  microsoftAdsReportRows,
  microsoftAdsScopeProblem,
  parseMicrosoftAdsCursor,
  type MicrosoftAdsClient,
  type MicrosoftAdsClientOptions,
  type MicrosoftAdsConnectorOptions,
  type MicrosoftAdsCursor,
  type MicrosoftAdsEvent,
} from "../src/index.js";

// Credential-shaped test values, assembled at runtime so no scanner mistakes the source for a leak.
const CLIENT_ID = "00000000-0000-4000-8000-000000000000";
const CLIENT_SECRET = ["sec", "x".repeat(37)].join("");
const REFRESH = ["M.C5", "r".repeat(60)].join("_");
const DEV = ["dev", "D".repeat(13)].join("");
const CUSTOMER = "123456789";
const ACCOUNT = "987654321";
const TODAY = "2026-10-20";
const NOW = () => new Date(`${TODAY}T12:00:00Z`);
const RECEIVED = `${TODAY}T12:00:00.000Z`;
const CTX = { accountId: ACCOUNT, timeZone: MICROSOFT_ADS_DEFAULT_TIME_ZONE, receivedAt: RECEIVED };
const PROD = MICROSOFT_ADS_HOSTS.production;
const DAY_MS = 86_400_000;
const noSleep = async () => {};
const R = { start: "2026-10-01", end: "2026-10-02" };

function account(overrides: Partial<MicrosoftAdsMockData> = {}): MicrosoftAdsMockData {
  microsoftAdsRow.reset();
  // Two campaigns on 2026-10-01, 10-02 and 10-03, and one row on the first day of the two years.
  const rows = [...microsoftAdsRow.many(6), microsoftAdsRow.one({ date: "2024-10-20" })];
  return { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH, developerToken: DEV, customerId: CUSTOMER, accountId: ACCOUNT, today: TODAY, rows, ...overrides };
}

const base = (fetch?: typeof globalThis.fetch, refresh = REFRESH): MicrosoftAdsClientOptions => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, tokens: memoryTokenStore(refresh), developerToken: DEV, customerId: CUSTOMER, accountId: ACCOUNT, sleep: noSleep, ...(fetch ? { fetch } : {}) });
const connector = (mock: MicrosoftAdsMock, overrides: Partial<MicrosoftAdsConnectorOptions> = {}) => microsoftAdsConnector({ ...base(mock.fetch), now: NOW, ...overrides });
const eventsOf = (batches: SourceBatch[]) => batches.flatMap((b) => b.events) as MicrosoftAdsEvent[];
async function drain(batches: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const b of batches) out.push(b);
  return out;
}
const dayOf = (d: unknown) => {
  const o = d as { Day: number; Month: number; Year: number };
  return `${o.Year}-${String(o.Month).padStart(2, "0")}-${String(o.Day).padStart(2, "0")}`;
};
const ranges = (mock: MicrosoftAdsMock) => mock.submitted.map((r) => `${dayOf((r.Time as Record<string, unknown>).CustomDateRangeStart)}..${dayOf((r.Time as Record<string, unknown>).CustomDateRangeEnd)}`);

interface Sent {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string | undefined;
}
/** A fetch that answers in turn and records what was sent. */
function scripted(...answers: (() => Response)[]) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url, method: init?.method, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body as string | undefined });
    return answers[Math.min(sent.length - 1, answers.length - 1)]!();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}
const answer = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });
const token = (extra: Record<string, unknown> = {}) => answer({ token_type: "Bearer", access_token: "AT1", expires_in: 3600, scope: MICROSOFT_ADS_SCOPE, ...extra });
const submitted = answer({ ReportRequestId: "30000000001" });
const status = (Status: string, ReportDownloadUrl: string | null = null) => answer({ ReportRequestStatus: { Status, ReportDownloadUrl } });
const coded = (code: number, http = 400) => answer({ Type: "ApiFaultDetail", OperationErrors: [{ Code: code, Message: "secret detail" }] }, http);
const LINK = "https://download.example.test/r.zip?sig=x";
const header = MICROSOFT_ADS_COLUMNS.map((c) => `"${c}"`).join(",");
const csvRow = (over: Record<string, string> = {}) => {
  const v: Record<string, string> = { TimePeriod: "2026-10-01", AccountId: ACCOUNT, CampaignId: "804000001", CampaignName: "Test bridal search", CampaignStatus: "Active", CurrencyCode: "USD", Impressions: "800", Clicks: "25", Spend: "11.50", ConversionsQualified: "1.00", Revenue: "640.00", ...over };
  return MICROSOFT_ADS_COLUMNS.map((c) => `"${v[c]!.split('"').join('""')}"`).join(",");
};
const zipOf = (...lines: string[]) => syntheticZip([{ name: "report.csv", data: `\ufeff${lines.join("\r\n")}\r\n` }]);
const file = (bytes: Uint8Array, headers: Record<string, string> = {}) => () => new Response(Buffer.from(bytes), { status: 200, headers });
const row = (over: Record<string, string> = {}): Record<string, string> => ({ TimePeriod: "2026-10-01", AccountId: ACCOUNT, CampaignId: "804000001", CampaignName: "Test bridal search", CampaignStatus: "Active", CurrencyCode: "USD", Impressions: "800", Clicks: "25", Spend: "11.50", ConversionsQualified: "1.00", Revenue: "640.00", ...over });

describe("Microsoft Advertising normalizer", () => {
  it("reads days, counts and money, turning down anything else", () => {
    expect(microsoftAdsDay(" 2026-10-01 ")).toBe("2026-10-01");
    for (const bad of ["2026-02-30", "10/1/2026", "", undefined, 5]) expect(microsoftAdsDay(bad)).toBeUndefined();
    expect(microsoftAdsCount("1,234,567")).toBe(1234567);
    expect(microsoftAdsCount("800")).toBe(800);
    expect(microsoftAdsCount("800.00")).toBe(800);
    expect(microsoftAdsCount("800.5")).toBeUndefined();
    for (const bad of ["-1", "1,23", "12,3456", "x", "", "1e3", undefined, 5]) expect(microsoftAdsCount(bad), String(bad)).toBeUndefined();
    expect(microsoftAdsConversions("2.456")).toBe(2.46);
    expect(microsoftAdsConversions("3")).toBe(3);
    expect(microsoftAdsConversions("--")).toBeUndefined();
    // Cents read digit by digit, half up.
    expect(microsoftAdsCents("11.50")).toBe(1150);
    expect(microsoftAdsCents("0.005")).toBe(1);
    expect(microsoftAdsCents("0.0049")).toBe(0);
    expect(microsoftAdsCents("1,234.567")).toBe(123457);
    expect(microsoftAdsCents("7")).toBe(700);
    expect(microsoftAdsCents("0.1")).toBe(10);
    expect(microsoftAdsCents("1234567890123.99")).toBe(123456789012399);
    expect(microsoftAdsCents("12345678901234")).toBeUndefined();
    for (const bad of ["-1.00", "$5", "", undefined]) expect(microsoftAdsCents(bad)).toBeUndefined();
  });

  it("keeps campaign names short, with no @", () => {
    expect(microsoftAdsLabel(" Brand ")).toBe("Brand");
    expect(microsoftAdsLabel("y".repeat(250))).toHaveLength(200);
    expect(microsoftAdsLabel("ring for someone@example.test")).toBeUndefined();
    expect(microsoftAdsLabel(" ")).toBeUndefined();
  });

  it("turns a row into ads.campaign_reported with the day, campaign and figures in cents", () => {
    const e = microsoftAdsCampaignEvent(row(), CTX);
    expect(e.type).toBe("ads.campaign_reported");
    expect(e.occurredAt).toBe("2026-10-01T00:00:00.000Z");
    expect(e.receivedAt).toBe(RECEIVED);
    expect(e.payload).toStrictEqual({
      accountId: `microsoft_ads:account:${ACCOUNT}`,
      day: "2026-10-01",
      campaignId: "microsoft_ads:campaign:804000001",
      campaignName: "Test bridal search",
      status: "Active",
      impressions: 800,
      clicks: 25,
      costCents: 1150,
      conversions: 1,
      conversionValueCents: 64000,
      currency: "USD",
      timeZone: "PacificTimeUSCanadaTijuana",
    });
    // A row without the account's id is taken as the account's: the report is scoped to it.
    expect(microsoftAdsCampaignEvent(row({ AccountId: "" }), CTX).payload).toMatchObject({ day: "2026-10-01" });
    expect(microsoftAdsCampaignEvent(row({ CampaignId: " 804000001 " }), CTX).payload.campaignId).toBe("microsoft_ads:campaign:804000001");
  });

  it("drops what it can't trust, keeping the rest", () => {
    const e = microsoftAdsCampaignEvent(row({ CampaignName: "a@b", CampaignStatus: "Active!", CurrencyCode: "usd", Impressions: "lots", Clicks: "1.5", Spend: "-1", ConversionsQualified: "", Revenue: "x" }), CTX);
    expect(Object.keys(e.payload)).toEqual(["accountId", "day", "campaignId", "timeZone"]);
  });

  it("keys a row by day and campaign, and its numbers by digest", () => {
    const a = microsoftAdsCampaignEvent(row(), CTX);
    expect(a.idempotencyKey).toMatch(new RegExp(`^microsoft_ads:campaign:${ACCOUNT}:2026-10-01:804000001:[0-9a-f]{16}$`));
    expect(a.id).toBe(a.idempotencyKey.replace(/:/g, "_"));
    expect(microsoftAdsCampaignEvent(row(), { ...CTX, receivedAt: "2026-10-21T00:00:00.000Z" }).idempotencyKey).toBe(a.idempotencyKey);
    expect(microsoftAdsCampaignEvent(row({ Revenue: "641.00" }), CTX).idempotencyKey).not.toBe(a.idempotencyKey);
    expect(microsoftAdsCampaignEvent(row({ TimePeriod: "2026-10-02" }), CTX).idempotencyKey).toContain(":2026-10-02:");
  });

  it("dead-letters a row without a campaign ID or a day that reads, or for another account, listing why", () => {
    const bad = microsoftAdsCampaignEvent(row({ CampaignId: "x", TimePeriod: "soon", AccountId: "111" }), CTX);
    expect(bad.payload).toStrictEqual({ accountId: `microsoft_ads:account:${ACCOUNT}`, problems: ["row has no campaign ID that reads", "row has no day that reads", "row is for another account"] });
    expect(bad.occurredAt).toBeUndefined();
    expect(bad.idempotencyKey).toMatch(new RegExp(`^microsoft_ads:unreadable_campaign:${ACCOUNT}:[0-9a-f]{16}$`));
    expect(microsoftAdsCampaignEvent({}, CTX).payload.problems).toEqual(["row has no campaign ID that reads", "row has no day that reads"]);
    expect(microsoftAdsCampaignEvent(row({ AccountId: "111" }), CTX).payload.problems).toEqual(["row is for another account"]);
  });

  it("builds fixtures that look synthetic", () => {
    assertSynthetic(account());
  });
});

describe("Microsoft Advertising client", () => {
  it("builds the report request only from the fixed report, the one account and a checked range", () => {
    expect(microsoftAdsReportBody(ACCOUNT, R)).toStrictEqual({
      ReportRequest: {
        ExcludeColumnHeaders: false,
        ExcludeReportFooter: true,
        ExcludeReportHeader: true,
        Format: "Csv",
        ReportName: "KaratOS campaign performance by day",
        ReturnOnlyCompleteData: false,
        Type: "CampaignPerformanceReportRequest",
        Aggregation: "Daily",
        Columns: [...MICROSOFT_ADS_COLUMNS],
        Scope: { AccountIds: [ACCOUNT] },
        Time: { CustomDateRangeStart: { Day: 1, Month: 10, Year: 2026 }, CustomDateRangeEnd: { Day: 2, Month: 10, Year: 2026 }, ReportTimeZone: "PacificTimeUSCanadaTijuana" },
      },
    });
    expect(MICROSOFT_ADS_COLUMNS).toEqual(["TimePeriod", "AccountId", "CampaignId", "CampaignName", "CampaignStatus", "CurrencyCode", "Impressions", "Clicks", "Spend", "ConversionsQualified", "Revenue"]);
    expect(microsoftAdsReportBody(ACCOUNT, R, "EasternTimeUSCanada").ReportRequest.Time).toMatchObject({ ReportTimeZone: "EasternTimeUSCanada" });
    expect(MICROSOFT_ADS_MAX_RANGE_DAYS).toBe(31);
    expect(() => microsoftAdsReportBody(ACCOUNT, { start: "2026-10-01", end: "2026-10-31" })).not.toThrow();
    expect(() => microsoftAdsReportBody(ACCOUNT, { start: "2026-10-01", end: "2026-11-01" })).toThrow("a report covers 1 to 31 days");
    expect(() => microsoftAdsReportBody(ACCOUNT, { start: "2026-10-02", end: "2026-10-01" })).toThrow("a report covers 1 to 31 days");
    expect(() => microsoftAdsReportBody(ACCOUNT, { start: "2026-10-1", end: "2026-10-02" })).toThrow("start and end must be days as YYYY-MM-DD");
    expect(() => microsoftAdsReportBody(ACCOUNT, { start: "2026-10-01", end: "2026-02-30" })).toThrow("start and end must be days as YYYY-MM-DD");
    expect(() => microsoftAdsReportBody(ACCOUNT, { ...R, columns: ["x"] } as never)).toThrow("the report doesn't take columns");
    expect(() => microsoftAdsReportBody(ACCOUNT, R, "Mars")).toThrow("MICROSOFT_ADS_REPORT_TIME_ZONE must be one of Microsoft's report time zones");
    expect(MICROSOFT_ADS_TIME_ZONES).toContain(MICROSOFT_ADS_DEFAULT_TIME_ZONE);
    expect(MICROSOFT_ADS_TIME_ZONES).toHaveLength(new Set(MICROSOFT_ADS_TIME_ZONES).size);
  });

  it("allows the Microsoft Advertising scope with sign-in scopes only", () => {
    expect(microsoftAdsScopeProblem(MICROSOFT_ADS_SCOPE)).toBeNull();
    expect(microsoftAdsScopeProblem(`openid profile ${MICROSOFT_ADS_SCOPE} offline_access email`)).toBeNull();
    expect(microsoftAdsScopeProblem("d42ffc93-c136-491d-b4fd-6f18168c68fd/msads.manage")).toBeNull();
    expect(microsoftAdsScopeProblem(`${MICROSOFT_ADS_SCOPE} https://graph.microsoft.com/Mail.Read`)).toBe("the Microsoft Advertising connection holds more than the Microsoft Advertising scope (https://graph.microsoft.com/Mail.Read)");
    // A scope that merely contains the name isn't it.
    expect(microsoftAdsScopeProblem(`${MICROSOFT_ADS_SCOPE}.extra`)).toMatch(/holds more than/);
    expect(microsoftAdsScopeProblem("offline_access openid")).toBe(`the Microsoft Advertising connection doesn't hold ${MICROSOFT_ADS_SCOPE}`);
    for (const bad of ["", " ", undefined, 7]) expect(microsoftAdsScopeProblem(bad)).toBe("Microsoft didn't say which scopes the token holds");
  });

  it("finds Microsoft's numeric error code, wherever its answer puts it", () => {
    expect(microsoftAdsErrorCode({ OperationErrors: [{ Code: 106 }] })).toBe(106);
    expect(microsoftAdsErrorCode({ OperationErrors: [], BatchErrors: [{ Code: 2003 }] })).toBe(2003);
    expect(microsoftAdsErrorCode({ Errors: [{ Code: 117 }] })).toBe(117);
    expect(microsoftAdsErrorCode({ Code: 105 })).toBe(105);
    expect(microsoftAdsErrorCode({ OperationErrors: [{ Code: "106" }], Code: 1 })).toBe(1);
    expect(microsoftAdsErrorCode({ OperationErrors: [{ Code: 1.5 }] })).toBeUndefined();
    for (const none of [null, [], "x", {}, { OperationErrors: [null] }]) expect(microsoftAdsErrorCode(none)).toBeUndefined();
  });

  it("reads the downloaded zip of one CSV by column name", () => {
    expect(microsoftAdsReportRows(zipOf(header, csvRow(), csvRow({ CampaignName: 'Say "yes", now' })))).toEqual([row(), row({ CampaignName: 'Say "yes", now' })]);
    expect(microsoftAdsReportRows(syntheticZip([{ name: "r.csv", data: "" }]))).toEqual([]);
    expect(microsoftAdsReportRows(zipOf(header))).toEqual([]);
    expect(microsoftAdsReportRows(syntheticZip([{ name: "dir/", data: "" }, { name: "dir/r.csv", data: `${header}\n${csvRow()}` }]))).toEqual([row()]);
    const fail = (bytes: Uint8Array) => {
      try {
        microsoftAdsReportRows(bytes);
      } catch (e) {
        expect(e).toBeInstanceOf(MicrosoftAdsApiError);
        return (e as Error).message;
      }
      return "read";
    };
    expect(fail(new TextEncoder().encode("not a zip"))).toMatch(/^Microsoft's report file couldn't be read: /);
    expect(fail(syntheticZip([]))).toBe("Microsoft's report file holds 0 files, not one");
    expect(fail(syntheticZip([{ name: "a.csv", data: header }, { name: "b.csv", data: header }]))).toBe("Microsoft's report file holds 2 files, not one");
    expect(fail(zipOf('"TimePeriod","Spend"', '"2026-10-01","1.00"'))).toBe("Microsoft's report lacks the columns AccountId, CampaignId, CampaignName, CampaignStatus, CurrencyCode");
    expect(fail(zipOf(header, '"unclosed'))).toBe("Microsoft's report isn't CSV that reads");
  });

  it("checks its settings before sending anything", () => {
    const { fetch, sent } = scripted(token());
    const make = (o: Partial<MicrosoftAdsClientOptions>) => () => microsoftAdsClient({ ...base(fetch), ...o });
    expect(make({ clientId: "" })).toThrow("set MICROSOFT_ADS_CLIENT_ID and MICROSOFT_ADS_CLIENT_SECRET");
    expect(make({ clientSecret: "has space" })).toThrow("set MICROSOFT_ADS_CLIENT_ID and MICROSOFT_ADS_CLIENT_SECRET");
    expect(make({ developerToken: " " })).toThrow("set MICROSOFT_ADS_DEVELOPER_TOKEN");
    expect(make({ customerId: "C123" })).toThrow("MICROSOFT_ADS_CUSTOMER_ID must be the manager account's numeric ID (cid)");
    expect(make({ accountId: "F1234567" })).toThrow("MICROSOFT_ADS_ACCOUNT_ID must be the ad account's numeric ID (aid), not its account number");
    expect(make({ accountId: "1".repeat(20) })).toThrow(MicrosoftAdsConfigError);
    expect(make({ environment: "staging" })).toThrow("MICROSOFT_ADS_ENVIRONMENT must be production or sandbox");
    expect(make({ reportTimeZone: "UTC" })).toThrow("MICROSOFT_ADS_REPORT_TIME_ZONE must be one of Microsoft's report time zones");
    expect(microsoftAdsClient({ ...base(fetch), environment: " Sandbox " }).baseUrl).toBe(MICROSOFT_ADS_HOSTS.sandbox);
    expect(microsoftAdsClient({ ...base(fetch), environment: "" }).baseUrl).toBe(MICROSOFT_ADS_HOSTS.production);
    expect(microsoftAdsClient({ ...base(fetch), accountId: ` ${ACCOUNT} ` }).accountId).toBe(ACCOUNT);
    expect(sent).toEqual([]);
  });

  it("refreshes, submits, polls and downloads, with credentials in headers and none on the download", async () => {
    const tokens = memoryTokenStore(` ${REFRESH} `);
    const { fetch, sent } = scripted(token({ refresh_token: "M.next" }), submitted, status("Pending"), status("Success", LINK), file(zipOf(header, csvRow())));
    const slept: number[] = [];
    const client = microsoftAdsClient({ ...base(fetch), tokens, reportTimeZone: " EasternTimeUSCanada ", sleep: async (ms) => void slept.push(ms) });
    expect(await client.report(R)).toEqual({ rows: [row()] });
    expect(slept).toEqual([1000]);
    expect(sent[0]!.url).toBe(MICROSOFT_ADS_TOKEN_URL);
    expect(sent[0]!.method).toBe("POST");
    expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH, scope: `${MICROSOFT_ADS_SCOPE} offline_access` });
    expect(await tokens.load()).toBe("M.next");
    const headers = { accept: "application/json", "content-type": "application/json", authorization: "Bearer AT1", developertoken: DEV, customerid: CUSTOMER, customeraccountid: ACCOUNT };
    expect(sent.slice(1, 4).map((s) => [s.method, s.url, s.headers])).toEqual([
      ["POST", `${PROD}/GenerateReport/Submit`, headers],
      ["POST", `${PROD}/GenerateReport/Poll`, headers],
      ["POST", `${PROD}/GenerateReport/Poll`, headers],
    ]);
    expect(JSON.parse(sent[1]!.body!)).toEqual(microsoftAdsReportBody(ACCOUNT, R, "EasternTimeUSCanada"));
    expect(JSON.parse(sent[2]!.body!)).toEqual({ ReportRequestId: "30000000001" });
    expect(sent[4]).toEqual({ url: LINK, method: "GET", headers: { accept: "application/zip, application/octet-stream" }, body: undefined });
    for (const s of sent) for (const secret of ["AT1", DEV, REFRESH, CLIENT_SECRET]) expect(s.url).not.toContain(secret);
  });

  it("keeps its access token until shortly before it runs out, and shares one refresh", async () => {
    let t = 0;
    const { fetch, sent } = scripted(token({ expires_in: 600 }), submitted, status("Success"), submitted, status("Success"), token(), submitted, status("Success"));
    const client = microsoftAdsClient({ ...base(fetch), clock: () => t });
    await client.report(R);
    t = 7 * 60_000;
    await client.report(R);
    t += 60_000 + 1;
    await client.report(R);
    expect(sent.filter((s) => s.url === MICROSOFT_ADS_TOKEN_URL)).toHaveLength(2);
    // Microsoft gave no new refresh token, so the one held is kept.
    expect(new URLSearchParams(sent[5]!.body).get("refresh_token")).toBe(REFRESH);
    const { fetch: f2, sent: s2 } = scripted(token({ expires_in: "x" }), submitted, status("Success"), submitted, status("Success"), token(), submitted, status("Success"));
    let t2 = 0;
    const c2 = microsoftAdsClient({ ...base(f2), clock: () => t2 });
    await c2.report(R);
    t2 = 3600_000 - 2 * 60_000 - 1;
    await c2.report(R);
    t2 += 1;
    await c2.report(R);
    expect(s2.filter((s) => s.url === MICROSOFT_ADS_TOKEN_URL)).toHaveLength(2);
  });

  it("turns down a token with other scopes, or without the ads scope, before any report", async () => {
    for (const scope of [`${MICROSOFT_ADS_SCOPE} https://graph.microsoft.com/User.Read`, "openid", ""]) {
      const { fetch, sent } = scripted(token({ scope }));
      await expect(microsoftAdsClient(base(fetch)).report(R)).rejects.toThrow(`; connect it again with only ${MICROSOFT_ADS_SCOPE} and offline_access`);
      expect(sent).toHaveLength(1);
    }
  });

  it("says why a refresh was turned down, never repeating Microsoft's description", async () => {
    await expect(microsoftAdsClient(base(scripted(token()).fetch, " ")).report(R)).rejects.toThrow("set MICROSOFT_ADS_REFRESH_TOKEN");
    const turnedDown = async (body: unknown, status: number) => {
      const e = await microsoftAdsClient(base(scripted(answer(body, status)).fetch))
        .report(R)
        .then(() => new MicrosoftAdsApiError("resolved", 0), (x: unknown) => x as MicrosoftAdsApiError);
      expect(e).toBeInstanceOf(MicrosoftAdsApiError);
      return [e.message, e.status];
    };
    expect(await turnedDown({ error: "invalid_grant", error_description: "secret detail" }, 400)).toEqual(["Microsoft turned down the token refresh (HTTP 400, invalid_grant); the refresh token expired or was revoked, so connect Microsoft Advertising again", 400]);
    expect(await turnedDown({ error: "invalid_client" }, 401)).toEqual(["Microsoft turned down the token refresh (HTTP 401, invalid_client); check MICROSOFT_ADS_CLIENT_ID and MICROSOFT_ADS_CLIENT_SECRET", 401]);
    expect(await turnedDown({ error: "Not-A-Code!" }, 400)).toEqual(["Microsoft turned down the token refresh (HTTP 400)", 400]);
    expect(await turnedDown({ access_token: "" }, 200)).toEqual(["Microsoft turned down the token refresh (HTTP 200)", 200]);
    expect(await turnedDown({ error: "invalid_scope" }, 400)).toEqual(["Microsoft turned down the token refresh (HTTP 400, invalid_scope)", 400]);
    await expect(microsoftAdsClient(base(scripted(() => new Response("<html>", { status: 503 })).fetch)).report(R)).rejects.toThrow("Microsoft turned down the token refresh (HTTP 503)");
  });

  it("refreshes once when Microsoft turns the access token down, then gives up", async () => {
    const { fetch, sent } = scripted(token(), answer({}, 401), token(), submitted, status("Success"));
    expect(await microsoftAdsClient(base(fetch)).report(R)).toEqual({ rows: [] });
    expect(sent.map((s) => s.url.split("/").at(-1))).toEqual(["token", "Submit", "token", "Submit", "Poll"]);
    const twice = scripted(token(), answer({}, 401), token(), answer({}, 401));
    await expect(microsoftAdsClient(base(twice.fetch)).report(R)).rejects.toThrow(/^Microsoft Advertising answered HTTP 401 for the report submit$/);
    expect(twice.sent).toHaveLength(4);
  });

  it("names credentials wrong for the environment, and a user without access, as setting problems", async () => {
    const e105 = await microsoftAdsClient({ ...base(scripted(token(), coded(105, 401), token(), coded(105, 401)).fetch), environment: "sandbox" })
      .report(R)
      .catch((x: unknown) => x);
    expect(e105).toBeInstanceOf(MicrosoftAdsConfigError);
    expect((e105 as Error).message).toBe("Microsoft Advertising turned down the submit (code 105): the access token or developer token isn't valid for the sandbox environment");
    await expect(microsoftAdsClient(base(scripted(token(), coded(106, 403)).fetch)).report(R)).rejects.toThrow(`Microsoft Advertising turned down the submit (code 106): the connected user can't reach customer ${CUSTOMER} and account ${ACCOUNT}`);
    await expect(microsoftAdsClient(base(scripted(token(), submitted, coded(106, 200)).fetch)).report(R)).rejects.toThrow("turned down the poll (code 106)");
  });

  it("waits a minute on a rate limit and doubles on passing faults, a few times, then gives up with only Microsoft's code", async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    const { fetch } = scripted(token(), coded(117, 429), answer({}, 429), answer({}, 503), submitted, status("Success"));
    expect(await microsoftAdsClient({ ...base(fetch), sleep }).report(R)).toEqual({ rows: [] });
    expect(slept).toEqual([60_000, 60_000, 4000]);
    slept.length = 0;
    // Microsoft can give 117 with a 200 or 400 status, too.
    const always = scripted(token(), coded(117, 400));
    const e = await microsoftAdsClient({ ...base(always.fetch), sleep })
      .report(R)
      .then(() => new MicrosoftAdsApiError("resolved", 0), (x: unknown) => x as MicrosoftAdsApiError);
    expect([e.message, e.status, e.code]).toEqual(["Microsoft Advertising kept rate-limiting the sync (code 117); the next sync resumes from the checkpoint", 400, 117]);
    expect(e.message).not.toContain("secret detail");
    expect(slept).toEqual([60_000, 60_000, 60_000]);
    expect(always.sent).toHaveLength(5);
    await expect(microsoftAdsClient({ ...base(scripted(token(), answer({}, 500)).fetch), retries: 0 }).report(R)).rejects.toThrow("Microsoft Advertising kept failing (HTTP 500); the next sync resumes from the checkpoint");
    slept.length = 0;
    await microsoftAdsClient({ ...base(scripted(token(), answer({}, 502)).fetch), sleep, retries: 8 })
      .report(R)
      .catch(() => {});
    expect(slept).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 64000]);
  });

  it("says when Microsoft turns a report down or answers with something else", async () => {
    const fails = async (...answers: (() => Response)[]) => {
      const e = await microsoftAdsClient(base(scripted(token(), ...answers).fetch))
        .report(R)
        .then(() => new MicrosoftAdsApiError("resolved", 0), (x: unknown) => x as MicrosoftAdsApiError);
      expect(e).toBeInstanceOf(MicrosoftAdsApiError);
      return e.message;
    };
    expect(await fails(coded(2004))).toBe("Microsoft Advertising answered HTTP 400 (code 2004) for the report submit");
    expect(await fails(submitted, coded(2003))).toBe("Microsoft Advertising answered HTTP 400 (code 2003) for the report poll");
    expect(await fails(answer([]))).toBe("Microsoft Advertising answered the report submit without JSON");
    expect(await fails(() => new Response("ok", { status: 200 }))).toBe("Microsoft Advertising answered the report submit without JSON");
    for (const id of [undefined, 5, "", "has space", "x".repeat(41)]) expect(await fails(answer({ ReportRequestId: id }))).toBe("Microsoft Advertising answered the report submit without a report request id");
    expect(await fails(submitted, status("Error"))).toBe("Microsoft Advertising couldn't build the report; the next sync asks for it again");
    expect(await fails(submitted, status("Done"))).toBe("Microsoft Advertising answered the report poll without a status it documents");
    expect(await fails(submitted, answer({}))).toBe("Microsoft Advertising answered the report poll without a status it documents");
    for (const link of ["http://download.example.test/r.zip", "https://user:pw@download.example.test/r.zip", "not a url", "ftp://x.example.test/r"]) expect(await fails(submitted, status("Success", link)), link).toBe("Microsoft Advertising gave a report download link that isn't https");
    expect(await fails(submitted, answer({ ReportRequestStatus: { Status: "Success", ReportDownloadUrl: 5 } }))).toBe("Microsoft Advertising gave a report download link that isn't https");
    expect(await fails(submitted, status("Success", LINK), answer({}, 403))).toBe("Microsoft's report download answered HTTP 403; the next sync asks again");
  });

  it("reads no file when Microsoft says the report has no rows", async () => {
    for (const url of [null, ""]) {
      const { fetch, sent } = scripted(token(), submitted, status("Success", url));
      expect(await microsoftAdsClient(base(fetch)).report(R)).toEqual({ rows: [] });
      expect(sent).toHaveLength(3);
    }
    const { fetch, sent } = scripted(token(), submitted, answer({ ReportRequestStatus: { Status: "Success" } }));
    expect(await microsoftAdsClient(base(fetch)).report(R)).toEqual({ rows: [] });
    expect(sent).toHaveLength(3);
  });

  it("polls on a growing wait, and gives up on a report still pending", async () => {
    expect(MICROSOFT_ADS_POLL_WAITS_MS.reduce((a, b) => a + b, 0)).toBe(450_000);
    const slept: number[] = [];
    const { fetch, sent } = scripted(token(), submitted, status("Pending"));
    await expect(microsoftAdsClient({ ...base(fetch), sleep: async (ms) => void slept.push(ms) }).report(R)).rejects.toThrow("Microsoft Advertising's report was still pending; the next sync resumes from the checkpoint and asks again");
    expect(slept).toEqual([...MICROSOFT_ADS_POLL_WAITS_MS]);
    expect(sent.filter((s) => s.url.endsWith("/Poll"))).toHaveLength(MICROSOFT_ADS_POLL_WAITS_MS.length + 1);
    const short = scripted(token(), submitted, status("Pending"));
    slept.length = 0;
    await expect(microsoftAdsClient({ ...base(short.fetch), pollWaitsMs: [5, 7], sleep: async (ms) => void slept.push(ms) }).report(R)).rejects.toThrow("still pending");
    expect(slept).toEqual([5, 7]);
  });

  it("retries a download that fails in passing, and won't read a file past its size limit", async () => {
    const slept: number[] = [];
    const ok = scripted(token(), submitted, status("Success", LINK), answer({}, 503), file(zipOf(header, csvRow())));
    expect((await microsoftAdsClient({ ...base(ok.fetch), sleep: async (ms) => void slept.push(ms) }).report(R)).rows).toHaveLength(1);
    expect(slept).toEqual([1000]);
    await expect(microsoftAdsClient({ ...base(scripted(token(), submitted, status("Success", LINK), answer({}, 503)).fetch), retries: 1 }).report(R)).rejects.toThrow("Microsoft's report download answered HTTP 503");
    const big = scripted(token(), submitted, status("Success", LINK), file(zipOf(header), { "content-length": String(MICROSOFT_ADS_MAX_DOWNLOAD_BYTES + 1) }));
    await expect(microsoftAdsClient(base(big.fetch)).report(R)).rejects.toThrow("Microsoft's report file is larger than the connector reads");
    // One that doesn't say its size, or says less than it is, is measured.
    const sneaky = scripted(token(), submitted, status("Success", LINK), () => new Response(new Uint8Array(MICROSOFT_ADS_MAX_DOWNLOAD_BYTES + 1), { status: 200, headers: { "content-length": "10" } }));
    await expect(microsoftAdsClient(base(sneaky.fetch)).report(R)).rejects.toThrow("Microsoft's report file is larger than the connector reads");
    const exact = scripted(token(), submitted, status("Success", LINK), () => new Response(new Uint8Array(MICROSOFT_ADS_MAX_DOWNLOAD_BYTES), { status: 200, headers: { "content-length": String(MICROSOFT_ADS_MAX_DOWNLOAD_BYTES) } }));
    await expect(microsoftAdsClient(base(exact.fetch)).report(R)).rejects.toThrow("Microsoft's report file couldn't be read");
  });

  it("checks a range before any request is sent", async () => {
    const { fetch, sent } = scripted(token());
    await expect(microsoftAdsClient(base(fetch)).report({ start: "2026-10-01", end: "2026-12-01" })).rejects.toThrow(MicrosoftAdsConfigError);
    expect(sent).toEqual([]);
  });

  it("waits for real, and uses the global fetch, when none is given", async () => {
    const { fetch, sent } = scripted(token(), answer({}, 503), submitted, status("Success"));
    const original = globalThis.fetch;
    globalThis.fetch = fetch;
    try {
      const { sleep: _s, fetch: _f, ...rest } = base();
      const started = Date.now();
      expect(await microsoftAdsClient({ ...rest, retries: 1 }).report(R)).toEqual({ rows: [] });
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(sent).toHaveLength(4);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("Microsoft Advertising checkpoint", () => {
  it("reads a checkpoint it wrote, and turns down anything else", () => {
    expect(parseMicrosoftAdsCursor(null)).toBeNull();
    const c: MicrosoftAdsCursor = { pass: "historical", done: false, from: "2024-10-20", until: TODAY, windowStart: "2025-01-01" };
    expect(parseMicrosoftAdsCursor(JSON.stringify({ ...c, extra: 1 }))).toStrictEqual(c);
    expect(parseMicrosoftAdsCursor(JSON.stringify({ ...c, pass: "incremental", done: true, windowStart: c.from }))).toMatchObject({ pass: "incremental", done: true });
    expect(parseMicrosoftAdsCursor(JSON.stringify({ ...c, windowStart: c.until }))).toMatchObject({ windowStart: c.until });
    const bad = ["", "x", "null", "[]", "5", ...[{ pass: "other" }, { pass: undefined }, { done: "false" }, { done: undefined }, { from: "2024-10-2" }, { until: "soon" }, { windowStart: "2024-02-30" }, { windowStart: "2024-10-19" }, { windowStart: "2026-10-21" }, { from: "2026-10-21", windowStart: "2026-10-21" }].map((o) => JSON.stringify({ ...c, ...o }))];
    for (const raw of bad) expect(() => parseMicrosoftAdsCursor(raw), raw).toThrow("Microsoft Advertising checkpoint is not in the expected shape");
  });
});

describe("Microsoft Advertising connector", () => {
  it("passes every runSync scenario: full import, replay, resume and retry", async () => {
    const result = await checkConnectorSync({ makeConnector: () => connector(microsoftAdsDocMock(account())), expected: { ingested: 7 } });
    // 731 days in 31-day reports.
    expect(result.full.batches).toBe(24);
    expect(parseMicrosoftAdsCursor(result.full.cursor)).toStrictEqual({ pass: "historical", done: true, from: "2024-10-20", until: TODAY, windowStart: "2024-10-20" });
  });

  it("reads two years in 31-day reports, up to today, with no gap or overlap", async () => {
    const mock = microsoftAdsDocMock(account());
    const batches = await drain(connector(mock).historicalImport({ cursor: null } as never));
    const read = ranges(mock).map((r) => r.split("..") as [string, string]);
    expect(read[0]).toEqual(["2024-10-20", "2024-11-19"]);
    expect(read.at(-1)![1]).toBe(TODAY);
    for (const [s, e] of read) expect((microsoftAdsDayMs(e) - microsoftAdsDayMs(s)) / DAY_MS + 1).toBeLessThanOrEqual(31);
    for (let i = 1; i < read.length; i++) expect(microsoftAdsDayMs(read[i]![0]) - microsoftAdsDayMs(read[i - 1]![1])).toBe(DAY_MS);
    // The report on the first day of the two years, then the six October rows, as the report gives them.
    const events = eventsOf(batches);
    expect(events.map((e) => [e.payload.day, e.payload.campaignId, e.payload.costCents, e.payload.conversionValueCents])).toEqual([
      ["2024-10-20", "microsoft_ads:campaign:804000001", 7750, 64000],
      ["2026-10-01", "microsoft_ads:campaign:804000001", 1150, 64000],
      ["2026-10-01", "microsoft_ads:campaign:804000002", 2250, 0],
      ["2026-10-02", "microsoft_ads:campaign:804000001", 3350, 64000],
      ["2026-10-02", "microsoft_ads:campaign:804000002", 4450, 0],
      ["2026-10-03", "microsoft_ads:campaign:804000001", 5550, 64000],
      ["2026-10-03", "microsoft_ads:campaign:804000002", 6650, 0],
    ]);
    expect(events[2]!.payload).toMatchObject({ campaignName: "Test brand terms", status: "Paused", currency: "USD", impressions: 1600, clicks: 50, conversions: 0, timeZone: "PacificTimeUSCanadaTijuana" });
    // Only reports with rows were downloaded (the October days fall in two reports), each without credentials.
    expect(mock.downloads).toEqual([{ credentials: false }, { credentials: false }, { credentials: false }]);
    const deep = microsoftAdsDocMock(account());
    await drain(connector(deep, { historyYears: 3 }).historicalImport({ cursor: null } as never));
    expect(ranges(deep)[0]).toBe("2023-10-20..2023-11-19");
    expect(() => connector(deep, { historyYears: 0 })).toThrow("historyYears must be a positive whole number");
    expect(() => connector(deep, { historyYears: 1.5 })).toThrow("historyYears must be a positive whole number");
  });

  it("makes each report one batch, keeping the window, and resumes there", async () => {
    const asked: string[] = [];
    const fake: MicrosoftAdsClient = { accountId: ACCOUNT, baseUrl: PROD, report: async (q) => (asked.push(`${q.start}..${q.end}`), { rows: [row({ TimePeriod: q.start })] }) };
    const make = (o: Partial<MicrosoftAdsConnectorOptions> = {}) => microsoftAdsConnector({ ...base(), client: fake, now: NOW, historyYears: 1, ...o });
    const all = await drain(make({ now: () => new Date("2026-02-10T00:00:00Z"), reportTimeZone: "Arizona" }).historicalImport({ cursor: null } as never));
    expect(asked.slice(0, 2)).toEqual(["2025-02-10..2025-03-12", "2025-03-13..2025-04-12"]);
    expect(parseMicrosoftAdsCursor(all[0]!.cursor ?? null)).toStrictEqual({ pass: "historical", done: false, from: "2025-02-10", until: "2026-02-10", windowStart: "2025-03-13" });
    expect(eventsOf(all).every((e) => e.receivedAt === "2026-02-10T00:00:00.000Z" && e.payload.timeZone === "Arizona")).toBe(true);
    asked.length = 0;
    const mid: MicrosoftAdsCursor = { pass: "historical", done: false, from: "2025-01-01", until: "2025-02-05", windowStart: "2025-01-31" };
    const rest = await drain(make().historicalImport({ cursor: JSON.stringify(mid) } as never));
    expect(asked).toEqual(["2025-01-31..2025-02-05"]);
    expect(rest.map((b) => parseMicrosoftAdsCursor(b.cursor ?? null))).toStrictEqual([{ ...mid, done: true, windowStart: "2025-01-01" }]);
    asked.length = 0;
    expect(await drain(make().historicalImport({ cursor: JSON.stringify({ ...mid, done: true }) } as never))).toEqual([]);
    expect(asked).toEqual([]);
    await drain(make({ now: () => new Date("2025-01-10T00:00:00Z") }).historicalImport({ cursor: JSON.stringify({ ...mid, pass: "incremental" }) } as never));
    expect(asked[0]).toBe("2024-01-10..2024-02-09");
  });

  it("reads again from 30 days before the last day it read, storing revised rows as new versions", async () => {
    expect(MICROSOFT_ADS_REVISIT_DAYS).toBe(30);
    const data = account({ rotate: true });
    const mock = microsoftAdsDocMock(data);
    // Microsoft replaces the refresh token here, so the syncs share the store that holds it.
    const tokens = memoryTokenStore(REFRESH);
    const make = (o: Partial<MicrosoftAdsConnectorOptions> = {}) => connector(mock, { tokens, ...o });
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: make(), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(tokens.current).toBe("msads_RT_1");
    data.rows![0]!.values.Revenue = "700.00";
    data.rows!.push(microsoftAdsRow.one({ date: "2026-10-19" }));
    const before = mock.submitted.length;
    const sync = await runSync({ connector: make({ now: () => new Date("2026-10-22T12:00:00Z") }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(ranges(mock).slice(before)).toEqual(["2026-09-22..2026-10-22"]);
    expect(sync.ingested).toBe(2);
    expect(parseMicrosoftAdsCursor(sync.cursor)).toStrictEqual({ pass: "incremental", done: true, from: "2026-09-22", until: "2026-10-22", windowStart: "2026-09-22" });
    const again = await runSync({ connector: make({ now: () => new Date("2026-11-30T12:00:00Z") }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(ranges(mock).slice(before + 1)).toEqual(["2026-09-22..2026-10-22", "2026-10-23..2026-11-22", "2026-11-23..2026-11-30"]);
    expect(again.duplicates).toBe(7);
    expect(again.ingested).toBe(0);
  });

  it("starts a later sync from a checkpoint 30 days before its last day, never after today", async () => {
    const asked: string[] = [];
    const fake: MicrosoftAdsClient = { accountId: ACCOUNT, baseUrl: PROD, report: async (q) => (asked.push(`${q.start}..${q.end}`), { rows: [] }) };
    const run = async (cursor: unknown) => {
      asked.length = 0;
      await drain(microsoftAdsConnector({ ...base(), client: fake, now: NOW }).incrementalSync({ cursor: cursor === null ? null : JSON.stringify(cursor) } as never));
      return [...asked];
    };
    const hist: MicrosoftAdsCursor = { pass: "historical", done: true, from: "2024-10-20", until: "2026-10-10", windowStart: "2024-10-20" };
    expect(await run(null)).toEqual(["2026-09-20..2026-10-20"]);
    expect(await run(hist)).toEqual(["2026-09-10..2026-10-10", "2026-10-11..2026-10-20"]);
    expect(await run({ ...hist, until: "2026-12-31" })).toEqual(["2026-10-20..2026-10-20"]);
    expect(await run({ ...hist, done: false, windowStart: "2025-06-01" })).toEqual(["2026-09-10..2026-10-10", "2026-10-11..2026-10-20"]);
    const mid: MicrosoftAdsCursor = { pass: "incremental", done: false, from: "2026-09-01", until: "2026-10-15", windowStart: "2026-10-01" };
    expect(await run(mid)).toEqual(["2026-10-01..2026-10-15"]);
    expect(await run({ ...mid, done: true })).toEqual(["2026-09-15..2026-10-15", "2026-10-16..2026-10-20"]);
  });

  it("dead-letters a row that doesn't read and stores the rest", async () => {
    let calls = 0;
    const fake: MicrosoftAdsClient = { accountId: ACCOUNT, baseUrl: PROD, report: async () => ({ rows: calls++ ? [] : [row(), row({ TimePeriod: "soon" }), row({ CampaignId: "804000002" })] }) };
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: microsoftAdsConnector({ ...base(), client: fake, now: () => new Date("2026-10-01T00:00:00Z"), historyYears: 1 }), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.deadLettered).toBe(1);
    expect(report.ingested).toBe(2);
  });

  it("waits out a rate limit and a pending report inside a sync, and stops with a clear error for the wrong account or scopes", async () => {
    const mock = microsoftAdsDocMock(account({ rateLimited: 2, pendingPolls: 2 }));
    const slept: number[] = [];
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: connector(mock, { sleep: async (ms) => void slept.push(ms) }), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.ingested).toBe(7);
    expect(slept.slice(0, 4)).toEqual([60_000, 60_000, 1000, 2000]);
    await expect(drain(connector(microsoftAdsDocMock(account({ accountId: "111" }))).historicalImport({ cursor: null } as never))).rejects.toThrow("(code 106)");
    await expect(drain(connector(microsoftAdsDocMock(account({ developerToken: "other" }))).historicalImport({ cursor: null } as never))).rejects.toThrow("(code 105)");
    await expect(drain(connector(microsoftAdsDocMock(account({ scope: `${MICROSOFT_ADS_SCOPE} https://graph.microsoft.com/Mail.Send` }))).historicalImport({ cursor: null } as never))).rejects.toThrow("holds more than the Microsoft Advertising scope");
    await expect(drain(connector(microsoftAdsDocMock(account({ clientSecret: "other" }))).historicalImport({ cursor: null } as never))).rejects.toThrow("invalid_client");
    await expect(drain(connector(microsoftAdsDocMock(account({ refreshToken: "lapsed" }))).historicalImport({ cursor: null } as never))).rejects.toThrow("invalid_grant");
    // A report Microsoft couldn't build stops the sync, and the next asks for it again.
    const failing = microsoftAdsDocMock(account({ failReports: 1 }));
    await expect(drain(connector(failing).historicalImport({ cursor: null } as never))).rejects.toThrow("couldn't build the report");
    expect((await drain(connector(failing).historicalImport({ cursor: null } as never))).length).toBe(24);
  });

  it("renews a token Microsoft revoked mid-sync", async () => {
    const mock = microsoftAdsDocMock(account());
    const c = connector(mock);
    const it = c.historicalImport({ cursor: null } as never)[Symbol.asyncIterator]();
    await it.next();
    mock.revokeAccessTokens();
    let n = 1;
    while (!(await it.next()).done) n++;
    expect(n).toBe(24);
    expect(mock.refreshes).toBe(2);
  });

  it("reads up to today when no clock is given", async () => {
    const mock = microsoftAdsDocMock(account());
    await drain(microsoftAdsConnector(base(mock.fetch)).incrementalSync({ cursor: null } as never));
    expect(ranges(mock).at(-1)!.split("..")[1]).toBe(new Date().toISOString().slice(0, 10));
  });

  it("declares pausing a campaign and changing its budget, each needing approval, and a read-only gate turns both down", async () => {
    const c = connector(microsoftAdsDocMock(account()));
    expect(c.source).toBe("microsoft_ads");
    expect(c.writes).toBe(MICROSOFT_ADS_WRITES);
    expect(MICROSOFT_ADS_WRITES.map((w) => [w.integration, w.name, w.kind, w.approval, w.dailyCap])).toEqual([
      ["microsoft_ads", "pause_campaign", "update", "each", 5],
      ["microsoft_ads", "set_campaign_budget", "update", "each", 5],
    ]);
    // A gate with no writes turned on turns each down before it runs, and audits the attempt.
    const audit = new InMemoryWriteAuditLog();
    const closed = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy([]), audit });
    const performed: string[] = [];
    for (const action of c.writes ?? []) await expect(closed.run(action, "test", async () => void performed.push(action.name))).rejects.toBeInstanceOf(WritesDisabledError);
    expect(performed).toEqual([]);
    expect(audit.entries.map((a) => [a.integration, a.action, a.outcome !== "performed" && a.outcome !== "failed"])).toEqual([
      ["microsoft_ads", "pause_campaign", true],
      ["microsoft_ads", "set_campaign_budget", true],
    ]);
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy(["microsoft_ads:set_campaign_budget"]), audit: new InMemoryWriteAuditLog() });
    const ran: string[] = [];
    for (const action of MICROSOFT_ADS_WRITES) await gate.run(action, "test", async () => void ran.push(action.name)).catch(() => {});
    expect(ran).toEqual(["set_campaign_budget"]);
  });

  it("never asks Microsoft for anything but the token, the report submit and poll, and the file", async () => {
    const mock = microsoftAdsDocMock(account());
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: connector(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    await runSync({ connector: connector(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    const seen = new Set(mock.fetch.calls.map((c) => `${c.method} ${c.url.split("?")[0]!.replace(/\/[^/]+\.zip$/, "/{file}")}`));
    expect(seen).toEqual(new Set([`POST ${MICROSOFT_ADS_TOKEN_URL}`, `POST ${PROD}/GenerateReport/Submit`, `POST ${PROD}/GenerateReport/Poll`, `GET ${MICROSOFT_ADS_MOCK_DOWNLOAD}/{file}`]));
  });
});

describe("Microsoft Advertising doc mock", () => {
  const ready = async (data = account()) => {
    const mock = microsoftAdsDocMock(data);
    const t = (await (await mock.fetch(`${MICROSOFT_ADS_TOKEN_URL}`, { method: "POST", body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH, scope: MICROSOFT_ADS_SCOPE }).toString() })).json()) as { access_token: string };
    const headers = { authorization: `Bearer ${t.access_token}`, developertoken: DEV, customerid: CUSTOMER, customeraccountid: ACCOUNT };
    const submit = async (request: Record<string, unknown>, h: Record<string, string> = headers) => {
      const r = await mock.fetch(`${PROD}/GenerateReport/Submit`, { method: "POST", headers: h, body: JSON.stringify({ ReportRequest: request }) });
      return { status: r.status, body: (await r.json()) as { ReportRequestId?: string; OperationErrors?: { Code: number }[] } };
    };
    const poll = async (id: unknown) => (await (await mock.fetch(`${PROD}/GenerateReport/Poll`, { method: "POST", headers, body: JSON.stringify({ ReportRequestId: id }) })).json()) as { ReportRequestStatus?: { Status: string; ReportDownloadUrl: string | null }; OperationErrors?: { Code: number }[] };
    return { mock, headers, submit, poll };
  };
  const good = () => microsoftAdsReportBody(ACCOUNT, { start: "2026-10-01", end: "2026-10-31" }).ReportRequest;

  it("refreshes only with the app's credentials, the refresh token and the ads scope", async () => {
    const mock = microsoftAdsDocMock(account());
    const post = async (o: Record<string, string>) => {
      const r = await mock.fetch(MICROSOFT_ADS_TOKEN_URL, { method: "POST", body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: REFRESH, scope: MICROSOFT_ADS_SCOPE, ...o }).toString() });
      return [r.status, ((await r.json()) as { error?: string }).error];
    };
    expect(await post({})).toEqual([200, undefined]);
    expect(await post({ client_secret: "x" })).toEqual([401, "invalid_client"]);
    expect(await post({ refresh_token: "x" })).toEqual([400, "invalid_grant"]);
    expect(await post({ scope: "openid" })).toEqual([400, "invalid_scope"]);
    expect(mock.refreshes).toBe(4);
  });

  it("checks the credential headers, the report, its columns, scope and range", async () => {
    const { submit, headers } = await ready();
    expect((await submit(good())).body.ReportRequestId).toMatch(/^1[0-9a-f]{10}$/);
    expect((await submit(good(), { ...headers, developertoken: "x" })).body.OperationErrors![0]!.Code).toBe(105);
    expect((await submit(good(), { ...headers, customeraccountid: "1" })).status).toBe(403);
    const codeOf = async (change: Record<string, unknown>) => (await submit({ ...good(), ...change })).body.OperationErrors?.[0]?.Code;
    expect(await codeOf({ Type: "AdPerformanceReportRequest" })).toBe(2001);
    expect(await codeOf({ Aggregation: "Fortnightly" })).toBe(2005);
    expect(await codeOf({ Columns: ["TimePeriod", "Bogus"] })).toBe(2007);
    expect(await codeOf({ Columns: [] })).toBe(2007);
    expect(await codeOf({ Columns: ["Spend"] })).toBe(2008);
    expect(await codeOf({ Columns: ["Spend"], Aggregation: "Summary" })).toBeUndefined();
    expect(await codeOf({ Format: "Xml" })).toBe(2009);
    expect(await codeOf({ Scope: { AccountIds: ["1"] } })).toBe(2010);
    expect(await codeOf({ Scope: { AccountIds: [ACCOUNT, "1"] } })).toBe(2010);
    const time = good().Time as Record<string, unknown>;
    expect(await codeOf({ Time: { ...time, PredefinedTime: "Yesterday" } })).toBe(2012);
    expect(await codeOf({ Time: { ...time, CustomDateRangeEnd: { Day: 31, Month: 9, Year: 2026 } } })).toBe(2012);
    expect(await codeOf({ Time: { ...time, CustomDateRangeEnd: { Day: 31, Month: 2, Year: 2026 } } })).toBe(2012);
    expect(await codeOf({ Time: { ...time, ReportTimeZone: "Europe/Paris" } })).toBe(2013);
    expect(await codeOf({ ReturnOnlyCompleteData: true, Time: { ...time, CustomDateRangeEnd: { Day: 19, Month: 10, Year: 2026 } } })).toBeUndefined();
    expect(await codeOf({ ReturnOnlyCompleteData: true, Time: { ...time, CustomDateRangeEnd: { Day: 20, Month: 10, Year: 2026 } } })).toBe(2004);
  });

  it("answers Pending, then Success with a signed file link, nil for no rows, and Error when told", async () => {
    const data = account({ pendingPolls: 1, failReports: 1 });
    const { mock, submit, poll } = await ready(data);
    const failed = (await submit(good())).body.ReportRequestId!;
    expect((await poll(failed)).ReportRequestStatus).toEqual({ Status: "Pending", ReportDownloadUrl: null });
    expect((await poll(failed)).ReportRequestStatus).toEqual({ Status: "Error", ReportDownloadUrl: null });
    const id = (await submit(good())).body.ReportRequestId!;
    await poll(id);
    const link = (await poll(id)).ReportRequestStatus!.ReportDownloadUrl!;
    expect(link.startsWith(`${MICROSOFT_ADS_MOCK_DOWNLOAD}/`)).toBe(true);
    const zip = new Uint8Array(await (await mock.fetch(link)).arrayBuffer());
    const rows = microsoftAdsReportRows(zip);
    expect(rows.map((r) => [r.TimePeriod, r.CampaignId, r.Spend])).toEqual([
      ["2026-10-01", "804000001", "11.50"],
      ["2026-10-01", "804000002", "22.50"],
      ["2026-10-02", "804000001", "33.50"],
      ["2026-10-02", "804000002", "44.50"],
      ["2026-10-03", "804000001", "55.50"],
      ["2026-10-03", "804000002", "66.50"],
    ]);
    expect((await mock.fetch(link.replace("sig=synthetic", "sig=forged"))).status).toBe(403);
    expect((await mock.fetch(link, { headers: { authorization: "Bearer x" } })).status).toBe(200);
    expect(mock.downloads.map((d) => d.credentials)).toEqual([false, false, true]);
    const none = (await submit({ ...good(), Time: { ...(good().Time as object), CustomDateRangeStart: { Day: 1, Month: 9, Year: 2026 }, CustomDateRangeEnd: { Day: 30, Month: 9, Year: 2026 } } })).body.ReportRequestId!;
    // Each report waits the mock's pending polls.
    expect((await poll(none)).ReportRequestStatus!.Status).toBe("Pending");
    expect((await poll(none)).ReportRequestStatus).toEqual({ Status: "Success", ReportDownloadUrl: null });
    expect((await poll("nope")).OperationErrors![0]!.Code).toBe(2003);
    expect(mock.polls).toBe(7);
    await expect(mock.fetch(`${PROD.replace("/Reporting/v13", "")}/CampaignManagement/v13/Campaigns/Update`, { method: "POST" })).rejects.toThrow("not in the vendor's docs");
  });
});
