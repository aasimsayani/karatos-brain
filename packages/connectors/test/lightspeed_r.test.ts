import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryStore, InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, runSync, type SourceBatch } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import {
  LIGHTSPEED_R_MOCK_READ_SCOPES,
  LIGHTSPEED_R_TEST_ACCOUNT,
  TEST_ORG,
  assertSynthetic,
  checkConnectorSync,
  lightspeedRCustomer,
  lightspeedRDocMock,
  lightspeedRItem,
  lightspeedRItemShop,
  lightspeedRSale,
  type LightspeedRMockData,
} from "@karatos/connector-testkit";
import {
  LIGHTSPEED_R_API_ORIGIN,
  LIGHTSPEED_R_CUSTOMER_PREFIX,
  LIGHTSPEED_R_PAGE,
  LIGHTSPEED_R_READ_SCOPES,
  LIGHTSPEED_R_RELATIONS,
  LIGHTSPEED_R_STREAMS,
  LIGHTSPEED_R_STREAM_SOURCES,
  LIGHTSPEED_R_TOKEN_URL,
  LIGHTSPEED_R_WRITES,
  LightspeedRApiError,
  LightspeedRConfigError,
  lightspeedCustomerRef,
  lightspeedRBucket,
  lightspeedRBucketWait,
  lightspeedRClient,
  lightspeedRConnector,
  lightspeedRCustomerEvent,
  lightspeedRCustomerRef,
  lightspeedRExtraScopes,
  lightspeedRId,
  lightspeedRItemEvent,
  lightspeedRItemSku,
  lightspeedRListPath,
  lightspeedRNextAllowed,
  lightspeedRNotReadEvent,
  lightspeedRRecords,
  lightspeedRSaleEvents,
  lightspeedRSku,
  lightspeedRStockEvent,
  memoryTokenStore,
  parseLightspeedRCursor,
  type LightspeedRClient,
  type LightspeedRContext,
  type LightspeedRCursor,
  type LightspeedRRecord,
} from "../src/index.js";

// Shaped like an app's client ID and secret and a customer key, assembled so no scanner mistakes them for real ones.
const ID = ["test", "0".repeat(28)].join("");
const SECRET = ["test", "1".repeat(36)].join("");
const KEY = ["test", "2".repeat(60)].join("");
const SEED = ["testrefresh", "3".repeat(13)].join("");
const NOW = new Date("2026-12-13T12:00:00.000Z");
const RECEIVED = NOW.toISOString();
const ACCT = LIGHTSPEED_R_TEST_ACCOUNT;
const BASE = `${LIGHTSPEED_R_API_ORIGIN}/API/V3/Account/${ACCT}`;
const noSleep = async () => {};

const ITEMS = lightspeedRItem.many(3);
const STOCK = lightspeedRItemShop.many(3);
const CUSTOMERS = lightspeedRCustomer.many(2);
const SALES = lightspeedRSale.many(2);
const SALE = SALES[0]!;
/** Another record like the first, with its own ID and change time. */
const saleLike = (n: number, over: Record<string, unknown> = {}) => ({ ...SALE, saleID: String(n), timeStamp: `2026-01-02T00:${String(n).padStart(2, "0")}:00+00:00`, completeTime: `2026-01-02T00:${String(n).padStart(2, "0")}:00+00:00`, ...over });

function store(over: Partial<LightspeedRMockData> = {}) {
  return lightspeedRDocMock({ clientId: ID, clientSecret: SECRET, refreshToken: SEED, items: ITEMS, itemShops: STOCK, customers: CUSTOMERS, sales: SALES, ...over });
}

function connector(mock = store(), over: Record<string, unknown> = {}) {
  return lightspeedRConnector({ accountId: ACCT, clientId: ID, clientSecret: SECRET, customerKey: KEY, tokens: memoryTokenStore(SEED), fetch: mock.fetch, sleep: noSleep, now: () => NOW, ...over });
}

async function collect(pages: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const page of pages) out.push(page);
  return out;
}

type Ev = { type: string; occurredAt?: string; idempotencyKey: string; payload: Record<string, unknown> };
const eventsOf = (out: SourceBatch[]) => out.flatMap((b) => b.events as Ev[]);
const cursorOf = (b: SourceBatch) => JSON.parse(b.cursor) as LightspeedRCursor;
const historical = (c: ReturnType<typeof connector>, cursor: string | null = null) => collect(c.historicalImport({ organizationId: TEST_ORG, cursor }));
const incremental = (c: ReturnType<typeof connector>, cursor: string | null = null) => collect(c.incrementalSync({ organizationId: TEST_ORG, cursor }));

/** A fetch that answers from a list of responses, recording what was asked. */
function scripted(responses: (() => Response)[]) {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next();
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
const raw = (status: number, text: string) => () => new Response(text, { status });
const token = (over: Record<string, unknown> = {}) =>
  json(200, { access_token: "testaccess-r-token-first", token_type: "bearer", expires_in: 3600, refresh_token: "testrefresh0000000000002", scope: `${LIGHTSPEED_R_MOCK_READ_SCOPES} systemuserid:7`, ...over });
const account = (id: string = ACCT) => json(200, { "@attributes": { count: "1" }, Account: { accountID: id, name: "Test Store" } });
const list = (resource: string, records: unknown, next = "", headers: Record<string, string> = {}) => json(200, { "@attributes": { next, previous: "" }, [resource]: records }, headers);

function client(fetch: typeof globalThis.fetch, over: Record<string, unknown> = {}) {
  const tokens = memoryTokenStore(SEED);
  return { tokens, client: lightspeedRClient({ accountId: ACCT, clientId: ID, clientSecret: SECRET, tokens, fetch, sleep: noSleep, clock: () => NOW.getTime(), ...over }) };
}

const ctx = (over: Partial<LightspeedRContext> = {}): LightspeedRContext => ({ receivedAt: RECEIVED, customerRef: (id) => lightspeedRCustomerRef(KEY, id), ...over });

describe("the Lightspeed R-Series client", () => {
  it("refreshes with the form Lightspeed documents, saves the new refresh token, checks the account, and reads with GETs only", async () => {
    const { fetch, sent } = scripted([token(), account(), list("Item", [{ itemID: "1" }, 3, null, [1]])]);
    const { client: c, tokens } = client(fetch);
    expect(await c.list("Item", null, null)).toEqual({ records: [{ itemID: "1" }], next: null });
    expect([sent[0]!.url, sent[0]!.init?.method]).toEqual([LIGHTSPEED_R_TOKEN_URL, "POST"]);
    expect(LIGHTSPEED_R_TOKEN_URL).toBe("https://cloud.lightspeedapp.com/auth/oauth/token");
    expect(new Headers(sent[0]!.init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(String(sent[0]!.init?.body)))).toEqual({ grant_type: "refresh_token", refresh_token: SEED, client_id: ID, client_secret: SECRET });
    expect(tokens.current).toBe("testrefresh0000000000002");
    expect([sent[1]!.url, sent[1]!.init?.method]).toEqual(["https://api.lightspeedapp.com/API/V3/Account.json", "GET"]);
    const first = new URL(sent[2]!.url);
    expect(`${first.origin}${first.pathname}`).toBe(`${BASE}/Item.json`);
    expect(Object.fromEntries(first.searchParams)).toEqual({ limit: "100", sort: "timeStamp", load_relations: '["Category"]', archived: "true" });
    expect(sent[2]!.init?.method).toBe("GET");
    expect(new Headers(sent[2]!.init?.headers).get("authorization")).toBe("Bearer testaccess-r-token-first");
    expect(sent[2]!.init?.body).toBeUndefined();
    expect(LIGHTSPEED_R_READ_SCOPES).toEqual(["employee:inventory_read", "employee:customers_read", "employee:register_read"]);
    expect(LIGHTSPEED_R_PAGE).toBe(100);
  });

  it("asks each list for changes since a time, with its relations, and checks the account once", async () => {
    const { fetch, sent } = scripted([token(), account(), list("Sale", []), list("ItemShop", []), list("Customer", [])]);
    const { client: c } = client(fetch);
    await c.list("Sale", "2026-01-01T00:00:00.000Z", null);
    await c.list("ItemShop", null, null);
    await c.list("Customer", null, null);
    const q = (n: number) => Object.fromEntries(new URL(sent[n]!.url).searchParams);
    expect(q(2)).toEqual({ limit: "100", sort: "timeStamp", load_relations: JSON.stringify(LIGHTSPEED_R_RELATIONS.Sale), timeStamp: ">=,2026-01-01T00:00:00.000Z" });
    expect(new URL(sent[2]!.url).search).toContain("timeStamp=%3E%3D%2C2026-01-01T00%3A00%3A00.000Z");
    expect(q(3)).toEqual({ limit: "100", sort: "timeStamp", load_relations: '["Item"]' });
    expect(q(4)).toEqual({ limit: "100", sort: "timeStamp", archived: "true" });
    expect(sent.filter((s) => s.url.endsWith("/Account.json"))).toHaveLength(1);
    expect(LIGHTSPEED_R_RELATIONS.Sale).toEqual(["SaleLines", "SaleLines.Item", "SalePayments", "SalePayments.PaymentType"]);
    await expect(c.list("Sale", "not a time", null)).rejects.toThrow(LightspeedRConfigError);
    await expect(c.list("Register" as never, null, null)).rejects.toThrow("not a Lightspeed list");
  });

  it("follows a next link on Lightspeed's own API host, and declines any other without sending the token", async () => {
    const next = `${BASE}/Item.json?after=abc&limit=100`;
    const { fetch, sent } = scripted([token(), account(), list("Item", [{ itemID: "1" }], next), list("Item", { itemID: "2" })]);
    const { client: c } = client(fetch);
    expect(await c.list("Item", null, null)).toEqual({ records: [{ itemID: "1" }], next });
    // One record comes back as an object.
    expect(await c.list("Item", null, next)).toEqual({ records: [{ itemID: "2" }], next: null });
    expect(sent[3]!.url).toBe(next);
    const elsewhere = [
      "http://api.lightspeedapp.com/API/V3/Account/1001/Item.json?after=a",
      "https://api.lightspeedapp.com.example.test/API/V3/Account/1001/Item.json",
      "https://example.test/API/V3/Account/1001/Item.json",
      `https://${"user:pw"}@api.lightspeedapp.com/API/V3/Account/1001/Item.json`,
      "https://api.lightspeedapp.com:8443/API/V3/Account/1001/Item.json",
      "https://api.lightspeedapp.com/API/V3/Account/1002/Item.json",
      "https://api.lightspeedapp.com/API/V3/Account/1001/Sale.json",
      "https://api.lightspeedapp.com/API/V3/Account/1001/Item.json/../Sale.json",
      "not a url",
      `${BASE}/Item.json?${"a".repeat(4100)}`,
    ];
    for (const url of elsewhere) {
      const s = scripted([token(), account(), list("Item", [{ itemID: "1" }], url)]);
      const k = client(s.fetch).client;
      await expect(k.list("Item", null, null), url).rejects.toThrow("not followed");
      // Handed one to follow, it isn't sent at all.
      await expect(k.list("Item", null, url), url).rejects.toThrow("not followed");
      expect(s.sent.map((r) => r.url).filter((u) => u === url), url).toEqual([]);
    }
  });

  it("stops on a page whose next page is itself", async () => {
    const next = `${BASE}/Item.json?after=abc`;
    const { fetch } = scripted([token(), account(), list("Item", [{ itemID: "1" }], next)]);
    await expect(client(fetch).client.list("Item", null, next)).rejects.toThrow("is itself");
  });

  it("tells a next link on the API host apart from anything else", () => {
    expect(lightspeedRNextAllowed(`${BASE}/Sale.json?after=x`, ACCT, "Sale")).toBe(true);
    expect(lightspeedRNextAllowed(`${BASE}/Sale.json`, ACCT, "Item")).toBe(false);
    expect(lightspeedRNextAllowed(`${BASE}/Sale.json`, "1002", "Sale")).toBe(false);
    expect(lightspeedRNextAllowed(`${BASE}/Sale.json?${"a".repeat(4096 - BASE.length - 11)}`, ACCT, "Sale")).toBe(true);
    expect(lightspeedRListPath(ACCT, "ItemShop")).toBe("/API/V3/Account/1001/ItemShop.json");
  });

  it("turns down settings that aren't an account number, client id or secret", () => {
    const fetch = scripted([]).fetch;
    for (const accountId of ["", "0", "01", "abc", "12a", "1".repeat(13), undefined]) {
      expect(() => client(fetch, { accountId }), String(accountId)).toThrow(LightspeedRConfigError);
    }
    expect(() => client(fetch, { accountId: " 1001 " })).not.toThrow();
    for (const clientId of ["", "short", "has space in it", undefined]) expect(() => client(fetch, { clientId }), String(clientId)).toThrow("LIGHTSPEED_R_CLIENT_ID");
    for (const clientSecret of ["", "short", undefined]) expect(() => client(fetch, { clientSecret }), String(clientSecret)).toThrow("LIGHTSPEED_R_CLIENT_SECRET");
  });

  it("asks for a refresh token before sending anything", async () => {
    const { fetch, sent } = scripted([]);
    const c = lightspeedRClient({ accountId: ACCT, clientId: ID, clientSecret: SECRET, tokens: memoryTokenStore("  "), fetch });
    await expect(c.granted()).rejects.toThrow("set LIGHTSPEED_R_REFRESH_TOKEN");
    expect(sent).toEqual([]);
  });

  it("stops on a connection holding any scope beyond the three read scopes, after keeping the new refresh token", async () => {
    for (const scope of ["employee:all", "employee:inventory employee:inventory_read", "employee:register_read employee:register", "employee:reports", "employee:inventory_read employee:product_cost"]) {
      const { fetch, sent } = scripted([token({ scope })]);
      const { client: c, tokens } = client(fetch);
      await expect(c.granted(), scope).rejects.toThrow(/holds more than the read scopes .*reconnect it with only employee:inventory_read employee:customers_read employee:register_read/);
      expect(tokens.current).toBe("testrefresh0000000000002");
      expect(sent).toHaveLength(1);
    }
  });

  it("stops when Lightspeed doesn't say which scopes the connection has", async () => {
    for (const scope of [undefined, "", "  ", 5]) {
      const { fetch } = scripted([token({ scope })]);
      await expect(client(fetch).client.granted(), String(scope)).rejects.toThrow("did not say which scopes");
    }
  });

  it("reports which read scopes were granted, and only those", async () => {
    const { fetch } = scripted([token({ scope: "employee:inventory_read systemuserid:7" })]);
    expect([...(await client(fetch).client.granted())]).toEqual(["employee:inventory_read"]);
    expect(lightspeedRExtraScopes("employee:inventory_read  systemuserid:12 employee:all systemuserid:x")).toEqual(["employee:all", "systemuserid:x"]);
    expect(lightspeedRExtraScopes(LIGHTSPEED_R_MOCK_READ_SCOPES)).toEqual([]);
  });

  it("stops on a token for another store", async () => {
    const { fetch } = scripted([token(), account("1002")]);
    await expect(client(fetch).client.list("Item", null, null)).rejects.toThrow("different store");
    const odd = scripted([token(), json(200, { Account: [{ accountID: 1001 }, { accountID: "9" }] }), list("Item", [])]);
    await expect(client(odd.fetch).client.list("Item", null, null)).resolves.toEqual({ records: [], next: null });
    const none = scripted([token(), json(200, { Account: [{ accountID: null }] })]);
    await expect(client(none.fetch).client.list("Item", null, null)).rejects.toThrow("different store");
    const bare = scripted([token(), json(200, [])]);
    await expect(client(bare.fetch).client.list("Item", null, null)).rejects.toThrow("different store");
  });

  it("keeps the old refresh token when Lightspeed gives none, and trims the new one", async () => {
    const a = scripted([token({ refresh_token: undefined })]);
    const one = client(a.fetch);
    await one.client.granted();
    expect(one.tokens.current).toBe(SEED);
    const b = scripted([token({ refresh_token: "  testrefresh0000000000009 \n" })]);
    const two = client(b.fetch);
    await two.client.granted();
    expect(two.tokens.current).toBe("testrefresh0000000000009");
    const c = scripted([token({ refresh_token: "   " })]);
    const three = client(c.fetch);
    await three.client.granted();
    expect(three.tokens.current).toBe(SEED);
  });

  it("stops on a refresh Lightspeed declined, naming its error code but never the token", async () => {
    for (const [response, expected] of [
      [json(400, { error: "invalid_grant" }), "HTTP 400, invalid_grant"],
      [json(401, { error: "Bad Code With Spaces" }), "HTTP 401)"],
      [raw(500, "not json"), "HTTP 500)"],
      [json(200, { access_token: "short" }), "HTTP 200)"],
      [json(200, { access_token: 5 }), "HTTP 200)"],
      [json(200, [1]), "HTTP 200)"],
    ] as const) {
      const { fetch } = scripted([response]);
      const error = await client(fetch, { retries: 0 }).client.granted().catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(LightspeedRApiError);
      expect((error as Error).message).toContain(expected);
      expect((error as Error).message).not.toContain(SEED);
    }
  });

  it("keeps the access token until a minute before it runs out", async () => {
    let now = NOW.getTime();
    const { fetch, sent } = scripted([token({ expires_in: 3600 }), token({ expires_in: 3600 })]);
    const { client: c } = client(fetch, { clock: () => now });
    await c.granted();
    now += 3600_000 - 61_000;
    await c.granted();
    expect(sent).toHaveLength(1);
    now += 2_000;
    await c.granted();
    expect(sent).toHaveLength(2);
  });

  it("keeps a token ten minutes when expires_in can't be read", async () => {
    for (const expires_in of [undefined, "3600", 0, -5, 1.5, 10_000_000]) {
      let now = NOW.getTime();
      const { fetch, sent } = scripted([token({ expires_in }), token()]);
      const { client: c } = client(fetch, { clock: () => now });
      await c.granted();
      now += 600_000 - 61_000;
      await c.granted();
      expect(sent, String(expires_in)).toHaveLength(1);
      now += 2_000;
      await c.granted();
      expect(sent, String(expires_in)).toHaveLength(2);
    }
  });

  it("runs one refresh at a time, so two reads never spend the same refresh token", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshes = 0;
    const fetch = (async (url: string | URL) => {
      if (String(url) === LIGHTSPEED_R_TOKEN_URL) {
        refreshes++;
        await gate;
        return token()();
      }
      return String(url).endsWith("Account.json") ? account()() : list("Item", [])();
    }) as typeof globalThis.fetch;
    const { client: c } = client(fetch);
    const both = Promise.all([c.list("Item", null, null), c.list("Item", null, null)]);
    release();
    await both;
    expect(refreshes).toBe(1);
  });

  it("refreshes once on a 401, then gives up", async () => {
    const { fetch, sent } = scripted([token(), account(), json(401, {}), token(), list("Item", [])]);
    await client(fetch).client.list("Item", null, null);
    expect(sent.filter((s) => s.url === LIGHTSPEED_R_TOKEN_URL)).toHaveLength(2);
    const again = scripted([token(), json(401, {}), token(), json(401, {})]);
    await expect(client(again.fetch).client.list("Item", null, null)).rejects.toMatchObject({ status: 401 });
  });

  it("names the scopes on a 403, and the status on other errors", async () => {
    const forbidden = scripted([token(), account(), json(403, {})]);
    await expect(client(forbidden.fetch).client.list("Customer", null, null)).rejects.toThrow(/HTTP 403.*employee:customers_read/);
    const missing = scripted([token(), account(), json(404, {})]);
    await expect(client(missing.fetch).client.list("Customer", null, null)).rejects.toThrow("Lightspeed Customer answered HTTP 404");
    const notJson = scripted([token(), account(), raw(200, "<html>")]);
    await expect(client(notJson.fetch).client.list("Customer", null, null)).rejects.toThrow("did not answer with JSON");
    const notObject = scripted([token(), account(), json(200, [1])]);
    await expect(client(notObject.fetch).client.list("Customer", null, null)).rejects.toThrow("did not answer with an object");
    const noAttributes = scripted([token(), account(), json(200, { Customer: [{ customerID: "1" }] })]);
    await expect(client(noAttributes.fetch).client.list("Customer", null, null)).resolves.toEqual({ records: [{ customerID: "1" }], next: null });
    const blankNext = scripted([token(), account(), json(200, { "@attributes": { next: "  " } })]);
    await expect(client(blankNext.fetch).client.list("Customer", null, null)).resolves.toEqual({ records: [], next: null });
  });

  it("waits out 429s and brief outages, honoring Retry-After up to a minute, else the bucket, then leaves the error to runSync", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const { fetch } = scripted([
      token(),
      account(),
      json(429, {}, { "retry-after": "3" }),
      json(503, {}),
      json(429, {}, { "retry-after": "600" }),
      list("Item", []),
    ]);
    await client(fetch, { sleep }).client.list("Item", null, null);
    expect(waits).toEqual([3000, 2000, 60_000]);
    waits.length = 0;
    const bucketed = scripted([token(), account(), json(429, {}, { "x-ls-api-bucket-level": "95/90", "x-ls-api-drip-rate": "2" }), json(502, {}), json(504, {}), list("Item", [])]);
    await client(bucketed.fetch, { sleep }).client.list("Item", null, null);
    expect(waits).toEqual([8000, 2000, 4000]);
    waits.length = 0;
    const lasting = scripted([token(), account(), json(429, {}), json(429, {}), json(429, {}), json(429, {})]);
    await expect(client(lasting.fetch, { sleep }).client.list("Item", null, null)).rejects.toMatchObject({ status: 429, message: expect.stringContaining("picks up from the checkpoint") });
    expect(waits).toEqual([1000, 2000, 4000]);
    const outage = scripted([token(), account(), json(503, {})]);
    await expect(client(outage.fetch, { sleep, retries: 0 }).client.list("Item", null, null)).rejects.toThrow("answered HTTP 503");
  });

  it("drains the bucket before it runs dry, rather than running into a 429", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const { fetch } = scripted([token(), account(), list("Item", [], "", { "x-ls-api-bucket-level": "85/90", "x-ls-api-drip-rate": "1" }), list("Item", [], "", { "x-ls-api-bucket-level": "80/90" })]);
    const { client: c } = client(fetch, { sleep });
    await c.list("Item", null, null);
    await c.list("Item", null, null);
    expect(waits).toEqual([5000]);
  });

  it("reads the bucket headers, and how long to wait for room", () => {
    expect(lightspeedRBucket("1/60", null)).toEqual({ used: 1, size: 60, drip: 1 });
    expect(lightspeedRBucket(" 12.5/90 ", " 2.5 ")).toEqual({ used: 12.5, size: 90, drip: 2.5 });
    for (const level of [null, "", "90", "a/90", "1/0", "1/-1", "1//90", "1/90/2"]) expect(lightspeedRBucket(level, "1"), String(level)).toBeNull();
    expect(lightspeedRBucket("1/90", "0")).toBeNull();
    expect(lightspeedRBucket("1/90", "fast")).toEqual({ used: 1, size: 90, drip: 1 });
    expect(lightspeedRBucketWait(null)).toBe(0);
    expect(lightspeedRBucketWait({ used: 80, size: 90, drip: 1 })).toBe(0);
    expect(lightspeedRBucketWait({ used: 81, size: 90, drip: 1 })).toBe(1);
    expect(lightspeedRBucketWait({ used: 90, size: 90, drip: 4 })).toBe(3);
    expect(lightspeedRBucketWait({ used: 900, size: 90, drip: 1 })).toBe(60);
  });

  it("reads one record or many", () => {
    expect(lightspeedRRecords([{ a: 1 }, null, 2, [3], { b: 2 }])).toEqual([{ a: 1 }, { b: 2 }]);
    expect(lightspeedRRecords({ a: 1 })).toEqual([{ a: 1 }]);
    expect(lightspeedRRecords(undefined)).toEqual([]);
    expect(lightspeedRRecords("x")).toEqual([]);
  });
});

describe("Lightspeed R-Series records", () => {
  it("reads R-Series IDs and SKUs", () => {
    expect(lightspeedRId("12")).toBe("12");
    expect(lightspeedRId(" 12 ")).toBe("12");
    expect(lightspeedRId(12)).toBe("12");
    for (const v of ["0", 0, "-1", "1.5", 1.5, "abc", "", null, undefined, "1".repeat(13), {}]) expect(lightspeedRId(v), String(v)).toBeUndefined();
    expect(lightspeedRSku({ customSku: " RING-1 ", systemSku: "210000000001" }, "1")).toBe("RING-1");
    expect(lightspeedRSku({ customSku: "", systemSku: "210000000001" }, "1")).toBe("210000000001");
    expect(lightspeedRSku({}, "1")).toBe(lightspeedRItemSku("1"));
    expect(lightspeedRItemSku("9")).toBe("lightspeed_r-item-9");
  });

  it("turns an item into product.updated with its one variant, its SKU, default price and category", () => {
    const e = lightspeedRItemEvent(ITEMS[0]!, ctx())!;
    expect(e).toEqual({
      id: "lightspeed_r_item:1:2026-01-01T00:01:00.000Z:ACTIVE",
      type: "product.updated",
      occurredAt: "2026-01-01T00:01:00.000Z",
      receivedAt: RECEIVED,
      idempotencyKey: "lightspeed_r:item:1:2026-01-01T00:01:00.000Z:ACTIVE",
      payload: {
        productId: "lightspeed_r:item:1",
        title: "Test 14k ring 1",
        status: "ACTIVE",
        vendor: null,
        productType: "Jewelry/Rings",
        tags: [],
        variants: [{ variantId: "lightspeed_r:item:1", sku: "SKU-TEST-0001", priceCents: 125050, inventoryQuantity: null }],
      },
    });
    const archived = lightspeedRItemEvent({ ...ITEMS[0]!, archived: "true", Category: { name: "Rings" }, Prices: { ItemPrice: { amount: "10", useTypeID: "1" } }, description: " " }, ctx())!;
    expect(archived.payload).toMatchObject({ status: "ARCHIVED", productType: "Rings", title: "Lightspeed item 1", variants: [{ priceCents: 1000 }] });
    expect(archived.idempotencyKey).toContain(":ARCHIVED");
    expect(lightspeedRItemEvent({ ...ITEMS[0]!, archived: true }, ctx())!.payload.status).toBe("ARCHIVED");
    const bare = lightspeedRItemEvent({ itemID: "4" }, ctx())!;
    expect(bare).toMatchObject({ occurredAt: undefined, idempotencyKey: "lightspeed_r:item:4:unknown:ACTIVE", payload: { productType: null, variants: [{ sku: "lightspeed_r-item-4", priceCents: null }] } });
    const msrpOnly = lightspeedRItemEvent({ itemID: "5", Prices: { ItemPrice: [{ amount: "9", useType: "MSRP", useTypeID: "2" }] } }, ctx())!;
    expect((msrpOnly.payload.variants as { priceCents: unknown }[])[0]!.priceCents).toBeNull();
    const named = lightspeedRItemEvent({ itemID: "6", Prices: { ItemPrice: [{ amount: "9", useType: "MSRP", useTypeID: "1" }, { amount: "10", useType: "Default", useTypeID: "4" }] } }, ctx())!;
    expect((named.payload.variants as { priceCents: unknown }[])[0]!.priceCents).toBe(1000);
    expect(lightspeedRItemEvent({ itemID: "x" }, ctx())).toBeNull();
    expect(lightspeedRItemEvent(null as unknown as LightspeedRRecord, ctx())).toBeNull();
  });

  it("turns a shop's stock into a count for that shop, dated when read, leaving out the total across shops", () => {
    const row = { ...STOCK[0]!, Item: ITEMS[0]! };
    expect(lightspeedRStockEvent(row, ctx())).toEqual({
      id: "lightspeed_r_count:1:1:2026-01-01T01:41:00.000Z",
      type: "inventory.counted",
      occurredAt: RECEIVED,
      receivedAt: RECEIVED,
      idempotencyKey: "lightspeed_r:count:1:1:2026-01-01T01:41:00.000Z",
      payload: { sku: "SKU-TEST-0001", onHand: 3, variantId: "lightspeed_r:item:1", locationId: "lightspeed_r:shop:1" },
    });
    expect(lightspeedRStockEvent({ ...row, shopID: "0" }, ctx())).toBeNull();
    expect(lightspeedRStockEvent({ ...row, itemID: "0" }, ctx())).toBeNull();
    expect(lightspeedRStockEvent(null as unknown as LightspeedRRecord, ctx())).toBeNull();
    const noItem = lightspeedRStockEvent({ itemID: "2", shopID: "3", qoh: "1.5" }, ctx())!;
    expect(noItem.payload).toEqual({ sku: "lightspeed_r-item-2", onHand: null, variantId: "lightspeed_r:item:2", locationId: "lightspeed_r:shop:3" });
    expect(noItem.idempotencyKey).toBe(`lightspeed_r:count:2:3:${RECEIVED}`);
    expect(lightspeedRStockEvent({ itemID: "2", shopID: "3", qoh: "-2" }, ctx())!.payload.onHand).toBe(-2);
  });

  it("turns a customer into a profile under a keyed reference, with no consent assumed, and leaves archived ones out", () => {
    const e = lightspeedRCustomerEvent(CUSTOMERS[0]!, ctx())!;
    const ref = lightspeedRCustomerRef(KEY, "1")!;
    const mac = ref.slice(LIGHTSPEED_R_CUSTOMER_PREFIX.length);
    expect(e).toEqual({
      id: `lightspeed_r_customer:${mac}:2026-01-01T03:21:00.000Z`,
      type: "customer.profile_updated",
      occurredAt: "2026-01-01T03:21:00.000Z",
      receivedAt: RECEIVED,
      idempotencyKey: `lightspeed_r:customer:${mac}:2026-01-01T03:21:00.000Z`,
      payload: { customerId: ref, name: `Lightspeed customer ${mac.slice(0, 8)}`, marketingConsent: false },
    });
    expect(JSON.stringify(e)).not.toMatch(/Test|example\.test|555|1990/);
    expect(lightspeedRCustomerEvent({ ...CUSTOMERS[0]!, archived: "true" }, ctx())).toBeNull();
    expect(lightspeedRCustomerEvent({ customerID: "0" }, ctx())).toBeNull();
    expect(lightspeedRCustomerEvent(null as unknown as LightspeedRRecord, ctx())).toBeNull();
    expect(lightspeedRCustomerEvent({ customerID: "3" }, ctx())!.idempotencyKey).toMatch(/:unknown$/);
  });

  it("keys customer references by the instance's key and the ID, apart from X-Series ones", () => {
    const ref = lightspeedRCustomerRef(KEY, "1")!;
    expect(ref).toMatch(/^lightspeed_r:customer:[0-9a-f]{32}$/);
    expect(lightspeedRCustomerRef(KEY, " 1 ")).toBe(ref);
    expect(lightspeedRCustomerRef(KEY, 1)).toBe(ref);
    expect(lightspeedRCustomerRef(["test", "4".repeat(60)].join(""), "1")).not.toBe(ref);
    expect(lightspeedRCustomerRef(KEY, "2")).not.toBe(ref);
    expect(lightspeedRCustomerRef(KEY, "0")).toBeUndefined();
    expect(lightspeedRCustomerRef(KEY, undefined)).toBeUndefined();
    expect(() => lightspeedRCustomerRef("short", "1")).toThrow("CUSTOMER_REF_KEY");
    expect(ref.slice(LIGHTSPEED_R_CUSTOMER_PREFIX.length)).not.toBe(lightspeedCustomerRef(KEY, "00000000-0000-4000-8000-000000000001")!.slice(-32));
    // Its own label, so the same number can never give an X-Series reference.
    expect(ref).toBe(`lightspeed_r:customer:${createHmac("sha256", KEY).update("lightspeed_r_customer:1", "utf8").digest("hex").slice(0, 32)}`);
  });

  it("turns a completed sale into its state, the sale and how it was paid", () => {
    const events = lightspeedRSaleEvents(SALE, ctx());
    const customerId = lightspeedRCustomerRef(KEY, "1");
    expect(events).toEqual([
      {
        id: "lightspeed_r_order:1:2026-01-01T05:01:00.000Z",
        type: "order.updated",
        occurredAt: "2026-01-01T05:01:00.000Z",
        receivedAt: RECEIVED,
        idempotencyKey: "lightspeed_r:order:1:2026-01-01T05:01:00.000Z",
        payload: {
          orderId: "lightspeed_r:sale:1",
          locationId: "lightspeed_r:shop:1",
          registerId: "lightspeed_r:register:1",
          createdAt: "2026-01-01T05:01:00.000Z",
          state: "CLOSED",
          channel: "store",
          totalCents: 125060,
          lineCount: 1,
          linesComplete: true,
          customerId,
        },
      },
      {
        id: "lightspeed_r_sale:1",
        type: "sale.completed",
        occurredAt: "2026-01-01T05:01:00.000Z",
        receivedAt: RECEIVED,
        idempotencyKey: "lightspeed_r:sale:1",
        payload: {
          saleId: "lightspeed_r:sale:1",
          customerId,
          channel: "store",
          lines: [{ sku: "SKU-TEST-0001", quantity: 1, unitPriceCents: 125050, discountCents: 10000 }],
          totalCents: 125060,
          payments: [{ method: "card", amountCents: 125060 }],
        },
      },
    ]);
    const text = JSON.stringify(events);
    expect(text).not.toMatch(/TEST-1"|640|employee|"7"/);
  });

  it("records an open or voided sale's state only", () => {
    const open = lightspeedRSaleEvents({ ...SALE, completed: "false" }, ctx());
    expect(open.map((e) => e.type)).toEqual(["order.updated"]);
    expect(open[0]!.payload).toMatchObject({ state: "OPEN" });
    expect(open[0]!.payload.cancelledAt).toBeUndefined();
    const voided = lightspeedRSaleEvents({ ...SALE, voided: "true" }, ctx());
    expect(voided.map((e) => e.type)).toEqual(["order.updated"]);
    expect(voided[0]!.payload).toMatchObject({ state: "VOIDED", cancelledAt: "2026-01-01T05:01:00.000Z" });
    expect(lightspeedRSaleEvents({ ...SALE, completed: true }, ctx())).toHaveLength(2);
  });

  it("turns lines taken back into a return against the refund sale, and an exchange into both", () => {
    const back = { saleLineID: "9", itemID: "2", unitQuantity: "-1", unitPrice: "500.00", calcTotal: "-500.00", Item: { customSku: "SKU-TEST-0002" } };
    const refund = lightspeedRSaleEvents({ ...SALE, saleID: "40", total: "-500.00", SaleLines: { SaleLine: back } }, ctx());
    expect(refund.map((e) => e.type)).toEqual(["order.updated", "sale.returned"]);
    expect(refund[1]).toMatchObject({ idempotencyKey: "lightspeed_r:return:40", occurredAt: "2026-01-01T05:01:00.000Z", payload: { saleId: "lightspeed_r:sale:40", returnId: "lightspeed_r:return:40", lines: [{ sku: "SKU-TEST-0002", quantity: 1, refundCents: 50000 }] } });
    const exchange = lightspeedRSaleEvents({ ...SALE, SaleLines: { SaleLine: [(SALE.SaleLines as { SaleLine: unknown }).SaleLine, { ...back, calcTotal: "x" }] } }, ctx());
    expect(exchange.map((e) => e.type)).toEqual(["order.updated", "sale.completed", "sale.returned"]);
    expect((exchange[2]!.payload.lines as unknown[])[0]).toEqual({ sku: "SKU-TEST-0002", quantity: 1, refundCents: null });
  });

  it("gives no sale for a completed sale with nothing sold or nothing to pay", () => {
    expect(lightspeedRSaleEvents({ ...SALE, SaleLines: {} }, ctx()).map((e) => e.type)).toEqual(["order.updated"]);
    expect(lightspeedRSaleEvents({ ...SALE, total: "0" }, ctx()).map((e) => e.type)).toEqual(["order.updated"]);
    expect(lightspeedRSaleEvents({ ...SALE, total: undefined, calcTotal: undefined }, ctx()).map((e) => e.type)).toEqual(["order.updated"]);
    expect(lightspeedRSaleEvents({ ...SALE, total: undefined, calcTotal: "5" }, ctx()).map((e) => e.type)).toEqual(["order.updated", "sale.completed"]);
  });

  it("reads each line's SKU from its item, else a stand-in, and its price before discount and the discounts", () => {
    const lines = [
      { itemID: "3", unitQuantity: "2", unitPrice: "10.00", calcLineDiscount: "-1.50", calcTransactionDiscount: "0.50", Item: { systemSku: "210000000003" } },
      { itemID: "4", unitQuantity: "1", unitPrice: "5", Item: {} },
      { saleLineID: "77", unitQuantity: "1.5", unitPrice: "x" },
      { unitQuantity: "1", unitPrice: "1", calcLineDiscount: "2" },
    ];
    const sold = lightspeedRSaleEvents({ ...SALE, SaleLines: { SaleLine: lines } }, ctx())[1]!;
    expect(sold.payload.lines).toEqual([
      { sku: "210000000003", quantity: 2, unitPriceCents: 1000, discountCents: 200 },
      { sku: "lightspeed_r-item-4", quantity: 1, unitPriceCents: 500, discountCents: 0 },
      { sku: "lightspeed_r-line-1-77", quantity: null, unitPriceCents: null, discountCents: 0 },
      { sku: "lightspeed_r-line-1-3", quantity: 1, unitPriceCents: 100, discountCents: 200 },
    ]);
  });

  it("lists each payment by method, leaves out archived and empty ones, and falls back to other", () => {
    const payments = [
      { amount: "100", PaymentType: { name: "Cash" } },
      { amount: "50.5", PaymentType: { name: "Gift Card" } },
      { amount: "20", archived: "true", PaymentType: { name: "Cash" } },
      { amount: "-5", PaymentType: { name: "Cash" } },
      { amount: "x", PaymentType: { name: "Cash" } },
      { amount: "10" },
    ];
    const sold = lightspeedRSaleEvents({ ...SALE, SalePayments: { SalePayment: payments } }, ctx())[1]!;
    expect(sold.payload.payments).toEqual([
      { method: "cash", amountCents: 10000 },
      { method: "gift_card", amountCents: 5050 },
      { method: "other", amountCents: 1000 },
    ]);
    const none = lightspeedRSaleEvents({ ...SALE, SalePayments: { SalePayment: [{ amount: "0" }] } }, ctx())[1]!;
    expect(none.payload.payments).toEqual([{ method: "other", amountCents: 125060 }]);
  });

  it("leaves out what a sale doesn't have, and keys a change by its time", () => {
    const bare = lightspeedRSaleEvents({ saleID: "5", completed: "false" }, ctx());
    expect(bare).toEqual([
      { id: "lightspeed_r_order:5:unknown", type: "order.updated", occurredAt: undefined, receivedAt: RECEIVED, idempotencyKey: "lightspeed_r:order:5:unknown", payload: { orderId: "lightspeed_r:sale:5", state: "OPEN", channel: "store", totalCents: null, lineCount: 0, linesComplete: true } },
    ]);
    expect(lightspeedRSaleEvents({ ...SALE, customerID: "0" }, ctx())[0]!.payload.customerId).toBeUndefined();
    expect(lightspeedRSaleEvents({ saleID: "x" }, ctx())).toEqual([]);
    expect(lightspeedRSaleEvents(null as unknown as LightspeedRRecord, ctx())).toEqual([]);
    // A sale with no readable completion time has an undated sale, which dead-letters.
    expect(lightspeedRSaleEvents({ ...SALE, completeTime: null }, ctx())[1]!.occurredAt).toBeUndefined();
  });

  it("says which list wasn't read and why, undated so it dead-letters", () => {
    const scope = lightspeedRNotReadEvent("customers", "employee:customers_read", null, ctx());
    expect(scope).toMatchObject({ type: "lightspeed_r.stream_not_read", occurredAt: undefined, idempotencyKey: "lightspeed_r:not_read:customers:scope", payload: { stream: "customers", scope: "employee:customers_read", status: null } });
    expect(scope.payload.reason).toContain("not granted employee:customers_read");
    const declined = lightspeedRNotReadEvent("sales", "employee:register_read", 403, ctx());
    expect(declined.idempotencyKey).toBe("lightspeed_r:not_read:sales:403");
    expect(declined.payload.reason).toContain("HTTP 403");
  });
});

describe("the Lightspeed R-Series connector", () => {
  it("imports items, stock, customers and sales, in that order, five years of sales, from the start", async () => {
    const mock = store();
    const out = await historical(connector(mock));
    expect(mock.reads).toEqual([
      { list: "Item", timeStamp: null, after: null },
      { list: "ItemShop", timeStamp: null, after: null },
      { list: "Customer", timeStamp: null, after: null },
      { list: "Sale", timeStamp: "2021-12-13T12:00:00.000Z", after: null },
    ]);
    expect(eventsOf(out).map((e) => e.type)).toEqual([
      ...Array(3).fill("product.updated"),
      ...Array(3).fill("inventory.counted"),
      ...Array(2).fill("customer.profile_updated"),
      "order.updated",
      "sale.completed",
      "order.updated",
      "sale.completed",
    ]);
    expect(cursorOf(out.at(-1)!)).toEqual({
      pass: "historical",
      step: 4,
      since: { items: "2026-01-01T00:03:00.000Z", stock: "2026-01-01T01:43:00.000Z", customers: "2026-01-01T03:22:00.000Z", sales: "2026-01-01T05:02:00.000Z" },
      next: null,
      latest: null,
      denied: [],
    });
    expect(LIGHTSPEED_R_STREAMS).toEqual(["items", "stock", "customers", "sales"]);
    expect(Object.values(LIGHTSPEED_R_STREAM_SOURCES).map((s) => s.scope)).toEqual(["employee:inventory_read", "employee:inventory_read", "employee:customers_read", "employee:register_read"]);
  });

  it("gives stock the SKU of its item, and the history window follows historyYears", async () => {
    const mock = store();
    const out = await historical(connector(mock, { historyYears: 2 }));
    expect(eventsOf(out).filter((e) => e.type === "inventory.counted").map((e) => e.payload.sku)).toEqual(["SKU-TEST-0001", "SKU-TEST-0002", "SKU-TEST-0003"]);
    expect(mock.reads.at(-1)!.timeStamp).toBe("2024-12-13T12:00:00.000Z");
  });

  it("follows next links page by page, keeping the link and the latest change in the checkpoint", async () => {
    const mock = store({ pageSize: 2 });
    const out = await historical(connector(mock));
    expect(mock.reads.map((r) => [r.list, r.after === null ? null : "cursor"])).toEqual([
      ["Item", null],
      ["Item", "cursor"],
      ["ItemShop", null],
      ["ItemShop", "cursor"],
      ["Customer", null],
      ["Sale", null],
    ]);
    const mid = cursorOf(out[0]!);
    expect(mid.step).toBe(0);
    expect(mid.next).toMatch(/^https:\/\/api\.lightspeedapp\.com\/API\/V3\/Account\/1001\/Item\.json\?/);
    expect(mid.latest).toBe("2026-01-01T00:02:00.000Z");
    expect(mid.since.items).toBeNull();
    expect(cursorOf(out[1]!)).toMatchObject({ step: 1, next: null, latest: null, since: { items: "2026-01-01T00:03:00.000Z" } });
  });

  it("stops when a next link points away from Lightspeed's API host, never sending the token there", async () => {
    const mock = store({ pageSize: 1, nextOrigin: "https://example.test" });
    await expect(historical(connector(mock))).rejects.toThrow("not followed");
    expect(mock.fetch.calls.map((c) => new URL(c.url).origin).filter((o) => o !== "https://api.lightspeedapp.com" && o !== "https://cloud.lightspeedapp.com")).toEqual([]);
  });

  it("leaves a finished import finished, and resumes an interrupted one on its page", async () => {
    const mock = store({ pageSize: 2 });
    const out = await historical(connector(mock));
    const again = store();
    expect(await historical(connector(again), out.at(-1)!.cursor)).toEqual([]);
    expect(again.reads).toEqual([]);
    const resumed = store({ pageSize: 2 });
    const rest = await historical(connector(resumed), out[0]!.cursor);
    expect(resumed.reads[0]).toMatchObject({ list: "Item", after: expect.any(String) });
    expect(eventsOf(rest).filter((e) => e.type === "product.updated")).toHaveLength(1);
    expect(rest.at(-1)!.cursor).toBe(out.at(-1)!.cursor);
  });

  it("reads only what changed since the last pass, pass after pass, carrying on from a finished import", async () => {
    const first = await historical(connector(store()));
    const later = store();
    const out = await incremental(connector(later), first.at(-1)!.cursor);
    expect(later.reads.map((r) => r.timeStamp)).toEqual(["2026-01-01T00:03:00.000Z", "2026-01-01T01:43:00.000Z", "2026-01-01T03:22:00.000Z", "2026-01-01T05:02:00.000Z"]);
    // The latest record of each list comes back once more, as a duplicate.
    expect(eventsOf(out).map((e) => e.type)).toEqual(["product.updated", "inventory.counted", "customer.profile_updated", "order.updated", "sale.completed"]);
    const done = cursorOf(out.at(-1)!);
    expect(done).toMatchObject({ pass: "incremental", step: 4 });
    const newer = store({ items: [...ITEMS, { ...ITEMS[0]!, itemID: "9", timeStamp: "2026-02-01T00:00:00+00:00" }] });
    const next = await incremental(connector(newer), out.at(-1)!.cursor);
    expect(cursorOf(next.at(-1)!).since.items).toBe("2026-02-01T00:00:00.000Z");
    // An incremental sync with no checkpoint reads everything, and five years of sales.
    const cold = store();
    await incremental(connector(cold));
    expect(cold.reads.map((r) => r.timeStamp)).toEqual([null, null, null, "2021-12-13T12:00:00.000Z"]);
    // An interrupted historical pass isn't taken over by an incremental one.
    const mid = await historical(connector(store({ pageSize: 2 })));
    const fresh = store();
    await incremental(connector(fresh), mid[0]!.cursor);
    expect(fresh.reads[0]).toEqual({ list: "Item", timeStamp: null, after: null });
  });

  it("keeps a list's checkpoint when a pass finds nothing new", async () => {
    const first = await historical(connector(store()));
    const empty = store({ items: [], itemShops: [], customers: [], sales: [] });
    const out = await incremental(connector(empty), first.at(-1)!.cursor);
    expect(cursorOf(out.at(-1)!).since).toEqual(cursorOf(first.at(-1)!).since);
    expect(eventsOf(out)).toEqual([]);
  });

  it("skips a list whose scope wasn't granted, never asking for it, with one notice until it changes", async () => {
    const mock = store({ scope: "employee:inventory_read employee:register_read systemuserid:7" });
    const out = await historical(connector(mock));
    expect(mock.reads.map((r) => r.list)).toEqual(["Item", "ItemShop", "Sale"]);
    const notices = eventsOf(out).filter((e) => e.type === "lightspeed_r.stream_not_read");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.payload).toMatchObject({ stream: "customers", scope: "employee:customers_read", status: null });
    expect(cursorOf(out.at(-1)!).denied).toEqual(["customers"]);
    expect(cursorOf(out.at(-1)!).since.customers).toBeNull();
    // The next pass says nothing more about it, and picks it up once the scope is granted.
    const again = await incremental(connector(store({ scope: "employee:inventory_read employee:register_read" })), out.at(-1)!.cursor);
    expect(eventsOf(again).filter((e) => e.type === "lightspeed_r.stream_not_read")).toEqual([]);
    const granted = store();
    const fixed = await incremental(connector(granted), again.at(-1)!.cursor);
    expect(granted.reads.map((r) => r.list)).toContain("Customer");
    expect(cursorOf(fixed.at(-1)!).denied).toEqual([]);
  });

  it("skips a list Lightspeed declines with a 403 and reads the rest; other errors go to runSync", async () => {
    const declining: LightspeedRClient = {
      granted: async () => new Set(LIGHTSPEED_R_READ_SCOPES),
      list: async (resource) => {
        if (resource === "Customer") throw new LightspeedRApiError("declined", 403);
        return { records: [], next: null };
      },
    };
    const out = await historical(connector(store(), { client: declining }));
    expect(eventsOf(out).map((e) => [e.type, e.payload.status])).toEqual([["lightspeed_r.stream_not_read", 403]]);
    expect(out).toHaveLength(4);
    const failing: LightspeedRClient = { ...declining, list: async () => Promise.reject(new LightspeedRApiError("down", 500)) };
    await expect(historical(connector(store(), { client: failing }))).rejects.toThrow("down");
    const odd: LightspeedRClient = { ...declining, list: async () => Promise.reject(new Error("other")) };
    await expect(historical(connector(store(), { client: odd }))).rejects.toThrow("other");
  });

  it("keeps the latest change of a page even when its records come out of order", async () => {
    const shuffled: LightspeedRClient = {
      granted: async () => new Set(LIGHTSPEED_R_READ_SCOPES),
      list: async (resource) => ({ records: resource === "Item" ? [ITEMS[2]!, ITEMS[0]!] : [], next: null }),
    };
    const out = await historical(connector(store(), { client: shuffled }));
    expect(cursorOf(out.at(-1)!).since.items).toBe("2026-01-01T00:03:00.000Z");
  });

  it("has the mock decline a list the token's scopes don't cover", async () => {
    const mock = store({ scope: "employee:inventory_read" });
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: SEED, client_id: ID, client_secret: SECRET });
    const tokenBody = (await (await mock.fetch(LIGHTSPEED_R_TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString() })).json()) as { access_token: string };
    const get = (resource: string) => mock.fetch(`${BASE}/${resource}.json`, { headers: { authorization: `Bearer ${tokenBody.access_token}` } });
    expect((await get("Customer")).status).toBe(403);
    expect((await get("Sale")).status).toBe(403);
    expect((await get("Item")).status).toBe(200);
  });

  it("refreshes the token once a run and hands each new refresh token to the store", async () => {
    const mock = store();
    const tokens = memoryTokenStore(SEED);
    await historical(connector(mock, { tokens }));
    expect(mock.accessTokens).toHaveLength(1);
    expect(tokens.current).toBe(mock.refreshToken);
    expect(tokens.current).not.toBe(SEED);
    await incremental(connector(mock, { tokens }));
    expect(mock.accessTokens).toHaveLength(2);
    await expect(incremental(connector(mock))).rejects.toThrow("invalid_grant");
  });

  it("refreshes again when Lightspeed revokes the access token mid-run", async () => {
    const mock = store();
    const pages = connector(mock).historicalImport({ organizationId: TEST_ORG, cursor: null })[Symbol.asyncIterator]();
    await pages.next();
    mock.revokeTokens();
    for (let r = await pages.next(); !r.done; r = await pages.next());
    expect(mock.accessTokens).toHaveLength(2);
  });

  it("stops on a connection that could change anything, before reading", async () => {
    const mock = store({ scope: "employee:all systemuserid:7" });
    await expect(historical(connector(mock))).rejects.toThrow(LightspeedRConfigError);
    expect(mock.reads).toEqual([]);
  });

  it("waits out Lightspeed's rate limit and stops when it lasts", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    await historical(connector(store({ rateLimits: ["3", null] }), { sleep }));
    expect(waits).toEqual([3000, 10_000]);
    waits.length = 0;
    await historical(connector(store({ bucketLevel: "88/90" }), { sleep }));
    expect(waits.every((w) => w === 8000)).toBe(true);
    expect(waits.length).toBeGreaterThan(3);
    await expect(historical(connector(store({ rateLimits: ["1", "1", "1", "1"] }), { sleep }))).rejects.toMatchObject({ status: 429 });
  });

  it("passes every runSync scenario", async () => {
    const result = await checkConnectorSync({ makeConnector: () => connector(store()), expected: { ingested: 12 } });
    expect(result.full.batches).toBe(4);
    const paged = await checkConnectorSync({ makeConnector: () => connector(store({ pageSize: 1 })), expected: { ingested: 12 } });
    expect(paged.full.batches).toBe(10);
    const undated = saleLike(50, { completeTime: null });
    const dead = await checkConnectorSync({ makeConnector: () => connector(store({ sales: [...SALES, undated] })), expected: { ingested: 13, deadLettered: 1 } });
    expect(dead.full.deadLettered).toBe(1);
    const noScope = await checkConnectorSync({ makeConnector: () => connector(store({ scope: "employee:inventory_read employee:register_read" })), expected: { ingested: 10, deadLettered: 1 } });
    expect(noScope.full.deadLettered).toBe(1);
  });

  it("produces payloads the retail departments accept", async () => {
    const memory = new InMemoryStore();
    const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: { current: () => ({ documentIds: [], stale: false }) } });
    const refund = saleLike(51, { total: "-1150.50", SaleLines: { SaleLine: { itemID: "1", unitQuantity: "-1", unitPrice: "1150.50", calcTotal: "-1150.50", Item: { customSku: "SKU-TEST-0001" } } }, SalePayments: {} });
    const negative = { ...STOCK[0]!, itemShopID: "180", shopID: "2", qoh: "-1" };
    const report = await runSync({ connector: connector(store({ sales: [...SALES, refund], itemShops: [...STOCK, negative] })), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    // Negative stock is dead-lettered by the inventory schema, as X-Series' is.
    expect(report).toMatchObject({ ingested: 14, deadLettered: 1 });
    expect(new Set(memory.events.map((e) => e.type))).toEqual(new Set(["product.updated", "inventory.counted", "customer.profile_updated", "order.updated", "sale.completed", "sale.returned"]));
    expect(memory.events.filter((e) => e.type === "sale.completed")).toHaveLength(2);
  });

  it("checks the checkpoint it resumes from", () => {
    const good: LightspeedRCursor = { pass: "incremental", step: 2, since: { items: "2026-01-01T00:00:00.000Z", stock: null, customers: null, sales: "2021-01-01T00:00:00.000Z" }, next: `${BASE}/Customer.json?after=x`, latest: "2026-01-02T00:00:00.000Z", denied: ["sales"] };
    expect(parseLightspeedRCursor(JSON.stringify({ ...good, extra: 1, since: { ...good.since, orders: "x" } }), ACCT)).toEqual(good);
    expect(parseLightspeedRCursor(JSON.stringify({ ...good, step: 4, next: null }), ACCT)).toEqual({ ...good, step: 4, next: null });
    expect(parseLightspeedRCursor(JSON.stringify({ ...good, denied: ["sales", "items"] }), ACCT)!.denied).toEqual(["items", "sales"]);
    expect(parseLightspeedRCursor(null, ACCT)).toBeNull();
    const bad = [
      "not json",
      "null",
      "5",
      JSON.stringify({ ...good, pass: "other" }),
      JSON.stringify({ ...good, step: 5 }),
      JSON.stringify({ ...good, step: 5, next: null }),
      JSON.stringify({ ...good, step: -1 }),
      JSON.stringify({ ...good, step: 1.5 }),
      JSON.stringify({ ...good, step: "1" }),
      JSON.stringify({ ...good, since: null }),
      JSON.stringify({ ...good, since: "x" }),
      JSON.stringify({ ...good, since: { ...good.since, sales: "2021-01-01" } }),
      JSON.stringify({ ...good, since: { ...good.since, stock: 5 } }),
      JSON.stringify({ ...good, since: { items: null, stock: null, customers: null } }),
      JSON.stringify({ ...good, latest: "yesterday" }),
      JSON.stringify({ ...good, latest: undefined }),
      JSON.stringify({ ...good, denied: "sales" }),
      JSON.stringify({ ...good, denied: ["orders"] }),
      JSON.stringify({ ...good, next: "https://example.test/API/V3/Account/1001/Customer.json" }),
      JSON.stringify({ ...good, next: `${BASE}/Item.json` }),
      JSON.stringify({ ...good, next: 5 }),
      JSON.stringify({ ...good, step: 4 }),
    ];
    for (const raw of bad) expect(() => parseLightspeedRCursor(raw, ACCT), raw).toThrow("Lightspeed R-Series checkpoint is not in the expected shape");
    expect(() => parseLightspeedRCursor(JSON.stringify(good), "1002")).toThrow("not in the expected shape");
  });

  it("checks its options and takes no webhooks", () => {
    expect(() => connector(store(), { customerKey: "short" })).toThrow("CUSTOMER_REF_KEY");
    for (const historyYears of [0, -1, 1.5]) expect(() => connector(store(), { historyYears }), String(historyYears)).toThrow("historyYears must be a positive whole number");
    expect(() => connector(store(), { historyYears: 1 })).not.toThrow();
    assertSynthetic({ ITEMS, STOCK, CUSTOMERS, SALES });
    expect(connector().source).toBe("lightspeed_r");
    expect(connector().handleWebhook).toBeUndefined();
  });

  it("declares its writes behind the gate, and a read-only gate declines each one without running it", async () => {
    expect(LIGHTSPEED_R_WRITES).toEqual([
      { integration: "lightspeed_r", name: "adjust_inventory", description: "Adjust an item's stock on hand at a shop" },
      { integration: "lightspeed_r", name: "update_item_price", description: "Change an item's default price" },
    ]);
    const c = connector();
    expect(c.writes).toBe(LIGHTSPEED_R_WRITES);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    for (const action of c.writes!) {
      let ran = false;
      const error = await gate
        .run(action, "lightspeed_r-test", async () => {
          ran = true;
        })
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(error, action.name).toBeInstanceOf(WritesDisabledError);
      expect(ran, action.name).toBe(false);
    }
    expect(audit.entries.map((e) => [e.integration, e.action])).toEqual([
      ["lightspeed_r", "adjust_inventory"],
      ["lightspeed_r", "update_item_price"],
    ]);
    expect(audit.entries.map((e) => e.outcome).filter((o) => o === "performed" || o === "failed")).toEqual([]);
  });
});
