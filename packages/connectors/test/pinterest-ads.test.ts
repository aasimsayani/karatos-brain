import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, WriteGate, WritesDisabledError, runSync, writePolicy, type SourceBatch } from "@karatos/core";
import {
  PINTEREST_ADS_MOCK_CAMPAIGNS,
  TEST_ORG,
  assertSynthetic,
  checkConnectorSync,
  pinterestAdsDocMock,
  pinterestAdsRow,
  testPipeline,
  type PinterestAdsMock,
  type PinterestAdsMockCampaign,
  type PinterestAdsMockData,
} from "@karatos/connector-testkit";
import {
  PINTEREST_ADS_ALLOWED_SCOPES,
  PINTEREST_ADS_ATTRIBUTION,
  PINTEREST_ADS_CAMPAIGNS_PER_READ,
  PINTEREST_ADS_COLUMNS,
  PINTEREST_ADS_LOOKBACK_DAYS,
  PINTEREST_ADS_MAX_RANGE_DAYS,
  PINTEREST_ADS_PAGE_SIZE,
  PINTEREST_ADS_REVISIT_DAYS,
  PINTEREST_ADS_SCOPE,
  PINTEREST_ADS_STATUSES,
  PINTEREST_ADS_WRITES,
  PinterestAdsApiError,
  PinterestAdsConfigError,
  PinterestAdsShapeError,
  memoryTokenStore,
  parsePinterestAdsCursor,
  pinterestAdsAnalyticsParams,
  pinterestAdsCampaignEvent,
  pinterestAdsCampaignPage,
  pinterestAdsCampaignParams,
  pinterestAdsClient,
  pinterestAdsConnector,
  pinterestAdsCount,
  pinterestAdsCurrency,
  pinterestAdsDay,
  pinterestAdsLabel,
  pinterestAdsMicrosToCents,
  pinterestAdsScopeProblem,
  pinterestAdsWhole,
  type PinterestAdsClient,
  type PinterestAdsClientOptions,
  type PinterestAdsConnectorOptions,
  type PinterestAdsContext,
  type PinterestAdsCursor,
  type PinterestAdsEvent,
} from "../src/index.js";

// Credential-shaped test values, assembled at runtime so no scanner mistakes the source for a leak.
const CLIENT_ID = "1234567";
const CLIENT_SECRET = "s".repeat(40);
const REFRESH = `pinr.${"r".repeat(60)}`;
const ACCOUNT = "549755885175";
const TODAY = "2026-10-20";
const NOW = () => new Date(`${TODAY}T12:00:00Z`);
const RECEIVED = `${TODAY}T12:00:00.000Z`;
const API = "https://api.pinterest.com/v5";
const ACCOUNT_URL = `${API}/ad_accounts/${ACCOUNT}`;
const DAY_MS = 86_400_000;
const noSleep = async () => {};
const [C1, C2] = PINTEREST_ADS_MOCK_CAMPAIGNS.map((c) => c.id) as [string, string];
const CAMPAIGNS = new Map(PINTEREST_ADS_MOCK_CAMPAIGNS.map((c) => [c.id, { name: c.name, status: c.status, objective: c.objective_type }]));
const CTX: PinterestAdsContext = { adAccountId: ACCOUNT, currency: "USD", campaigns: CAMPAIGNS, receivedAt: RECEIVED };
const Q = { startDate: "2026-10-01", endDate: "2026-10-02", campaignIds: [C1] };

const dayBefore = (n: number, from = TODAY) => new Date(Date.parse(`${from}T00:00:00Z`) - n * DAY_MS).toISOString().slice(0, 10);

function account(overrides: Partial<PinterestAdsMockData> = {}): PinterestAdsMockData {
  pinterestAdsRow.reset();
  // Both campaigns on 2026-10-01, 10-02 and 10-03, and one row from before Pinterest's 90 days.
  const rows = [...pinterestAdsRow.many(6), pinterestAdsRow.one({ date: "2026-07-01" })];
  return { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, refreshToken: REFRESH, adAccountId: ACCOUNT, today: TODAY, rows, ...overrides };
}

/** n campaigns with ids above the fixture's, each with one row on 2026-10-05. */
function many(n: number): { campaigns: PinterestAdsMockCampaign[]; rows: NonNullable<PinterestAdsMockData["rows"]> } {
  const campaigns = Array.from({ length: n }, (_, i) => ({ id: String(700000000000 + i), name: `Test campaign ${i}`, status: "ACTIVE", objective_type: "WEB_CONVERSION" }));
  return { campaigns, rows: campaigns.map((c) => ({ date: "2026-10-05", campaignId: c.id, metrics: { SPEND_IN_MICRO_DOLLAR: 1_000_000, IMPRESSION_1: 10, CLICKTHROUGH_1: 1 } })) };
}

const base = (fetch?: typeof globalThis.fetch, refresh = REFRESH): PinterestAdsClientOptions => ({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, tokens: memoryTokenStore(refresh), adAccountId: ACCOUNT, sleep: noSleep, ...(fetch ? { fetch } : {}) });
const connector = (mock: PinterestAdsMock, overrides: Partial<PinterestAdsConnectorOptions> = {}) => pinterestAdsConnector({ ...base(mock.fetch), now: NOW, ...overrides });
const eventsOf = (batches: SourceBatch[]) => batches.flatMap((b) => b.events) as PinterestAdsEvent[];
async function drain(batches: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const b of batches) out.push(b);
  return out;
}
const analytics = (mock: PinterestAdsMock) => mock.reads.filter((r) => r.path.endsWith("/analytics")).map((r) => `${r.query.get("start_date")}..${r.query.get("end_date")}#${r.query.getAll("campaign_ids").length}`);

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
const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
const token = (scope = "ads:read", extra: Record<string, unknown> = {}) => answer({ access_token: "pina_test", expires_in: 3600, scope, refresh_token: "pinr_next", ...extra });
const row = (over: Record<string, unknown> = {}) => ({ CAMPAIGN_ID: C1, DATE: "2026-10-01", SPEND_IN_MICRO_DOLLAR: 12_250_000, IMPRESSION_1: 3000, CLICKTHROUGH_1: 40, TOTAL_CHECKOUT: 1, TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: 950_000_000, ...over });

describe("Pinterest Ads normalizer", () => {
  it("reads days, counts and money, turning down anything else", () => {
    expect(pinterestAdsDay("2026-10-01")).toBe("2026-10-01");
    for (const bad of ["2026-02-30", "2026-10-1", "soon", 20261001, null]) expect(pinterestAdsDay(bad)).toBeUndefined();
    expect(pinterestAdsCount(3)).toBe(3);
    expect(pinterestAdsCount("2.456")).toBe(2.46);
    expect(pinterestAdsCount(0)).toBe(0);
    for (const bad of [-1, "x", "1e3", "-2", Number.NaN, Infinity, 1e19, null, "", "1.1234567890123"]) expect(pinterestAdsCount(bad), String(bad)).toBeUndefined();
    expect(pinterestAdsCount(1e18)).toBe(1e18);
    expect(pinterestAdsWhole(40)).toBe(40);
    expect(pinterestAdsWhole("40")).toBe(40);
    expect(pinterestAdsWhole(1.5)).toBeUndefined();
    expect(pinterestAdsWhole(-3)).toBeUndefined();
    // Micros to cents, half up: 12.25 dollars, 0.5 cents, just under half a cent.
    expect(pinterestAdsMicrosToCents(12_250_000)).toBe(1225);
    expect(pinterestAdsMicrosToCents(5000)).toBe(1);
    expect(pinterestAdsMicrosToCents(4999)).toBe(0);
    expect(pinterestAdsMicrosToCents("950000000")).toBe(95000);
    expect(pinterestAdsMicrosToCents("-1")).toBeUndefined();
  });

  it("keeps campaign names short, with no @, and reads the account's currency", () => {
    expect(pinterestAdsLabel("  Bridal  ")).toBe("Bridal");
    expect(pinterestAdsLabel("x".repeat(300))).toHaveLength(200);
    expect(pinterestAdsLabel("for someone@example.test")).toBeUndefined();
    expect(pinterestAdsLabel("   ")).toBeUndefined();
    expect(pinterestAdsLabel(5)).toBeUndefined();
    expect(pinterestAdsCurrency({ currency: "EUR" })).toBe("EUR");
    for (const bad of [{ currency: "UNK" }, { currency: "usd" }, { currency: "US" }, {}, null, []]) expect(pinterestAdsCurrency(bad)).toBeUndefined();
  });

  it("reads a page of the campaign list, and turns down one without items", () => {
    const page = pinterestAdsCampaignPage({ items: [{ id: C1, name: "A", status: "ACTIVE", objective_type: "WEB_CONVERSION" }, { id: 626736533508, name: "B", status: "paused", objective_type: "x".repeat(41) }, { id: "nope" }, { id: -1 }, null], bookmark: "abc" });
    expect([...page.campaigns]).toEqual([
      [C1, { name: "A", status: "ACTIVE", objective: "WEB_CONVERSION" }],
      ["626736533508", { name: "B", status: undefined, objective: undefined }],
    ]);
    expect(page.bookmark).toBe("abc");
    expect(pinterestAdsCampaignPage({ items: [], bookmark: null }).bookmark).toBeUndefined();
    expect(pinterestAdsCampaignPage({ items: [], bookmark: "" }).bookmark).toBeUndefined();
    for (const bad of [{}, { items: {} }, null, []]) expect(() => pinterestAdsCampaignPage(bad)).toThrow(PinterestAdsShapeError);
    expect(() => pinterestAdsCampaignPage({})).toThrow("Pinterest answered the campaign list without a list of items");
  });

  it("turns a row into ads.campaign_reported with the day, campaign and figures in cents", () => {
    const e = pinterestAdsCampaignEvent(row(), CTX);
    expect(e.type).toBe("ads.campaign_reported");
    expect(e.occurredAt).toBe("2026-10-01T00:00:00.000Z");
    expect(e.receivedAt).toBe(RECEIVED);
    expect(e.payload).toStrictEqual({
      accountId: `pinterest_ads:account:${ACCOUNT}`,
      day: "2026-10-01",
      campaignId: `pinterest_ads:campaign:${C1}`,
      campaignName: "Test bridal boards",
      status: "ACTIVE",
      objective: "WEB_CONVERSION",
      impressions: 3000,
      clicks: 40,
      costCents: 1225,
      conversions: 1,
      conversionValueCents: 95000,
      currency: "USD",
      timeZone: "UTC",
    });
    // A campaign that isn't in the list, a numeric id, and a currency the account didn't give.
    const other = pinterestAdsCampaignEvent(row({ CAMPAIGN_ID: 626736533599 }), { ...CTX, currency: undefined });
    expect(other.payload).toStrictEqual({ accountId: `pinterest_ads:account:${ACCOUNT}`, day: "2026-10-01", campaignId: "pinterest_ads:campaign:626736533599", impressions: 3000, clicks: 40, costCents: 1225, conversions: 1, conversionValueCents: 95000, timeZone: "UTC" });
  });

  it("drops figures it can't trust, keeping the rest", () => {
    const e = pinterestAdsCampaignEvent(row({ IMPRESSION_1: "lots", CLICKTHROUGH_1: 2.5, SPEND_IN_MICRO_DOLLAR: -5, TOTAL_CHECKOUT: undefined, TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR: null }), CTX);
    expect(Object.keys(e.payload)).toEqual(["accountId", "day", "campaignId", "campaignName", "status", "objective", "currency", "timeZone"]);
  });

  it("keys a row by day and campaign, and its numbers by digest", () => {
    const a = pinterestAdsCampaignEvent(row(), CTX);
    expect(a.idempotencyKey).toMatch(new RegExp(`^pinterest_ads:campaign:${ACCOUNT}:2026-10-01:${C1}:[0-9a-f]{16}$`));
    expect(a.id).toBe(a.idempotencyKey.replace(/:/g, "_"));
    expect(pinterestAdsCampaignEvent(row(), { ...CTX, receivedAt: "2026-10-21T00:00:00.000Z" }).idempotencyKey).toBe(a.idempotencyKey);
    expect(pinterestAdsCampaignEvent(row({ TOTAL_CHECKOUT: 2 }), CTX).idempotencyKey).not.toBe(a.idempotencyKey);
    expect(pinterestAdsCampaignEvent(row({ DATE: "2026-10-02" }), CTX).idempotencyKey).toContain(":2026-10-02:");
    expect(pinterestAdsCampaignEvent(row({ CAMPAIGN_ID: C2 }), CTX).idempotencyKey).toContain(`:${C2}:`);
  });

  it("dead-letters a row without a campaign ID or a day that reads, listing why", () => {
    const none = pinterestAdsCampaignEvent(row({ CAMPAIGN_ID: "abc", DATE: "soon" }), CTX);
    expect(none.payload).toStrictEqual({ accountId: `pinterest_ads:account:${ACCOUNT}`, problems: ["row has no campaign ID that reads", "row has no day that reads"] });
    expect(none.occurredAt).toBeUndefined();
    expect(none.idempotencyKey).toMatch(new RegExp(`^pinterest_ads:unreadable_campaign:${ACCOUNT}:[0-9a-f]{16}$`));
    expect(pinterestAdsCampaignEvent(row({ DATE: undefined }), CTX).payload.problems).toEqual(["row has no day that reads"]);
    expect(pinterestAdsCampaignEvent(null, CTX).payload.problems).toHaveLength(2);
    expect(pinterestAdsCampaignEvent(["x"], CTX).payload.problems).toHaveLength(2);
  });

  it("builds fixtures that look synthetic", () => {
    assertSynthetic(account());
  });
});

describe("Pinterest Ads client", () => {
  it("builds the analytics query only from the fixed columns, days, attribution and checked campaign ids", () => {
    const p = pinterestAdsAnalyticsParams({ ...Q, campaignIds: [C1, C2] }, TODAY);
    expect([...p.entries()]).toEqual([
      ["start_date", "2026-10-01"],
      ["end_date", "2026-10-02"],
      ["campaign_ids", C1],
      ["campaign_ids", C2],
      ["columns", PINTEREST_ADS_COLUMNS.join(",")],
      ["granularity", "DAY"],
      ["click_window_days", "30"],
      ["engagement_window_days", "30"],
      ["view_window_days", "1"],
      ["conversion_report_time", "TIME_OF_AD_ACTION"],
    ]);
    expect(PINTEREST_ADS_COLUMNS).toEqual(["SPEND_IN_MICRO_DOLLAR", "IMPRESSION_1", "CLICKTHROUGH_1", "TOTAL_CHECKOUT", "TOTAL_CHECKOUT_VALUE_IN_MICRO_DOLLAR"]);
    expect(PINTEREST_ADS_ATTRIBUTION).toEqual({ click_window_days: "30", engagement_window_days: "30", view_window_days: "1", conversion_report_time: "TIME_OF_AD_ACTION" });
    expect([PINTEREST_ADS_LOOKBACK_DAYS, PINTEREST_ADS_MAX_RANGE_DAYS, PINTEREST_ADS_CAMPAIGNS_PER_READ, PINTEREST_ADS_PAGE_SIZE]).toEqual([90, 90, 250, 250]);
    // Exactly 90 days back, and exactly 90 days long, are allowed; one more day of either isn't.
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: dayBefore(90), endDate: dayBefore(1) }, TODAY)).not.toThrow();
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: dayBefore(89), endDate: TODAY }, TODAY)).not.toThrow();
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: dayBefore(91), endDate: dayBefore(2) }, TODAY)).toThrow("Pinterest reads campaign analytics from 90 days back up to today");
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: dayBefore(90), endDate: TODAY }, TODAY)).toThrow("a read covers 1 to 90 days");
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: TODAY, endDate: dayBefore(-1) }, TODAY)).toThrow("from 90 days back up to today");
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: "2026-10-02", endDate: "2026-10-01" }, TODAY)).toThrow("a read covers 1 to 90 days");
    expect(() => pinterestAdsAnalyticsParams({ ...Q, startDate: "2026-10-1" }, TODAY)).toThrow("startDate and endDate must be days as YYYY-MM-DD");
    expect(() => pinterestAdsAnalyticsParams({ ...Q, endDate: "2026-02-30" }, TODAY)).toThrow("startDate and endDate must be days as YYYY-MM-DD");
    expect(() => pinterestAdsAnalyticsParams({ ...Q, columns: "x" } as never, TODAY)).toThrow("campaign analytics don't take columns");
    const ids = "campaignIds must be 1 to 250 campaign ids Pinterest gave";
    for (const campaignIds of [[], ["x"], [C1, "1 OR 1"], ["1".repeat(19)], [5], "626736533506", Array.from({ length: 251 }, (_, i) => String(i + 1))]) expect(() => pinterestAdsAnalyticsParams({ ...Q, campaignIds } as never, TODAY), JSON.stringify(campaignIds)).toThrow(ids);
    expect(pinterestAdsAnalyticsParams({ ...Q, campaignIds: Array.from({ length: 250 }, (_, i) => String(i + 1)) }, TODAY).getAll("campaign_ids")).toHaveLength(250);
  });

  it("builds the campaign list query with the statuses that can spend, and only a bookmark Pinterest gave", () => {
    expect([...pinterestAdsCampaignParams(null).entries()]).toEqual([
      ["page_size", "250"],
      ["order", "ASCENDING"],
      ["entity_statuses", "ACTIVE"],
      ["entity_statuses", "PAUSED"],
      ["entity_statuses", "ARCHIVED"],
    ]);
    expect(PINTEREST_ADS_STATUSES).toEqual(["ACTIVE", "PAUSED", "ARCHIVED"]);
    expect(pinterestAdsCampaignParams("Zm9vOjI1MA==").get("bookmark")).toBe("Zm9vOjI1MA==");
    for (const bad of ["", "a b", "a&b=c", "x".repeat(2049), 5]) expect(() => pinterestAdsCampaignParams(bad as never), String(bad)).toThrow("bookmark must be the one Pinterest returned");
  });

  it("allows ads:read and read scopes only", () => {
    expect(PINTEREST_ADS_SCOPE).toBe("ads:read");
    expect(PINTEREST_ADS_ALLOWED_SCOPES).toEqual(["ads:read", "user_accounts:read"]);
    expect(pinterestAdsScopeProblem("ads:read")).toBeNull();
    expect(pinterestAdsScopeProblem("ads:read,user_accounts:read")).toBeNull();
    expect(pinterestAdsScopeProblem(" user_accounts:read  ads:read ")).toBeNull();
    expect(pinterestAdsScopeProblem("ads:read,ads:write")).toBe("the Pinterest Ads connection holds more than read access (ads:write)");
    expect(pinterestAdsScopeProblem("ads:read,boards:read")).toBe("the Pinterest Ads connection holds more than read access (boards:read)");
    expect(pinterestAdsScopeProblem("user_accounts:read")).toBe("the Pinterest Ads connection doesn't hold ads:read");
    for (const bad of ["", "  ", undefined, 5]) expect(pinterestAdsScopeProblem(bad)).toBe("Pinterest didn't say which scopes the token holds");
  });

  it("checks its settings before sending anything", () => {
    const { fetch, sent } = scripted(token());
    expect(() => pinterestAdsClient({ ...base(fetch), clientId: " " })).toThrow("set PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET");
    expect(() => pinterestAdsClient({ ...base(fetch), clientSecret: "has space" })).toThrow(PinterestAdsConfigError);
    expect(() => pinterestAdsClient({ ...base(fetch), adAccountId: "act_1" })).toThrow("PINTEREST_ADS_AD_ACCOUNT_ID must be the ad account's numeric ID");
    expect(() => pinterestAdsClient({ ...base(fetch), adAccountId: "1".repeat(19) })).toThrow(PinterestAdsConfigError);
    expect(pinterestAdsClient({ ...base(fetch), adAccountId: ` ${ACCOUNT} ` }).adAccountId).toBe(ACCOUNT);
    expect(sent).toEqual([]);
  });

  it("refreshes with Basic credentials, saves the new refresh token, and sends only GETs with the token in a header", async () => {
    const tokens = memoryTokenStore(` ${REFRESH} `);
    const { fetch, sent } = scripted(token(), answer({ id: ACCOUNT, currency: "USD" }), answer({ items: [], bookmark: null }), answer([row()]));
    const client = pinterestAdsClient({ ...base(fetch), tokens, clock: () => Date.parse(`${TODAY}T12:00:00Z`) });
    expect(await client.adAccount()).toEqual({ id: ACCOUNT, currency: "USD" });
    expect(await client.campaigns(null)).toEqual({ items: [], bookmark: null });
    expect(await client.campaignAnalytics(Q)).toEqual([row()]);
    expect(sent[0]).toEqual({
      url: `${API}/oauth/token`,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}` },
      body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(REFRESH)}`,
    });
    expect(await tokens.load()).toBe("pinr_next");
    expect(sent.slice(1).map((s) => [s.method, s.url.split("?")[0], s.headers])).toEqual([
      ["GET", ACCOUNT_URL, { accept: "application/json", authorization: "Bearer pina_test" }],
      ["GET", `${ACCOUNT_URL}/campaigns`, { accept: "application/json", authorization: "Bearer pina_test" }],
      ["GET", `${ACCOUNT_URL}/campaigns/analytics`, { accept: "application/json", authorization: "Bearer pina_test" }],
    ]);
    expect(sent.every((s) => !s.url.includes("pina_test") && !s.url.includes(REFRESH))).toBe(true);
    expect(sent[3]!.url).toBe(`${ACCOUNT_URL}/campaigns/analytics?${pinterestAdsAnalyticsParams(Q, TODAY)}`);
  });

  it("keeps its access token until shortly before it runs out, and shares one refresh between reads", async () => {
    let t = Date.parse(`${TODAY}T12:00:00Z`);
    const { fetch, sent } = scripted(token("ads:read", { expires_in: 600, refresh_token: undefined }), answer({}), answer({}), answer({}), token(), answer({}));
    const tokens = memoryTokenStore(REFRESH);
    const client = pinterestAdsClient({ ...base(fetch), tokens, clock: () => t });
    await Promise.all([client.adAccount(), client.adAccount()]);
    t += 7 * 60_000;
    await client.adAccount();
    expect(sent.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(1);
    // Within two minutes of running out, it refreshes first.
    t += 60_000 + 1;
    await client.adAccount();
    expect(sent.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(2);
    // Pinterest gave no new refresh token the first time, so the one held is kept.
    expect(sent[4]!.body).toContain(encodeURIComponent(REFRESH));
    // A token that says nothing of when it runs out lasts an hour.
    const { fetch: f2, sent: s2 } = scripted(token("ads:read", { expires_in: "soon" }), answer({}), answer({}), token(), answer({}));
    let t2 = 0;
    const c2 = pinterestAdsClient({ ...base(f2), clock: () => t2 });
    await c2.adAccount();
    t2 = 3600_000 - 2 * 60_000 - 1;
    await c2.adAccount();
    t2 += 1;
    await c2.adAccount();
    expect(s2.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(2);
  });

  it("turns down a token that holds a write scope, or doesn't hold ads:read, before reading anything", async () => {
    for (const scope of ["ads:read,ads:write", "user_accounts:read", ""]) {
      const { fetch, sent } = scripted(token(scope));
      const tokens = memoryTokenStore(REFRESH);
      await expect(pinterestAdsClient({ ...base(fetch), tokens }).adAccount()).rejects.toThrow("; connect it again with only ads:read");
      expect(sent).toHaveLength(1);
    }
    const { fetch } = scripted(token("ads:read,ads:write"));
    await expect(pinterestAdsClient(base(fetch)).adAccount()).rejects.toThrow("the Pinterest Ads connection holds more than read access (ads:write)");
  });

  it("says why a refresh was turned down", async () => {
    await expect(pinterestAdsClient(base(scripted(token()).fetch, "  ")).adAccount()).rejects.toThrow("set PINTEREST_ADS_REFRESH_TOKEN");
    const bad = await pinterestAdsClient(base(scripted(answer({ code: 1, message: "Invalid refresh token." }, 400)).fetch))
      .adAccount()
      .catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(PinterestAdsApiError);
    expect((bad as PinterestAdsApiError).message).toBe("Pinterest turned down the token refresh (HTTP 400: Invalid refresh token.); the refresh token expired or was revoked, so connect the Pinterest ad account again");
    expect([(bad as PinterestAdsApiError).status, (bad as PinterestAdsApiError).code]).toEqual([400, 1]);
    await expect(pinterestAdsClient(base(scripted(answer({ code: 2, message: "Authentication failed." }, 401)).fetch)).adAccount()).rejects.toThrow("(HTTP 401: Authentication failed.); check PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET");
    await expect(pinterestAdsClient(base(scripted(answer({ code: 1.5 }, 500)).fetch)).adAccount()).rejects.toThrow(/^Pinterest turned down the token refresh \(HTTP 500\)$/);
    // An answer without a token is turned down even with 200.
    const empty = await pinterestAdsClient(base(scripted(answer({ access_token: "" })).fetch))
      .adAccount()
      .catch((e: unknown) => e as PinterestAdsApiError);
    expect([empty.message, empty.code]).toEqual(["Pinterest turned down the token refresh (HTTP 200)", undefined]);
    await expect(pinterestAdsClient(base(scripted(() => new Response("not json", { status: 502 })).fetch)).adAccount()).rejects.toThrow("(HTTP 502)");
  });

  it("refreshes once when Pinterest turns the access token down, then gives up", async () => {
    const { fetch, sent } = scripted(token(), answer({}, 401), token(), answer({ id: ACCOUNT }));
    expect(await pinterestAdsClient(base(fetch)).adAccount()).toEqual({ id: ACCOUNT });
    expect(sent.map((s) => s.url.split("/").at(-1))).toEqual(["token", ACCOUNT, "token", ACCOUNT]);
    const twice = scripted(token(), answer({ code: 2, message: "Authentication failed." }, 401), token(), answer({ code: 2, message: "Authentication failed." }, 401));
    await expect(pinterestAdsClient(base(twice.fetch)).adAccount()).rejects.toThrow(/^Pinterest answered HTTP 401: Authentication failed\.$/);
    expect(twice.sent).toHaveLength(4);
  });

  it("waits out rate limits and passing faults a few times, by Retry-After or doubling, then gives up", async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    const limited = scripted(token(), answer({ code: 8 }, 429, { "retry-after": "5" }), answer({ code: 8 }, 429, { "retry-after": "600" }), answer({}, 503), answer({ id: ACCOUNT }));
    expect(await pinterestAdsClient({ ...base(limited.fetch), sleep }).adAccount()).toEqual({ id: ACCOUNT });
    expect(slept).toEqual([5000, 64000, 4000]);
    slept.length = 0;
    const always = scripted(token(), answer({ code: 8, message: "slow down" }, 429));
    const e = await pinterestAdsClient({ ...base(always.fetch), sleep })
      .adAccount()
      .catch((x: unknown) => x as PinterestAdsApiError);
    expect(e.message).toBe("Pinterest kept rate-limiting the sync; its limits refill within the minute, and the next sync resumes from the checkpoint");
    expect([e.status, e.code]).toEqual([429, 8]);
    expect(slept).toEqual([1000, 2000, 4000]);
    expect(always.sent).toHaveLength(5);
    const down = scripted(token(), answer({}, 500));
    await expect(pinterestAdsClient({ ...base(down.fetch), retries: 1 }).adAccount()).rejects.toThrow("Pinterest kept failing (HTTP 500), and the next sync resumes from the checkpoint");
    expect(down.sent).toHaveLength(3);
    // The doubling stops at 64 seconds.
    slept.length = 0;
    await pinterestAdsClient({ ...base(scripted(token(), answer({}, 503)).fetch), sleep, retries: 8 })
      .adAccount()
      .catch(() => {});
    expect(slept).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 64000, 64000]);
  });

  it("says what to check when Pinterest turns a read down, and when it answers with something else", async () => {
    const no = async (status: number, body: unknown = { code: 29, message: "You are not permitted to access that resource." }) => {
      const e = await pinterestAdsClient(base(scripted(token(), answer(body, status)).fetch))
        .adAccount()
        .catch((x: unknown) => x as PinterestAdsApiError);
      return [e.message, e.status, e.code];
    };
    expect(await no(403)).toEqual([`Pinterest answered HTTP 403: You are not permitted to access that resource.; the connected Pinterest user needs to own ad account ${ACCOUNT} or hold the Admin, Analyst or Campaign Manager role on it`, 403, 29]);
    expect(await no(404, { code: 2, message: "AdAccount not found." })).toEqual([`Pinterest answered HTTP 404: AdAccount not found.; check PINTEREST_ADS_AD_ACCOUNT_ID (${ACCOUNT})`, 404, 2]);
    expect(await no(400, { code: 1, message: "x".repeat(300) })).toEqual([`Pinterest answered HTTP 400: ${"x".repeat(200)}`, 400, 1]);
    expect(await no(400, "plain")).toEqual(["Pinterest answered HTTP 400", 400, undefined]);
    await expect(pinterestAdsClient(base(scripted(token(), () => new Response("<html>", { status: 200 })).fetch)).adAccount()).rejects.toThrow("Pinterest did not answer with JSON");
    await expect(pinterestAdsClient(base(scripted(token(), answer(5)).fetch)).adAccount()).rejects.toThrow("Pinterest did not answer with JSON");
    await expect(pinterestAdsClient(base(scripted(token(), answer([])).fetch)).adAccount()).rejects.toThrow("Pinterest answered the ad account with a list");
    await expect(pinterestAdsClient(base(scripted(token(), answer([])).fetch)).campaigns(null)).rejects.toThrow("Pinterest answered the campaign list with a list");
    await expect(pinterestAdsClient({ ...base(scripted(token(), answer({ items: [] })).fetch), clock: NOW().getTime.bind(NOW()) }).campaignAnalytics(Q)).rejects.toThrow("Pinterest answered campaign analytics without a list of rows");
  });

  it("checks a query before any request is sent", async () => {
    const { fetch, sent } = scripted(token(), answer([]));
    const client = pinterestAdsClient({ ...base(fetch), clock: () => Date.parse(`${TODAY}T12:00:00Z`) });
    await expect(client.campaignAnalytics({ ...Q, startDate: dayBefore(91) })).rejects.toThrow(PinterestAdsConfigError);
    await expect(client.campaigns("bad bookmark")).rejects.toThrow(PinterestAdsConfigError);
    expect(sent).toEqual([]);
  });

  it("waits for real, and uses the global fetch and clock, when none are given", async () => {
    const { fetch, sent } = scripted(token(), answer({}, 503), answer({ id: ACCOUNT }), answer([]));
    const original = globalThis.fetch;
    globalThis.fetch = fetch;
    try {
      const { sleep: _s, fetch: _f, ...rest } = base();
      const client = pinterestAdsClient({ ...rest, retries: 1 });
      const started = Date.now();
      expect(await client.adAccount()).toEqual({ id: ACCOUNT });
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      const today = new Date().toISOString().slice(0, 10);
      expect(await client.campaignAnalytics({ ...Q, startDate: today, endDate: today })).toEqual([]);
      expect(sent).toHaveLength(4);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("Pinterest Ads checkpoint", () => {
  it("reads a checkpoint it wrote, and turns down anything else", () => {
    expect(parsePinterestAdsCursor(null)).toBeNull();
    const c: PinterestAdsCursor = { pass: "historical", done: false, from: "2026-07-23", until: TODAY, windowStart: "2026-07-23", group: 1 };
    expect(parsePinterestAdsCursor(JSON.stringify({ ...c, extra: 1 }))).toStrictEqual(c);
    expect(parsePinterestAdsCursor(JSON.stringify({ ...c, pass: "incremental", done: true, group: 0 }))).toMatchObject({ pass: "incremental", done: true, group: 0 });
    expect(parsePinterestAdsCursor(JSON.stringify({ ...c, windowStart: TODAY }))).toMatchObject({ windowStart: TODAY });
    const bad = ["", "x", "null", "[]", "5", ...[{ pass: "other" }, { pass: undefined }, { done: "false" }, { done: undefined }, { from: "2026-07-2" }, { until: "soon" }, { windowStart: "2026-02-30" }, { windowStart: "2026-07-22" }, { windowStart: "2026-10-21" }, { from: "2026-10-21", windowStart: "2026-10-21" }, { group: -1 }, { group: 1.5 }, { group: "1" }, { group: undefined }].map((o) => JSON.stringify({ ...c, ...o }))];
    for (const raw of bad) expect(() => parsePinterestAdsCursor(raw), raw).toThrow("Pinterest Ads checkpoint is not in the expected shape");
  });
});

describe("Pinterest Ads connector", () => {
  it("passes every runSync scenario: full import, replay, resume and retry", async () => {
    const { campaigns, rows } = many(300);
    const result = await checkConnectorSync({ makeConnector: () => connector(pinterestAdsDocMock(account({ campaigns, rows }))), expected: { ingested: 300 } });
    // 300 campaigns in groups of 250.
    expect(result.full.batches).toBe(2);
    expect(parsePinterestAdsCursor(result.full.cursor)).toStrictEqual({ pass: "historical", done: true, from: "2026-07-23", until: TODAY, windowStart: "2026-07-23", group: 0 });
  });

  it("imports the 90 days Pinterest keeps, up to today, as ads.campaign_reported", async () => {
    const mock = pinterestAdsDocMock(account());
    const batches = await drain(connector(mock).historicalImport({ cursor: null } as never));
    expect(analytics(mock)).toEqual(["2026-07-23..2026-10-20#2"]);
    expect(batches).toHaveLength(1);
    const events = eventsOf(batches);
    // The row from July is past Pinterest's reach and isn't read.
    expect(events).toHaveLength(6);
    expect(events.map((e) => [e.payload.day, e.payload.campaignId, e.payload.costCents, e.payload.conversionValueCents])).toEqual([
      ["2026-10-01", `pinterest_ads:campaign:${C1}`, 1225, 95000],
      ["2026-10-02", `pinterest_ads:campaign:${C1}`, 3675, 95000],
      ["2026-10-03", `pinterest_ads:campaign:${C1}`, 6125, 95000],
      ["2026-10-01", `pinterest_ads:campaign:${C2}`, 2450, 0],
      ["2026-10-02", `pinterest_ads:campaign:${C2}`, 4900, 0],
      ["2026-10-03", `pinterest_ads:campaign:${C2}`, 7350, 0],
    ]);
    expect(events[3]!.payload).toMatchObject({ campaignName: "Test engagement ring shopping", status: "PAUSED", objective: "CATALOG_SALES", currency: "USD", impressions: 6000, clicks: 80, conversions: 0 });
    expect(events.every((e) => e.receivedAt === RECEIVED)).toBe(true);
    // The ad account, then the list, then the analytics.
    expect(mock.reads.map((r) => r.path)).toEqual(["/ad_accounts/{id}", "/ad_accounts/{id}/campaigns", "/ad_accounts/{id}/campaigns/analytics"]);
  });

  it("lists every page of campaigns, archived ones too, and reads 250 at a time in id order", async () => {
    const { campaigns, rows } = many(520);
    campaigns.push({ id: "626736533599", name: "Test archived", status: "ARCHIVED", objective_type: "AWARENESS" }, { id: "99999", name: "Test early", status: "PAUSED", objective_type: "AWARENESS" }, { id: "626736533598", name: "Test draft", status: "DRAFT", objective_type: "AWARENESS" });
    const mock = pinterestAdsDocMock(account({ campaigns: campaigns.reverse(), rows, pageCap: 100 }));
    const batches = await drain(connector(mock).historicalImport({ cursor: null } as never));
    expect(mock.reads.filter((r) => r.path.endsWith("/campaigns"))).toHaveLength(6);
    expect(analytics(mock)).toEqual(["2026-07-23..2026-10-20#250", "2026-07-23..2026-10-20#250", "2026-07-23..2026-10-20#22"]);
    const groups = mock.reads.filter((r) => r.path.endsWith("/analytics")).map((r) => r.query.getAll("campaign_ids"));
    // Ids go in numeric order, so a shorter one comes first; the draft is never asked for.
    expect(groups[0]!.slice(0, 3)).toEqual(["99999", "626736533599", "700000000000"]);
    expect(groups.flat()).not.toContain("626736533598");
    expect(groups.flat()).toHaveLength(522);
    expect(batches.map((b) => parsePinterestAdsCursor(b.cursor ?? null)?.group)).toEqual([1, 2, 0]);
    expect(eventsOf(batches)).toHaveLength(520);
  });

  it("makes each read one batch, keeping the window and next group, and resumes there", async () => {
    const asked: string[] = [];
    const ids = Array.from({ length: 260 }, (_, i) => ({ id: String(800000000000 + i), name: `c${i}` }));
    const fake: PinterestAdsClient = {
      adAccountId: ACCOUNT,
      adAccount: async () => ({ currency: "EUR" }),
      campaigns: async (bookmark) => (bookmark === null ? { items: ids.slice(0, 200), bookmark: "next" } : { items: ids.slice(200), bookmark: null }),
      campaignAnalytics: async (q) => (asked.push(`${q.startDate}..${q.endDate}#${q.campaignIds[0]}+${q.campaignIds.length}`), [row({ CAMPAIGN_ID: q.campaignIds[0] })]),
    };
    const make = (o: Partial<PinterestAdsConnectorOptions> = {}) => pinterestAdsConnector({ ...base(), client: fake, now: NOW, ...o });
    const all = await drain(make().historicalImport({ cursor: null } as never));
    expect(asked).toEqual(["2026-07-23..2026-10-20#800000000000+250", "2026-07-23..2026-10-20#800000000250+10"]);
    expect(all.map((b) => parsePinterestAdsCursor(b.cursor ?? null))).toStrictEqual([
      { pass: "historical", done: false, from: "2026-07-23", until: TODAY, windowStart: "2026-07-23", group: 1 },
      { pass: "historical", done: true, from: "2026-07-23", until: TODAY, windowStart: "2026-07-23", group: 0 },
    ]);
    expect(eventsOf(all).map((e) => e.payload.currency)).toEqual(["EUR", "EUR"]);
    asked.length = 0;
    const mid: PinterestAdsCursor = { pass: "historical", done: false, from: "2026-08-01", until: "2026-10-10", windowStart: "2026-08-01", group: 1 };
    const rest = await drain(make().historicalImport({ cursor: JSON.stringify(mid) } as never));
    expect(asked).toEqual(["2026-08-01..2026-10-10#800000000250+10"]);
    expect(rest.map((b) => parsePinterestAdsCursor(b.cursor ?? null))).toStrictEqual([{ ...mid, done: true, group: 0 }]);
    // A finished import stays finished.
    asked.length = 0;
    expect(await drain(make().historicalImport({ cursor: JSON.stringify({ ...mid, done: true }) } as never))).toEqual([]);
    expect(asked).toEqual([]);
    // An incremental checkpoint doesn't stand in for the import.
    await drain(make().historicalImport({ cursor: JSON.stringify({ ...mid, pass: "incremental" }) } as never));
    expect(asked[0]).toBe("2026-07-23..2026-10-20#800000000000+250");
  });

  it("goes on to the next window when a pass is longer than one read", async () => {
    const asked: string[] = [];
    const fake: PinterestAdsClient = { adAccountId: ACCOUNT, adAccount: async () => ({}), campaigns: async () => ({ items: [{ id: C1 }] }), campaignAnalytics: async (q) => (asked.push(`${q.startDate}..${q.endDate}`), []) };
    // A checkpoint from a pass that reached further than one read, as a clock moved on would leave.
    const long: PinterestAdsCursor = { pass: "incremental", done: false, from: "2026-07-23", until: "2026-11-15", windowStart: "2026-07-23", group: 0 };
    const batches = await drain(pinterestAdsConnector({ ...base(), client: fake, now: NOW }).incrementalSync({ cursor: JSON.stringify(long) } as never));
    expect(asked).toEqual(["2026-07-23..2026-10-20", "2026-10-21..2026-11-15"]);
    expect(parsePinterestAdsCursor(batches[0]!.cursor ?? null)).toMatchObject({ windowStart: "2026-10-21", group: 0, done: false });
    for (const [s, e] of asked.map((a) => a.split(".."))) expect((Date.parse(e!) - Date.parse(s!)) / DAY_MS + 1).toBeLessThanOrEqual(PINTEREST_ADS_MAX_RANGE_DAYS);
  });

  it("reads exactly 250 campaigns in one read, with no empty read after", async () => {
    const { campaigns, rows } = many(250);
    const mock = pinterestAdsDocMock(account({ campaigns, rows }));
    const batches = await drain(connector(mock).historicalImport({ cursor: null } as never));
    expect(analytics(mock)).toEqual(["2026-07-23..2026-10-20#250"]);
    expect(batches.map((b) => b.events.length)).toEqual([250]);
  });

  it("yields an empty batch for a pass with no campaigns, reading no analytics", async () => {
    const mock = pinterestAdsDocMock(account({ campaigns: [] }));
    const batches = await drain(connector(mock).historicalImport({ cursor: null } as never));
    expect(batches.map((b) => b.events.length)).toEqual([0]);
    expect(analytics(mock)).toEqual([]);
    expect(parsePinterestAdsCursor(batches[0]!.cursor ?? null)).toMatchObject({ done: true });
  });

  it("stops when Pinterest hands back the same bookmark, rather than looping", async () => {
    const fake: PinterestAdsClient = { adAccountId: ACCOUNT, adAccount: async () => ({}), campaigns: async () => ({ items: [{ id: C1 }], bookmark: "same" }), campaignAnalytics: async () => [] };
    await expect(drain(pinterestAdsConnector({ ...base(), client: fake, now: NOW }).historicalImport({ cursor: null } as never))).rejects.toThrow("Pinterest gave the same campaign page bookmark twice");
  });

  it("reads again from 30 days before the last day it read, storing revised rows as new versions", async () => {
    expect(PINTEREST_ADS_REVISIT_DAYS).toBe(30);
    const data = account();
    const mock = pinterestAdsDocMock(data);
    // Pinterest replaces the refresh token on every refresh, so the syncs share the store that holds it.
    const tokens = memoryTokenStore(REFRESH);
    const connector = (m: PinterestAdsMock, o: Partial<PinterestAdsConnectorOptions> = {}) => pinterestAdsConnector({ ...base(m.fetch), tokens, now: NOW, ...o });
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: connector(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    data.rows![0]!.metrics.TOTAL_CHECKOUT = 3;
    data.rows!.push(pinterestAdsRow.one({ date: "2026-10-19", campaignId: C1 }));
    const before = analytics(mock).length;
    const later = () => new Date("2026-10-22T12:00:00Z");
    data.today = "2026-10-22";
    const sync = await runSync({ connector: connector(mock, { now: later }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    // Each mode keeps its own checkpoint, so the first later sync starts 30 days before today.
    expect(analytics(mock).slice(before)).toEqual(["2026-09-22..2026-10-22#2"]);
    expect(sync.ingested).toBe(2);
    expect(parsePinterestAdsCursor(sync.cursor)).toStrictEqual({ pass: "incremental", done: true, from: "2026-09-22", until: "2026-10-22", windowStart: "2026-09-22", group: 0 });
    data.today = "2026-11-30";
    const again = await runSync({ connector: connector(mock, { now: () => new Date("2026-11-30T12:00:00Z") }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(analytics(mock).slice(before + 1)).toEqual(["2026-09-22..2026-11-30#2"]);
    expect(again.duplicates).toBe(7);
    expect(again.ingested).toBe(0);
  });

  it("starts a later sync from a checkpoint 30 days before its last day, never after today or before Pinterest's reach", async () => {
    const asked: string[] = [];
    const fake: PinterestAdsClient = { adAccountId: ACCOUNT, adAccount: async () => ({}), campaigns: async () => ({ items: [{ id: C1 }] }), campaignAnalytics: async (q) => (asked.push(`${q.startDate}..${q.endDate}`), []) };
    const make = () => pinterestAdsConnector({ ...base(), client: fake, now: NOW });
    const run = async (cursor: unknown) => {
      asked.length = 0;
      await drain(make().incrementalSync({ cursor: cursor === null ? null : JSON.stringify(cursor) } as never));
      return [...asked];
    };
    const hist: PinterestAdsCursor = { pass: "historical", done: true, from: "2026-07-23", until: "2026-10-10", windowStart: "2026-07-23", group: 0 };
    expect(await run(null)).toEqual(["2026-09-20..2026-10-20"]);
    expect(await run(hist)).toEqual(["2026-09-10..2026-10-20"]);
    // A checkpoint from a clock ahead of this one still starts no later than today.
    expect(await run({ ...hist, until: "2026-12-31" })).toEqual(["2026-10-20..2026-10-20"]);
    // One from long ago starts at the oldest day Pinterest still reads.
    expect(await run({ ...hist, from: "2026-01-01", until: "2026-03-01", windowStart: "2026-01-01" })).toEqual(["2026-07-23..2026-10-20"]);
    // An unfinished import doesn't stand in for a later pass.
    expect(await run({ ...hist, done: false, windowStart: "2026-08-01", group: 1 })).toEqual(["2026-09-10..2026-10-20"]);
    // An interrupted later pass resumes; a finished one starts again.
    const mid: PinterestAdsCursor = { pass: "incremental", done: false, from: "2026-09-01", until: "2026-10-15", windowStart: "2026-10-01", group: 0 };
    expect(await run(mid)).toEqual(["2026-10-01..2026-10-15"]);
    expect(await run({ ...mid, done: true })).toEqual(["2026-09-15..2026-10-20"]);
  });

  it("starts a resumed pass whose days passed out of Pinterest's reach at the oldest day left", async () => {
    const asked: string[] = [];
    const fake: PinterestAdsClient = { adAccountId: ACCOUNT, adAccount: async () => ({}), campaigns: async () => ({ items: [{ id: C1 }, { id: C2 }] }), campaignAnalytics: async (q) => (asked.push(`${q.startDate}..${q.endDate}`), []) };
    const make = () => pinterestAdsConnector({ ...base(), client: fake, now: NOW });
    // Its window is gone but its last day isn't: it keeps its last day.
    const old: PinterestAdsCursor = { pass: "historical", done: false, from: "2026-07-01", until: "2026-08-15", windowStart: "2026-07-10", group: 1 };
    const batches = await drain(make().historicalImport({ cursor: JSON.stringify(old) } as never));
    expect(asked).toEqual(["2026-07-23..2026-08-15"]);
    expect(parsePinterestAdsCursor(batches[0]!.cursor ?? null)).toStrictEqual({ pass: "historical", done: true, from: "2026-07-23", until: "2026-08-15", windowStart: "2026-07-23", group: 0 });
    // All its days are gone: it reads up to today.
    asked.length = 0;
    await drain(make().historicalImport({ cursor: JSON.stringify({ ...old, until: "2026-07-20", windowStart: "2026-07-20" }) } as never));
    expect(asked).toEqual(["2026-07-23..2026-10-20"]);
    // A window still in reach is left as it is.
    asked.length = 0;
    await drain(make().historicalImport({ cursor: JSON.stringify({ ...old, windowStart: "2026-07-23", group: 0 }) } as never));
    expect(asked).toEqual(["2026-07-23..2026-08-15"]);
  });

  it("dead-letters a row that doesn't read and stores the rest", async () => {
    const fake: PinterestAdsClient = { adAccountId: ACCOUNT, adAccount: async () => ({}), campaigns: async () => ({ items: [{ id: C1 }] }), campaignAnalytics: async () => [row(), row({ DATE: "soon" }), row({ CAMPAIGN_ID: C2 })] };
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: pinterestAdsConnector({ ...base(), client: fake, now: NOW }), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.deadLettered).toBe(1);
    expect(report.ingested).toBe(2);
  });

  it("waits out a rate limit inside a sync, renews a revoked token, and stops with a clear error for the wrong account or scopes", async () => {
    const mock = pinterestAdsDocMock(account({ rateLimited: 2, unavailable: 1 }));
    const slept: number[] = [];
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: connector(mock, { sleep: async (ms) => void slept.push(ms) }), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.ingested).toBe(6);
    expect(slept).toEqual([1000, 2000, 4000]);
    // Pinterest revoking the token mid-sync costs one refresh.
    const revoked = pinterestAdsDocMock(account());
    const c = connector(revoked);
    const run = drain(c.historicalImport({ cursor: null } as never));
    await run;
    revoked.revokeAccessTokens();
    await drain(c.incrementalSync({ cursor: null } as never));
    expect(revoked.refreshes).toBe(2);
    await expect(drain(connector(pinterestAdsDocMock(account({ adAccountId: "1" }))).historicalImport({ cursor: null } as never))).rejects.toThrow(`Pinterest answered HTTP 404: AdAccount not found.; check PINTEREST_ADS_AD_ACCOUNT_ID (${ACCOUNT})`);
    await expect(drain(connector(pinterestAdsDocMock(account({ scopes: ["ads:read", "ads:write"] }))).historicalImport({ cursor: null } as never))).rejects.toThrow("holds more than read access (ads:write)");
    await expect(drain(connector(pinterestAdsDocMock(account({ scopes: ["user_accounts:read"] }))).historicalImport({ cursor: null } as never))).rejects.toThrow("doesn't hold ads:read");
    await expect(drain(connector(pinterestAdsDocMock(account({ clientSecret: "other" }))).historicalImport({ cursor: null } as never))).rejects.toThrow("check PINTEREST_CLIENT_ID and PINTEREST_CLIENT_SECRET");
  });

  it("reads up to today when no clock is given", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const mock = pinterestAdsDocMock(account({ today }));
    await drain(pinterestAdsConnector(base(mock.fetch)).incrementalSync({ cursor: null } as never));
    expect(mock.reads.at(-1)!.query.get("end_date")).toBe(today);
  });

  it("declares pausing a campaign and changing its budget, each needing approval, and a read-only gate turns both down", async () => {
    const mock = pinterestAdsDocMock(account());
    const c = connector(mock);
    expect(c.source).toBe("pinterest_ads");
    expect(c.writes).toBe(PINTEREST_ADS_WRITES);
    expect(PINTEREST_ADS_WRITES.map((w) => [w.integration, w.name, w.kind, w.approval, w.dailyCap])).toEqual([
      ["pinterest_ads", "pause_campaign", "update", "each", 5],
      ["pinterest_ads", "set_campaign_budget", "update", "each", 5],
    ]);
    // A gate with no writes turned on turns each down before it runs, and audits the attempt.
    const audit = new InMemoryWriteAuditLog();
    const closed = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy([]), audit });
    const performed: string[] = [];
    for (const action of c.writes ?? []) await expect(closed.run(action, "test", async () => void performed.push(action.name))).rejects.toBeInstanceOf(WritesDisabledError);
    expect(performed).toEqual([]);
    expect(audit.entries.map((a) => [a.integration, a.action, a.outcome !== "performed" && a.outcome !== "failed"])).toEqual([
      ["pinterest_ads", "pause_campaign", true],
      ["pinterest_ads", "set_campaign_budget", true],
    ]);
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: writePolicy(["pinterest_ads:pause_campaign"]), audit: new InMemoryWriteAuditLog() });
    const ran: string[] = [];
    for (const action of PINTEREST_ADS_WRITES) await gate.run(action, "test", async () => void ran.push(action.name)).catch(() => {});
    expect(ran).toEqual(["pause_campaign"]);
    expect(mock.writes).toBe(0);
  });

  it("never asks Pinterest for anything but the token, the ad account, its campaigns and their analytics", async () => {
    const mock = pinterestAdsDocMock(account());
    const tokens = memoryTokenStore(REFRESH);
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: connector(mock, { tokens }), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    await runSync({ connector: connector(mock, { tokens }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(new Set(mock.fetch.calls.map((c) => `${c.method} ${c.url.split("?")[0]}`))).toEqual(new Set([`POST ${API}/oauth/token`, `GET ${ACCOUNT_URL}`, `GET ${ACCOUNT_URL}/campaigns`, `GET ${ACCOUNT_URL}/campaigns/analytics`]));
    expect(mock.writes).toBe(0);
  });
});

describe("Pinterest Ads doc mock", () => {
  const ready = async (data = account()) => {
    const mock = pinterestAdsDocMock(data);
    const r = (await (
      await mock.fetch(`${API}/oauth/token`, { method: "POST", headers: { authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" }, body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(REFRESH)}` })
    ).json()) as { access_token: string; scope: string; refresh_token: string };
    const get = async (path: string, q: URLSearchParams | Record<string, string> = {}, auth = r.access_token) => {
      const response = await mock.fetch(`${API}${path}?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${auth}` } });
      return { status: response.status, body: (await response.json()) as never };
    };
    return { mock, r, get };
  };
  const good = () => pinterestAdsAnalyticsParams({ startDate: "2026-10-01", endDate: "2026-10-03", campaignIds: [C1, C2] }, TODAY);

  it("refreshes only with the app's credentials and the current refresh token, which it replaces", async () => {
    const { mock, r } = await ready();
    expect(r.scope).toBe("ads:read");
    expect(r.refresh_token).toBe("pinr_ADS1");
    const post = async (auth: string, body: string) => (await mock.fetch(`${API}/oauth/token`, { method: "POST", headers: { authorization: auth }, body })).status;
    const basic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
    expect(await post(basic, `grant_type=refresh_token&refresh_token=${REFRESH}`)).toBe(400);
    expect(await post("Basic eA==", "grant_type=refresh_token&refresh_token=pinr_ADS1")).toBe(401);
    expect(await post(basic, "grant_type=authorization_code&refresh_token=pinr_ADS1")).toBe(400);
    expect(await post(basic, "grant_type=refresh_token&refresh_token=pinr_ADS1")).toBe(200);
    expect(mock.refreshes).toBe(5);
  });

  it("checks the token, the scope, the account, the window, the campaigns, the columns and attribution", async () => {
    const { get } = await ready();
    const A = `/ad_accounts/${ACCOUNT}/campaigns/analytics`;
    expect((await get(A, good())).body).toHaveLength(6);
    expect((await get(A, good(), "nope")).status).toBe(401);
    expect((await get(`/ad_accounts/1/campaigns/analytics`, good())).body).toEqual({ code: 2, message: "AdAccount not found." });
    const change = (k: string, v: string | string[] | null) => {
      const p = good();
      p.delete(k);
      for (const x of v === null ? [] : Array.isArray(v) ? v : [v]) p.append(k, x);
      return p;
    };
    for (const [k, v] of [
      ["start_date", "soon"],
      ["start_date", "2026-07-21"],
      ["end_date", "2026-09-30"],
      ["campaign_ids", null],
      ["campaign_ids", ["x"]],
      ["campaign_ids", Array.from({ length: 251 }, (_, i) => String(i + 1))],
      ["columns", "SPEND_IN_MICRO_DOLLAR,BOGUS"],
      ["columns", ["SPEND_IN_MICRO_DOLLAR", "IMPRESSION_1"]],
      ["granularity", null],
      ["granularity", "HOUR"],
      ["click_window_days", "90"],
      ["view_window_days", "2"],
      ["conversion_report_time", "LATER"],
    ] as const) expect((await get(A, change(k, v as never))).status, `${k}=${String(v)}`).toBe(400);
    expect(((await get(A, change("start_date", "2026-07-22"))) as { body: unknown[] }).body).toHaveLength(6);
    const wide = good();
    wide.set("start_date", "2026-07-22");
    // Pinterest's limit is the end at most 90 days past the start, so 91 days with both ends; the client asks for 90 at most.
    wide.set("end_date", "2026-10-20");
    expect((await get(A, wide)).status).toBe(200);
    wide.set("end_date", "2026-10-21");
    expect((await get(A, wide)).body).toEqual({ code: 1, message: "Parameter 'end_date' cannot be more than 90 days past start_date." });
    const named = change("columns", "SPEND_IN_MICRO_DOLLAR,CAMPAIGN_NAME");
    expect(((await get(A, named)) as { body: unknown[] }).body[0]).toEqual({ CAMPAIGN_ID: C1, DATE: "2026-10-01", SPEND_IN_MICRO_DOLLAR: 12_250_000, CAMPAIGN_NAME: "Test bridal boards" });
    // A column the row lacks reads 0; a campaign the account doesn't hold is left out.
    const other = change("campaign_ids", [C1, "999"]);
    other.set("columns", "TOTAL_CLICKTHROUGH,PAID_IMPRESSION");
    expect(((await get(A, other)) as { body: { TOTAL_CLICKTHROUGH: number }[] }).body.map((x) => x.TOTAL_CLICKTHROUGH)).toEqual([55, 165, 275]);
  });

  it("pages the campaign list by bookmark, tied to its list, and filters by status", async () => {
    const { get } = await ready(account({ pageCap: 1 }));
    const C = `/ad_accounts/${ACCOUNT}/campaigns`;
    const first = (await get(C, pinterestAdsCampaignParams(null))) as { body: { items: { id: string }[]; bookmark: string } };
    expect(first.body.items.map((i) => i.id)).toEqual([C1]);
    const second = (await get(C, pinterestAdsCampaignParams(first.body.bookmark))) as { body: { items: { id: string }[]; bookmark: null } };
    expect(second.body).toMatchObject({ items: [{ id: C2 }], bookmark: null });
    const elsewhere = new URLSearchParams({ page_size: "5", bookmark: first.body.bookmark });
    expect((await get(C, elsewhere)).status).toBe(400);
    expect((await get(C, { bookmark: "bm90IGEgYm9va21hcms" })).status).toBe(400);
    const all = (await ready()).get;
    expect(((await all(C, { order: "DESCENDING", page_size: "5" })) as { body: { items: { id: string }[] } }).body.items.map((i) => i.id)).toEqual([C2, C1]);
    expect(((await all(C, { page_size: "5" })) as { body: { items: unknown[] } }).body.items).toHaveLength(2);
    expect(((await all(C, { page_size: "5", entity_statuses: "PAUSED" })) as { body: { items: unknown[] } }).body.items).toHaveLength(1);
    for (const q of [{ page_size: "0" }, { page_size: "251" }, { entity_statuses: "LIVE" }, { order: "UP" }]) expect((await get(C, q)).status, JSON.stringify(q)).toBe(400);
  });

  it("answers the ad account, limits, outages and writes as Pinterest does", async () => {
    const data = account({ currency: "CAD" });
    const { mock, get } = await ready(data);
    expect((await get(`/ad_accounts/${ACCOUNT}`)).body).toMatchObject({ id: ACCOUNT, currency: "CAD" });
    data.rateLimited = 1;
    data.unavailable = 1;
    expect((await get(`/ad_accounts/${ACCOUNT}`)).status).toBe(429);
    expect((await get(`/ad_accounts/${ACCOUNT}`)).status).toBe(503);
    expect((await get(`/ad_accounts/${ACCOUNT}`)).status).toBe(200);
    const patch = await mock.fetch(`${ACCOUNT_URL}/campaigns`, { method: "PATCH", headers: { authorization: "Bearer pina_ADS1" }, body: "[]" });
    expect(patch.status).toBe(403);
    expect(mock.writes).toBe(1);
    data.scopes = ["ads:read", "ads:write"];
    expect((await mock.fetch(`${ACCOUNT_URL}/campaigns`, { method: "POST", headers: { authorization: "Bearer pina_ADS1" }, body: "[]" })).status).toBe(200);
    expect(mock.writes).toBe(2);
    await expect(mock.fetch(`${ACCOUNT_URL}/ad_groups`)).rejects.toThrow("not in the vendor's docs");
    await expect(mock.fetch("https://api.pinterest.com.example.test/v5/oauth/token", { method: "POST" })).rejects.toThrow();
  });
});
