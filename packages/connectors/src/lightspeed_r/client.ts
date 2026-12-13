import type { QuickBooksTokenStore } from "../quickbooks/client.js";
import { lightspeedRetryAfter } from "../lightspeed/client.js";

/**
 * A small client for the Lightspeed Retail R-Series API (formerly Lightspeed
 * Retail, and Merchant OS before that). Read-only twice over: the store is
 * connected with three read scopes only, which the client checks on every
 * token Lightspeed hands back, and the only calls it makes to the store are
 * GETs. Its one POST is the OAuth token refresh.
 *
 * R-Series names its scopes by what an employee may do. Three of them only
 * read: employee:inventory_read (items and their stock), employee:customers_read
 * and employee:register_read (sales history). employee:all, and every scope
 * that can create, change or archive, are never asked for, and a token
 * holding any of them is not used.
 *
 * Every refresh hands back a new refresh token, so it goes to the token
 * store before anything else, and only one refresh runs at a time.
 *
 * Lightspeed meters calls with a leaky bucket per store and app, and says
 * how full it is on every answer in X-LS-API-Bucket-Level ("used/size") and
 * X-LS-API-Drip-Rate (units a second). The client waits for the bucket to
 * drain before it runs dry, and waits out a 429 (or a 502, 503 or 504) a
 * few times before the error goes to runSync, which keeps the checkpoint.
 *
 * Lists page with a cursor: each answer's @attributes.next is the full URL
 * of the next page, or empty on the last. The client follows a next URL only
 * when it is https on Lightspeed's own API host and names the same list of
 * the same store, so the bearer token is never sent anywhere else.
 */

/** Where the store's data is read. */
export const LIGHTSPEED_R_API_ORIGIN = "https://api.lightspeedapp.com";
/** Where tokens are refreshed. */
export const LIGHTSPEED_R_TOKEN_URL = "https://cloud.lightspeedapp.com/auth/oauth/token";

/** The scopes to connect with, each only reading, and nothing else. */
export const LIGHTSPEED_R_READ_SCOPES = ["employee:inventory_read", "employee:customers_read", "employee:register_read"] as const;
export type LightspeedRScope = (typeof LIGHTSPEED_R_READ_SCOPES)[number];

/** The lists the client may read, by the name Lightspeed gives their records. */
export const LIGHTSPEED_R_RESOURCES = ["Item", "ItemShop", "Customer", "Sale"] as const;
export type LightspeedRResource = (typeof LIGHTSPEED_R_RESOURCES)[number];

/** The relations each list loads along with its records. */
export const LIGHTSPEED_R_RELATIONS: Readonly<Record<LightspeedRResource, readonly string[]>> = {
  Item: ["Category"],
  ItemShop: ["Item"],
  Customer: [],
  Sale: ["SaleLines", "SaleLines.Item", "SalePayments", "SalePayments.PaymentType"],
};

/** Records a page holds: Lightspeed's most. */
export const LIGHTSPEED_R_PAGE = 100;
/** A store's account ID. */
export const LIGHTSPEED_R_ACCOUNT_ID = /^[1-9][0-9]{0,11}$/;
/** Refreshed this long before the access token runs out. */
const TOKEN_MARGIN_MS = 60_000;
/** How long an access token is kept when expires_in can't be read. */
const FALLBACK_TOKEN_S = 600;
const MAX_WAIT_S = 60;
/** Units kept free in the bucket, so a read never runs it dry. */
export const LIGHTSPEED_R_BUCKET_RESERVE = 10;

export type LightspeedRTokenStore = QuickBooksTokenStore;

export interface LightspeedRClientOptions {
  /** The store's account ID, as in /API/V3/Account/<id>. */
  accountId: string;
  clientId: string;
  /** Sent to Lightspeed only and never logged or shown. */
  clientSecret: string;
  tokens: LightspeedRTokenStore;
  fetch?: typeof globalThis.fetch;
  /** Waits before retrying or while the bucket drains; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Times a 429 or 5xx is retried here before the error goes to runSync. */
  retries?: number;
  /** Milliseconds since the epoch; replaced in tests. */
  clock?: () => number;
}

export class LightspeedRConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LightspeedRConfigError";
  }
}

/** Lightspeed answered with an error. */
export class LightspeedRApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "LightspeedRApiError";
  }
}

export type LightspeedRRecord = Record<string, unknown>;

export interface LightspeedRPage {
  records: LightspeedRRecord[];
  /** The next page's URL, or null on the last page. */
  next: string | null;
}

export interface LightspeedRClient {
  /** The read scopes the connection holds; read after the first refresh. */
  granted(): Promise<ReadonlySet<LightspeedRScope>>;
  /**
   * One page of a list: the first, of records changed at or after `since`
   * (all of them when null), oldest change first; or the page at `next`.
   */
  list(resource: LightspeedRResource, since: string | null, next: string | null): Promise<LightspeedRPage>;
}

const isObject = (value: unknown): value is LightspeedRRecord => typeof value === "object" && value !== null && !Array.isArray(value);

/** A token response's scopes beyond the three read scopes. Lightspeed's systemuserid:<n> names the user who connected, not a right. */
export function lightspeedRExtraScopes(scope: string): string[] {
  return scope.split(" ").filter((s) => s && !(LIGHTSPEED_R_READ_SCOPES as readonly string[]).includes(s) && !/^systemuserid:\d{1,12}$/.test(s));
}

/** Where a list lives for one store. */
export const lightspeedRListPath = (accountId: string, resource: LightspeedRResource) => `/API/V3/Account/${accountId}/${resource}.json`;

/**
 * A next URL the client may follow: https, Lightspeed's API host with no
 * port or credentials, and the same list of the same store. Anything else
 * is turned down, so a token is never sent to another host.
 */
export function lightspeedRNextAllowed(next: string, accountId: string, resource: LightspeedRResource): boolean {
  if (next.length > 4096) return false;
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.origin === LIGHTSPEED_R_API_ORIGIN && !url.username && !url.password && url.pathname === lightspeedRListPath(accountId, resource);
}

/** How full the bucket is, from X-LS-API-Bucket-Level ("used/size"); null when it can't be read. */
export function lightspeedRBucket(level: string | null, drip: string | null): { used: number; size: number; drip: number } | null {
  const m = level === null ? null : /^(\d{1,6}(?:\.\d{1,6})?)\/(\d{1,6})$/.exec(level.trim());
  if (!m) return null;
  const used = Number(m[1]);
  const size = Number(m[2]);
  const rate = drip !== null && /^\d{1,4}(?:\.\d{1,6})?$/.test(drip.trim()) ? Number(drip.trim()) : 1;
  if (size <= 0 || rate <= 0) return null;
  return { used, size, drip: rate };
}

/** Seconds to wait so the bucket keeps LIGHTSPEED_R_BUCKET_RESERVE units free; 0 when it already has room. */
export function lightspeedRBucketWait(bucket: { used: number; size: number; drip: number } | null): number {
  if (!bucket) return 0;
  const over = bucket.used - (bucket.size - LIGHTSPEED_R_BUCKET_RESERVE);
  return over > 0 ? Math.min(MAX_WAIT_S, Math.ceil(over / bucket.drip)) : 0;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

/** A list's records: Lightspeed answers one record as an object and several as a list. */
export function lightspeedRRecords(value: unknown): LightspeedRRecord[] {
  if (Array.isArray(value)) return value.filter(isObject);
  return isObject(value) ? [value] : [];
}

export function lightspeedRClient(options: LightspeedRClientOptions): LightspeedRClient {
  const accountId = options.accountId?.trim() ?? "";
  if (!LIGHTSPEED_R_ACCOUNT_ID.test(accountId)) throw new LightspeedRConfigError("LIGHTSPEED_R_ACCOUNT_ID must be the store's account number");
  const clientId = options.clientId?.trim() ?? "";
  const clientSecret = options.clientSecret?.trim() ?? "";
  if (!/^\S{8,256}$/.test(clientId) || !/^\S{8,512}$/.test(clientSecret)) throw new LightspeedRConfigError("set LIGHTSPEED_R_CLIENT_ID and LIGHTSPEED_R_CLIENT_SECRET");
  const doFetch = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const retries = options.retries ?? 3;
  const clock = options.clock ?? (() => Date.now());
  let access: { token: string; until: number } | null = null;
  let refreshing: Promise<string> | null = null;
  let scopes: Set<LightspeedRScope> | null = null;
  let accountChecked = false;

  /** Sends a request, waiting out rate limits and brief outages. */
  async function send(request: () => Promise<Response>): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const response = await request();
      const busy = response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504;
      const bucket = lightspeedRBucket(response.headers.get("x-ls-api-bucket-level"), response.headers.get("x-ls-api-drip-rate"));
      if (!busy || attempt >= retries) {
        // A full bucket is drained before the next call, rather than answered with a 429.
        const wait = response.ok ? lightspeedRBucketWait(bucket) : 0;
        if (wait > 0) await sleep(1000 * wait);
        return response;
      }
      const after = lightspeedRetryAfter(response.headers.get("retry-after"), clock());
      const seconds = after !== null && after > 0 ? Math.min(after, MAX_WAIT_S) : Math.max(lightspeedRBucketWait(bucket), 2 ** attempt);
      await sleep(1000 * seconds);
    }
  }

  async function refresh(): Promise<string> {
    const refreshToken = (await options.tokens.load()).trim();
    if (!refreshToken) throw new LightspeedRConfigError("set LIGHTSPEED_R_REFRESH_TOKEN");
    const response = await send(() =>
      doFetch(LIGHTSPEED_R_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }).toString(),
      }),
    );
    const raw = await readJson(response);
    const body: LightspeedRRecord = isObject(raw) ? raw : {};
    const token = body.access_token;
    if (!response.ok || typeof token !== "string" || !/^\S{16,8192}$/.test(token)) {
      const code = typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : undefined;
      throw new LightspeedRApiError(`Lightspeed declined the token refresh (HTTP ${response.status}${code ? `, ${code}` : ""}); reconnect the store to get a new refresh token`, response.status);
    }
    // Saved before anything else: Lightspeed has already replaced the old token, so losing this one would cut the connection.
    if (typeof body.refresh_token === "string" && body.refresh_token.trim()) await options.tokens.save(body.refresh_token.trim());
    // Lightspeed lists the scopes granted. A connection that could change anything is not used.
    if (typeof body.scope !== "string" || !body.scope.trim()) throw new LightspeedRConfigError(`Lightspeed did not say which scopes the connection has; reconnect it with only ${LIGHTSPEED_R_READ_SCOPES.join(" ")}`);
    const extra = lightspeedRExtraScopes(body.scope);
    if (extra.length) throw new LightspeedRConfigError(`the Lightspeed connection holds more than the read scopes (${extra.slice(0, 5).join(", ")}); reconnect it with only ${LIGHTSPEED_R_READ_SCOPES.join(" ")}`);
    const words = body.scope.split(" ");
    scopes = new Set(LIGHTSPEED_R_READ_SCOPES.filter((s) => words.includes(s)));
    const expires = body.expires_in;
    const seconds = Number.isInteger(expires) && (expires as number) > 0 && (expires as number) < 10_000_000 ? (expires as number) : FALLBACK_TOKEN_S;
    access = { token, until: clock() + seconds * 1000 - TOKEN_MARGIN_MS };
    return token;
  }

  async function accessToken(): Promise<string> {
    if (access && access.until > clock()) return access.token;
    // One refresh at a time: a second would spend a refresh token the first already replaced.
    refreshing ??= refresh().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  /** A GET: refreshed once on 401, and an error for anything but 200. */
  async function read(what: string, url: string): Promise<unknown> {
    for (let renewed = false; ; renewed = true) {
      const bearer = await accessToken();
      const response = await send(() => doFetch(url, { method: "GET", headers: { authorization: `Bearer ${bearer}`, accept: "application/json" } }));
      if (response.status === 401 && !renewed) {
        // An access token can be revoked before it runs out; refresh once.
        access = null;
        continue;
      }
      if (response.status === 429) throw new LightspeedRApiError(`Lightspeed kept rate-limiting the ${what} reads; the next sync picks up from the checkpoint`, 429);
      if (response.status === 401 || response.status === 403) throw new LightspeedRApiError(`Lightspeed declined the ${what} read (HTTP ${response.status}): check the connection has ${LIGHTSPEED_R_READ_SCOPES.join(" ")}`, response.status);
      if (response.status !== 200) throw new LightspeedRApiError(`Lightspeed ${what} answered HTTP ${response.status}`, response.status);
      const body = await readJson(response);
      if (body === undefined) throw new LightspeedRApiError(`Lightspeed ${what} did not answer with JSON`, 200);
      return body;
    }
  }

  /** The token has to belong to the store the instance is set up for. */
  async function checkAccount(): Promise<void> {
    if (accountChecked) return;
    const body = await read("account", `${LIGHTSPEED_R_API_ORIGIN}/API/V3/Account.json`);
    const ids = lightspeedRRecords(isObject(body) ? body.Account : undefined).map((a) => (typeof a.accountID === "string" || typeof a.accountID === "number" ? String(a.accountID) : ""));
    if (!ids.includes(accountId)) throw new LightspeedRConfigError("the Lightspeed connection belongs to a different store than LIGHTSPEED_R_ACCOUNT_ID");
    accountChecked = true;
  }

  return {
    async granted() {
      await accessToken();
      return scopes ?? new Set();
    },

    async list(resource, since, next) {
      if (!LIGHTSPEED_R_RESOURCES.includes(resource)) throw new LightspeedRConfigError("not a Lightspeed list this connector reads");
      let url: string;
      if (next !== null) {
        if (!lightspeedRNextAllowed(next, accountId, resource)) throw new LightspeedRApiError(`Lightspeed ${resource} pointed its next page somewhere other than the store's own ${resource} list; not followed`, 200);
        url = next;
      } else {
        const query = new URLSearchParams({ limit: String(LIGHTSPEED_R_PAGE), sort: "timeStamp" });
        const relations = LIGHTSPEED_R_RELATIONS[resource];
        if (relations.length) query.set("load_relations", JSON.stringify(relations));
        // Archived items and customers are read too, so archiving one shows up.
        if (resource === "Item" || resource === "Customer") query.set("archived", "true");
        if (since !== null) {
          if (Number.isNaN(Date.parse(since))) throw new LightspeedRConfigError("since must be a time");
          query.set("timeStamp", `>=,${since}`);
        }
        url = `${LIGHTSPEED_R_API_ORIGIN}${lightspeedRListPath(accountId, resource)}?${query.toString()}`;
      }
      await checkAccount();
      // GET only: the connector never creates, changes or archives anything in Lightspeed.
      const body = await read(resource, url);
      if (!isObject(body)) throw new LightspeedRApiError(`Lightspeed ${resource} did not answer with an object`, 200);
      const attributes = isObject(body["@attributes"]) ? body["@attributes"] : {};
      const following = typeof attributes.next === "string" && attributes.next.trim() ? attributes.next.trim() : null;
      if (following !== null && !lightspeedRNextAllowed(following, accountId, resource)) {
        throw new LightspeedRApiError(`Lightspeed ${resource} pointed its next page somewhere other than the store's own ${resource} list; not followed`, 200);
      }
      // A page that names itself as the next would be read forever.
      if (following !== null && following === next) throw new LightspeedRApiError(`Lightspeed ${resource} answered a page whose next page is itself`, 200);
      return { records: lightspeedRRecords(body[resource]), next: following };
    },
  };
}
