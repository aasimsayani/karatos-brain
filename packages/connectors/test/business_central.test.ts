import { describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, runSync, type Connector, type SourceBatch, type WriteAuditEntry } from "@karatos/core";
import {
  BC_DOC_PAGES,
  BC_TEST_CLIENT,
  BC_TEST_COMPANY,
  BC_TEST_ENVIRONMENT,
  BC_TEST_ODATA_URL,
  BC_TEST_TENANT,
  TEST_ORG,
  assertSynthetic,
  bcCustomer,
  bcGuid,
  bcItem,
  bcMockFilter,
  bcOnPremDocMock,
  bcOnlineDocMock,
  bcPurchaseInvoice,
  bcSalesCreditMemo,
  bcSalesInvoice,
  bcTime,
  bcVendor,
  checkConnectorSync,
  navCustomer,
  navItem,
  navLine,
  navPurchaseInvoice,
  navSalesCreditMemo,
  navSalesInvoice,
  navVendor,
  testPipeline,
  type BcMock,
  type BcMockRecord,
  type BcOnPremMockData,
  type BcOnlineMockData,
} from "@karatos/connector-testkit";
import {
  BC_API,
  BC_DEFAULT_CHANGE_FIELDS,
  BC_DEFAULT_SERVICES,
  BC_EVENTS,
  BC_LINES_CHUNK,
  BC_ONLINE_CHANGE,
  BC_ONLINE_LISTS,
  BC_OVERLAP_MS,
  BC_PAGE_SIZE,
  BC_STREAMS,
  BC_WRITES,
  BcApiError,
  BcConfigError,
  bcBillEvent,
  bcCents,
  bcChangeFields,
  bcChangedAt,
  bcClient,
  bcConnector,
  bcCreditMemoEvent,
  bcCustomerEvent,
  bcCustomerRef,
  bcDay,
  bcDecimal,
  bcFilter,
  bcInvoiceEvent,
  bcItemEvents,
  bcLines,
  bcMoment,
  bcNotReadEvent,
  bcOnPremUrl,
  bcQuote,
  bcRetryAfter,
  bcSameList,
  bcServices,
  bcVendorEvent,
  parseBcCursor,
  type BcClient,
  type BcConnectorOptions,
  type BcContext,
  type BcCursor,
  type BcEvent,
  type BcOnPremOptions,
  type BcOnlineOptions,
} from "../src/index.js";

// Credential-shaped test values, assembled at runtime so no scanner mistakes the source for a leak.
const SECRET = ["s", "e", "c"].join("").repeat(8);
const USER = "KARATOS";
const ACCESS_KEY = ["k", "e", "y"].join("").repeat(10);
const KEY = "k".repeat(64);
const NOW = () => new Date("2026-03-01T12:00:00.000Z");
const RECEIVED = "2026-03-01T12:00:00.000Z";
const noSleep = async () => {};
const COMPANY_URL = `${BC_API}/v2.0/${BC_TEST_TENANT}/${BC_TEST_ENVIRONMENT}/api/v2.0/companies(${BC_TEST_COMPANY})`;
const ONLINE_CTX: BcContext = { receivedAt: RECEIVED, customerKey: KEY, changeField: BC_ONLINE_CHANGE };
const dayCtx = (name: string): BcContext => ({ receivedAt: RECEIVED, customerKey: KEY, changeField: { name, kind: "date" } });

const onlineOptions = (fetch?: typeof globalThis.fetch): BcOnlineOptions => ({ mode: "online", tenantId: BC_TEST_TENANT, environment: BC_TEST_ENVIRONMENT, companyId: BC_TEST_COMPANY, clientId: BC_TEST_CLIENT, clientSecret: SECRET, sleep: noSleep, ...(fetch ? { fetch } : {}) });
const onPremOptions = (fetch?: typeof globalThis.fetch, more: Partial<BcOnPremOptions> = {}): BcOnPremOptions => ({ mode: "onprem", url: BC_TEST_ODATA_URL, username: USER, accessKey: ACCESS_KEY, sleep: noSleep, ...(fetch ? { fetch } : {}), ...more });

function resetFixtures() {
  for (const f of [bcItem, bcCustomer, bcVendor, bcSalesInvoice, bcSalesCreditMemo, bcPurchaseInvoice, navItem, navCustomer, navVendor, navSalesInvoice, navSalesCreditMemo, navPurchaseInvoice]) f.reset();
}

/** A tenant with 3 items, 2 customers, 1 vendor, 2 sales invoices, 1 credit memo and 1 purchase invoice, all changed in early 2026. */
function tenant(overrides: Partial<BcOnlineMockData> = {}): BcOnlineMockData {
  resetFixtures();
  return {
    tenantId: BC_TEST_TENANT,
    clientId: BC_TEST_CLIENT,
    clientSecret: SECRET,
    lists: { items: bcItem.many(3), customers: bcCustomer.many(2), vendors: bcVendor.many(1), salesInvoices: bcSalesInvoice.many(2), salesCreditMemos: bcSalesCreditMemo.many(1), purchaseInvoices: bcPurchaseInvoice.many(1) },
    ...overrides,
  };
}
/** 3 items (6 events), 2 customers, 1 vendor, 2 invoices, 1 credit memo, 1 bill. */
const ONLINE_EVENTS = 13;

/** A NAV server publishing the standard pages, with lines for each posted sales document. */
function server(overrides: Partial<BcOnPremMockData> = {}): BcOnPremMockData {
  resetFixtures();
  const invoices = navSalesInvoice.many(2);
  const memos = navSalesCreditMemo.many(1);
  return {
    username: USER,
    accessKey: ACCESS_KEY,
    services: {
      Items: navItem.many(3),
      Customers: navCustomer.many(2),
      Vendors: navVendor.many(1),
      PostedSalesInvoices: invoices,
      PostedSalesCreditMemos: memos,
      PostedPurchaseInvoices: navPurchaseInvoice.many(1),
      PostedSalesInvoiceLines: [navLine(String(invoices[0]!.No), 1), navLine(String(invoices[0]!.No), 2), navLine(String(invoices[1]!.No), 3)],
      PostedSalesCreditMemoLines: [navLine(String(memos[0]!.No), 1)],
    },
    ...overrides,
  };
}

const online = (mock: BcMock, more: Partial<BcConnectorOptions> = {}) => bcConnector({ ...onlineOptions(mock.fetch), customerKey: KEY, now: NOW, ...more } as BcConnectorOptions);
const onprem = (mock: BcMock, more: Partial<BcOnPremOptions & { now: () => Date }> = {}) => bcConnector({ ...onPremOptions(mock.fetch), customerKey: KEY, now: NOW, ...more } as BcConnectorOptions);
const eventsOf = (batches: SourceBatch[]) => batches.flatMap((b) => b.events) as BcEvent[];
/** Runs every write the connector declares through a read-only gate: each must be declined, audited and never run. */
async function gateDeclinesAll(connector: Connector): Promise<WriteAuditEntry[]> {
  const audit = new InMemoryWriteAuditLog();
  const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
  for (const action of connector.writes ?? []) {
    let ran = false;
    const error = await gate.run(action, "test", async () => void (ran = true)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error, action.name).toBeInstanceOf(WritesDisabledError);
    expect(ran, action.name).toBe(false);
  }
  return audit.entries;
}
async function drain(batches: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const b of batches) out.push(b);
  return out;
}

/** A fetch that answers each call from a list and records what was asked. */
function scripted(answers: (Response | ((url: string, init?: RequestInit) => Response))[]) {
  const sent: { url: string; method: string; body: string; headers: Headers }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), method: init?.method ?? "GET", body: String(init?.body ?? ""), headers: new Headers(init?.headers) });
    const next = answers.shift();
    if (!next) throw new Error("no more answers");
    return typeof next === "function" ? next(String(url), init) : next;
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const token = (n = 1) => json({ token_type: "Bearer", expires_in: 3599, access_token: `test-token-${n}-${"x".repeat(16)}` });
const W = { from: "2026-01-01T00:00:00.000Z", to: "2026-03-01T12:00:00.000Z" };

describe("Business Central settings", () => {
  it("reads the on-premises service names over the defaults, and turns lists off", () => {
    expect(bcServices(undefined)).toEqual(BC_DEFAULT_SERVICES);
    expect(bcServices(" items = AdaptiveItems , vendors=OFF,,")).toEqual({ ...BC_DEFAULT_SERVICES, items: "AdaptiveItems", vendors: null });
    expect(() => bcServices("orders=Orders")).toThrow("BC_ODATA_SERVICES names orders, which isn't one of");
    expect(() => bcServices("items")).toThrow("BC_ODATA_SERVICES must be list=value pairs");
    expect(() => bcServices("=Items")).toThrow("BC_ODATA_SERVICES must be list=value pairs");
    expect(() => bcServices("items=Item List")).toThrow("gives items a service name that isn't letters");
    expect(() => bcServices("items=")).toThrow("gives items a service name");
  });

  it("reads the on-premises change fields over the defaults", () => {
    expect(bcChangeFields("")).toEqual(BC_DEFAULT_CHANGE_FIELDS);
    expect(bcChangeFields("items=SystemModifiedAt,salesInvoices=Document_Date:date,vendors=SystemModifiedAt:datetime")).toEqual({
      ...BC_DEFAULT_CHANGE_FIELDS,
      items: { name: "SystemModifiedAt", kind: "datetime" },
      salesInvoices: { name: "Document_Date", kind: "date" },
      vendors: { name: "SystemModifiedAt", kind: "datetime" },
    });
    expect(() => bcChangeFields("salesInvoiceLines=SystemModifiedAt")).toThrow("BC_ODATA_CHANGE_FIELDS names salesInvoiceLines");
    expect(() => bcChangeFields("items=Last Date")).toThrow("gives items a field that isn't a field name");
    expect(() => bcChangeFields("items=Posting_Date:day")).toThrow("gives items a field");
    expect(() => bcChangeFields("items:date")).toThrow("must be list=value pairs");
  });

  it("takes only a company's https OData v4 address on a named host", () => {
    expect(bcOnPremUrl(`${BC_TEST_ODATA_URL}//`)).toBe(BC_TEST_ODATA_URL);
    expect(bcOnPremUrl(" https://erp.example.test/BC/ODataV4/Company('Test%20Jewelers%2C%20Inc.') ")).toBe("https://erp.example.test/BC/ODataV4/Company('Test%20Jewelers%2C%20Inc.')");
    expect(bcOnPremUrl("https://ERP.example.test/bc/odatav4/company('X')")).toBe("https://erp.example.test/bc/odatav4/company('X')");
    for (const bad of [
      "http://nav.example.test/BC/ODataV4/Company('X')",
      "https://10.0.0.5:7048/BC/ODataV4/Company('X')",
      "https://nav/BC/ODataV4/Company('X')",
      "https://user:pw@nav.example.test/BC/ODataV4/Company('X')",
      "https://nav.example.test/BC/ODataV4/Company('X')?tenant=default",
      "https://nav.example.test/BC/ODataV4/Company('X')#top",
      "https://nav.example.test/BC/ODataV4/Items",
      "https://nav.example.test/BC/api(x)",
      "https://nav.example.test/BC/ODataV4/Company('X')/Items",
      "https://nav.example.test/BC/ODataV4/Company('%E0%A4%A')",
      "not a url",
      "",
      undefined,
    ]) {
      expect(() => bcOnPremUrl(bad), String(bad)).toThrow("BC_ODATA_URL must be the company's https OData v4 address");
    }
  });

  it("builds a window's filter on a moment or a day", () => {
    expect(bcFilter(BC_ONLINE_CHANGE, W)).toBe("lastModifiedDateTime gt 2026-01-01T00:00:00.000Z and lastModifiedDateTime le 2026-03-01T12:00:00.000Z");
    expect(bcFilter(BC_ONLINE_CHANGE, { from: null, to: W.to })).toBe("lastModifiedDateTime le 2026-03-01T12:00:00.000Z");
    expect(bcFilter({ name: "Posting_Date", kind: "date" }, W)).toBe("Posting_Date ge 2026-01-01 and Posting_Date le 2026-03-01");
    expect(bcFilter({ name: "Posting_Date", kind: "date" }, { from: null, to: W.to })).toBe("Posting_Date le 2026-03-01");
    expect(bcFilter(BC_ONLINE_CHANGE, { from: W.to, to: W.to })).toContain("gt 2026-03-01T12:00:00.000Z");
    for (const w of [{ from: W.to, to: W.from }, { from: "2026-01-01", to: W.to }, { from: null, to: "soon" }, { from: null, to: "2026-03-01T12:00:00Z" }]) expect(() => bcFilter(BC_ONLINE_CHANGE, w), JSON.stringify(w)).toThrow("a window runs between two UTC times");
    expect(() => bcFilter({ name: "Posting Date", kind: "date" }, W)).toThrow("a change field must be a field name");
  });

  it("follows a link only on the same origin and list", () => {
    const list = `${COMPANY_URL}/items`;
    expect(bcSameList(`${list}?$skiptoken=5`, list)).toBe(true);
    expect(bcSameList(`${COMPANY_URL.toUpperCase().replace("HTTPS://API", "https://api")}/ITEMS?$skiptoken=5`.replace("BUSINESSCENTRAL.DYNAMICS.COM", "businesscentral.dynamics.com"), list)).toBe(true);
    expect(bcSameList("https://nav.example.test:7048/BC/ODataV4/Company('Test%20Co')/Items?$skiptoken=1", "https://nav.example.test:7048/BC/ODataV4/Company('Test Co')/Items")).toBe(true);
    for (const bad of [
      `${list.replace("https:", "http:")}?$skiptoken=5`,
      `${list.replace("api.", "evil.")}?$skiptoken=5`,
      `${list.replace(".com/", ".com:8443/")}?$skiptoken=5`,
      `${list.replace("https://", "https://user:pw@")}?$skiptoken=5`,
      `${COMPANY_URL}/vendors?$skiptoken=5`,
      `${COMPANY_URL}/items/extra?$skiptoken=5`,
      "https://nav.example.test:7048/BC/ODataV4/Company('%E0%A4%A')/Items",
      "not a link",
      `${list}?${"x".repeat(8200)}`,
    ]) {
      expect(bcSameList(bad, bad.startsWith("https://nav") ? "https://nav.example.test:7048/BC/ODataV4/Company('X')/Items" : list), bad.slice(0, 80)).toBe(false);
    }
    expect(bcSameList(42 as unknown as string, list)).toBe(false);
  });

  it("reads Retry-After as seconds or a date, and quotes OData strings", () => {
    const now = Date.parse("2026-03-01T12:00:00Z");
    expect(bcRetryAfter("7", now)).toBe(7);
    expect(bcRetryAfter(" 0 ", now)).toBe(0);
    expect(bcRetryAfter("Sun, 01 Mar 2026 12:00:09 GMT", now)).toBe(9);
    expect(bcRetryAfter("Sun, 01 Mar 2026 11:00:00 GMT", now)).toBe(0);
    expect(bcRetryAfter("soon", now)).toBeNull();
    expect(bcRetryAfter("", now)).toBeNull();
    expect(bcRetryAfter(null, now)).toBeNull();
    expect(bcQuote("O'Brien's")).toBe("'O''Brien''s'");
  });

  it("checks every setting before sending anything", () => {
    const ok = onlineOptions();
    for (const [field, value, name] of [
      ["tenantId", "contoso.example", "BC_TENANT_ID"],
      ["environment", "prod/x", "BC_ENVIRONMENT"],
      ["companyId", "1", "BC_COMPANY_ID"],
      ["clientId", "app", "BC_CLIENT_ID"],
      ["clientSecret", "short", "BC_CLIENT_SECRET"],
      ["clientSecret", undefined, "BC_CLIENT_SECRET"],
    ] as const) {
      expect(() => bcClient({ ...ok, [field]: value } as BcOnlineOptions), field).toThrow(`${name} is missing or not in the expected shape`);
    }
    expect(() => bcClient(onPremOptions(undefined, { username: "dom:user" }))).toThrow("BC_USERNAME is missing");
    expect(() => bcClient(onPremOptions(undefined, { username: " " }))).toThrow("BC_USERNAME is missing");
    expect(() => bcClient(onPremOptions(undefined, { accessKey: "short" }))).toThrow("BC_WEB_SERVICE_ACCESS_KEY is missing");
    expect(() => bcClient(onPremOptions(undefined, { url: "http://nav.example.test/BC/ODataV4/Company('X')" }))).toThrow("BC_ODATA_URL");
    expect(() => bcClient(onPremOptions(undefined, { services: "nope=X" }))).toThrow("BC_ODATA_SERVICES");
    expect(() => bcClient(onPremOptions(undefined, { changeFields: "items=a b" }))).toThrow("BC_ODATA_CHANGE_FIELDS");
    expect(bcClient(onPremOptions(undefined, { username: "DOMAIN\\karat os" })).mode).toBe("onprem");
    expect(bcClient(ok).streams).toEqual(BC_STREAMS);
  });
});

describe("Business Central online client", () => {
  it("signs in once with client credentials, then sends only GETs asking for named fields, a page size and the lines", async () => {
    const { fetch, sent } = scripted([token(), json({ value: [{ number: "A" }] }), json({ value: [] })]);
    const client = bcClient(onlineOptions(fetch));
    expect(client.mode).toBe("online");
    expect((await client.list("salesInvoices", W, null)).rows).toEqual([{ number: "A" }]);
    await client.list("items", { from: null, to: W.to }, null);
    expect(sent.map((s) => s.method)).toEqual(["POST", "GET", "GET"]);
    expect(sent[0]!.url).toBe(`https://login.microsoftonline.com/${BC_TEST_TENANT}/oauth2/v2.0/token`);
    expect(sent[0]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(sent[0]!.body))).toEqual({ grant_type: "client_credentials", client_id: BC_TEST_CLIENT, client_secret: SECRET, scope: "https://api.businesscentral.dynamics.com/.default" });
    const first = new URL(sent[1]!.url);
    expect(`${first.origin}${decodeURIComponent(first.pathname)}`).toBe(`${COMPANY_URL}/salesInvoices`);
    expect(Object.fromEntries(first.searchParams)).toEqual({ $filter: bcFilter(BC_ONLINE_CHANGE, W), $select: BC_ONLINE_LISTS.salesInvoices.select, $expand: "salesInvoiceLines" });
    expect(sent[1]!.headers.get("authorization")).toBe(`Bearer test-token-1-${"x".repeat(16)}`);
    expect(sent[1]!.headers.get("prefer")).toBe(`odata.maxpagesize=${BC_PAGE_SIZE}`);
    expect(sent[1]!.headers.get("accept")).toBe("application/json");
    expect(new URL(sent[2]!.url).searchParams.get("$expand")).toBeNull();
    expect(BC_PAGE_SIZE).toBe(1000);
    // Customers are read without a name, address, email or phone.
    expect(BC_ONLINE_LISTS.customers.select).toBe("number,type,blocked,currencyCode,lastModifiedDateTime");
  });

  it("keeps a token until five minutes before it lapses, and signs in again once when one is declined early", async () => {
    let clock = 0;
    const { fetch, sent } = scripted([token(1), json({ value: [] }), json({ value: [] }), token(2), json({ value: [] }), json({}, 401), token(3), json({ value: [] })]);
    const client = bcClient({ ...onlineOptions(fetch), clock: () => clock });
    await client.list("items", W, null);
    clock = (3599 - 300) * 1000 - 1;
    await client.list("items", W, null);
    clock += 1;
    await client.list("items", W, null);
    await client.list("items", W, null);
    expect(sent.map((s) => s.method)).toEqual(["POST", "GET", "GET", "POST", "GET", "GET", "POST", "GET"]);
    expect(sent.at(-1)!.headers.get("authorization")).toContain("test-token-3");
  });

  it("says what a declined sign-in or read means, never repeating Business Central's words", async () => {
    const said = { error: { code: "X", message: "private words" } };
    const cases: [Response[], string | RegExp, typeof BcApiError | typeof BcConfigError][] = [
      [[json(said, 400)], "Microsoft declined the sign-in (HTTP 400): check BC_TENANT_ID, BC_CLIENT_ID and BC_CLIENT_SECRET", BcConfigError],
      [[json(said, 401)], "Microsoft declined the sign-in (HTTP 401)", BcConfigError],
      [[json(said, 500)], "Microsoft's sign-in answered HTTP 500", BcApiError],
      [[json({ access_token: "short", expires_in: 3599 })], "Microsoft's sign-in answered without a token", BcApiError],
      [[json({ access_token: "t".repeat(20), expires_in: 0 })], "without a token", BcApiError],
      [[json({ access_token: "t".repeat(20), expires_in: 90_000 })], "without a token", BcApiError],
      [[json({ access_token: "t".repeat(20) })], "without a token", BcApiError],
      [[new Response("not json", { status: 200 })], "without a token", BcApiError],
      [[token(), json(said, 401), token(2), json(said, 401)], "Business Central declined the app's token (HTTP 401): check the app is Enabled", BcConfigError],
      [[token(), json(said, 403)], "Business Central declined reading vendors (HTTP 403): give the app's Microsoft Entra Applications entry a read-only permission set", BcApiError],
      [[token(), json(said, 404)], "Business Central has no such company (HTTP 404): check BC_TENANT_ID, BC_ENVIRONMENT and BC_COMPANY_ID", BcConfigError],
      [[token(), json(said, 500)], "Business Central answered HTTP 500 for vendors", BcApiError],
      [[token(), json({ value: "x" })], "Business Central answered vendors without a list", BcApiError],
      [[token(), json([])], "without a list", BcApiError],
      [[token(), new Response("<html>", { status: 200 })], "without a list", BcApiError],
    ];
    for (const [answers, message, kind] of cases) {
      const { fetch } = scripted(answers);
      const error = await bcClient(onlineOptions(fetch))
        .list("vendors", W, null)
        .then(
          () => null,
          (e: Error) => e,
        );
      expect(error, String(message)).toBeInstanceOf(kind);
      expect(error!.message).toMatch(message);
      expect(error!.message).not.toContain("private words");
    }
    const { fetch } = scripted([token(), json({}, 403)]);
    expect(await bcClient(onlineOptions(fetch)).list("vendors", W, null).catch((e: BcApiError) => e.status)).toBe(403);
  });

  it("waits out 429s and 502 to 504s as Retry-After says, up to a minute, else 1, 2 and 4 seconds, then gives up", async () => {
    const slept: number[] = [];
    const busy = (status: number, after?: string) => json({}, status, after === undefined ? {} : { "retry-after": after });
    const { fetch, sent } = scripted([token(), busy(429, "2"), busy(503, "600"), busy(502), busy(504, "Sun, 01 Mar 2026 12:00:05 GMT"), json({ value: [] })]);
    const client = bcClient({ ...onlineOptions(fetch), retries: 4, clock: () => Date.parse("2026-03-01T12:00:00Z"), sleep: async (ms) => void slept.push(ms) });
    await client.list("items", W, null);
    expect(slept).toEqual([2000, 60_000, 4000, 5000]);
    expect(sent).toHaveLength(6);
    const again = scripted([token(), busy(429), busy(429), busy(429), busy(429)]);
    const slept2: number[] = [];
    const error = await bcClient({ ...onlineOptions(again.fetch), sleep: async (ms) => void slept2.push(ms) })
      .list("items", W, null)
      .then(
        () => new BcApiError("read", 0),
        (e: BcApiError) => e,
      );
    expect(error).toBeInstanceOf(BcApiError);
    expect(error.message).toBe("Business Central kept rate-limiting the items reads; the next sync picks up from the checkpoint");
    expect(error.status).toBe(429);
    expect(slept2).toEqual([1000, 2000, 4000]);
    const zero = scripted([token(), busy(429, "0"), json({ value: [] })]);
    const slept3: number[] = [];
    await bcClient({ ...onlineOptions(zero.fetch), sleep: async (ms) => void slept3.push(ms) }).list("items", W, null);
    expect(slept3).toEqual([1000]);
    const tokenBusy = scripted([busy(503, "1"), token(), json({ value: [] })]);
    const slept4: number[] = [];
    await bcClient({ ...onlineOptions(tokenBusy.fetch), sleep: async (ms) => void slept4.push(ms) }).list("items", W, null);
    expect(slept4).toEqual([1000]);
    const failing = scripted([token(), busy(500)]);
    await expect(bcClient(onlineOptions(failing.fetch)).list("items", W, null)).rejects.toThrow("HTTP 500");
    expect(failing.sent).toHaveLength(2);
  });

  it("follows a next link only on the same origin and list, and never one that names itself", async () => {
    const list = `${COMPANY_URL}/items`;
    const ok = scripted([token(), json({ value: [], "@odata.nextLink": `${list}?$skiptoken=2` }), json({ value: [{ number: "B" }], "@odata.nextLink": null })]);
    const client = bcClient(onlineOptions(ok.fetch));
    const first = await client.list("items", W, null);
    expect(first.next).toBe(`${list}?$skiptoken=2`);
    const second = await client.list("items", W, first.next);
    expect(second).toEqual({ rows: [{ number: "B" }], next: null });
    expect(ok.sent[2]!.url).toBe(`${list}?$skiptoken=2`);
    for (const link of [`https://evil.example.test/v2.0/items?$skiptoken=2`, `${COMPANY_URL}/vendors?$skiptoken=2`, `http://api.businesscentral.dynamics.com/items`, 7]) {
      const bad = scripted([token(), json({ value: [{ number: "A" }], "@odata.nextLink": link })]);
      await expect(bcClient(onlineOptions(bad.fetch)).list("items", W, null), String(link)).rejects.toThrow("Business Central pointed the next page of items somewhere other than the same list; not followed");
    }
    const self = scripted([token(), json({ value: [], "@odata.nextLink": `${list}?$skiptoken=2` })]);
    await expect(bcClient(onlineOptions(self.fetch)).list("items", W, `${list}?$skiptoken=2`)).rejects.toThrow("whose next page is itself");
    const none = scripted([]);
    const c = bcClient(onlineOptions(none.fetch));
    await expect(c.list("items", W, "https://evil.example.test/items")).rejects.toThrow("a next link for items must stay on the same list");
    await expect(c.list("orders" as never, W, null)).rejects.toThrow("orders isn't a list this connection reads");
    expect(await c.lines("salesInvoices", ["A"])).toEqual(new Map());
    expect(none.sent).toEqual([]);
    expect(c.nextAllowed("items", `${list}?$skiptoken=1`)).toBe(true);
    expect(c.listUrl("salesCreditMemos")).toBe(`${COMPANY_URL}/salesCreditMemos`);
    expect(c.changeField("salesInvoices")).toEqual(BC_ONLINE_CHANGE);
  });

  it("keeps rows that are objects only", async () => {
    const { fetch } = scripted([token(), json({ value: [{ number: "A" }, null, 3, ["x"]] })]);
    expect((await bcClient(onlineOptions(fetch)).list("items", W, null)).rows).toEqual([{ number: "A" }]);
  });

  it("uses the global fetch, a real clock and real waits when none are given", async () => {
    const real = globalThis.fetch;
    const answers = [new Response("{}", { status: 429, headers: { "retry-after": "0" } }), new Response("{}", { status: 401 })];
    globalThis.fetch = (async () => answers.shift()!) as typeof globalThis.fetch;
    try {
      const { sleep: _s, ...noSleepGiven } = onlineOptions();
      await expect(bcClient(noSleepGiven).list("items", W, null)).rejects.toThrow("Microsoft declined the sign-in (HTTP 401)");
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("Business Central on-premises client", () => {
  const SERVICE = `${BC_TEST_ODATA_URL}/Items`;

  it("signs in with the access key by Basic authentication and reads the published services, without $select", async () => {
    const { fetch, sent } = scripted([json({ value: [{ No: "A" }] })]);
    const client = bcClient(onPremOptions(fetch));
    expect(client.mode).toBe("onprem");
    expect((await client.list("items", W, null)).rows).toEqual([{ No: "A" }]);
    expect(sent[0]!.method).toBe("GET");
    expect(sent[0]!.url.startsWith(`${SERVICE}?`)).toBe(true);
    expect(Object.fromEntries(new URL(sent[0]!.url).searchParams)).toEqual({ $filter: "Last_Date_Modified ge 2026-01-01 and Last_Date_Modified le 2026-03-01" });
    expect(sent[0]!.headers.get("authorization")).toBe(`Basic ${Buffer.from(`${USER}:${ACCESS_KEY}`).toString("base64")}`);
    expect(sent[0]!.headers.get("prefer")).toBe("odata.maxpagesize=1000");
    expect(client.changeField("salesInvoices")).toEqual({ name: "Posting_Date", kind: "date" });
  });

  it("reads the services and change fields it is told to, and leaves out lists turned off", async () => {
    const { fetch, sent } = scripted([json({ value: [] })]);
    const client = bcClient(onPremOptions(fetch, { services: "items=AdaptiveItems,vendors=off,purchaseInvoices=off", changeFields: "items=SystemModifiedAt" }));
    expect(client.streams).toEqual(["items", "customers", "salesInvoices", "salesCreditMemos"]);
    await client.list("items", W, null);
    expect(sent[0]!.url.startsWith(`${BC_TEST_ODATA_URL}/AdaptiveItems?`)).toBe(true);
    expect(new URL(sent[0]!.url).searchParams.get("$filter")).toBe(bcFilter({ name: "SystemModifiedAt", kind: "datetime" }, W));
    await expect(client.list("vendors", W, null)).rejects.toThrow("vendors isn't a list this connection reads");
    expect(client.listUrl("vendors")).toBe(`${BC_TEST_ODATA_URL}/Vendors`);
  });

  it("says a declined key or a missing service plainly, without retrying a key", async () => {
    const a = scripted([json({}, 401)]);
    await expect(bcClient(onPremOptions(a.fetch)).list("items", W, null)).rejects.toThrow("Business Central declined the sign-in (HTTP 401): check BC_USERNAME and BC_WEB_SERVICE_ACCESS_KEY");
    expect(a.sent).toHaveLength(1);
    const b = scripted([json({}, 404)]);
    await expect(bcClient(onPremOptions(b.fetch)).list("customers", W, null)).rejects.toThrow("Business Central has no service for customers (HTTP 404): check BC_ODATA_URL, and that the service is published under the name BC_ODATA_SERVICES gives it");
    const c = scripted([json({}, 403)]);
    await expect(bcClient(onPremOptions(c.fetch)).list("customers", W, null)).rejects.toThrow("Business Central declined reading customers (HTTP 403): give the KaratOS user a read-only permission set");
  });

  it("reads lines for a page's documents twenty at a time by Document_No, following next links, quoting each number", async () => {
    const numbers = Array.from({ length: 25 }, (_, i) => `PS-${i}`);
    numbers[3] = "O'NEIL-1";
    const lines = `${BC_TEST_ODATA_URL}/PostedSalesInvoiceLines`;
    const { fetch, sent } = scripted([
      json({ value: [navLine("PS-0", 1), navLine("o'neil-1", 2), { Document_No: " ", No: "X" }, { No: "Y" }], "@odata.nextLink": `${lines}?$skiptoken=4` }),
      json({ value: [navLine("PS-0", 3)] }),
      json({ value: [navLine("PS-24", 4)] }),
    ]);
    const client = bcClient(onPremOptions(fetch));
    const got = await client.lines("salesInvoices", numbers);
    expect(BC_LINES_CHUNK).toBe(20);
    expect([...got.keys()]).toEqual(["PS-0", "O'NEIL-1", "PS-24"]);
    expect(got.get("PS-0")!.map((l) => l.Line_No)).toEqual([10000, 30000]);
    const filters = sent.map((s) => new URL(s.url).searchParams.get("$filter"));
    expect(filters[0]).toBe(numbers.slice(0, 20).map((n) => `Document_No eq ${bcQuote(n)}`).join(" or "));
    expect(filters[0]).toContain("Document_No eq 'O''NEIL-1'");
    expect(sent[1]!.url).toBe(`${lines}?$skiptoken=4`);
    expect(filters[2]).toBe(numbers.slice(20).map((n) => `Document_No eq '${n}'`).join(" or "));
    expect(sent.every((s) => s.url.startsWith(`${lines}?`))).toBe(true);
    const memo = scripted([json({ value: [] })]);
    await bcClient(onPremOptions(memo.fetch)).lines("salesCreditMemos", ["A"]);
    expect(memo.sent[0]!.url.startsWith(`${BC_TEST_ODATA_URL}/PostedSalesCreditMemoLines?`)).toBe(true);
    const off = scripted([]);
    expect(await bcClient(onPremOptions(off.fetch, { services: "salesInvoiceLines=off" })).lines("salesInvoices", ["A"])).toEqual(new Map());
    expect(await bcClient(onPremOptions(off.fetch)).lines("salesInvoices", [])).toEqual(new Map());
    expect(off.sent).toEqual([]);
    const foreign = scripted([json({ value: [], "@odata.nextLink": "https://evil.example.test/BC/ODataV4/Company('KaratTest')/PostedSalesInvoiceLines?$skiptoken=1" })]);
    await expect(bcClient(onPremOptions(foreign.fetch)).lines("salesInvoices", ["A"])).rejects.toThrow("somewhere other than the same list");
  });
});

describe("Business Central reading helpers", () => {
  it("reads amounts in whole cents, half a cent away from zero, from numbers or decimal strings", () => {
    expect(bcCents(1250.5)).toBe(125050);
    expect(bcCents(0.005)).toBe(1);
    expect(bcCents(-0.005)).toBe(-1);
    expect(bcCents(-12.344)).toBe(-1234);
    expect(bcCents(" 19.99 ")).toBe(1999);
    expect(bcCents(1e12)).toBe(1e14);
    for (const bad of [1e12 + 1, Number.NaN, Number.POSITIVE_INFINITY, "1e3", "12.5.0", "", null, undefined, true]) expect(bcCents(bad), String(bad)).toBeUndefined();
    expect(bcDecimal("-3")).toBe(-3);
    expect(bcDecimal("12.123456789")).toBeUndefined();
  });

  it("reads days and moments, treating 0001-01-01 as none and needing a zone", () => {
    expect(bcDay("2026-01-05")).toBe("2026-01-05");
    expect(bcDay("2026-01-05T10:00:00Z")).toBe("2026-01-05");
    expect(bcDay("1900-01-01")).toBe("1900-01-01");
    for (const bad of ["0001-01-01", "1899-12-31", "2026-02-30", "2026-13-01", "26-01-05", 20260105, null]) expect(bcDay(bad), String(bad)).toBeUndefined();
    expect(bcMoment("2026-01-05T10:00:00Z")).toBe("2026-01-05T10:00:00.000Z");
    expect(bcMoment("2026-01-05T10:00:00.1234567Z")).toBe("2026-01-05T10:00:00.123Z");
    expect(bcMoment(" 2026-01-05T10:00:00-05:00 ")).toBe("2026-01-05T15:00:00.000Z");
    for (const bad of ["2026-01-05T10:00:00", "2026-01-05T24:00:00Z", "2026-01-05T10:60:00Z", "0001-01-01T00:00:00Z", "2026-02-30T10:00:00Z", "2026-01-05", 5]) expect(bcMoment(bad), String(bad)).toBeUndefined();
    expect(bcChangedAt({ Posting_Date: "2026-01-05" }, { name: "Posting_Date", kind: "date" })).toBe("2026-01-05T00:00:00.000Z");
    expect(bcChangedAt({ Posting_Date: "0001-01-01" }, { name: "Posting_Date", kind: "date" })).toBeUndefined();
    expect(bcChangedAt({ lastModifiedDateTime: "2026-01-05" }, BC_ONLINE_CHANGE)).toBeUndefined();
  });

  it("keys a customer reference by number, without case, the same in either mode, different by key", () => {
    const ref = bcCustomerRef(KEY, "C1001");
    expect(ref).toMatch(/^business_central:customer:[0-9a-f]{32}$/);
    expect(bcCustomerRef(KEY, "c1001")).toBe(ref);
    expect(bcCustomerRef("j".repeat(64), "C1001")).not.toBe(ref);
    expect(bcCustomerRef(KEY, "C1002")).not.toBe(ref);
    expect(() => bcCustomerRef("short", "C1001")).toThrow("CUSTOMER_REF_KEY must be at least");
  });
});

describe("Business Central events", () => {
  it("names its event types", () => {
    expect(BC_EVENTS).toEqual({
      item: "accounting.item_updated",
      stock: "inventory.counted",
      customer: "customer.profile_updated",
      vendor: "accounting.vendor_updated",
      invoice: "accounting.invoice_updated",
      creditMemo: "accounting.credit_note_updated",
      bill: "accounting.bill_updated",
      notRead: "business_central.list_not_read",
    });
  });

  it("turns an item into item_updated and a whole count on hand, by API v2.0's names", () => {
    resetFixtures();
    const [item, stock, ...rest] = bcItemEvents(bcItem.one(), ONLINE_CTX);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ type: "accounting.item_updated", occurredAt: bcTime(1), receivedAt: RECEIVED });
    expect(item!.idempotencyKey).toMatch(/^business_central:item:sku-test-0001:[0-9a-f]{12}$/);
    expect(item!.id).toBe(item!.idempotencyKey.replace(/:/g, "_").replace(/-/g, "-"));
    expect(item!.payload).toEqual({
      system: "Business Central",
      itemId: "business_central:item:sku-test-0001",
      sku: "SKU-TEST-0001",
      name: "Test 14K Ring 1",
      kind: "inventory",
      category: "RINGS",
      active: true,
      unitPriceCents: 125050,
      unitCostCents: 61025,
      onHand: 4,
      unit: "PCS",
      changedAt: bcTime(1),
    });
    expect(stock).toMatchObject({ type: "inventory.counted", occurredAt: RECEIVED, payload: { system: "Business Central", sku: "SKU-TEST-0001", onHand: 4, itemId: "business_central:item:sku-test-0001", locationId: null } });
    expect(stock!.idempotencyKey).toMatch(/^business_central:stock:sku-test-0001:[0-9a-f]{12}$/);
  });

  it("reads an item by a published page's names, and counts only stock with a whole count", () => {
    resetFixtures();
    const ctx = dayCtx("Last_Date_Modified");
    const [item, stock] = bcItemEvents(navItem.one({ Blocked: true, Type: "Inventory" }), ctx);
    expect(item!.occurredAt).toBe("2026-01-02T00:00:00.000Z");
    expect(item!.payload).toMatchObject({ sku: "SKU-TEST-0001", name: "Test 14K Ring 1", category: "RINGS", active: false, unitPriceCents: 125050, unitCostCents: 61025, onHand: 4, unit: "PCS" });
    expect(stock!.payload.onHand).toBe(4);
    for (const [change, counted] of [
      [{ Type: "Service" }, false],
      [{ Type: "Non-Inventory" }, false],
      [{ Type: "Non_Inventory" }, false],
      [{ Inventory: 2.5 }, false],
      [{ Inventory: -1 }, false],
      [{ Inventory: "3" }, true],
      [{ Inventory: 0 }, true],
      [{ Inventory: undefined }, false],
      [{ Type: undefined }, true],
      [{ Type: "Assembly" }, true],
    ] as const) {
      const events = bcItemEvents(navItem.one(change as BcMockRecord), ctx);
      expect(events.length, JSON.stringify(change)).toBe(counted ? 2 : 1);
    }
    expect(bcItemEvents(navItem.one({ Type: "Non_Inventory" }), ctx)[0]!.payload.kind).toBe("non_inventory");
    expect(bcItemEvents(navItem.one({ Type: "Assembly" }), ctx)[0]!.payload.kind).toBeUndefined();
    expect(bcItemEvents(navItem.one({ Blocked: "true" }), ctx)[0]!.payload.active).toBe(false);
    expect(bcItemEvents(navItem.one({ Blocked: "yes" }), ctx)[0]!.payload.active).toBe(true);
    expect(bcItemEvents(navItem.one({ Description: "<b>x</b>", Item_Category_Code: "BAD CODE!" }), ctx)[0]!.payload).toMatchObject({ name: undefined, category: undefined });
    expect(bcItemEvents(navItem.one({ Description: "x".repeat(201) }), ctx)[0]!.payload.name).toBeUndefined();
  });

  it("dead-letters an item without a number or a change time, listing why, with no count", () => {
    resetFixtures();
    for (const [raw, problems] of [
      [bcItem.one({ number: "" }), ["item has no number that reads"]],
      [bcItem.one({ number: "  " }), ["item has no number that reads"]],
      [bcItem.one({ number: "<script>" }), ["item has no number that reads"]],
      [bcItem.one({ lastModifiedDateTime: "2026-01-01T00:00:00" }), ["item has no lastModifiedDateTime that reads"]],
      [null, ["item is not an object", "item has no number that reads", "item has no lastModifiedDateTime that reads"]],
      [["x"], ["item is not an object", "item has no number that reads", "item has no lastModifiedDateTime that reads"]],
    ] as const) {
      const events = bcItemEvents(raw, ONLINE_CTX);
      expect(events, JSON.stringify(raw)).toHaveLength(1);
      expect(events[0]!.occurredAt).toBeUndefined();
      expect(events[0]!.payload).toMatchObject({ system: "Business Central", kind: "item", problems });
      expect(events[0]!.idempotencyKey).toMatch(/^business_central:unreadable_item:[0-9a-f]{12}$/);
    }
    expect(bcItemEvents(bcItem.one({ lastModifiedDateTime: null }), ONLINE_CTX)[0]!.payload).toMatchObject({ number: "SKU-TEST-0005" });
  });

  it("keeps a customer only as a keyed reference and a label, by either mode's names", () => {
    resetFixtures();
    const raw = bcCustomer.one();
    const event = bcCustomerEvent(raw, ONLINE_CTX);
    const ref = bcCustomerRef(KEY, "C1001");
    expect(event).toMatchObject({ type: "customer.profile_updated", occurredAt: bcTime(1), payload: { system: "Business Central", customerId: ref, name: `Business Central customer ${ref.slice(-32, -24)}`, marketingConsent: false, changedAt: bcTime(1) } });
    const text = JSON.stringify(event);
    for (const kept of ["C1001", "c1001", String(raw.displayName), String(raw.email), String(raw.phoneNumber), String(raw.addressLine1)]) expect(text).not.toContain(kept);
    const nav = bcCustomerEvent(navCustomer.one(), dayCtx("Last_Date_Modified"));
    expect(nav.payload.customerId).toBe(ref);
    expect(JSON.stringify(nav)).not.toContain("Test Customer");
    expect(bcCustomerEvent({ No: "C1", Last_Date_Modified: "soon" }, dayCtx("Last_Date_Modified")).payload).toMatchObject({ kind: "customer", problems: ["customer has no Last_Date_Modified that reads"] });
    expect(bcCustomerEvent({ lastModifiedDateTime: bcTime(1) }, ONLINE_CTX).payload).toMatchObject({ number: null, problems: ["customer has no number that reads"] });
  });

  it("turns a vendor into vendor_updated, blank blocked as active", () => {
    resetFixtures();
    expect(bcVendorEvent(bcVendor.one(), ONLINE_CTX).payload).toEqual({ system: "Business Central", vendorId: "business_central:vendor:v1001", number: "V1001", name: "Test Casting Co 1", currency: undefined, balanceCents: 120000, active: true, changedAt: bcTime(1) });
    expect(bcVendorEvent(bcVendor.one({ blocked: "All", currencyCode: "EUR" }), ONLINE_CTX).payload).toMatchObject({ active: false, currency: "EUR" });
    expect(bcVendorEvent(bcVendor.one({ blocked: undefined, displayName: "" }), ONLINE_CTX).payload).toMatchObject({ active: true, name: "Business Central vendor V1003" });
    expect(bcVendorEvent(bcVendor.one({ blocked: false }), ONLINE_CTX).payload.active).toBe(false);
    const nav = bcVendorEvent(navVendor.one(), dayCtx("Last_Date_Modified"));
    expect(nav.payload).toMatchObject({ number: "V1001", name: "Test Casting Co 1", balanceCents: 120000, active: true });
    expect(bcVendorEvent({ lastModifiedDateTime: bcTime(1) }, ONLINE_CTX).payload.problems).toEqual(["vendor has no number that reads"]);
  });

  it("turns a sales invoice into invoice_updated with its lines, leaving out comment lines", () => {
    resetFixtures();
    const event = bcInvoiceEvent(bcSalesInvoice.one(), ONLINE_CTX);
    expect(event.type).toBe("accounting.invoice_updated");
    expect(event.occurredAt).toBe(bcTime(1));
    expect(event.payload).toEqual({
      system: "Business Central",
      invoiceId: "business_central:sales_invoice:s-inv1001",
      number: "S-INV1001",
      txnDate: "2026-01-05",
      customerId: bcCustomerRef(KEY, "C1001"),
      dueDate: "2026-02-04",
      totalCents: 240050,
      netCents: 220050,
      taxCents: 20000,
      currency: "USD",
      status: "open",
      balanceCents: 40050,
      lines: [{ lineType: "item", item: "SKU-TEST-0001", description: "Test 14K Ring 1", quantity: 1, unitPriceCents: 220050, amountCents: 220050 }],
      changedAt: bcTime(1),
    });
    expect(JSON.stringify(event)).not.toContain("Test Customer");
    expect(bcInvoiceEvent(bcSalesInvoice.one({ status: "In Review", customerNumber: "" }), ONLINE_CTX).payload).toMatchObject({ status: "in_review", customerId: undefined });
    // Lines passed in take the place of expanded ones.
    expect(bcInvoiceEvent(bcSalesInvoice.one(), ONLINE_CTX, []).payload.lines).toEqual([]);
  });

  it("reads a posted invoice by a published page's names, with the lines given", () => {
    resetFixtures();
    const raw = navSalesInvoice.one();
    const event = bcInvoiceEvent(raw, dayCtx("Posting_Date"), [navLine(String(raw.No), 1), { Type: " ", No: "", Description: "Thank you" }, { Type: "G_L_Account", No: "4000", Line_Amount: 15 }]);
    expect(event.occurredAt).toBe("2026-01-02T00:00:00.000Z");
    expect(event.payload).toMatchObject({
      invoiceId: "business_central:sales_invoice:ps-inv1001",
      number: "PS-INV1001",
      txnDate: "2026-01-02",
      customerId: bcCustomerRef(KEY, "C1001"),
      dueDate: "2026-02-04",
      totalCents: 240050,
      netCents: 220050,
      balanceCents: 40050,
      currency: undefined,
      status: undefined,
      lines: [
        { lineType: "item", item: "SKU-TEST-0001", quantity: 1, unitPriceCents: 220050, amountCents: 220050 },
        { lineType: "g_l_account", item: "4000", amountCents: 1500 },
      ],
    });
  });

  it("reads lines defensively", () => {
    // A blank API v2.0 name falls through to the page's name.
    expect(bcLines({}, [{ lineType: null, Type: "Item", lineObjectNumber: null, No: "R-2", Amount: 1 }])).toMatchObject([{ lineType: "item", item: "R-2", amountCents: 100 }]);
    expect(bcLines({ salesCreditMemoLines: [{ lineType: "Comment", lineObjectNumber: "X", netAmount: 5 }, null, { lineType: "Item", lineObjectNumber: "R-1", amountExcludingTax: 3 }] }, undefined)).toEqual([{ lineType: "item", item: "R-1", description: undefined, quantity: undefined, unitPriceCents: undefined, amountCents: 300 }]);
    expect(bcLines({ salesInvoiceLines: "x" }, undefined)).toEqual([]);
    expect(bcLines({}, [{ Amount: 2 }])).toEqual([{ lineType: undefined, item: undefined, description: undefined, quantity: undefined, unitPriceCents: undefined, amountCents: 200 }]);
  });

  it("turns a credit memo into credit_note_updated and a purchase invoice into bill_updated", () => {
    resetFixtures();
    const memo = bcCreditMemoEvent(bcSalesCreditMemo.one(), ONLINE_CTX);
    expect(memo.type).toBe("accounting.credit_note_updated");
    expect(memo.payload).toMatchObject({ creditNoteId: "business_central:sales_credit_memo:s-cr1001", kind: "customer", number: "S-CR1001", invoiceId: "business_central:sales_invoice:s-inv1001", txnDate: "2026-01-09", customerId: bcCustomerRef(KEY, "C1001"), totalCents: 240050, status: "paid", lines: [{ item: "SKU-TEST-0001", amountCents: 220050 }] });
    expect(memo.payload.remainingCents).toBeUndefined();
    const nav = bcCreditMemoEvent(navSalesCreditMemo.one(), dayCtx("Posting_Date"), []);
    expect(nav.payload).toMatchObject({ number: "PS-CR1001", invoiceId: "business_central:sales_invoice:ps-inv1001", remainingCents: 0, lines: [] });
    const bill = bcBillEvent(bcPurchaseInvoice.one(), ONLINE_CTX);
    expect(bill.type).toBe("accounting.bill_updated");
    expect(bill.payload).toEqual({ system: "Business Central", billId: "business_central:purchase_invoice:p-inv1001", number: "P-INV1001", vendorId: "business_central:vendor:v1001", vendorInvoiceNumber: "TC-501", txnDate: "2026-01-06", dueDate: "2026-02-05", totalCents: 90000, netCents: 90000, taxCents: 0, balanceCents: undefined, currency: "USD", status: "open", changedAt: bcTime(1) });
    expect(bcBillEvent(navPurchaseInvoice.one(), dayCtx("Posting_Date")).payload).toMatchObject({ number: "PP-INV1001", vendorId: "business_central:vendor:v1001", vendorInvoiceNumber: "TC-501", balanceCents: 90000 });
    expect(bcBillEvent({ number: "P1" }, ONLINE_CTX).payload).toMatchObject({ kind: "purchase_invoice", problems: ["purchase invoice has no lastModifiedDateTime that reads"] });
    expect(bcCreditMemoEvent({}, ONLINE_CTX).payload.kind).toBe("sales_credit_memo");
    expect(bcInvoiceEvent({}, ONLINE_CTX).payload.kind).toBe("sales_invoice");
  });

  it("keys an event by its number and what was kept, so only a change is new", () => {
    resetFixtures();
    const raw = bcSalesInvoice.one();
    const a = bcInvoiceEvent(raw, ONLINE_CTX);
    expect(bcInvoiceEvent({ ...raw }, { ...ONLINE_CTX, receivedAt: "2026-03-02T00:00:00.000Z" }).idempotencyKey).toBe(a.idempotencyKey);
    expect(bcInvoiceEvent({ ...raw, remainingAmount: 0 }, ONLINE_CTX).idempotencyKey).not.toBe(a.idempotencyKey);
    expect(bcInvoiceEvent({ ...raw, number: "S INV/1" }, ONLINE_CTX).id).toMatch(/^business_central_sales_invoice_s_inv_1_[0-9a-f]{12}$/);
  });

  it("makes an undated notice for a list it was declined", () => {
    expect(bcNotReadEvent("vendors", 403, RECEIVED)).toEqual({
      id: "business_central_not_read_vendors_403",
      type: "business_central.list_not_read",
      occurredAt: undefined,
      receivedAt: RECEIVED,
      idempotencyKey: "business_central:not_read:vendors:403",
      payload: { system: "Business Central", list: "vendors", status: 403, problems: ["Business Central declined reading vendors (HTTP 403); give KaratOS a read-only permission set that covers it"] },
    });
  });

  it("builds fixtures that look synthetic", () => {
    resetFixtures();
    assertSynthetic([tenant(), server(), BC_TEST_TENANT, BC_TEST_COMPANY, BC_TEST_CLIENT, bcGuid(15, 9999)]);
  });
});

describe("Business Central checkpoint", () => {
  const client = bcClient(onlineOptions(scripted([]).fetch));
  const pass = { mastersFrom: null, documentsFrom: "2021-03-01T12:00:00.000Z", to: RECEIVED, step: "vendors", next: `${COMPANY_URL}/vendors?$skiptoken=3` };
  const good: BcCursor = { done: false, nextFrom: "2026-02-28T12:00:00.000Z", denied: ["items"], pass: pass as BcCursor["pass"] };

  it("reads a checkpoint it wrote, and turns down anything else", () => {
    expect(parseBcCursor(null, client)).toBeNull();
    expect(parseBcCursor(JSON.stringify(good), client)).toEqual(good);
    expect(parseBcCursor(JSON.stringify({ ...good, pass: null, denied: ["vendors", "items"] }), client)).toEqual({ ...good, pass: null, denied: ["items", "vendors"] });
    for (const bad of [
      "not json",
      "null",
      "3",
      JSON.stringify({ ...good, done: "no" }),
      JSON.stringify({ ...good, nextFrom: "2026-02-28" }),
      JSON.stringify({ ...good, denied: ["orders"] }),
      JSON.stringify({ ...good, denied: "items" }),
      JSON.stringify({ ...good, pass: { ...pass, step: "orders" } }),
      JSON.stringify({ ...good, pass: { ...pass, to: "soon" } }),
      JSON.stringify({ ...good, pass: { ...pass, mastersFrom: "2027-01-01T00:00:00.000Z" } }),
      JSON.stringify({ ...good, pass: { ...pass, documentsFrom: "2027-01-01T00:00:00.000Z" } }),
      JSON.stringify({ ...good, pass: { ...pass, documentsFrom: "2026-01-01T00:00:00Z" } }),
      JSON.stringify({ ...good, pass: { ...pass, next: "https://evil.example.test/vendors?$skiptoken=3" } }),
      JSON.stringify({ ...good, pass: { ...pass, next: `${COMPANY_URL}/items?$skiptoken=3` } }),
      JSON.stringify({ ...good, pass: { ...pass, next: 3 } }),
      JSON.stringify({ ...good, pass: "x" }),
    ]) {
      expect(() => parseBcCursor(bad, client), bad.slice(0, 120)).toThrow("Business Central checkpoint is not in the expected shape");
    }
  });
});

describe("Business Central online sync", () => {
  it("passes the shared connector checks", async () => {
    const result = await checkConnectorSync({ makeConnector: () => online(bcOnlineDocMock(tenant({ pageSize: 2 }))), expected: { ingested: ONLINE_EVENTS } });
    expect(result.full.ingested).toBe(ONLINE_EVENTS);
    expect(result.resume).not.toBeNull();
  });

  it("keeps the lines that come expanded on each document, and never asks for line pages", async () => {
    const mock = bcOnlineDocMock(tenant());
    const client = bcClient(onlineOptions(mock.fetch));
    expect(await client.lines("salesInvoices", ["SI-1"])).toEqual(new Map());
    expect(mock.fetch.calls).toHaveLength(0);
    const events = eventsOf(await drain(online(mock).historicalImport({ organizationId: TEST_ORG, cursor: null })));
    const documents = events.filter((e) => e.type === BC_EVENTS.invoice || e.type === BC_EVENTS.creditMemo);
    expect(documents).toHaveLength(3);
    for (const e of documents) expect((e.payload.lines as unknown[]).length, String(e.payload.number)).toBeGreaterThan(0);
  });

  it("imports every item, customer and vendor and five years of documents, then stops for good", async () => {
    const mock = bcOnlineDocMock(tenant());
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: online(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.ingested).toBe(ONLINE_EVENTS);
    expect(report.deadLettered).toBe(0);
    const upTo = "lastModifiedDateTime le 2026-03-01T12:00:00.000Z";
    const docs = `lastModifiedDateTime gt 2021-03-01T12:00:00.000Z and ${upTo}`;
    expect(mock.reads.map((r) => [r.list, r.filter, r.expand, r.pageSize])).toEqual([
      ["items", upTo, null, 1000],
      ["customers", upTo, null, 1000],
      ["vendors", upTo, null, 1000],
      ["salesInvoices", docs, "salesInvoiceLines", 1000],
      ["salesCreditMemos", docs, "salesCreditMemoLines", 1000],
      ["purchaseInvoices", docs, null, 1000],
    ]);
    expect(parseBcCursor(report.cursor, bcClient(onlineOptions()))).toEqual({ done: true, nextFrom: "2026-02-28T12:00:00.000Z", denied: [], pass: null });
    expect(BC_OVERLAP_MS).toBe(86_400_000);
    const again = await runSync({ connector: online(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(again.ingested).toBe(0);
    expect(mock.reads).toHaveLength(6);
    const deep = bcOnlineDocMock(tenant());
    await drain(online(deep, { historyYears: 7 }).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(deep.reads[3]!.filter).toContain("gt 2019-03-01T12:00:00.000Z");
  });

  it("checks its options before reading anything", () => {
    const mock = bcOnlineDocMock(tenant());
    expect(() => online(mock, { historyYears: 0 })).toThrow("historyYears must be a positive whole number");
    expect(() => online(mock, { historyYears: 2.5 })).toThrow("historyYears must be a positive whole number");
    expect(() => online(mock, { customerKey: "short" })).toThrow("CUSTOMER_REF_KEY must be at least");
    expect(() => bcConnector({ ...onPremOptions(), services: Object.keys(BC_DEFAULT_SERVICES).map((k) => `${k}=off`).join(","), customerKey: KEY })).toThrow("BC_ODATA_SERVICES turns every list off");
  });

  it("makes each page one batch and resumes on the page it stopped at", async () => {
    const mock = bcOnlineDocMock(tenant({ pageSize: 2 }));
    const batches = await drain(online(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    // Items 2 + 1, customers 2, vendors 1, invoices 2, credit memos 1, bills 1.
    expect(batches.map((b) => b.events.length)).toEqual([4, 2, 2, 1, 2, 1, 1]);
    const second = JSON.parse(batches[0]!.cursor) as BcCursor;
    expect(second.pass).toEqual({ mastersFrom: null, documentsFrom: "2021-03-01T12:00:00.000Z", to: RECEIVED, step: "items", next: expect.stringContaining("/items?") });
    expect(second.done).toBe(false);
    const resumed = bcOnlineDocMock(tenant({ pageSize: 2 }));
    const rest = await drain(online(resumed).historicalImport({ organizationId: TEST_ORG, cursor: batches[0]!.cursor }));
    expect(rest.map((b) => b.events.length)).toEqual([2, 2, 1, 2, 1, 1]);
    expect(resumed.reads[0]).toMatchObject({ list: "items", skip: 2 });
    expect(rest.at(-1)!.cursor).toBe(batches.at(-1)!.cursor);
    // A resumed later sync keeps what it knew of the import.
    const mid = JSON.parse(batches[3]!.cursor) as BcCursor;
    const later = await drain(online(bcOnlineDocMock(tenant({ pageSize: 2 }))).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ ...mid, done: true }) }));
    expect(parseBcCursor(later.at(-1)!.cursor, bcClient(onlineOptions()))!.done).toBe(true);
    const unfinished = await drain(online(bcOnlineDocMock(tenant({ pageSize: 2 }))).incrementalSync({ organizationId: TEST_ORG, cursor: batches[3]!.cursor }));
    expect(parseBcCursor(unfinished.at(-1)!.cursor, bcClient(onlineOptions()))!.done).toBe(false);
  });

  it("reads changes from a day before the last pass ended on each later sync, and only a change is new", async () => {
    const data = tenant();
    const mock = bcOnlineDocMock(data);
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: online(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    // Each mode keeps its own checkpoint, so the first later sync starts a day back.
    const first = await runSync({ connector: online(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    const window = "lastModifiedDateTime gt 2026-02-28T12:00:00.000Z and lastModifiedDateTime le 2026-03-01T12:00:00.000Z";
    expect(mock.reads.slice(6).map((r) => [r.list, r.filter])).toEqual([
      ["items", "lastModifiedDateTime le 2026-03-01T12:00:00.000Z"],
      ["customers", window],
      ["vendors", window],
      ["salesInvoices", window],
      ["salesCreditMemos", window],
      ["purchaseInvoices", window],
    ]);
    // Items are read whole each time, and come back unchanged.
    expect(first.ingested).toBe(0);
    expect(first.duplicates).toBe(6);
    data.lists!.items![0]!.inventory = 3;
    data.lists!.salesInvoices!.push(bcSalesInvoice.one({ lastModifiedDateTime: "2026-03-02T09:00:00Z" }));
    data.lists!.customers!.push(bcCustomer.one({ lastModifiedDateTime: "2026-03-02T09:30:00Z" }));
    const nextDay = () => new Date(NOW().getTime() + 86_400_000);
    const sync = await runSync({ connector: online(mock, { now: nextDay }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(mock.reads.at(-1)!.filter).toBe("lastModifiedDateTime gt 2026-02-28T12:00:00.000Z and lastModifiedDateTime le 2026-03-02T12:00:00.000Z");
    // The item (its count changed too) and its count, the new invoice and the new customer.
    expect(sync.ingested).toBe(4);
    expect(parseBcCursor(sync.cursor, bcClient(onlineOptions()))).toEqual({ done: false, nextFrom: "2026-03-01T12:00:00.000Z", denied: [], pass: null });
    // An incremental sync with a finished import's checkpoint keeps it finished.
    const after = bcOnlineDocMock(tenant());
    const out = await drain(online(after).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ done: true, nextFrom: "2026-02-01T00:00:00.000Z", denied: [], pass: null }) }));
    expect(after.reads[1]!.filter).toContain("gt 2026-02-01T00:00:00.000Z");
    expect(parseBcCursor(out.at(-1)!.cursor, bcClient(onlineOptions()))).toEqual({ done: true, nextFrom: "2026-02-28T12:00:00.000Z", denied: [], pass: null });
    // A clock set back never makes a window that ends before it starts.
    const back = bcOnlineDocMock(tenant());
    await drain(online(back).incrementalSync({ organizationId: TEST_ORG, cursor: JSON.stringify({ done: true, nextFrom: "2026-04-01T00:00:00.000Z", denied: [], pass: null }) }));
    expect(back.reads[1]!.filter).toBe("lastModifiedDateTime gt 2026-03-01T12:00:00.000Z and lastModifiedDateTime le 2026-03-01T12:00:00.000Z");
    const fresh = bcOnlineDocMock(tenant());
    await drain(online(fresh).incrementalSync({ organizationId: TEST_ORG, cursor: null }));
    expect(fresh.reads[1]!.filter).toBe(window);
  });

  it("dead-letters a record that doesn't read and keeps going", async () => {
    const data = tenant();
    data.lists!.salesInvoices![0]!.lastModifiedDateTime = "2026-01-01T00:00:00";
    data.lists!.vendors![0]!.number = "";
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: online(bcOnlineDocMock(data)), mode: "historical", pipeline, memory, organizationId: TEST_ORG, sleep: noSleep });
    expect(report.deadLettered).toBe(2);
    expect(report.ingested).toBe(ONLINE_EVENTS - 2);
  });

  it("skips a list it is declined with one notice, keeps reading the rest, and tries it again next pass", async () => {
    const data = tenant({ forbidden: ["vendors", "purchaseInvoices"] });
    const mock = bcOnlineDocMock(data);
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector: online(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    expect(report.ingested).toBe(ONLINE_EVENTS - 2);
    expect(report.deadLettered).toBe(2);
    expect(parseBcCursor(report.cursor, bcClient(onlineOptions()))!.denied).toEqual(["vendors", "purchaseInvoices"]);
    const again = await drain(online(mock).incrementalSync({ organizationId: TEST_ORG, cursor: report.cursor }));
    expect(eventsOf(again).filter((e) => e.type === BC_EVENTS.notRead)).toEqual([]);
    data.forbidden = ["purchaseInvoices"];
    const allowed = await drain(online(mock).incrementalSync({ organizationId: TEST_ORG, cursor: again.at(-1)!.cursor }));
    expect(parseBcCursor(allowed.at(-1)!.cursor, bcClient(onlineOptions()))!.denied).toEqual(["purchaseInvoices"]);
    data.forbidden = ["vendors"];
    const back = await drain(online(mock).incrementalSync({ organizationId: TEST_ORG, cursor: allowed.at(-1)!.cursor }));
    expect(eventsOf(back).filter((e) => e.type === BC_EVENTS.notRead).map((e) => e.payload.list)).toEqual(["vendors"]);
    expect(parseBcCursor(back.at(-1)!.cursor, bcClient(onlineOptions()))!.denied).toEqual(["vendors"]);
  });

  it("waits out a rate limit inside a sync and signs in again when a token is revoked", async () => {
    const mock = bcOnlineDocMock(tenant({ rateLimits: 2, retryAfter: "3" }));
    const slept: number[] = [];
    const connector = online(mock, { sleep: async (ms) => void slept.push(ms) });
    const batches = connector.historicalImport({ organizationId: TEST_ORG, cursor: null })[Symbol.asyncIterator]();
    await batches.next();
    mock.revokeTokens();
    let n = 1;
    while (!(await batches.next()).done) n++;
    expect(n).toBe(6);
    expect(slept).toEqual([3000, 3000]);
    expect(mock.signIns).toBe(2);
  });

  it("stops when Microsoft declines the sign-in, reading nothing", async () => {
    for (const change of [{ clientSecret: ["o", "t", "h"].join("").repeat(8) }, { clientId: bcGuid(4, 4) }, { tenantId: bcGuid(5, 5) }]) {
      const mock = bcOnlineDocMock(tenant(change));
      await expect(drain(online(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow(/Microsoft declined the sign-in \(HTTP 40[01]\)/);
      expect(mock.reads).toEqual([]);
    }
    const wrong = bcOnlineDocMock(tenant({ companyId: bcGuid(6, 6) }));
    await expect(drain(online(wrong).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("Business Central has no such company (HTTP 404)");
  });

  it("won't follow a next link to another origin, so the token stays with Business Central", async () => {
    const mock = bcOnlineDocMock(tenant({ pageSize: 1, nextLinkOrigin: "https://api.businesscentral.dynamics.com.example.test" }));
    await expect(drain(online(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("Business Central pointed the next page of items somewhere other than the same list; not followed");
    expect(mock.fetch.calls.map((c) => new URL(c.url).origin)).toEqual(["https://login.microsoftonline.com", BC_API]);
  });

  it("only ever signs in and reads the six lists with GETs", async () => {
    const mock = bcOnlineDocMock(tenant({ pageSize: 1 }));
    const { memory, pipeline } = testPipeline();
    await runSync({ connector: online(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    await runSync({ connector: online(mock), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    const asked = new Set(mock.fetch.calls.map((c) => `${c.method} ${decodeURIComponent(new URL(c.url).pathname).replace(BC_TEST_TENANT, "{tenant}").replace(BC_TEST_COMPANY, "{company}")}`));
    expect(asked).toEqual(
      new Set([
        "POST /{tenant}/oauth2/v2.0/token",
        ...BC_STREAMS.map((s) => `GET /v2.0/{tenant}/production/api/v2.0/companies({company})/${s}`),
      ]),
    );
  });

  it("declares its writes behind the gate, and a read-only gate declines every one", async () => {
    const c = online(bcOnlineDocMock(tenant()));
    expect(c.source).toBe("business_central");
    expect(c.writes).toBe(BC_WRITES);
    expect(BC_WRITES.map((w) => [w.integration, w.name, w.kind, w.approval])).toEqual([
      ["business_central", "post_sales_invoice", "update", "each"],
      ["business_central", "update_item_price", "update", "each"],
      ["business_central", "adjust_inventory", "update", "each"],
    ]);
    const audit = await gateDeclinesAll(c);
    expect(audit.map((a) => [a.integration, a.action])).toEqual(BC_WRITES.map((w) => ["business_central", w.name]));
    expect(new Set(audit.map((a) => a.outcome)).size).toBe(1);
    expect(audit).toHaveLength(3);
  });
});

describe("Business Central on-premises sync", () => {
  /** 3 items (6 events), 2 customers, 1 vendor, 2 invoices, 1 credit memo, 1 bill. */
  const ONPREM_EVENTS = 13;

  it("passes the shared connector checks", async () => {
    const result = await checkConnectorSync({ makeConnector: () => onprem(bcOnPremDocMock(server({ pageSize: 2 }))), expected: { ingested: ONPREM_EVENTS } });
    expect(result.resume).not.toBeNull();
  });

  it("reads every published list by its day field, with each posted document's lines", async () => {
    const mock = bcOnPremDocMock(server());
    const batches = await drain(onprem(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const upTo = (f: string) => `${f} le 2026-03-01`;
    const docs = "Posting_Date ge 2021-03-01 and Posting_Date le 2026-03-01";
    expect(mock.reads.map((r) => [r.list, r.filter])).toEqual([
      ["Items", upTo("Last_Date_Modified")],
      ["Customers", upTo("Last_Date_Modified")],
      ["Vendors", upTo("Last_Date_Modified")],
      ["PostedSalesInvoices", docs],
      ["PostedSalesInvoiceLines", "Document_No eq 'PS-INV1001' or Document_No eq 'PS-INV1002'"],
      ["PostedSalesCreditMemos", docs],
      ["PostedSalesCreditMemoLines", "Document_No eq 'PS-CR1001'"],
      ["PostedPurchaseInvoices", docs],
    ]);
    const events = eventsOf(batches);
    expect(events).toHaveLength(ONPREM_EVENTS);
    const invoices = events.filter((e) => e.type === BC_EVENTS.invoice);
    expect(invoices.map((e) => (e.payload.lines as unknown[]).length)).toEqual([2, 1]);
    expect(events.find((e) => e.type === BC_EVENTS.creditMemo)!.payload.lines).toHaveLength(1);
    expect(events.filter((e) => e.type === BC_EVENTS.customer).map((e) => e.payload.customerId)).toEqual([bcCustomerRef(KEY, "C1001"), bcCustomerRef(KEY, "C1002")]);
    expect(JSON.stringify(events)).not.toMatch(/Test Customer|example\.test|555 01/);
    // Every call is a GET to the store's own server.
    expect(new Set(mock.fetch.calls.map((c) => `${c.method} ${new URL(c.url).origin}`))).toEqual(new Set(["GET https://nav.example.test:7048"]));
  });

  it("matches lines to a document whatever the case of its number", async () => {
    resetFixtures();
    const invoice = { ...navSalesInvoice.one(), No: "ps-inv-low" };
    const mock = bcOnPremDocMock({ username: USER, accessKey: ACCESS_KEY, services: { Items: [], Customers: [], Vendors: [], PostedSalesInvoices: [invoice], PostedSalesInvoiceLines: [navLine("ps-inv-low", 1)], PostedSalesCreditMemos: [], PostedPurchaseInvoices: [] } });
    const connector = onprem(mock, { services: "salesCreditMemoLines=off" });
    const events = eventsOf(await drain(connector.historicalImport({ organizationId: TEST_ORG, cursor: null })));
    expect(events.find((e) => e.type === BC_EVENTS.invoice)!.payload.lines).toHaveLength(1);
  });

  it("reads a store's own pages under the names and fields it is told", async () => {
    resetFixtures();
    const items = navItem.many(2).map((r) => ({ ...r, SystemModifiedAt: "2026-02-01T10:00:00Z" }));
    const invoice = navSalesInvoice.one();
    const mock = bcOnPremDocMock({ username: USER, accessKey: ACCESS_KEY, services: { AdaptiveItems: items, Customers: [], PostedSalesInvoices: [invoice], PostedSalesCreditMemos: [] } });
    const connector = onprem(mock, { services: "items=AdaptiveItems,vendors=off,purchaseInvoices=off,salesInvoiceLines=off,salesCreditMemoLines=off", changeFields: "items=SystemModifiedAt" });
    const events = eventsOf(await drain(connector.historicalImport({ organizationId: TEST_ORG, cursor: null })));
    expect(mock.reads.map((r) => r.list)).toEqual(["AdaptiveItems", "Customers", "PostedSalesInvoices", "PostedSalesCreditMemos"]);
    expect(mock.reads[0]!.filter).toBe("SystemModifiedAt le 2026-03-01T12:00:00.000Z");
    expect(events.filter((e) => e.type === BC_EVENTS.item).map((e) => e.occurredAt)).toEqual(["2026-02-01T10:00:00.000Z", "2026-02-01T10:00:00.000Z"]);
    expect(events.find((e) => e.type === BC_EVENTS.invoice)!.payload.lines).toEqual([]);
  });

  it("skips a list resumed from a checkpoint that this connection no longer reads", async () => {
    const mock = bcOnPremDocMock(server());
    const connector = onprem(mock, { services: "vendors=off" });
    const cursor = JSON.stringify({ done: false, nextFrom: "2026-02-28T12:00:00.000Z", denied: [], pass: { mastersFrom: null, documentsFrom: "2021-03-01T12:00:00.000Z", to: RECEIVED, step: "vendors", next: `${BC_TEST_ODATA_URL}/Vendors?$skiptoken=1` } });
    await drain(connector.historicalImport({ organizationId: TEST_ORG, cursor }));
    expect(mock.reads[0]).toMatchObject({ list: "PostedSalesInvoices", skip: 0 });
    // The last list turned off ends the pass where it stood.
    const last = onprem(bcOnPremDocMock(server()), { services: "purchaseInvoices=off" });
    const out = await drain(last.historicalImport({ organizationId: TEST_ORG, cursor: cursor.replace('"vendors"', '"purchaseInvoices"').replace("/Vendors?", "/PostedPurchaseInvoices?") }));
    expect(out).toEqual([]);
  });

  it("reads later syncs from the day before the last pass ended", async () => {
    const mock = bcOnPremDocMock(server());
    const { memory, pipeline } = testPipeline();
    const first = await runSync({ connector: onprem(mock), mode: "historical", pipeline, memory, organizationId: TEST_ORG });
    const later = await runSync({ connector: onprem(mock, { now: () => new Date("2026-03-05T08:00:00.000Z") }), mode: "incremental", pipeline, memory, organizationId: TEST_ORG });
    expect(first.ingested).toBe(ONPREM_EVENTS);
    expect(mock.reads.slice(8).map((r) => r.filter)).toEqual([
      "Last_Date_Modified le 2026-03-05",
      "Last_Date_Modified ge 2026-03-04 and Last_Date_Modified le 2026-03-05",
      "Last_Date_Modified ge 2026-03-04 and Last_Date_Modified le 2026-03-05",
      "Posting_Date ge 2026-03-04 and Posting_Date le 2026-03-05",
      "Posting_Date ge 2026-03-04 and Posting_Date le 2026-03-05",
      "Posting_Date ge 2026-03-04 and Posting_Date le 2026-03-05",
    ]);
    // Items read whole come back as duplicates, and there are no documents for lines.
    expect(later.ingested).toBe(0);
    expect(later.duplicates).toBe(6);
  });

  it("stops on a declined key or a missing service, and waits out rate limits", async () => {
    const wrong = bcOnPremDocMock(server({ accessKey: ["o", "t", "h"].join("").repeat(10) }));
    await expect(drain(onprem(wrong).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("Business Central declined the sign-in (HTTP 401)");
    const data = server();
    delete data.services.Vendors;
    await expect(drain(onprem(bcOnPremDocMock(data)).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("Business Central has no service for vendors (HTTP 404)");
    const noLines = server();
    delete noLines.services.PostedSalesInvoiceLines;
    await expect(drain(onprem(bcOnPremDocMock(noLines)).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("Business Central has no service for salesInvoiceLines (HTTP 404)");
    const forbidden = bcOnPremDocMock(server({ forbidden: ["PostedSalesInvoiceLines"] }));
    const events = eventsOf(await drain(onprem(forbidden).historicalImport({ organizationId: TEST_ORG, cursor: null })));
    expect(events.filter((e) => e.type === BC_EVENTS.notRead).map((e) => e.payload.list)).toEqual(["salesInvoices"]);
    const slept: number[] = [];
    const busy = bcOnPremDocMock(server({ rateLimits: 1, retryAfter: "2" }));
    expect(eventsOf(await drain(onprem(busy, { sleep: async (ms) => void slept.push(ms) }).historicalImport({ organizationId: TEST_ORG, cursor: null })))).toHaveLength(ONPREM_EVENTS);
    expect(slept).toEqual([2000]);
  });

  it("won't follow a next link off the store's server", async () => {
    const mock = bcOnPremDocMock(server({ pageSize: 1, nextLinkOrigin: "https://nav.example.test:9999" }));
    await expect(drain(onprem(mock).historicalImport({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("somewhere other than the same list");
    expect(mock.fetch.calls).toHaveLength(1);
  });

  it("declines every write through a read-only gate", async () => {
    expect(await gateDeclinesAll(onprem(bcOnPremDocMock(server())))).toHaveLength(3);
  });
});

describe("Business Central doc mocks", () => {
  it("check the sign-in, the documented properties and navigations, the filter and the page size", async () => {
    const mock = bcOnlineDocMock(tenant());
    const sign = (form: Record<string, string>, tenantId = BC_TEST_TENANT) => mock.fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    const good = { grant_type: "client_credentials", client_id: BC_TEST_CLIENT, client_secret: SECRET, scope: "https://api.businesscentral.dynamics.com/.default" };
    expect((await (await sign(good, bcGuid(1, 1))).json()).error).toBe("invalid_request");
    expect((await (await sign({ ...good, grant_type: "password" })).json()).error).toBe("unsupported_grant_type");
    expect((await (await sign({ ...good, client_id: "x" })).json()).error).toBe("unauthorized_client");
    expect((await sign({ ...good, client_secret: "x" })).status).toBe(401);
    expect((await (await sign({ ...good, scope: "api" })).json()).error).toBe("invalid_scope");
    const { access_token } = (await (await sign(good)).json()) as { access_token: string };
    const get = (list: string, q: Record<string, string>, headers: Record<string, string> = {}) => mock.fetch(`${COMPANY_URL}/${list}?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${access_token}`, ...headers } });
    expect((await get("items", {})).status).toBe(200);
    expect((await mock.fetch(`${COMPANY_URL}/items`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    const rows = (await (await get("customers", { $select: "number,email" })).json()) as { value: BcMockRecord[] };
    expect(rows.value[0]).toEqual({ "@odata.etag": 'W/"test-1"', number: "C1001", email: "customer1@example.test" });
    const full = (await (await get("salesInvoices", { $expand: "salesInvoiceLines" })).json()) as { value: BcMockRecord[] };
    expect(full.value[0]!.salesInvoiceLines).toHaveLength(2);
    expect(full.value[0]!.customerName).toBe("Test Customer 1");
    const bare = (await (await get("salesInvoices", {})).json()) as { value: BcMockRecord[] };
    expect(bare.value[0]!.salesInvoiceLines).toBeUndefined();
    for (const [list, q, headers, status] of [
      ["items", { $select: "number,secretField" }, {}, 400],
      ["items", { $expand: "salesInvoiceLines" }, {}, 400],
      ["salesCreditMemos", { $expand: "salesInvoiceLines" }, {}, 400],
      ["items", { $orderby: "number" }, {}, 400],
      ["items", { $filter: "number eq 'A'" }, {}, 400],
      ["items", { $filter: "lastModifiedDateTime gt soon" }, {}, 400],
      ["items", { $skiptoken: "-1" }, {}, 400],
      ["items", {}, { prefer: "odata.maxpagesize=0" }, 400],
      ["items", {}, { prefer: "return=minimal" }, 400],
      ["items", {}, { prefer: "odata.maxpagesize=20001" }, 413],
    ] as const) {
      expect((await get(list, q, headers)).status, JSON.stringify([list, q, headers])).toBe(status);
    }
    expect(((await (await get("items", {}, { prefer: "odata.maxpagesize=20000" })).json()) as { value: unknown[] }).value).toHaveLength(3);
    const paged = (await (await get("items", {}, { prefer: "odata.maxpagesize=2" })).json()) as { value: unknown[]; "@odata.nextLink": string };
    expect(paged.value).toHaveLength(2);
    expect(paged["@odata.nextLink"]).toBe(`${BC_API}${new URL(`${COMPANY_URL}/items`).pathname}?%24skiptoken=2`);
    const window = (await (await get("items", { $filter: `lastModifiedDateTime gt ${bcTime(1)} and lastModifiedDateTime le ${bcTime(2)}` })).json()) as { value: BcMockRecord[] };
    expect(window.value.map((r) => r.number)).toEqual(["SKU-TEST-0002"]);
    expect((await mock.fetch(`${BC_API}/v2.0/${BC_TEST_TENANT}/sandbox/api/v2.0/companies(${BC_TEST_COMPANY})/items`, { headers: { authorization: `Bearer ${access_token}` } })).status).toBe(404);
    await expect(mock.fetch(`${COMPANY_URL}/items`, { method: "PATCH", headers: { authorization: `Bearer ${access_token}` } })).rejects.toThrow("not in the vendor's docs");
    await expect(mock.fetch(`${COMPANY_URL}/salesInvoices(${bcGuid(4, 1)})/Microsoft.NAV.post`, { method: "POST" })).rejects.toThrow("not in the vendor's docs");
    expect(BC_DOC_PAGES.item.startsWith("https://learn.microsoft.com/")).toBe(true);
  });

  it("checks Basic sign-in, published services, filters and paging on-premises", async () => {
    const mock = bcOnPremDocMock(server());
    const basic = `Basic ${Buffer.from(`${USER}:${ACCESS_KEY}`).toString("base64")}`;
    const get = (service: string, q: Record<string, string> = {}, authorization = basic) => mock.fetch(`${BC_TEST_ODATA_URL}/${service}?${new URLSearchParams(q)}`, { headers: { authorization } });
    expect((await get("Items", {}, "Bearer x")).status).toBe(401);
    expect((await get("Items", {}, `Basic ${Buffer.from(`${USER}:wrong`).toString("base64")}`)).status).toBe(401);
    expect((await get("Orders")).status).toBe(404);
    expect((await get("Items", { $select: "No" })).status).toBe(400);
    expect((await get("Items", { $filter: "Last_Date_Modified gt soon" })).status).toBe(400);
    expect(((await (await get("Items", { $filter: "Last_Date_Modified ge 2026-01-03 and Last_Date_Modified le 2026-01-04" })).json()) as { value: BcMockRecord[] }).value.map((r) => r.No)).toEqual(["SKU-TEST-0002", "SKU-TEST-0003"]);
    const lines = (await (await get("PostedSalesInvoiceLines", { $filter: "Document_No eq 'PS-INV1002'" })).json()) as { value: BcMockRecord[] };
    expect(lines.value.map((r) => r.Line_No)).toEqual([30000]);
    await expect(mock.fetch(`${BC_TEST_ODATA_URL}/Items`, { method: "DELETE", headers: { authorization: basic } })).rejects.toThrow("not in the vendor's docs");
    await expect(mock.fetch("https://nav.example.test:7048/BC/ODataV4/Company('Other')/Items", { headers: { authorization: basic } })).rejects.toThrow("not in the vendor's docs");
  });

  it("reads only the filters the connector sends", () => {
    const row = { No: "A'B", D: "2026-01-02", T: "2026-01-02T10:00:00Z", N: 5 };
    expect(bcMockFilter(null)!(row)).toBe(true);
    expect(bcMockFilter("No eq 'A''B' or No eq 'C'")!(row)).toBe(true);
    expect(bcMockFilter("No eq 'C'")!(row)).toBe(false);
    expect(bcMockFilter("No eq 'A'B'")).toBeNull();
    expect(bcMockFilter("No eq 'A' or Other eq 'B'")).toBeNull();
    expect(bcMockFilter("No eq A or No eq B")).toBeNull();
    expect(bcMockFilter("D ge 2026-01-02 and D le 2026-01-02")!(row)).toBe(true);
    expect(bcMockFilter("D gt 2026-01-02")!(row)).toBe(false);
    expect(bcMockFilter("T gt 2026-01-02T09:59:59Z and T le 2026-01-02T10:00:00.000Z")!(row)).toBe(true);
    expect(bcMockFilter("N gt 2026-01-01")!(row)).toBe(false);
    expect(bcMockFilter("D lt 2026-01-02")).toBeNull();
    expect(bcMockFilter("D gt soon")).toBeNull();
  });
});
