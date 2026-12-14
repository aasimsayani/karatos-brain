/**
 * A small client for Microsoft Dynamics 365 Business Central and on-premises
 * Dynamics NAV, read over OData v4. It has two modes:
 *
 * - `online`: Business Central online's standard API v2.0, at
 *   `https://api.businesscentral.dynamics.com/v2.0/{tenant}/{environment}/api/v2.0/companies({id})`.
 *   It signs in service to service: a Microsoft Entra app's client id and
 *   secret are traded for a token (client credentials, scope
 *   `https://api.businesscentral.dynamics.com/.default`). Entra offers two
 *   application permissions for Business Central, API.ReadWrite.All and
 *   Automation.ReadWrite.All, and neither is read-only, so what the app can
 *   do is set by the permission sets it is given on Business Central's
 *   Microsoft Entra Applications page. The setup gives it read-only ones.
 * - `onprem`: the OData v4 web services a NAV or Business Central
 *   administrator publishes (Page or Query objects on the Web Services
 *   page), under the company's `.../ODataV4/Company('...')` address the store
 *   gives, signed in with Basic authentication: a user name and that user's
 *   web service access key. Windows (NTLM) sign-in isn't supported. The
 *   published service names and the field each list is windowed by are
 *   settings, since a jewelry ERP built on NAV, such as Adaptive, may publish
 *   its own pages.
 *
 * Read-only in code either way: the only request with a body is the Entra
 * token request; every call to Business Central is a GET. A list is read in
 * pages of up to 1,000 rows (`Prefer: odata.maxpagesize`), and the client
 * follows a page's `@odata.nextLink` only when it is https on the very
 * origin the client was set up with and names the same list, so a token or
 * access key is never sent anywhere else.
 *
 * Business Central's own error text is never put in an error here, only the
 * HTTP status. A 429, 502, 503 or 504 is waited out a few times (as long as
 * Retry-After says, up to a minute, else 1, 2 and 4 seconds) before the
 * error goes to runSync, which keeps the checkpoint.
 */

export const BC_API = "https://api.businesscentral.dynamics.com";
export const BC_LOGIN = "https://login.microsoftonline.com";
export const BC_SCOPE = `${BC_API}/.default`;
/** Rows asked for on a page; Business Central's own most is 20,000. */
export const BC_PAGE_SIZE = 1000;
/** Document numbers asked for in one on-premises lines read. */
export const BC_LINES_CHUNK = 20;

/** The lists read, in the order a pass reads them. */
export const BC_STREAMS = ["items", "customers", "vendors", "salesInvoices", "salesCreditMemos", "purchaseInvoices"] as const;
export type BcStream = (typeof BC_STREAMS)[number];
/** The lists whose documents have lines. */
export const BC_LINED = ["salesInvoices", "salesCreditMemos"] as const;
export type BcLinedStream = (typeof BC_LINED)[number];
export type BcMode = "online" | "onprem";
export type BcRecord = Record<string, unknown>;

/** API v2.0's entity set for each list, the fields asked for (no names, addresses, emails or phones of customers), and the lines expanded. */
export const BC_ONLINE_LISTS: Readonly<Record<BcStream, { entitySet: string; select: string; expand: string | null }>> = {
  items: { entitySet: "items", select: "number,displayName,type,itemCategoryCode,blocked,inventory,unitPrice,unitCost,baseUnitOfMeasureCode,lastModifiedDateTime", expand: null },
  customers: { entitySet: "customers", select: "number,type,blocked,currencyCode,lastModifiedDateTime", expand: null },
  vendors: { entitySet: "vendors", select: "number,displayName,currencyCode,balance,blocked,lastModifiedDateTime", expand: null },
  salesInvoices: {
    entitySet: "salesInvoices",
    select: "number,invoiceDate,postingDate,dueDate,customerNumber,currencyCode,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,remainingAmount,status,lastModifiedDateTime",
    expand: "salesInvoiceLines",
  },
  salesCreditMemos: {
    entitySet: "salesCreditMemos",
    select: "number,creditMemoDate,postingDate,dueDate,customerNumber,invoiceNumber,currencyCode,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,status,lastModifiedDateTime",
    expand: "salesCreditMemoLines",
  },
  purchaseInvoices: {
    entitySet: "purchaseInvoices",
    select: "number,invoiceDate,postingDate,dueDate,vendorNumber,vendorInvoiceNumber,currencyCode,totalAmountExcludingTax,totalTaxAmount,totalAmountIncludingTax,status,lastModifiedDateTime",
    expand: null,
  },
};

/** The on-premises services read, by list, plus the two line services. */
export type BcService = BcStream | "salesInvoiceLines" | "salesCreditMemoLines";
export const BC_SERVICE_KEYS: readonly BcService[] = [...BC_STREAMS, "salesInvoiceLines", "salesCreditMemoLines"];
/** The service names assumed when BC_ODATA_SERVICES doesn't say otherwise: the standard list pages, published under these names. */
export const BC_DEFAULT_SERVICES: Readonly<Record<BcService, string>> = {
  items: "Items",
  customers: "Customers",
  vendors: "Vendors",
  salesInvoices: "PostedSalesInvoices",
  salesCreditMemos: "PostedSalesCreditMemos",
  purchaseInvoices: "PostedPurchaseInvoices",
  salesInvoiceLines: "PostedSalesInvoiceLines",
  salesCreditMemoLines: "PostedSalesCreditMemoLines",
};
/** A line's own document number, on every standard line page. */
export const BC_LINE_DOCUMENT_FIELD = "Document_No";

/** How a change field is compared: a moment (DateTimeOffset), or a day (Date). */
export type BcChangeKind = "datetime" | "date";
export interface BcChangeField {
  name: string;
  kind: BcChangeKind;
}
/** Online, every list is windowed by lastModifiedDateTime. */
export const BC_ONLINE_CHANGE: BcChangeField = { name: "lastModifiedDateTime", kind: "datetime" };
/** On-premises, the fields assumed when BC_ODATA_CHANGE_FIELDS doesn't say otherwise. */
export const BC_DEFAULT_CHANGE_FIELDS: Readonly<Record<BcStream, BcChangeField>> = {
  items: { name: "Last_Date_Modified", kind: "date" },
  customers: { name: "Last_Date_Modified", kind: "date" },
  vendors: { name: "Last_Date_Modified", kind: "date" },
  salesInvoices: { name: "Posting_Date", kind: "date" },
  salesCreditMemos: { name: "Posting_Date", kind: "date" },
  purchaseInvoices: { name: "Posting_Date", kind: "date" },
};

const MAX_WAIT_S = 60;
const TOKEN_MARGIN_S = 300;
const RETRIED = new Set([429, 502, 503, 504]);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENVIRONMENT = /^[A-Za-z0-9_-]{1,50}$/;
const SECRET = /^[\x21-\x7e]{16,200}$/;
/** A user name: printable, no colon, since Basic authentication splits on the first one. */
const USERNAME = /^[\x21-\x39\x3b-\x7e][\x20-\x39\x3b-\x7e]{0,99}$/;
const ACCESS_KEY = /^[\x21-\x7e]{16,256}$/;
/** A published service name. */
const SERVICE = /^[A-Za-z0-9_]{1,100}$/;
/** A field name as OData writes a page's fields: letters, digits and underscores. */
const FIELD = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** A UTC time as toISOString writes it. */
export const BC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

interface BcCommonOptions {
  fetch?: typeof globalThis.fetch;
  /** Waits before a retry; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds since the epoch, for token lifetimes and Retry-After dates; replaced in tests. */
  clock?: () => number;
  /** Times a 429 or 502 to 504 is retried here before the error goes to runSync. */
  retries?: number;
}

export interface BcOnlineOptions extends BcCommonOptions {
  mode: "online";
  /** The Microsoft Entra tenant id (BC_TENANT_ID). */
  tenantId: string;
  /** The environment's name, such as production (BC_ENVIRONMENT). */
  environment: string;
  /** The company's id (BC_COMPANY_ID). */
  companyId: string;
  /** The Entra app's client id (BC_CLIENT_ID). */
  clientId: string;
  /** The app's client secret (BC_CLIENT_SECRET). Sent to Microsoft's sign-in only, never logged or shown. */
  clientSecret: string;
}

export interface BcOnPremOptions extends BcCommonOptions {
  mode: "onprem";
  /** The company's OData v4 address (BC_ODATA_URL), such as https://nav.example.test:7048/BC/ODataV4/Company('Example'). */
  url: string;
  /** The Business Central or NAV user KaratOS signs in as (BC_USERNAME). */
  username: string;
  /** That user's web service access key (BC_WEB_SERVICE_ACCESS_KEY). Sent to that address only, never logged or shown. */
  accessKey: string;
  /** BC_ODATA_SERVICES: `list=ServiceName` pairs, comma-separated; `off` leaves a list unread. */
  services?: string | undefined;
  /** BC_ODATA_CHANGE_FIELDS: `list=Field` or `list=Field:date` pairs, comma-separated. */
  changeFields?: string | undefined;
}

export type BcClientOptions = BcOnlineOptions | BcOnPremOptions;

export class BcConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BcConfigError";
  }
}

export class BcApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BcApiError";
  }
}

/** Records changed after `from` (every record when null) and up to `to`, both UTC times. */
export interface BcWindow {
  from: string | null;
  to: string;
}

export interface BcPage {
  rows: BcRecord[];
  /** The next page's link, or null on the last page. */
  next: string | null;
}

export interface BcClient {
  readonly mode: BcMode;
  /** The lists this client reads, in order: on-premises, a list set to `off` is left out. */
  readonly streams: readonly BcStream[];
  /** The field a list is windowed by. */
  changeField(stream: BcStream): BcChangeField;
  /** Where a list's pages live. */
  listUrl(stream: BcStream): string;
  /** Whether a next link may be followed for a list: https, the same origin, the same list. */
  nextAllowed(stream: BcStream, link: string): boolean;
  /** One page of a list: the first page of a window, or the page at `next`. */
  list(stream: BcStream, window: BcWindow, next: string | null): Promise<BcPage>;
  /** On-premises only: the lines of the given documents, by document number. Online, lines come expanded on each document. */
  lines(stream: BcLinedStream, numbers: readonly string[]): Promise<Map<string, BcRecord[]>>;
}

const isObject = (v: unknown): v is BcRecord => typeof v === "object" && v !== null && !Array.isArray(v);

/** Splits `a=b,c=d` into pairs, trimming each side; a part without `=` gives a config error. */
function pairs(raw: string, setting: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of raw.split(",")) {
    const t = part.trim();
    if (t === "") continue;
    const at = t.indexOf("=");
    if (at <= 0) throw new BcConfigError(`${setting} must be list=value pairs separated by commas`);
    out.push([t.slice(0, at).trim(), t.slice(at + 1).trim()]);
  }
  return out;
}

/** The on-premises service names, from BC_ODATA_SERVICES over the defaults. A list set to `off` maps to null. */
export function bcServices(raw: string | undefined): Record<BcService, string | null> {
  const out: Record<BcService, string | null> = { ...BC_DEFAULT_SERVICES };
  for (const [key, value] of pairs(raw ?? "", "BC_ODATA_SERVICES")) {
    if (!BC_SERVICE_KEYS.includes(key as BcService)) throw new BcConfigError(`BC_ODATA_SERVICES names ${key.slice(0, 40)}, which isn't one of ${BC_SERVICE_KEYS.join(", ")}`);
    if (value.toLowerCase() === "off") out[key as BcService] = null;
    else if (SERVICE.test(value)) out[key as BcService] = value;
    else throw new BcConfigError(`BC_ODATA_SERVICES gives ${key} a service name that isn't letters, digits and underscores`);
  }
  // A document list whose line service is off still reads; its documents just carry no lines.
  return out;
}

/** The on-premises change fields, from BC_ODATA_CHANGE_FIELDS over the defaults. */
export function bcChangeFields(raw: string | undefined): Record<BcStream, BcChangeField> {
  const out: Record<BcStream, BcChangeField> = { ...BC_DEFAULT_CHANGE_FIELDS };
  for (const [key, value] of pairs(raw ?? "", "BC_ODATA_CHANGE_FIELDS")) {
    if (!BC_STREAMS.includes(key as BcStream)) throw new BcConfigError(`BC_ODATA_CHANGE_FIELDS names ${key.slice(0, 40)}, which isn't one of ${BC_STREAMS.join(", ")}`);
    const colon = value.indexOf(":");
    const name = colon < 0 ? value : value.slice(0, colon);
    const kind = colon < 0 ? "datetime" : value.slice(colon + 1);
    if (!FIELD.test(name) || (kind !== "datetime" && kind !== "date")) throw new BcConfigError(`BC_ODATA_CHANGE_FIELDS gives ${key} a field that isn't a field name, optionally followed by :date or :datetime`);
    out[key as BcStream] = { name, kind };
  }
  return out;
}

/** The company's OData v4 address as https://host[:port]/...ODataV4/Company('...'), or a config error. */
export function bcOnPremUrl(raw: unknown): string {
  let t = typeof raw === "string" ? raw.trim() : "";
  // Trailing slashes are cut one at a time, not with a regex that slows on a long run of them.
  while (t.endsWith("/")) t = t.slice(0, -1);
  let u: URL | null = null;
  try {
    u = new URL(t);
  } catch {
    u = null;
  }
  let path = "";
  try {
    path = u ? decodeURIComponent(u.pathname).toLowerCase() : "";
  } catch {
    path = "";
  }
  // A name with a dot, not an address; no user, password, query or hash, and a company's OData v4 path.
  const ok =
    u !== null &&
    u.protocol === "https:" &&
    /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(u.hostname) &&
    !/^[\d.]+$/.test(u.hostname) &&
    !u.username &&
    !u.password &&
    u.search === "" &&
    u.hash === "" &&
    path.includes("/odatav4/company(") &&
    path.endsWith(")");
  if (!ok) throw new BcConfigError("BC_ODATA_URL must be the company's https OData v4 address, such as https://nav.example.test:7048/BC/ODataV4/Company('Example')");
  return `${u!.origin}${u!.pathname}`;
}

/** Seconds a Retry-After header asks for (seconds or an HTTP date), or null when it doesn't read. */
export function bcRetryAfter(header: string | null, nowMs: number): number | null {
  const t = header?.trim() ?? "";
  if (t === "") return null;
  if (/^\d{1,6}$/.test(t)) return Number(t);
  const at = Date.parse(t);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/** An OData string literal: single quotes, a quote inside doubled. */
export const bcQuote = (s: string) => `'${s.split("'").join("''")}'`;

/** The $filter for a window on a change field. A day field is read from the day `from` falls on, so nothing on that day is missed. */
export function bcFilter(field: BcChangeField, window: BcWindow): string {
  if ((window.from !== null && !BC_TIME.test(window.from)) || !BC_TIME.test(window.to) || (window.from !== null && window.from > window.to)) throw new BcConfigError("a window runs between two UTC times");
  if (!FIELD.test(field.name)) throw new BcConfigError("a change field must be a field name");
  if (field.kind === "date") {
    const upper = `${field.name} le ${window.to.slice(0, 10)}`;
    return window.from === null ? upper : `${field.name} ge ${window.from.slice(0, 10)} and ${upper}`;
  }
  const upper = `${field.name} le ${window.to}`;
  return window.from === null ? upper : `${field.name} gt ${window.from} and ${upper}`;
}

/** Whether `link` is https on `listUrl`'s origin, with no credentials, and names the same list (path compared decoded, without case). */
export function bcSameList(link: string, listUrl: string): boolean {
  if (typeof link !== "string" || link.length > 8192) return false;
  try {
    const url = new URL(link);
    const list = new URL(listUrl);
    return url.protocol === "https:" && url.origin === list.origin && !url.username && !url.password && decodeURIComponent(url.pathname).toLowerCase() === decodeURIComponent(list.pathname).toLowerCase();
  } catch {
    return false;
  }
}

export function bcClient(options: BcClientOptions): BcClient {
  const doFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = options.clock ?? Date.now;
  const retries = options.retries ?? 3;
  const check = (value: string | undefined, name: string, shape: RegExp) => {
    const v = value?.trim();
    if (v === undefined || !shape.test(v)) throw new BcConfigError(`${name} is missing or not in the expected shape`);
    return v;
  };

  let mode: BcMode;
  let authorization: () => Promise<string>;
  let dropToken = () => {};
  let listUrl: (stream: BcStream) => string;
  let serviceUrl: (service: BcService) => string | null = () => null;
  let changeField: (stream: BcStream) => BcChangeField;
  let streams: readonly BcStream[];
  let denied: (what: string) => string;
  let missing: (what: string) => string;

  if (options.mode === "online") {
    mode = "online";
    const tenant = check(options.tenantId, "BC_TENANT_ID", GUID);
    const environment = check(options.environment, "BC_ENVIRONMENT", ENVIRONMENT);
    const company = check(options.companyId, "BC_COMPANY_ID", GUID);
    const clientId = check(options.clientId, "BC_CLIENT_ID", GUID);
    const secret = check(options.clientSecret, "BC_CLIENT_SECRET", SECRET);
    const base = `${BC_API}/v2.0/${tenant}/${environment}/api/v2.0/companies(${company})`;
    let token: { value: string; until: number } | null = null;
    authorization = async () => {
      if (token && clock() < token.until) return `Bearer ${token.value}`;
      const body = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: secret, scope: BC_SCOPE });
      const response = await send(`${BC_LOGIN}/${tenant}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: body.toString() });
      if (response.status === 400 || response.status === 401) throw new BcConfigError(`Microsoft declined the sign-in (HTTP ${response.status}): check BC_TENANT_ID, BC_CLIENT_ID and BC_CLIENT_SECRET, and that the app has the Dynamics 365 Business Central permission with admin consent`);
      if (response.status !== 200) throw new BcApiError(`Microsoft's sign-in answered HTTP ${response.status}`, response.status);
      const answer = (await response.json().catch(() => undefined)) as { access_token?: unknown; expires_in?: unknown } | undefined;
      const lasts = Number(answer?.expires_in);
      if (typeof answer?.access_token !== "string" || !/^\S{16,8192}$/.test(answer.access_token) || !Number.isSafeInteger(lasts) || lasts <= 0 || lasts > 86_400) throw new BcApiError("Microsoft's sign-in answered without a token", 200);
      token = { value: answer.access_token, until: clock() + (lasts - TOKEN_MARGIN_S) * 1000 };
      return `Bearer ${token.value}`;
    };
    dropToken = () => {
      token = null;
    };
    listUrl = (stream) => `${base}/${BC_ONLINE_LISTS[stream].entitySet}`;
    changeField = () => BC_ONLINE_CHANGE;
    streams = BC_STREAMS;
    denied = (what) => `Business Central declined reading ${what} (HTTP 403): give the app's Microsoft Entra Applications entry a read-only permission set that covers it`;
    missing = () => "Business Central has no such company (HTTP 404): check BC_TENANT_ID, BC_ENVIRONMENT and BC_COMPANY_ID";
  } else {
    mode = "onprem";
    const base = bcOnPremUrl(options.url);
    const username = check(options.username, "BC_USERNAME", USERNAME);
    const key = check(options.accessKey, "BC_WEB_SERVICE_ACCESS_KEY", ACCESS_KEY);
    const services = bcServices(options.services);
    const fields = bcChangeFields(options.changeFields);
    const basic = `Basic ${Buffer.from(`${username}:${key}`, "utf8").toString("base64")}`;
    authorization = async () => basic;
    serviceUrl = (service) => {
      const name = services[service];
      return name === null ? null : `${base}/${name}`;
    };
    listUrl = (stream) => serviceUrl(stream) ?? `${base}/${BC_DEFAULT_SERVICES[stream]}`;
    changeField = (stream) => fields[stream];
    streams = BC_STREAMS.filter((s) => services[s] !== null);
    denied = (what) => `Business Central declined reading ${what} (HTTP 403): give the KaratOS user a read-only permission set that covers it`;
    missing = (what) => `Business Central has no service for ${what} (HTTP 404): check BC_ODATA_URL, and that the service is published under the name BC_ODATA_SERVICES gives it`;
  }

  /** One call, retried on a 429 or 502 to 504. */
  async function send(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const response = await doFetch(url, init);
      if (!RETRIED.has(response.status) || attempt >= retries) return response;
      const after = bcRetryAfter(response.headers.get("retry-after"), clock());
      await sleep(after !== null && after > 0 ? Math.min(after, MAX_WAIT_S) * 1000 : 1000 * 2 ** attempt);
    }
  }

  /** A GET of one page, answered as its rows and next link. */
  async function page(url: string, what: string, allowed: (link: string) => boolean): Promise<BcPage> {
    for (let renewed = false; ; renewed = true) {
      // GET only: the client never creates, changes or deletes anything in Business Central.
      const response = await send(url, { method: "GET", headers: { authorization: await authorization(), accept: "application/json", prefer: `odata.maxpagesize=${BC_PAGE_SIZE}` } });
      const { status } = response;
      if (status === 401 && mode === "online" && !renewed) {
        // A token can be revoked before it runs out; sign in again once.
        dropToken();
        continue;
      }
      if (status === 401) {
        throw new BcConfigError(
          mode === "online"
            ? "Business Central declined the app's token (HTTP 401): check the app is Enabled on the Microsoft Entra Applications page"
            : "Business Central declined the sign-in (HTTP 401): check BC_USERNAME and BC_WEB_SERVICE_ACCESS_KEY, and that the key hasn't expired",
        );
      }
      if (status === 403) throw new BcApiError(denied(what), 403);
      if (status === 404) throw new BcConfigError(missing(what));
      if (status === 429) throw new BcApiError(`Business Central kept rate-limiting the ${what} reads; the next sync picks up from the checkpoint`, 429);
      if (status !== 200) throw new BcApiError(`Business Central answered HTTP ${status} for ${what}`, status);
      const body: unknown = await response.json().catch(() => undefined);
      if (!isObject(body) || !Array.isArray(body.value)) throw new BcApiError(`Business Central answered ${what} without a list`, 200);
      const link = body["@odata.nextLink"];
      if (link !== undefined && link !== null && (typeof link !== "string" || !allowed(link))) throw new BcApiError(`Business Central pointed the next page of ${what} somewhere other than the same list; not followed`, 200);
      // A page that names itself as the next would be read forever.
      if (link === url) throw new BcApiError(`Business Central answered a page of ${what} whose next page is itself`, 200);
      return { rows: body.value.filter(isObject), next: typeof link === "string" ? link : null };
    }
  }

  const nextAllowed = (stream: BcStream, link: string) => bcSameList(link, listUrl(stream));

  return {
    mode,
    streams,
    changeField,
    listUrl,
    nextAllowed,
    async list(stream, window, next) {
      if (!streams.includes(stream)) throw new BcConfigError(`${String(stream).slice(0, 40)} isn't a list this connection reads`);
      let url: string;
      if (next !== null) {
        if (!nextAllowed(stream, next)) throw new BcApiError(`a next link for ${stream} must stay on the same list; not followed`, 0);
        url = next;
      } else {
        const params = new URLSearchParams({ $filter: bcFilter(changeField(stream), window) });
        if (mode === "online") {
          const spec = BC_ONLINE_LISTS[stream];
          params.set("$select", spec.select);
          if (spec.expand) params.set("$expand", spec.expand);
        }
        url = `${listUrl(stream)}?${params.toString()}`;
      }
      return page(url, stream, (link) => nextAllowed(stream, link));
    },
    async lines(stream, numbers) {
      const out = new Map<string, BcRecord[]>();
      const service: BcService = stream === "salesInvoices" ? "salesInvoiceLines" : "salesCreditMemoLines";
      const at = serviceUrl(service);
      if (mode === "online" || at === null || numbers.length === 0) return out;
      for (let i = 0; i < numbers.length; i += BC_LINES_CHUNK) {
        // OR on one field is what NAV's OData filters allow.
        const filter = numbers
          .slice(i, i + BC_LINES_CHUNK)
          .map((n) => `${BC_LINE_DOCUMENT_FIELD} eq ${bcQuote(n)}`)
          .join(" or ");
        let url: string | null = `${at}?${new URLSearchParams({ $filter: filter }).toString()}`;
        while (url !== null) {
          const result: BcPage = await page(url, service, (link) => bcSameList(link, at));
          for (const row of result.rows) {
            const doc = row[BC_LINE_DOCUMENT_FIELD];
            if (typeof doc !== "string" || doc.trim() === "") continue;
            const k = doc.trim().toUpperCase();
            out.set(k, [...(out.get(k) ?? []), row]);
          }
          url = result.next;
        }
      }
      return out;
    },
  };
}
