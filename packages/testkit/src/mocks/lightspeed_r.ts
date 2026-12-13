import { fixtureBuilder, synthetic } from "../fixtures.js";
import { checkDocMock, docMockFetch, type DocMock, type DocMockFetch, type DocMockModule, type DocMockResponse } from "../doc-mock.js";

/**
 * Lightspeed Retail R-Series: the OAuth token refresh, the account lookup
 * and the item, item stock, customer and sale lists. Data is synthetic. A
 * Lightspeed R-Series trial store replaces this mock once a developer app
 * is connected to one.
 *
 * Lightspeed's own R-Series reference (developers.lightspeedhq.com/retail)
 * could not be read when this mock was built: it turns automated readers
 * away. Lightspeed's support article confirms the API is REST with JSON
 * and OAuth2; the rest comes from pages that quote or use the reference,
 * each named below, and everything the first live run must confirm is in
 * the assumptions.
 *
 * Facts the mock relies on:
 * - The read scopes are employee:inventory_read (view items and inventory),
 *   employee:customers_read (view customers) and employee:register_read
 *   (read sales history); employee:all reads and writes (scopes).
 * - Tokens are refreshed at https://cloud.lightspeedapp.com/auth/oauth/token,
 *   and both the access and the refresh token change on every refresh
 *   (token).
 * - The API is https://api.lightspeedapp.com/API/V3; a page holds at most
 *   100 records, and @attributes.next is the full URL of the next page,
 *   empty on the last; one record comes back as an object, several as a
 *   list (lists, pagination).
 * - Lists filter on timeStamp and load related records with load_relations
 *   (token).
 * - Item has itemID, systemSku, customSku, description, archived,
 *   categoryID and timeStamp; ItemShop has itemID, shopID, qoh and
 *   timeStamp; Customer has customerID, archived and timeStamp; Category
 *   has name and fullPathName (records).
 * - Every answer says how full the leaky bucket is in X-LS-API-Bucket-Level
 *   as used/size, and a full bucket is answered 429 (bucket, rate limits).
 */
export const LIGHTSPEED_R_DOC_PAGES = {
  support: "https://retail-support.lightspeedhq.com/hc/en-us/articles/229129268-Integrating-with-the-Lightspeed-Retail-POS-R-Series-API",
  scopes: "https://apis.io/scopes/lightspeed-pos/lightspeed-pos-scopes/",
  token: "https://github.com/darrylmorley/lightspeed-retail-sdk",
  pagination: "https://github.com/timothydc/laravel-lightspeed-retail-api",
  lists: "https://anythingmcp.com/marketplace/lightspeed-r-series",
  records: "https://www.synchub.io/connectors/lightspeed/datamodel",
  bucket: "https://groups.google.com/g/merchantos-api-developers/c/Ozfbh0Y8Ogs",
  rateLimits: "https://apis.io/rate-limits/lightspeed-pos/lightspeed-pos-rate-limits/",
} as const;

export const LIGHTSPEED_R_TEST_ACCOUNT = "1001";
const API = "https://api.lightspeedapp.com";
const CLOUD = "https://cloud.lightspeedapp.com";

export const LIGHTSPEED_R_MOCK_READ_SCOPES = "employee:inventory_read employee:customers_read employee:register_read";

export type LightspeedRMockRecord = Record<string, unknown>;
type Resource = "Item" | "ItemShop" | "Customer" | "Sale";

export interface LightspeedRMockData {
  clientId: string;
  clientSecret: string;
  /** The refresh token the store was connected with. */
  refreshToken: string;
  items: LightspeedRMockRecord[];
  itemShops: LightspeedRMockRecord[];
  customers: LightspeedRMockRecord[];
  sales: LightspeedRMockRecord[];
  /** The scope the token response reports, systemuserid included. Read scopes unless a test says otherwise. */
  scope?: string;
  /** The account the token belongs to. */
  accountId?: string;
  /** Records a page answers; Lightspeed's most is 100. */
  pageSize?: number;
  /** 429s to answer before the next API reads, each with its Retry-After header. */
  rateLimits?: (string | null)[];
  /** The bucket level each answer reports. */
  bucketLevel?: string;
  /** Where next links point, for tests of links to somewhere else. */
  nextOrigin?: string;
}

const at = (n: number) => synthetic.isoTime(n).replace(".000Z", "+00:00");

export const lightspeedRItem = fixtureBuilder<LightspeedRMockRecord>((n) => ({
  itemID: String(n),
  systemSku: String(210000000000 + n),
  customSku: synthetic.sku(n),
  manufacturerSku: `MFR-${n}`,
  description: `Test 14k ring ${n}`,
  defaultCost: "640.00",
  avgCost: "640.00",
  tax: "true",
  archived: "false",
  itemType: "default",
  serialized: "false",
  categoryID: "3",
  Category: { categoryID: "3", name: "Rings", fullPathName: "Jewelry/Rings", parentID: "1" },
  Prices: { ItemPrice: [{ amount: "1250.50", useTypeID: "1", useType: "Default" }, { amount: "1100.00", useTypeID: "2", useType: "MSRP" }] },
  createTime: at(n),
  timeStamp: at(n),
}));

export const lightspeedRItemShop = fixtureBuilder<LightspeedRMockRecord>((n) => ({
  itemShopID: String(100 + n),
  itemID: String(n),
  shopID: "1",
  qoh: "3",
  backorder: "0",
  reorderPoint: "1",
  reorderLevel: "2",
  timeStamp: at(100 + n),
}));

export const lightspeedRCustomer = fixtureBuilder<LightspeedRMockRecord>((n) => ({
  customerID: String(n),
  firstName: "Test",
  lastName: `Customer ${n}`,
  dob: "1990-01-01T00:00:00+00:00",
  archived: "false",
  title: "",
  company: "",
  Contact: { Emails: { ContactEmail: { address: synthetic.email(n), useType: "Primary" } }, Phones: { ContactPhone: { number: synthetic.phone(n), useType: "Mobile" } } },
  createTime: at(200 + n),
  timeStamp: at(200 + n),
}));

export const lightspeedRSale = fixtureBuilder<LightspeedRMockRecord>((n) => ({
  saleID: String(n),
  timeStamp: at(300 + n),
  createTime: at(300 + n),
  completeTime: at(300 + n),
  completed: "true",
  voided: "false",
  archived: "false",
  referenceNumber: `TEST-${n}`,
  calcSubtotal: "1250.50",
  calcDiscount: "100.00",
  calcTotal: "1250.60",
  total: "1250.60",
  customerID: "1",
  employeeID: "7",
  registerID: "1",
  shopID: "1",
  SaleLines: {
    SaleLine: {
      saleLineID: String(500 + n),
      itemID: "1",
      unitQuantity: "1",
      unitPrice: "1250.50",
      calcLineDiscount: "100.00",
      calcTransactionDiscount: "0",
      calcTotal: "1150.50",
      avgCost: "640.00",
      employeeID: "7",
      Item: { itemID: "1", systemSku: "210000000001", customSku: synthetic.sku(1), description: "Test 14k ring 1" },
    },
  },
  SalePayments: { SalePayment: { salePaymentID: String(700 + n), amount: "1250.60", archived: "false", paymentTypeID: "1", PaymentType: { paymentTypeID: "1", name: "Credit Card", type: "credit card" } } },
}));

const error = (status: number, message: string, headers?: Record<string, string>): DocMockResponse => ({ status, body: { httpCode: String(status), message }, ...(headers ? { headers } : {}) });

export interface LightspeedRMock {
  token: DocMock;
  api: DocMock;
  fetch: DocMockFetch;
  /** The refresh token the mock now accepts. */
  readonly refreshToken: string;
  readonly accessTokens: string[];
  /** Each list read: the list, its timeStamp filter and the page asked for. */
  readonly reads: { list: string; timeStamp: string | null; after: string | null }[];
  revokeTokens(): void;
}

const SCOPE_OF: Record<Resource, string> = { Item: "employee:inventory_read", ItemShop: "employee:inventory_read", Customer: "employee:customers_read", Sale: "employee:register_read" };

export function lightspeedRDocMock(data: LightspeedRMockData): LightspeedRMock {
  let refreshToken = data.refreshToken;
  const accessTokens: string[] = [];
  const revoked = new Set<string>();
  const reads: { list: string; timeStamp: string | null; after: string | null }[] = [];
  const limits = [...(data.rateLimits ?? [])];
  const size = Math.min(data.pageSize ?? 100, 100);
  const account = data.accountId ?? LIGHTSPEED_R_TEST_ACCOUNT;
  const scope = data.scope ?? `${LIGHTSPEED_R_MOCK_READ_SCOPES} systemuserid:7`;
  const bucket = { "x-ls-api-bucket-level": data.bucketLevel ?? "1/90", "x-ls-api-drip-rate": "1" };

  const token = checkDocMock({
    integration: "lightspeed_r",
    baseUrl: `${CLOUD}/auth/oauth`,
    source: { url: LIGHTSPEED_R_DOC_PAGES.token, title: "Lightspeed Retail R-Series SDK: token refresh", retrievedOn: "2026-12-13", version: "V3" },
    assumptions: [
      "The refresh is a form POST of grant_type refresh_token, refresh_token, client_id and client_secret",
      "The token response carries access_token, expires_in, token_type, scope (the scopes granted, with systemuserid:<n>) and refresh_token",
      "A used or unknown refresh token is 400 with error invalid_grant",
    ],
    routes: [
      {
        method: "POST",
        path: "/token",
        documentedAt: LIGHTSPEED_R_DOC_PAGES.token,
        respond(request) {
          if (!/^application\/x-www-form-urlencoded/.test(request.headers.get("content-type") ?? "")) return { status: 400, body: { error: "invalid_request" } };
          const form = new URLSearchParams(request.body);
          if (form.get("client_id") !== data.clientId || form.get("client_secret") !== data.clientSecret) return { status: 401, body: { error: "invalid_client" } };
          if (form.get("grant_type") !== "refresh_token") return { status: 400, body: { error: "unsupported_grant_type" } };
          if (form.get("refresh_token") !== refreshToken) return { status: 400, body: { error: "invalid_grant" } };
          const n = accessTokens.length + 1;
          const access = `testaccess${String(n).padStart(14, "0")}`;
          accessTokens.push(access);
          // Every refresh gives a new refresh token; the old one stops working.
          refreshToken = `testrefresh${String(n).padStart(13, "0")}`;
          return { status: 200, body: { access_token: access, expires_in: 3600, token_type: "bearer", scope, refresh_token: refreshToken } };
        },
      },
    ],
  });

  /** Checks the bearer token and answers a pending 429; null when the read can go ahead. */
  function gate(headers: Headers): DocMockResponse | null {
    const bearer = /^Bearer (\S+)$/.exec(headers.get("authorization") ?? "")?.[1];
    if (!bearer || !accessTokens.includes(bearer) || revoked.has(bearer)) return error(401, "Unauthorized");
    if (limits.length) {
      const after = limits.shift();
      return error(429, "Too Many Requests", { "x-ls-api-bucket-level": "90/90", "x-ls-api-drip-rate": "1", ...(after === null || after === undefined ? {} : { "retry-after": after }) });
    }
    return null;
  }

  const rows: Record<Resource, LightspeedRMockRecord[]> = { Item: data.items, ItemShop: data.itemShops, Customer: data.customers, Sale: data.sales };
  const byId: Record<Resource, string> = { Item: "itemID", ItemShop: "itemShopID", Customer: "customerID", Sale: "saleID" };
  const timeOf = (r: LightspeedRMockRecord) => Date.parse(String(r.timeStamp));

  const listRoute = (resource: Resource, documentedAt: string) => ({
    method: "GET" as const,
    path: `/Account/{accountID}/${resource}.json`,
    documentedAt,
    respond(request: { url: URL; headers: Headers }, params: Record<string, string>): DocMockResponse {
      const blocked = gate(request.headers);
      if (blocked) return blocked;
      if (params.accountID !== account) return error(403, "Forbidden");
      if (!scope.split(" ").includes(SCOPE_OF[resource]) && !scope.split(" ").includes("employee:all")) return error(403, "Forbidden");
      const q = request.url.searchParams;
      const limit = Number(q.get("limit") ?? "100");
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return error(400, "limit must be 1 to 100");
      const filter = q.get("timeStamp");
      let since = Number.NEGATIVE_INFINITY;
      if (filter !== null) {
        if (!filter.startsWith(">=,") || Number.isNaN(Date.parse(filter.slice(3)))) return error(400, "the mock only answers timeStamp >=,<time>");
        since = Date.parse(filter.slice(3));
      }
      const after = q.get("after");
      reads.push({ list: resource, timeStamp: filter === null ? null : filter.slice(3), after });
      const offset = after === null ? 0 : Number(Buffer.from(after, "base64url").toString("utf8"));
      if (!Number.isInteger(offset) || offset < 0) return error(400, "after is not a cursor this list gave");
      const archivedToo = q.get("archived") === "true";
      const relations = q.get("load_relations");
      const loaded: string[] = relations === null ? [] : (JSON.parse(relations) as string[]);
      const all = rows[resource]
        .filter((r) => timeOf(r) >= since && (archivedToo || r.archived !== "true"))
        .sort((a, b) => timeOf(a) - timeOf(b) || Number(a[byId[resource]]) - Number(b[byId[resource]]));
      const page = all.slice(offset, offset + Math.min(limit, size)).map((r) => {
        if (resource !== "ItemShop" || !loaded.includes("Item")) return r;
        const item = data.items.find((i) => i.itemID === r.itemID);
        return item ? { ...r, Item: item } : r;
      });
      const more = offset + page.length < all.length;
      const nextQuery = new URLSearchParams(q);
      nextQuery.set("after", Buffer.from(String(offset + page.length), "utf8").toString("base64url"));
      const next = more ? `${data.nextOrigin ?? API}/API/V3/Account/${account}/${resource}.json?${nextQuery.toString()}` : "";
      const body: Record<string, unknown> = { "@attributes": { next, previous: "" } };
      // One record comes back as an object, several as a list, none as nothing.
      if (page.length === 1) body[resource] = page[0];
      else if (page.length > 1) body[resource] = page;
      return { status: 200, body, headers: bucket };
    },
  });

  const api = checkDocMock({
    integration: "lightspeed_r",
    baseUrl: `${API}/API/V3`,
    source: { url: LIGHTSPEED_R_DOC_PAGES.support, title: "Integrating with the Lightspeed Retail POS (R-Series) API", retrievedOn: "2026-12-13", version: "V3" },
    auth: "bearer",
    assumptions: [
      "A revoked or unknown access token is 401, and a list the scopes don't cover is 403",
      "GET /API/V3/Account.json answers the token's account as Account with accountID",
      "timeStamp=>=,<ISO time> keeps records changed at or after that time, and sort=timeStamp orders the pages oldest change first",
      "A next link keeps the first page's query and adds an opaque after cursor",
      "archived=true adds archived items and customers to the ones that aren't",
      "ItemShop.json lists every item's stock at every shop, with shopID 0 for the total across shops, and loads the Item relation",
      "Sale total is the total with tax; a SaleLine's unitPrice is before discounts, calcLineDiscount and calcTransactionDiscount are its discounts, and calcTotal its total after them",
      "A refund is a sale of its own with negative unitQuantity lines",
      "A SalePayment carries amount and its PaymentType's name when loaded",
      "X-LS-API-Drip-Rate gives the units the bucket drains each second",
    ],
    routes: [
      {
        method: "GET",
        path: "/Account.json",
        documentedAt: LIGHTSPEED_R_DOC_PAGES.lists,
        respond(request) {
          const blocked = gate(request.headers);
          if (blocked) return blocked;
          return { status: 200, body: { "@attributes": { count: "1" }, Account: { accountID: account, name: "Test Store" } }, headers: bucket };
        },
      },
      listRoute("Item", LIGHTSPEED_R_DOC_PAGES.records),
      listRoute("ItemShop", LIGHTSPEED_R_DOC_PAGES.pagination),
      listRoute("Customer", LIGHTSPEED_R_DOC_PAGES.scopes),
      listRoute("Sale", LIGHTSPEED_R_DOC_PAGES.rateLimits),
    ],
  });

  const tokenFetch = docMockFetch(token);
  const apiFetch = docMockFetch(api);
  const calls: { method: string; url: string }[] = [];
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const toToken = url.origin === CLOUD;
      const response = await (toToken ? tokenFetch : apiFetch)(input, init);
      calls.push(...(toToken ? tokenFetch.calls : apiFetch.calls).slice(-1));
      return response;
    },
    { calls },
  );
  return {
    token,
    api,
    fetch,
    get refreshToken() {
      return refreshToken;
    },
    get accessTokens() {
      return accessTokens;
    },
    get reads() {
      return reads;
    },
    revokeTokens: () => accessTokens.forEach((t) => revoked.add(t)),
  };
}

export default {
  integration: "lightspeed_r",
  covers: "Lightspeed Retail R-Series token refresh, account check and item, item stock, customer and sale reads (API V3)",
  watchPages: [
    LIGHTSPEED_R_DOC_PAGES.token,
    LIGHTSPEED_R_DOC_PAGES.support,
    LIGHTSPEED_R_DOC_PAGES.lists,
    LIGHTSPEED_R_DOC_PAGES.records,
    LIGHTSPEED_R_DOC_PAGES.pagination,
    LIGHTSPEED_R_DOC_PAGES.scopes,
    LIGHTSPEED_R_DOC_PAGES.rateLimits,
  ],
  docMocks: () => {
    const mock = lightspeedRDocMock({ clientId: "", clientSecret: "", refreshToken: "", items: [], itemShops: [], customers: [], sales: [] });
    return [mock.token, mock.api];
  },
} satisfies DocMockModule;
