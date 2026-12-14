import { fixtureBuilder, synthetic } from "../fixtures.js";
import { checkDocMock, docMockFetch, type DocMock, type DocMockFetch, type DocMockModule, type DocMockRequest, type DocMockResponse } from "../doc-mock.js";

/**
 * Microsoft Dynamics 365 Business Central, read two ways, built from
 * Microsoft Learn. Data is synthetic. A store's own tenant or NAV server
 * replaces this mock on the first live run.
 *
 * Online (API v2.0), the facts the mock relies on:
 * - A service-to-service token comes from
 *   `POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token` with
 *   grant_type client_credentials, the client id and secret, and scope
 *   `https://api.businesscentral.dynamics.com/.default`.
 * - Lists live at `/v2.0/{tenant}/{environment}/api/v2.0/companies({id})/{entitySet}`;
 *   the entity sets read are items, customers, vendors, salesInvoices,
 *   salesCreditMemos and purchaseInvoices, each with the properties its
 *   resource page lists, and sales invoices and credit memos navigate to
 *   salesInvoiceLines and salesCreditMemoLines.
 * - Every record carries lastModifiedDateTime, Business Central's
 *   SystemModifiedAt, which delta reads filter on.
 * - `Prefer: odata.maxpagesize=N` sets a page's size, up to 20,000.
 * - Over the limits Business Central answers 429.
 *
 * On-premises (published OData v4 web services):
 * - The administrator publishes Page and Query objects on the Web Services
 *   page under a service name; each is read at
 *   `.../ODataV4/Company('{name}')/{ServiceName}`.
 * - With NavUserPassword credentials, a user's web service access key signs
 *   in in place of a password (Basic authentication).
 * - A page's fields are named with underscores (Entry_No,
 *   Country_Region_Code); filters take eq, gt, ge, le, and, and or on one
 *   field, with strings in single quotes.
 */
const LOGIN = "https://login.microsoftonline.com";
const API = "https://api.businesscentral.dynamics.com";
const LEARN = "https://learn.microsoft.com";
const REF = `${LEARN}/en-us/dynamics365/business-central/dev-itpro`;
export const BC_DOC_PAGES = {
  endpoints: `${REF}/api-reference/v2.0/endpoints-apis-for-dynamics`,
  s2s: `${REF}/administration/automation-apis-using-s2s-authentication`,
  limits: `${REF}/api-reference/v2.0/dynamics-rate-limits`,
  paging: `${REF}/webservices/server-driven-paging-in-odata-web-services`,
  item: `${LEARN}/dynamics365/business-central/dev-itpro/api-reference/v2.0/resources/dynamics_item`,
  customer: `${REF}/api-reference/v2.0/resources/dynamics_customer`,
  vendor: `${REF}/api-reference/v2.0/resources/dynamics_vendor`,
  salesInvoice: `${REF}/api-reference/v2.0/resources/dynamics_salesinvoice`,
  salesInvoiceLine: `${REF}/api-reference/v2.0/resources/dynamics_salesinvoiceline`,
  salesCreditMemo: `${REF}/api-reference/v2.0/resources/dynamics_salescreditmemo`,
  purchaseInvoice: `${REF}/api-reference/v2.0/resources/dynamics_purchaseinvoice`,
  publish: `${LEARN}/en-us/dynamics365/business-central/across-how-publish-web-service`,
  accessKeys: `${LEARN}/dynamics365/business-central/dev-itpro/webservices/web-services-authentication`,
  filters: `${LEARN}/dynamics365/business-central/dev-itpro/webservices/use-filter-expressions-in-odata-uris`,
} as const;

export type BcMockRecord = Record<string, unknown>;
type OnlineList = "items" | "customers" | "vendors" | "salesInvoices" | "salesCreditMemos" | "purchaseInvoices";
const SCOPE = `${API}/.default`;
const ONLINE_LISTS: readonly OnlineList[] = ["items", "customers", "vendors", "salesInvoices", "salesCreditMemos", "purchaseInvoices"];

/** Each resource's properties, as its API v2.0 page lists them; $select may only name these. */
const PROPERTIES: Record<OnlineList, readonly string[]> = {
  items: "id,number,displayName,displayName2,type,itemCategoryId,itemCategoryCode,blocked,gtin,inventory,unitPrice,priceIncludesTax,unitCost,taxGroupId,taxGroupCode,baseUnitOfMeasureId,baseUnitOfMeasureCode,generalProductPostingGroupId,generalProductPostingGroupCode,inventoryPostingGroupId,inventoryPostingGroupCode,lastModifiedDateTime".split(","),
  customers:
    "id,number,displayName,type,addressLine1,addressLine2,city,state,country,postalCode,phoneNumber,email,website,salespersonCode,balanceDue,creditLimit,taxLiable,taxAreaId,taxAreaDisplayName,taxRegistrationNumber,currencyId,currencyCode,paymentTermsId,shipmentMethodId,paymentMethodId,blocked,lastModifiedDateTime".split(","),
  vendors: "id,number,displayName,addressLine1,addressLine2,city,state,country,postalCode,phoneNumber,email,website,taxRegistrationNumber,currencyId,currencyCode,irs1099Code,paymentTermsId,paymentMethodId,taxLiable,blocked,balance,lastModifiedDateTime".split(","),
  salesInvoices:
    "id,number,externalDocumentNumber,invoiceDate,postingDate,dueDate,promisedPayDate,customerPurchaseOrderReference,customerId,customerNumber,customerName,billToName,billToCustomerId,billToCustomerNumber,shipToName,shipToContact,currencyId,currencyCode,orderId,orderNumber,paymentTermsId,shipmentMethodId,salesperson,disputeStatusId,disputeStatus,pricesIncludeTax,remainingAmount,discountAmount,discountAppliedBeforeTax,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,status,lastModifiedDateTime,phoneNumber,email".split(
      ",",
    ),
  salesCreditMemos:
    "id,number,externalDocumentNumber,creditMemoDate,postingDate,dueDate,customerId,customerNumber,customerName,billToName,billToCustomerId,billToCustomerNumber,currencyId,currencyCode,paymentTermsId,shipmentMethodId,salesperson,pricesIncludeTax,discountAmount,discountAppliedBeforeTax,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,status,lastModifiedDateTime,invoiceId,invoiceNumber,phoneNumber,email,customerReturnReasonId".split(
      ",",
    ),
  purchaseInvoices:
    "id,number,postingDate,invoiceDate,dueDate,vendorInvoiceNumber,vendorId,vendorNumber,vendorName,payToName,payToContact,payToVendorId,payToVendorNumber,shipToName,shipToContact,currencyId,currencyCode,orderId,orderNumber,purchaser,pricesIncludeTax,discountAmount,discountAppliedBeforeTax,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,status,lastModifiedDateTime".split(
      ",",
    ),
};
/** The navigation each document may expand to its lines. */
const NAVIGATION: Partial<Record<OnlineList, string>> = { salesInvoices: "salesInvoiceLines", salesCreditMemos: "salesCreditMemoLines" };

/** A synthetic GUID for row `n` of a kind (`k` 0 to 15), with no long digit runs. */
export const bcGuid = (k: number, n: number) => `${k.toString(16)}aaaaaaa-bbbb-4ccc-8ddd-eeeeeeee${String(n).padStart(4, "0")}`;
export const BC_TEST_TENANT = bcGuid(9, 1);
export const BC_TEST_COMPANY = bcGuid(9, 2);
export const BC_TEST_CLIENT = bcGuid(9, 3);
export const BC_TEST_ENVIRONMENT = "production";
/** A NAV server's company address, as a store would give it. */
export const BC_TEST_ODATA_URL = "https://nav.example.test:7048/BC/ODataV4/Company('KaratTest')";
/** A time Business Central writes: `n` minutes into 2026. */
export const bcTime = (n: number) => synthetic.isoTime(n);

/** An inventory item changed `n` minutes into 2026, four on hand. */
export const bcItem = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  id: bcGuid(1, n),
  number: synthetic.sku(n),
  displayName: `Test 14K Ring ${n}`,
  displayName2: "",
  type: "Inventory",
  itemCategoryCode: "RINGS",
  blocked: false,
  gtin: "",
  inventory: 4,
  unitPrice: 1250.5,
  priceIncludesTax: false,
  unitCost: 610.25,
  baseUnitOfMeasureCode: "PCS",
  lastModifiedDateTime: bcTime(n),
}));

/** A customer changed `n` minutes into 2026, with the contact details the connector never asks for. */
export const bcCustomer = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  id: bcGuid(2, n),
  number: `C${1000 + n}`,
  displayName: synthetic.name(n),
  type: "Person",
  addressLine1: `${n} Test Street`,
  city: "Testville",
  phoneNumber: synthetic.phone(n),
  email: synthetic.email(n),
  currencyCode: "",
  balanceDue: 0,
  blocked: " ",
  lastModifiedDateTime: bcTime(n),
}));

/** A vendor changed `n` minutes into 2026, owed 1,200.00. */
export const bcVendor = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  id: bcGuid(3, n),
  number: `V${1000 + n}`,
  displayName: `Test Casting Co ${n}`,
  addressLine1: `${n} Test Street`,
  phoneNumber: synthetic.phone(n),
  email: synthetic.email(n),
  currencyCode: "",
  blocked: " ",
  balance: 1200,
  lastModifiedDateTime: bcTime(n),
}));

/** A sales invoice line for one ring. */
export const bcSalesLine = (n: number, sku = synthetic.sku(n)): BcMockRecord => ({
  id: bcGuid(5, n),
  sequence: 10000,
  lineType: "Item",
  lineObjectNumber: sku,
  description: `Test 14K Ring ${n}`,
  quantity: 1,
  unitPrice: 2200.5,
  amountExcludingTax: 2200.5,
  netAmount: 2200.5,
  amountIncludingTax: 2400.5,
});

/** An open sales invoice for 2,400.50 with 400.50 still owed, changed `n` minutes into 2026, with a ring and a comment line. */
export const bcSalesInvoice = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  id: bcGuid(4, n),
  number: `S-INV${1000 + n}`,
  invoiceDate: "2026-01-05",
  postingDate: "2026-01-05",
  dueDate: "2026-02-04",
  customerNumber: `C${1000 + n}`,
  customerName: synthetic.name(n),
  billToName: synthetic.name(n),
  phoneNumber: synthetic.phone(n),
  email: synthetic.email(n),
  currencyCode: "USD",
  totalAmountExcludingTax: 2200.5,
  totalTaxAmount: 200,
  totalAmountIncludingTax: 2400.5,
  remainingAmount: 400.5,
  status: "Open",
  lastModifiedDateTime: bcTime(n),
  salesInvoiceLines: [bcSalesLine(n), { id: bcGuid(6, n), sequence: 20000, lineType: "Comment", lineObjectNumber: "", description: "Gift wrapped" }],
}));

/** A credit memo for a returned ring, changed `n` minutes into 2026. */
export const bcSalesCreditMemo = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  id: bcGuid(7, n),
  number: `S-CR${1000 + n}`,
  creditMemoDate: "2026-01-09",
  postingDate: "2026-01-09",
  dueDate: "2026-01-09",
  customerNumber: `C${1000 + n}`,
  customerName: synthetic.name(n),
  email: synthetic.email(n),
  invoiceNumber: `S-INV${1000 + n}`,
  currencyCode: "USD",
  totalAmountExcludingTax: 2200.5,
  totalTaxAmount: 200,
  totalAmountIncludingTax: 2400.5,
  status: "Paid",
  lastModifiedDateTime: bcTime(n),
  salesCreditMemoLines: [bcSalesLine(n)],
}));

/** An open purchase invoice for 900.00, changed `n` minutes into 2026. */
export const bcPurchaseInvoice = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  id: bcGuid(8, n),
  number: `P-INV${1000 + n}`,
  invoiceDate: "2026-01-06",
  postingDate: "2026-01-06",
  dueDate: "2026-02-05",
  vendorInvoiceNumber: `TC-${500 + n}`,
  vendorNumber: `V${1000 + n}`,
  vendorName: `Test Casting Co ${n}`,
  currencyCode: "USD",
  totalAmountExcludingTax: 900,
  totalTaxAmount: 0,
  totalAmountIncludingTax: 900,
  status: "Open",
  lastModifiedDateTime: bcTime(n),
}));

/** An item as a published Item list page writes it, changed on day `n` of 2026. */
export const navItem = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  No: synthetic.sku(n),
  Description: `Test 14K Ring ${n}`,
  Type: "Inventory",
  Item_Category_Code: "RINGS",
  Blocked: false,
  Inventory: 4,
  Unit_Price: 1250.5,
  Unit_Cost: 610.25,
  Base_Unit_of_Measure: "PCS",
  Last_Date_Modified: synthetic.isoTime(n * 1440).slice(0, 10),
}));

/** A customer as a published Customer list page writes it, changed on day `n` of 2026. */
export const navCustomer = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  No: `C${1000 + n}`,
  Name: synthetic.name(n),
  Phone_No: synthetic.phone(n),
  E_Mail: synthetic.email(n),
  Blocked: " ",
  Last_Date_Modified: synthetic.isoTime(n * 1440).slice(0, 10),
}));

/** A vendor as a published Vendor list page writes it. */
export const navVendor = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  No: `V${1000 + n}`,
  Name: `Test Casting Co ${n}`,
  Balance_LCY: 1200,
  Blocked: " ",
  Last_Date_Modified: synthetic.isoTime(n * 1440).slice(0, 10),
}));

/** A posted sales invoice as a published Posted Sales Invoices page writes it, posted on day `n` of 2026. */
export const navSalesInvoice = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  No: `PS-INV${1000 + n}`,
  Sell_to_Customer_No: `C${1000 + n}`,
  Sell_to_Customer_Name: synthetic.name(n),
  Currency_Code: "",
  Due_Date: "2026-02-04",
  Amount: 2200.5,
  Amount_Including_VAT: 2400.5,
  Remaining_Amount: 400.5,
  Posting_Date: synthetic.isoTime(n * 1440).slice(0, 10),
}));

/** A posted sales credit memo as a published page writes it, posted on day `n` of 2026. */
export const navSalesCreditMemo = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  No: `PS-CR${1000 + n}`,
  Sell_to_Customer_No: `C${1000 + n}`,
  Currency_Code: "",
  Applies_to_Doc_No: `PS-INV${1000 + n}`,
  Amount: 2200.5,
  Amount_Including_VAT: 2400.5,
  Remaining_Amount: 0,
  Posting_Date: synthetic.isoTime(n * 1440).slice(0, 10),
}));

/** A posted purchase invoice as a published page writes it, posted on day `n` of 2026. */
export const navPurchaseInvoice = fixtureBuilder<BcMockRecord>((n) => ({
  "@odata.etag": `W/"test-${n}"`,
  No: `PP-INV${1000 + n}`,
  Buy_from_Vendor_No: `V${1000 + n}`,
  Vendor_Invoice_No: `TC-${500 + n}`,
  Currency_Code: "",
  Due_Date: "2026-02-05",
  Amount: 900,
  Amount_Including_VAT: 900,
  Remaining_Amount: 900,
  Posting_Date: synthetic.isoTime(n * 1440).slice(0, 10),
}));

/** A posted document line as a published lines page writes it. */
export const navLine = (document: string, n: number, sku = synthetic.sku(n)): BcMockRecord => ({
  "@odata.etag": `W/"line-${n}"`,
  Document_No: document,
  Line_No: 10000 * n,
  Type: "Item",
  No: sku,
  Description: `Test 14K Ring ${n}`,
  Quantity: 1,
  Unit_Price: 2200.5,
  Line_Amount: 2200.5,
});

export interface BcOnlineMockData {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  environment?: string;
  companyId?: string;
  lists?: Partial<Record<OnlineList, BcMockRecord[]>>;
  /** Rows on a page at most, before the caller's Prefer header. */
  pageSize?: number;
  /** Lists the app's permission sets don't cover: they answer 403. */
  forbidden?: OnlineList[];
  /** 429s to answer before the next list calls. */
  rateLimits?: number;
  retryAfter?: string;
  /** Where next links point, in place of Business Central's own origin: to test that the client won't follow them. */
  nextLinkOrigin?: string;
}

export interface BcOnPremMockData {
  /** The company's OData v4 address; defaults to BC_TEST_ODATA_URL. */
  url?: string;
  username: string;
  accessKey: string;
  /** Published service names and their rows. */
  services: Record<string, BcMockRecord[]>;
  pageSize?: number;
  /** Services the user's permission sets don't cover: they answer 403. */
  forbidden?: string[];
  rateLimits?: number;
  retryAfter?: string;
  nextLinkOrigin?: string;
}

export interface BcMockRead {
  list: string;
  filter: string | null;
  select: string | null;
  expand: string | null;
  skip: number;
  pageSize: number;
}

export interface BcMock {
  login: DocMock;
  api: DocMock;
  fetch: DocMockFetch;
  readonly reads: BcMockRead[];
  /** Makes every token handed out so far stop working. */
  revokeTokens(): void;
  readonly signIns: number;
}

const apiError = (status: number, code: string, message: string, headers?: Record<string, string>): DocMockResponse => ({ status, body: { error: { code, message } }, ...(headers ? { headers } : {}) });
const loginError = (status: number, error: string, code: number): DocMockResponse => ({ status, body: { error, error_description: `AADSTS${code}: synthetic.`, error_codes: [code] } });

const MOMENT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,7})?Z$/;
const DAY = /^\d{4}-\d\d-\d\d$/;

/**
 * Reads a filter the connector sends: range terms on one field joined by
 * `and` (gt, ge, le with a moment or a day), or `eq` terms on one field
 * joined by `or` (strings in single quotes, a quote doubled). Null when it
 * doesn't read.
 */
export function bcMockFilter(raw: string | null): ((row: BcMockRecord) => boolean) | null {
  if (raw === null) return () => true;
  const ors = raw.split(" or ");
  if (ors.length > 1 || / eq '/.test(raw)) {
    const wanted = new Set<string>();
    let field: string | null = null;
    for (const term of ors) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*) eq '(.*)'$/.exec(term);
      if (!m || (field !== null && field !== m[1]) || m[2]!.split("''").some((part) => part.includes("'"))) return null;
      field = m[1]!;
      wanted.add(m[2]!.split("''").join("'"));
    }
    return (row) => wanted.has(String(row[field!]));
  }
  const tests: ((row: BcMockRecord) => boolean)[] = [];
  for (const term of raw.split(" and ")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*) (gt|ge|le) (\S+)$/.exec(term);
    if (!m || !(MOMENT.test(m[3]!) || DAY.test(m[3]!))) return null;
    const [, field, op, literal] = m as unknown as [string, string, string, string];
    const day = DAY.test(literal);
    tests.push((row) => {
      const v = row[field];
      if (typeof v !== "string") return false;
      const a = day ? v.slice(0, 10) : String(Date.parse(v)).padStart(16, "0");
      const b = day ? literal : String(Date.parse(literal)).padStart(16, "0");
      return op === "gt" ? a > b : op === "ge" ? a >= b : a <= b;
    });
  }
  return (row) => tests.every((t) => t(row));
}

/** The page size a Prefer header asks for, or the mock's own when none is asked for. */
function pageSizeOf(request: DocMockRequest, own: number): number | null {
  const prefer = request.headers.get("prefer");
  if (prefer === null) return own;
  const m = /^odata\.maxpagesize=(\d{1,6})$/.exec(prefer.trim());
  if (!m || Number(m[1]) < 1) return null;
  // Above 20,000 Business Central answers 413; the mock does too.
  return Number(m[1]) > 20_000 ? -1 : Math.min(Number(m[1]), own);
}

/** One page of rows, with a next link while more remain. */
function pageOf(request: DocMockRequest, rows: BcMockRecord[], size: number, origin: string, project: (row: BcMockRecord) => BcMockRecord): DocMockResponse & { skip: number } {
  const skipRaw = request.url.searchParams.get("$skiptoken");
  const skip = skipRaw === null ? 0 : Number(skipRaw);
  if (!Number.isSafeInteger(skip) || skip < 0) return { ...apiError(400, "BadRequest", "The skip token is invalid."), skip: 0 };
  const value = rows.slice(skip, skip + size).map(project);
  const more = skip + value.length < rows.length;
  const params = new URLSearchParams(request.url.searchParams);
  params.set("$skiptoken", String(skip + value.length));
  const link = `${origin}${request.url.pathname}?${params.toString()}`;
  return { status: 200, body: { "@odata.context": `${origin}${request.url.pathname}/$metadata`, value, ...(more ? { "@odata.nextLink": link } : {}) }, skip };
}

/** Business Central online: Microsoft's client credentials sign-in and the API v2.0 lists. */
export function bcOnlineDocMock(data: BcOnlineMockData): BcMock {
  const tokens = new Set<string>();
  const reads: BcMockRead[] = [];
  let signIns = 0;
  let limits = data.rateLimits ?? 0;
  const environment = data.environment ?? BC_TEST_ENVIRONMENT;
  const company = data.companyId ?? BC_TEST_COMPANY;

  const login = checkDocMock({
    integration: "business_central",
    baseUrl: LOGIN,
    source: { url: BC_DOC_PAGES.s2s, title: "Business Central service-to-service authentication with the OAuth 2.0 client credentials flow", retrievedOn: "2026-12-14", version: "v2.0" },
    assumptions: ["A wrong client secret answers 401 invalid_client, an unknown app 400 unauthorized_client, and an unknown tenant 400 invalid_request, as for Microsoft Graph"],
    routes: [
      {
        method: "POST",
        path: "/{tenant}/oauth2/v2.0/token",
        documentedAt: BC_DOC_PAGES.s2s,
        respond(request, params) {
          const form = new URLSearchParams(request.body);
          if (params.tenant !== data.tenantId) return loginError(400, "invalid_request", 90002);
          if (form.get("grant_type") !== "client_credentials") return loginError(400, "unsupported_grant_type", 70003);
          if (form.get("client_id") !== data.clientId) return loginError(400, "unauthorized_client", 700016);
          if (form.get("client_secret") !== data.clientSecret) return loginError(401, "invalid_client", 7000215);
          if (form.get("scope") !== SCOPE) return loginError(400, "invalid_scope", 1002012);
          const token = `bc-test-token-${++signIns}-${"x".repeat(12)}`;
          tokens.add(token);
          return { status: 200, body: { token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: token } };
        },
      },
    ],
  });

  function list(request: DocMockRequest, params: Record<string, string>, name: OnlineList): DocMockResponse {
    if (!tokens.has((request.headers.get("authorization") ?? "").slice("Bearer ".length))) return apiError(401, "Authentication_InvalidCredentials", "The server has rejected the client credentials.");
    if (limits > 0) {
      limits--;
      return apiError(429, "Application_TooManyRequests", "Too many requests reached.", data.retryAfter === undefined ? undefined : { "Retry-After": data.retryAfter });
    }
    if (params.tenant !== data.tenantId || params.environment !== environment || params.company?.toLowerCase() !== `companies(${company})`) return apiError(404, "BadRequest_NotFound", "The requested company was not found.");
    if (data.forbidden?.includes(name)) return apiError(403, "Authorization_InsufficientPermissions", `You do not have the following permissions on TableData ${name}: Read.`);
    const q = request.url.searchParams;
    if ([...q.keys()].some((k) => !["$filter", "$select", "$expand", "$skiptoken"].includes(k))) return apiError(400, "BadRequest", "The query parameter is not supported.");
    const select = q.get("$select");
    const fields = select === null ? null : select.split(",");
    if (fields && fields.some((f) => !PROPERTIES[name].includes(f))) return apiError(400, "BadRequest_PropertyNotFound", "Could not find a property named in $select.");
    const expand = q.get("$expand");
    if (expand !== null && expand !== NAVIGATION[name]) return apiError(400, "BadRequest_NotFound", "Could not find a navigation property named in $expand.");
    const filter = q.get("$filter");
    if (filter !== null && !/^lastModifiedDateTime /.test(filter)) return apiError(400, "BadRequest", "The filter is not supported by this mock.");
    const keep = bcMockFilter(filter);
    if (!keep) return apiError(400, "BadRequest", "The filter is not supported by this mock.");
    const size = pageSizeOf(request, data.pageSize ?? 20_000);
    if (size === null) return apiError(400, "BadRequest", "The Prefer header is not valid.");
    if (size < 0) return apiError(413, "RequestEntityTooLarge", "The page size is above the limit.");
    const nav = NAVIGATION[name];
    const project = (row: BcMockRecord): BcMockRecord => {
      const out: BcMockRecord = { "@odata.etag": row["@odata.etag"] };
      for (const f of fields ?? PROPERTIES[name]) if (f in row) out[f] = row[f];
      if (expand !== null && nav) out[nav] = row[nav] ?? [];
      return out;
    };
    const rows = (data.lists?.[name] ?? []).filter(keep);
    const page = pageOf(request, rows, size, data.nextLinkOrigin ?? API, project);
    reads.push({ list: name, filter, select, expand, skip: page.skip, pageSize: size });
    return page;
  }

  const companyPath = "/v2.0/{tenant}/{environment}/api/v2.0/{company}";
  const documented: Record<OnlineList, string> = { items: BC_DOC_PAGES.item, customers: BC_DOC_PAGES.customer, vendors: BC_DOC_PAGES.vendor, salesInvoices: BC_DOC_PAGES.salesInvoice, salesCreditMemos: BC_DOC_PAGES.salesCreditMemo, purchaseInvoices: BC_DOC_PAGES.purchaseInvoice };
  const api = checkDocMock({
    integration: "business_central",
    baseUrl: API,
    source: { url: BC_DOC_PAGES.endpoints, title: "Business Central API (v2.0): endpoints, resources, paging and limits", retrievedOn: "2026-12-14", version: "v2.0" },
    auth: "bearer",
    assumptions: [
      "$select and $expand work together on a list, and $filter takes gt and le on lastModifiedDateTime with a UTC time",
      "A next link keeps the list's query and adds a skip token",
      "An app without a permission set covering a list answers 403, and an unknown environment or company 404",
      "lastModifiedDateTime comes back in UTC with a Z",
      "Editing a document's lines, or a payment applied to it, moves its lastModifiedDateTime",
    ],
    routes: ONLINE_LISTS.map((name) => ({
      method: "GET" as const,
      path: `${companyPath}/${name}`,
      documentedAt: documented[name],
      respond: (request: DocMockRequest, params: Record<string, string>) => list(request, params, name),
    })),
  });

  const loginFetch = docMockFetch(login);
  const apiFetch = docMockFetch(api);
  const calls: { method: string; url: string }[] = [];
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      // Each mock throws on any other host, so a look-alike is caught either way.
      const toLogin = String(input).startsWith(`${LOGIN}/`);
      const response = await (toLogin ? loginFetch : apiFetch)(input, init);
      calls.push(...(toLogin ? loginFetch.calls : apiFetch.calls).slice(-1));
      return response;
    },
    { calls },
  );

  return {
    login,
    api,
    fetch,
    get reads() {
      return reads;
    },
    revokeTokens: () => tokens.clear(),
    get signIns() {
      return signIns;
    },
  };
}

/** On-premises NAV or Business Central: published OData v4 web services, signed in with a web service access key. */
export function bcOnPremDocMock(data: BcOnPremMockData): BcMock {
  const reads: BcMockRead[] = [];
  let limits = data.rateLimits ?? 0;
  const baseUrl = data.url ?? BC_TEST_ODATA_URL;
  const origin = new URL(baseUrl).origin;
  const expected = `Basic ${Buffer.from(`${data.username}:${data.accessKey}`, "utf8").toString("base64")}`;

  const api = checkDocMock({
    integration: "business_central",
    baseUrl,
    source: { url: BC_DOC_PAGES.publish, title: "Publish a web service in Business Central, and read it over OData v4", retrievedOn: "2026-12-14", version: "OData v4" },
    auth: "basic",
    assumptions: [
      "The store publishes the standard Item, Customer and Vendor list pages and the posted sales invoice, credit memo, purchase invoice and line pages under the service names the connector is set up with",
      "Those pages show Last_Date_Modified (masters) and Posting_Date (posted documents), or the fields BC_ODATA_CHANGE_FIELDS names",
      "A line page shows Document_No, and or on one field reads its lines for several documents",
      "A next link stays on the server's own address and adds a skip token",
      "A user whose permission sets don't cover a page answers 403, and a service that isn't published 404",
    ],
    routes: [
      {
        method: "GET",
        path: "/{service}",
        documentedAt: BC_DOC_PAGES.publish,
        respond(request, params) {
          if (request.headers.get("authorization") !== expected) return apiError(401, "Unauthorized", "The credentials provided are incorrect.");
          if (limits > 0) {
            limits--;
            return apiError(429, "TooManyRequests", "Too many requests.", data.retryAfter === undefined ? undefined : { "Retry-After": data.retryAfter });
          }
          const name = params.service!;
          const rows = data.services[name];
          if (!rows) return apiError(404, "BadRequest_NotFound", "No HTTP resource was found that matches the request URI.");
          if (data.forbidden?.includes(name)) return apiError(403, "Authorization_InsufficientPermissions", "You do not have the following permissions: Read.");
          const q = request.url.searchParams;
          if ([...q.keys()].some((k) => k !== "$filter" && k !== "$skiptoken")) return apiError(400, "BadRequest", "The query parameter is not supported by this mock.");
          const filter = q.get("$filter");
          const keep = bcMockFilter(filter);
          if (!keep) return apiError(400, "BadRequest", "The filter is not supported by this mock.");
          const size = pageSizeOf(request, data.pageSize ?? 20_000);
          if (size === null || size < 0) return apiError(400, "BadRequest", "The Prefer header is not valid.");
          const page = pageOf(request, rows.filter(keep), size, data.nextLinkOrigin ?? origin, (row) => row);
          reads.push({ list: name, filter, select: null, expand: null, skip: page.skip, pageSize: size });
          return page;
        },
      },
    ],
  });
  const fetch = docMockFetch(api);
  return {
    login: api,
    api,
    fetch,
    get reads() {
      return reads;
    },
    revokeTokens: () => {},
    signIns: 0,
  };
}

export default {
  integration: "business_central",
  covers: "Business Central online's client credentials sign-in and API v2.0 lists (items, customers, vendors, sales invoices and credit memos with lines, purchase invoices), and a NAV or Business Central server's published OData v4 pages read with a web service access key",
  watchPages: [
    BC_DOC_PAGES.s2s,
    BC_DOC_PAGES.endpoints,
    BC_DOC_PAGES.item,
    BC_DOC_PAGES.customer,
    BC_DOC_PAGES.vendor,
    BC_DOC_PAGES.salesInvoice,
    BC_DOC_PAGES.salesCreditMemo,
    BC_DOC_PAGES.purchaseInvoice,
    BC_DOC_PAGES.publish,
  ],
  docMocks: () => {
    const online = bcOnlineDocMock({ tenantId: "", clientId: "", clientSecret: "" });
    const onprem = bcOnPremDocMock({ username: "", accessKey: "", services: {} });
    return [online.login, online.api, onprem.api];
  },
} satisfies DocMockModule;
