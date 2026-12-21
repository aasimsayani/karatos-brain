/**
 * Stack assessment: given the systems a jeweler says they run (and, if we
 * have it, what their storefront's own HTML gives away), say how much of
 * KaratOS lights up on day one, what each system needs from the owner, which
 * cross-system plays become possible, what is missing, and in what order to
 * connect things. It is how a new store is evaluated before a call and spun
 * up after one.
 *
 * Pure: reads only the catalog passed in. Names settings, never values.
 * See docs/stack-assessment.md.
 */
import { INTEGRATIONS, type BusinessSegment, type IntegrationDomain, type IntegrationSpec } from "./integrations.js";

/**
 * Other names people use for catalog systems, by catalog id. Ids, names, the
 * part of a name before a parenthesis and the names inside one ("formerly
 * OpenPhone") are indexed already; this is only for names the catalog
 * doesn't carry. Keep each alias specific enough that it can only mean one
 * system.
 */
export const STACK_ALIASES: Readonly<Record<string, readonly string[]>> = {
  shopify: ["shopify plus", "shopify pos", "shopify payments"],
  quickbooks: ["qbo", "quickbooks online", "intuit quickbooks", "quickbooks"],
  quickbooks_desktop: ["qb desktop", "quickbooks enterprise", "quickbooks pro"],
  google_workspace: ["google drive", "drive", "gsuite", "g suite", "google docs", "google sheets", "google workspace"],
  gmail: ["google mail"],
  meta: ["instagram", "instagram dms", "facebook", "facebook messenger", "messenger", "whatsapp", "whatsapp business", "ig"],
  meta_ads: ["facebook ads", "instagram ads", "meta ads manager", "meta pixel", "facebook pixel"],
  openphone: ["quo", "openphone"],
  tiktok: ["tiktok", "tiktok organic", "tiktok account"],
  tiktok_shop: ["tiktok live", "tiktok live shopping", "tiktok shop live"],
  tiktok_ads: ["tiktok ads manager", "tiktok pixel"],
  pinterest_ads: ["pinterest ads manager", "pinterest tag"],
  microsoft_ads: ["microsoft ads", "microsoft uet", "bing uet"],
  chatgpt_ads: ["openai ads", "chatgpt ads manager", "openai ads manager", "chatgpt advertising"],
  google_ads: ["adwords", "google adwords", "google shopping ads", "performance max"],
  google_analytics: ["ga4", "google analytics"],
  google_merchant_center: ["merchant center", "google shopping"],
  google_business_profile: ["google my business", "gmb", "google maps listing"],
  the_edge: ["the edge", "edge pos", "abbott", "abbott jewelry systems"],
  jewel360: ["jewel 360"],
  lightspeed: ["lightspeed x series", "lightspeed x-series", "vend"],
  lightspeed_r: ["lightspeed r series", "lightspeed r-series"],
  adobe_commerce: ["magento"],
  microsoft_outlook: ["outlook", "office 365", "microsoft 365", "o365"],
  microsoft_onedrive: ["onedrive", "sharepoint"],
  bank_statements: ["bank", "bank statements", "credit card statements", "bank of america", "wells fargo bank", "citi", "pnc", "td bank", "us bank", "capital one", "amex", "american express"],
  chase: ["chase bank", "chase ink", "jpmorgan chase"],
  metals_api: ["spot price feed", "gold price feed", "metals api"],
  business_central: ["dynamics", "dynamics nav", "navision", "dynamics 365", "business central"],
  stripe: ["stripe payments"],
  square: ["square pos", "square for retail"],
  clover: ["clover pos"],
  paypal: ["venmo", "braintree"],
  klaviyo: ["klaviyo email", "klaviyo sms"],
  hubspot: ["hubspot crm"],
  slack: ["slack workspace"],
  calendly: ["calendly scheduling"],
  imap_email: ["email", "mailbox", "imap", "yahoo mail", "icloud mail", "zoho mail"],
  inventory_pos: ["pos export", "inventory export", "csv export", "spreadsheet inventory", "excel inventory"],
  fincen_8300: ["form 8300", "8300"],
  sftp_exports: ["sftp", "ftp", "ftps"],
  rapnet: ["rapaport", "rap net"],
  gia: ["gia report check"],
  twilio: ["twilio sms"],
  ringcentral: ["ring central"],
  docusign: ["docu sign"],
  usps: ["united states postal service"],
  plaid: ["plaid bank link"],
  amazon: ["amazon seller central", "seller central", "amazon handmade"],
  ebay: ["ebay store"],
  etsy: ["etsy shop"],
  whatnot: ["whatnot live"],
};

export type ReadinessTier =
  /** A built connector that has already run against a real account. */
  | "live_checked"
  /** A built connector, tested on a sandbox or samples; this client's account is its first live check. */
  | "built"
  /** No connector of its own, but the system exports files, which come in through a built file route. */
  | "file_route"
  /** On the map, reachable only with a vendor partnership or approval. */
  | "partner"
  /** On the map with a reachable API or format, not built yet. */
  | "to_build"
  /** On the map and set aside for now. */
  | "deferred"
  /** Not on the map at all. */
  | "unmapped";

/** Tiers whose data reaches KaratOS on day one. */
export const DAY_ONE_TIERS: ReadonlySet<ReadinessTier> = new Set(["live_checked", "built", "file_route"]);

const TIER_ORDER: readonly ReadinessTier[] = ["live_checked", "built", "file_route", "partner", "to_build", "deferred", "unmapped"];

/** Domains in the order a new instance should connect them: the system of record first, then money, then everything that explains it. */
export const CONNECT_ORDER: readonly IntegrationDomain[] = [
  "pos",
  "ecommerce",
  "financial",
  "pricing",
  "crm",
  "communication",
  "marketing",
  "documents",
  "operations",
  "suppliers",
  "diamonds",
  "grading",
  "erp",
  "edi",
  "shipping",
  "insurance",
];

/** Built routes that carry a system's data when it has no connector of its own, by the system's domain. */
const FALLBACK_ROUTES: Readonly<Partial<Record<IntegrationDomain, readonly string[]>>> = {
  pos: ["inventory_pos", "sftp_exports"],
  ecommerce: ["inventory_pos", "sftp_exports"],
  erp: ["inventory_pos", "sftp_exports"],
  financial: ["bank_statements"],
  communication: ["imap_email"],
  suppliers: ["supplier_invoices"],
};

export function normalizeSystemName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\+/g, " plus ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

/** Words that say what kind of thing a system is rather than which one, dropped on a second try. */
const FILLER = /\b(pos|app|software|system|platform|online|inc|llc|co|com|account|the)\b/g;

const stripFiller = (key: string) => key.replace(FILLER, " ").replace(/\s+/g, " ").trim();

const LEAD_WORDS = ["formerly ", "by ", "with "];
function stripLead(part: string): string {
  const trimmed = part.trim();
  const lead = LEAD_WORDS.find((w) => trimmed.toLowerCase().startsWith(w));
  return lead ? trimmed.slice(lead.length) : trimmed;
}

export interface SystemIndex {
  /** Normalized name to catalog id. */
  keys: ReadonlyMap<string, string>;
  specs: ReadonlyMap<string, IntegrationSpec>;
}

/** Every name a catalog system goes by, normalized, mapped to its id. Aliases win over derived names. */
export function buildSystemIndex(specs: readonly IntegrationSpec[] = INTEGRATIONS, aliases: Readonly<Record<string, readonly string[]>> = STACK_ALIASES): SystemIndex {
  const keys = new Map<string, string>();
  const byId = new Map(specs.map((s) => [s.id, s] as const));
  const add = (raw: string, id: string, override = false) => {
    const key = normalizeSystemName(raw);
    if (key.length < 2) return;
    if (override || !keys.has(key)) keys.set(key, id);
  };
  for (const spec of specs) {
    add(spec.id.replace(/_/g, " "), spec.id);
    add(spec.name, spec.id);
    const before = spec.name.split("(")[0]!;
    add(before, spec.id);
    // The names inside each parenthesis, read without a regular expression so no name can make it slow.
    for (const chunk of spec.name.split("(").slice(1)) {
      const inside = chunk.split(")")[0]!;
      for (const part of inside.split(",").flatMap((p) => p.split(" and "))) add(stripLead(part), spec.id);
    }
  }
  for (const [id, names] of Object.entries(aliases)) {
    if (!byId.has(id)) throw new Error(`stack alias for ${id}, which isn't in the catalog`);
    for (const name of names) add(name, id, true);
  }
  return { keys, specs: byId };
}

export interface SystemMatch {
  /** What was typed or detected. */
  input: string;
  id: string | null;
  /** How it was matched: a known name, the same name without filler words, or a unique part of a name. */
  how: "exact" | "loose" | "partial" | null;
  /** When a partial name fits several systems, up to five of them. */
  candidates: string[];
}

/** Finds the catalog system a name refers to, or says it is ambiguous or unknown. */
export function matchSystem(input: string, index: SystemIndex = defaultIndex()): SystemMatch {
  const key = normalizeSystemName(input);
  const none: SystemMatch = { input, id: null, how: null, candidates: [] };
  if (key.length < 2) return none;
  const exact = index.keys.get(key);
  if (exact) return { input, id: exact, how: "exact", candidates: [] };
  const loose = stripFiller(key);
  if (loose.length >= 2) {
    const hit = index.keys.get(loose);
    if (hit) return { input, id: hit, how: "loose", candidates: [] };
  }
  const probe = loose.length >= 3 ? loose : key;
  if (probe.length < 3) return none;
  // A whole-word part of a known name, or a known name inside what was typed ("our shopify store").
  const pattern = new RegExp(`(^| )${probe.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`);
  const ids = new Set<string>();
  for (const [name, id] of index.keys) {
    if (pattern.test(name)) ids.add(id);
    else if (name.length >= 4 && new RegExp(`(^| )${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( |$)`).test(key)) ids.add(id);
  }
  if (ids.size === 1) return { input, id: [...ids][0]!, how: "partial", candidates: [] };
  return { input, id: null, how: null, candidates: [...ids].sort().slice(0, 5) };
}

let cachedIndex: SystemIndex | undefined;
function defaultIndex(): SystemIndex {
  cachedIndex ??= buildSystemIndex();
  return cachedIndex;
}

export function readinessTier(spec: IntegrationSpec | undefined): ReadinessTier {
  if (!spec) return "unmapped";
  if (spec.status === "built") return spec.liveCheckedOn ? "live_checked" : "built";
  if (spec.status === "deferred") return "deferred";
  if (spec.access === "file") return "file_route";
  if (spec.access === "partner") return "partner";
  return "to_build";
}

// ---------------------------------------------------------------------------
// Website fingerprints

export interface StackFingerprint {
  /** Catalog id, or null for a tool that isn't on the map (it is reported as unmapped). */
  id: string | null;
  name: string;
  /** "script": the site loads it, so the store runs it. "link": the site links to an account there, so it sells or posts there. */
  kind: "script" | "link";
  /** Domains whose addresses on the page give it away; a subdomain of one counts. */
  hosts?: readonly string[];
  /** When the domain alone isn't enough: the address's path (and query) must start with one of these. */
  paths?: readonly string[];
  /** Paths that never count, such as a tracking pixel on a social network's domain. */
  notPaths?: readonly string[];
  /** Plain text in the page's own code that only this tool writes, matched case-sensitively. */
  markers?: readonly string[];
}

/**
 * Tell-tale signs in a storefront's HTML. Only what a page loads or links
 * to is used, never anything that needs a login, so a prospect's stack can be
 * read from their public home page before the first call. Every address on
 * the page is parsed and compared by host, so "shopify.com" inside some other
 * domain or a query string never counts.
 */
export const STACK_FINGERPRINTS: readonly StackFingerprint[] = [
  { id: "shopify", name: "Shopify", kind: "script", hosts: ["cdn.shopify.com", "myshopify.com"], markers: ["Shopify.theme"] },
  { id: "wix", name: "Wix", kind: "script", hosts: ["static.wixstatic.com", "static.parastorage.com"] },
  { id: "squarespace", name: "Squarespace Commerce", kind: "script", hosts: ["static1.squarespace.com", "assets.squarespace.com"] },
  { id: "woocommerce", name: "WooCommerce", kind: "script", markers: ["wp-content/plugins/woocommerce", "woocommerce-cart", "woocommerce-page"] },
  { id: "bigcommerce", name: "BigCommerce", kind: "script", hosts: ["bigcommerce.com"] },
  { id: "adobe_commerce", name: "Adobe Commerce (Magento)", kind: "script", markers: ["Magento_Ui", "Magento_Theme", "mage/cookies"] },
  { id: "punchmark", name: "Punchmark", kind: "script", hosts: ["punchmark.com", "punchmarkcdn.com"] },
  { id: "stripe", name: "Stripe", kind: "script", hosts: ["js.stripe.com"] },
  { id: "paypal", name: "PayPal", kind: "script", hosts: ["paypalobjects.com"], markers: ["paypal.com/sdk/js"] },
  { id: "affirm", name: "Affirm", kind: "script", hosts: ["cdn1.affirm.com"] },
  { id: "afterpay", name: "Afterpay", kind: "script", hosts: ["js.afterpay.com", "static.afterpay.com"], markers: ["afterpay-placement"] },
  { id: "klarna", name: "Klarna", kind: "script", hosts: ["js.klarna.com", "klarnaservices.com"], markers: ["klarna-placement"] },
  { id: "sezzle", name: "Sezzle", kind: "script", hosts: ["widget.sezzle.com"] },
  { id: "klaviyo", name: "Klaviyo", kind: "script", hosts: ["static.klaviyo.com", "static-tracking.klaviyo.com"] },
  { id: "attentive", name: "Attentive", kind: "script", hosts: ["cdn.attn.tv"] },
  { id: "postscript", name: "Postscript", kind: "script", hosts: ["sdk.postscript.io"] },
  { id: "mailchimp", name: "Mailchimp", kind: "script", hosts: ["chimpstatic.com", "list-manage.com"] },
  { id: "hubspot", name: "HubSpot", kind: "script", hosts: ["js.hs-scripts.com", "js.hsforms.net", "js.hs-analytics.net"] },
  { id: "yotpo", name: "Yotpo", kind: "script", hosts: ["staticw2.yotpo.com", "cdn-widgetsrepository.yotpo.com"] },
  { id: "judgeme", name: "Judge.me", kind: "script", hosts: ["judge.me", "judgeme.imgix.net"] },
  { id: "smile_io", name: "Smile.io", kind: "script", hosts: ["js.smile.io", "cdn.sweettooth.io"] },
  { id: "trustpilot", name: "Trustpilot", kind: "script", hosts: ["widget.trustpilot.com"] },
  { id: "birdeye", name: "Birdeye", kind: "script", hosts: ["birdeye.com"], paths: ["/embed"] },
  { id: "podium", name: "Podium", kind: "script", hosts: ["connect.podium.com"] },
  { id: "gorgias", name: "Gorgias", kind: "script", hosts: ["config.gorgias.chat"] },
  { id: "zendesk", name: "Zendesk", kind: "script", hosts: ["static.zdassets.com"] },
  { id: "extend", name: "Extend product protection", kind: "script", hosts: ["helloextend.com"] },
  { id: "calendly", name: "Calendly", kind: "script", hosts: ["calendly.com"] },
  { id: "acuity", name: "Acuity Scheduling", kind: "script", hosts: ["acuityscheduling.com"] },
  { id: "google_analytics", name: "Google Analytics 4", kind: "script", hosts: ["googletagmanager.com"], paths: ["/gtag/js?id=G-"] },
  { id: "google_ads", name: "Google Ads", kind: "script", hosts: ["googleadservices.com"], paths: [""], markers: ["'config', 'AW-", "\"config\", \"AW-", "'config','AW-"] },
  { id: "meta_ads", name: "Meta Ads (pixel)", kind: "script", hosts: ["connect.facebook.net"], paths: ["/en_US/fbevents.js", "/signals/"], markers: ["fbq('init'", "fbq(\"init\""] },
  { id: "tiktok_ads", name: "TikTok Ads (pixel)", kind: "script", hosts: ["analytics.tiktok.com"], markers: ["ttq.load("] },
  { id: "pinterest_ads", name: "Pinterest Ads (tag)", kind: "script", hosts: ["s.pinimg.com"], paths: ["/ct/"], markers: ["pintrk("] },
  { id: "microsoft_ads", name: "Microsoft Advertising (UET tag)", kind: "script", hosts: ["bat.bing.com"], paths: ["/bat.js"] },
  { id: null, name: "Google Tag Manager", kind: "script", hosts: ["googletagmanager.com"], paths: ["/gtm.js"] },
  { id: null, name: "Lovable", kind: "script", hosts: ["lovable.app", "gpteng.co"] },
  { id: null, name: "Microsoft Clarity", kind: "script", hosts: ["clarity.ms"] },
  { id: "etsy", name: "Etsy", kind: "link", hosts: ["etsy.com"], paths: ["/shop/"] },
  { id: "ebay", name: "eBay", kind: "link", hosts: ["ebay.com"], paths: ["/str/", "/usr/"] },
  { id: "amazon", name: "Amazon", kind: "link", hosts: ["amazon.com"], paths: ["/stores/", "/shops/"] },
  { id: "tiktok_shop", name: "TikTok Shop", kind: "link", hosts: ["shop.tiktok.com"] },
  { id: "tiktok", name: "TikTok", kind: "link", hosts: ["tiktok.com"], paths: ["/@"] },
  { id: "meta", name: "Instagram or Facebook", kind: "link", hosts: ["instagram.com", "facebook.com"], paths: ["/"], notPaths: ["/tr", "/plugins/", "/sharer"] },
  { id: "pinterest", name: "Pinterest", kind: "link", hosts: ["pinterest.com"], paths: ["/"] },
  { id: "whatnot", name: "Whatnot", kind: "link", hosts: ["whatnot.com"], paths: ["/user/"] },
];

export interface Detection {
  id: string | null;
  name: string;
  kind: "script" | "link";
  /** The address or text that gave it away, at most 80 characters, so a person can check it. */
  evidence: string;
}

interface PageAddress {
  host: string;
  /** Path and query, as written. */
  rest: string;
}

/** Every absolute or protocol-relative address on the page, split into host and the rest. Linear in the page's length. */
export function pageAddresses(html: string): PageAddress[] {
  const found: PageAddress[] = [];
  let at = html.indexOf("//");
  while (at >= 0) {
    let end = at + 2;
    while (end < html.length && !STOP.has(html[end]!)) end++;
    const raw = html.slice(at + 2, end);
    const slash = raw.search(/[/?#]/);
    const host = (slash < 0 ? raw : raw.slice(0, slash)).toLowerCase().split(":")[0]!;
    if (host.includes(".") && /^[a-z0-9.-]+$/.test(host)) found.push({ host, rest: slash < 0 ? "" : raw.slice(slash) });
    at = html.indexOf("//", end > at + 2 ? end : at + 2);
  }
  return found;
}

const STOP = new Set([" ", "\t", "\n", "\r", '"', "'", "<", ">", "`", "\\", ")", "("]);

const onHost = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** What a storefront's HTML shows it runs or sells on. One detection per system, scripts before links. */
export function detectStack(html: string, fingerprints: readonly StackFingerprint[] = STACK_FINGERPRINTS): Detection[] {
  const addresses = pageAddresses(html);
  const found = new Map<string, Detection>();
  const ordered = [...fingerprints].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "script" ? -1 : 1));
  for (const fp of ordered) {
    const key = fp.id ?? `unmapped:${fp.name}`;
    if (found.has(key)) continue;
    const address = fp.hosts
      ? addresses.find((a) => fp.hosts!.some((h) => onHost(a.host, h)) && (!fp.paths || fp.paths.some((p) => a.rest.startsWith(p) && (p !== "/" || a.rest.length > 1))) && !fp.notPaths?.some((p) => a.rest.startsWith(p)))
      : undefined;
    const marker = address ? undefined : fp.markers?.find((m) => html.includes(m));
    const evidence = address ? `${address.host}${address.rest}` : marker;
    if (evidence !== undefined) found.set(key, { id: fp.id, name: fp.name, kind: fp.kind, evidence: evidence.slice(0, 80) });
  }
  return [...found.values()];
}

// ---------------------------------------------------------------------------
// Plays: what systems read together can do

export interface PlayNeed {
  label: string;
  /** Any of these catalog ids satisfies the need. */
  ids?: readonly string[];
  /** Or any system in these domains. */
  domains?: readonly IntegrationDomain[];
  /** How many different systems it takes (default 1). */
  min?: number;
  /** The cheapest system to add when the need is missing, by catalog id. */
  suggest?: string;
}

export interface StackPlay {
  id: string;
  title: string;
  /** What the owner gets, in one sentence. */
  result: string;
  needs: readonly PlayNeed[];
}

const SALES: PlayNeed = { label: "a sales system (POS or online store)", domains: ["pos", "ecommerce"], suggest: "inventory_pos" };
const BANK: PlayNeed = { label: "the bank side", ids: ["bank_statements", "chase", "plaid", "quickbooks", "xero", "quickbooks_desktop"], suggest: "bank_statements" };
const PAYMENTS: PlayNeed = {
  label: "a payments processor",
  ids: ["stripe", "square", "clover", "klarna", "afterpay", "affirm", "aurora_payments", "sola_payments", "authorize_net", "paypal", "sezzle", "amazon", "shopify"],
  suggest: "stripe",
};

export const STACK_PLAYS: readonly StackPlay[] = [
  { id: "cash_to_bank", title: "Cash that never reached the bank", result: "Sales rung up are matched to deposits, and any gap is flagged with the days it covers.", needs: [SALES, BANK] },
  { id: "payout_matching", title: "Payouts matched to sales", result: "Every processor payout is matched to the sales behind it, and missing or short payouts are flagged.", needs: [PAYMENTS, SALES] },
  { id: "spot_reprice", title: "Reprice from spot", result: "A 5% move in gold or silver becomes a list of the pieces to reprice, valued at melt.", needs: [{ label: "a metal price feed", ids: ["metals_api", "nfusion", "kitco"], suggest: "metals_api" }, { label: "an inventory source", domains: ["pos", "ecommerce", "erp"], suggest: "inventory_pos" }] },
  { id: "channel_pricing", title: "Price each channel after its fees", result: "Each marketplace's fees are netted out so every channel earns about the same, and the owned site stays cheapest.", needs: [{ label: "two or more sales channels", domains: ["pos", "ecommerce"], min: 2 }] },
  { id: "ads_by_sales", title: "Judge ads by the sales they bring", result: "Spend on each ad platform is set against the orders it brought, so what works is repeated and the rest is cut.", needs: [{ label: "an ad or email platform", ids: ["google_ads", "meta_ads", "tiktok_ads", "pinterest_ads", "microsoft_ads", "chatgpt_ads", "pinterest", "klaviyo", "mailchimp", "attentive", "postscript"] }, SALES] },
  { id: "live_selling", title: "Live-selling recaps", result: "Each live show's orders, returns and unsold pieces are pulled together the morning after.", needs: [{ label: "a live-selling channel", ids: ["tiktok_shop", "whatnot"] }] },
  { id: "missed_calls", title: "Call back every missed caller", result: "Callers and DMs nobody answered within store hours are listed for a callback.", needs: [{ label: "a phone or messaging system", ids: ["twilio", "openphone", "ringcentral", "meta", "podium", "gorgias", "zendesk", "apple_messages_business"] }] },
  { id: "one_customer", title: "One customer across every channel", result: "The same buyer is recognized across the store, email, texts and DMs without storing who they are.", needs: [{ label: "two or more customer systems", ids: ["shopify", "square", "clover", "klaviyo", "mailchimp", "attentive", "meta", "twilio", "openphone", "hubspot", "gmail", "lightspeed"], min: 2 }] },
  { id: "stock_agreement", title: "Stock counts that agree", result: "Pieces whose counts differ between systems are flagged, naming the system that is off.", needs: [{ label: "two or more inventory systems", domains: ["pos", "ecommerce", "erp"], min: 2 }] },
  { id: "books_agree", title: "Books that agree with the store", result: "The books are checked against sales and payouts, and open invoices past 30 days become a call list.", needs: [{ label: "accounting", ids: ["quickbooks", "xero", "netsuite", "business_central", "quickbooks_desktop"], suggest: "quickbooks" }, SALES] },
  { id: "form_8300", title: "Form 8300 deadlines", result: "Cash sales over $10,000, and split payments that add up to it, get a 15-day filing deadline.", needs: [{ label: "an in-store POS", domains: ["pos"], ids: ["shopify", "square", "clover"], suggest: "inventory_pos" }] },
  { id: "promises_kept", title: "Repairs and custom orders kept on time", result: "Jobs past the date the customer was promised are flagged before the customer calls.", needs: [{ label: "a repair or job tracker", ids: ["repairshopr", "repairdesk", "monday", "trello", "asana", "airtable", "notion", "the_edge", "jewel360", "gem_logic", "karatcare", "katana"] }] },
  { id: "same_day_quotes", title: "Same-day custom quotes", result: "Custom quotes are priced from real stone and mounting availability while the customer is still in the store.", needs: [{ label: "a diamond or supplier feed", domains: ["diamonds", "suppliers"], suggest: "stuller" }] },
  { id: "ask_in_slack", title: "Ask and approve from Slack", result: "Owners ask KaratOS questions and approve its actions from Slack, and agents hand work to each other there.", needs: [{ label: "Slack", ids: ["slack"], suggest: "slack" }] },
];

// ---------------------------------------------------------------------------
// The assessment

export interface AssessedSystem {
  input: string;
  source: "named" | "website";
  id: string | null;
  name: string;
  domain: IntegrationDomain | null;
  tier: ReadinessTier;
  departments: string[];
  /** Settings the owner provides: always-needed ones, then the first sign-in group. */
  needs: string[];
  /** For a system with no connector of its own: the built routes that can carry its data now. */
  routes: string[];
  liveCheckedOn: string | null;
  note: string | null;
  /** For an unknown or ambiguous name, the closest catalog ids. */
  candidates: string[];
  evidence: string | null;
}

export type PlayStatus = "ready" | "after_build" | "missing";

export interface AssessedPlay {
  id: string;
  title: string;
  result: string;
  status: PlayStatus;
  /** The systems from this stack that carry it. */
  using: string[];
  /** Needs this stack doesn't meet, with the cheapest system to add when there is one. */
  missing: { label: string; suggest: string | null }[];
}

export interface SpinUpStep {
  phase: "day_one" | "exports" | "partner_or_build" | "add_to_map";
  id: string | null;
  name: string;
  why: string;
}

export interface StackAssessment {
  segment: BusinessSegment;
  systems: AssessedSystem[];
  counts: Record<ReadinessTier, number>;
  /** Named or detected systems on the map whose data arrives on day one, as a share of all systems found, 0 to 100. */
  dayOneCoverage: number;
  departmentsDayOne: string[];
  departmentsLater: string[];
  plays: AssessedPlay[];
  plan: SpinUpStep[];
  /** Systems to suggest adding: cheap, high-value ones this stack is missing. */
  suggestions: { id: string; name: string; why: string }[];
  /** Ids for ENABLED_INTEGRATIONS once each one's settings are in. */
  enableIntegrations: string[];
}

export interface StackInput {
  /** System names as the owner gave them. */
  systems: readonly string[];
  /** What the storefront showed, from detectStack. */
  detected?: readonly Detection[];
  segment?: BusinessSegment;
}

function needsFor(spec: IntegrationSpec): string[] {
  return [...new Set([...spec.settings, ...(spec.signIn?.[0] ?? [])])];
}

export function assessStack(input: StackInput, specs: readonly IntegrationSpec[] = INTEGRATIONS, index: SystemIndex = specs === INTEGRATIONS ? defaultIndex() : buildSystemIndex(specs)): StackAssessment {
  const segment = input.segment ?? "retail";
  const byId = index.specs;
  const seen = new Map<string, AssessedSystem>();
  const unknown: AssessedSystem[] = [];

  const assessOne = (raw: string, source: AssessedSystem["source"], id: string | null, candidates: string[], evidence: string | null, label?: string): void => {
    const spec = id ? byId.get(id) : undefined;
    if (spec && seen.has(spec.id)) {
      const prior = seen.get(spec.id)!;
      if (evidence && !prior.evidence) prior.evidence = evidence;
      return;
    }
    let tier = readinessTier(spec);
    // An export-only system with no built route for its kind of file still needs a file profile written.
    if (spec && tier === "file_route" && !(FALLBACK_ROUTES[spec.domain] ?? []).some((r) => byId.get(r)?.status === "built")) tier = "to_build";
    const routes = spec && !DAY_ONE_TIERS.has(tier) ? (FALLBACK_ROUTES[spec.domain] ?? []).filter((r) => byId.get(r)?.status === "built") : [];
    const row: AssessedSystem = {
      input: raw,
      source,
      id: spec?.id ?? null,
      name: spec?.name ?? label ?? raw.trim(),
      domain: spec?.domain ?? null,
      tier,
      departments: spec ? [...spec.departments] : [],
      needs: spec && (tier === "live_checked" || tier === "built") ? needsFor(spec) : [],
      routes,
      liveCheckedOn: spec?.liveCheckedOn ?? null,
      note: spec?.note ?? null,
      candidates,
      evidence,
    };
    if (spec) seen.set(spec.id, row);
    else if (!unknown.some((u) => normalizeSystemName(u.name) === normalizeSystemName(row.name))) unknown.push(row);
  };

  for (const raw of input.systems) {
    if (!raw.trim()) continue;
    const m = matchSystem(raw, index);
    assessOne(raw, "named", m.id, m.candidates, null);
  }
  for (const d of input.detected ?? []) {
    assessOne(d.name, "website", d.id && byId.has(d.id) ? d.id : null, [], d.evidence, d.name);
  }

  const systems = [...seen.values(), ...unknown].sort(
    (a, b) => TIER_ORDER.indexOf(a.tier) - TIER_ORDER.indexOf(b.tier) || domainRank(a.domain) - domainRank(b.domain) || a.name.localeCompare(b.name),
  );
  const counts = Object.fromEntries(TIER_ORDER.map((t) => [t, 0])) as Record<ReadinessTier, number>;
  for (const s of systems) counts[s.tier]++;
  const dayOne = systems.filter((s) => DAY_ONE_TIERS.has(s.tier));
  // A system waiting on a partnership or a connector can still come in through its exports: count the first built route that carries it.
  const dayOneIds = new Set(dayOne.map((s) => s.id!));
  for (const s of systems) if (s.routes.length) dayOneIds.add(s.routes[0]!);
  for (const s of dayOne) {
    if (s.tier !== "file_route") continue;
    const route = (FALLBACK_ROUTES[s.domain!] ?? []).find((r) => byId.get(r)?.status === "built");
    if (route) dayOneIds.add(route);
  }

  const departmentsDayOne = uniqueSorted(dayOne.flatMap((s) => s.departments).concat([...dayOneIds].flatMap((id) => byId.get(id)?.departments ?? [])));
  const departmentsLater = uniqueSorted(systems.filter((s) => s.id && !DAY_ONE_TIERS.has(s.tier)).flatMap((s) => s.departments)).filter((d) => !departmentsDayOne.includes(d));

  const allIds = new Set(systems.filter((s) => s.id).map((s) => s.id!));
  const plays = STACK_PLAYS.map((play) => assessPlay(play, dayOneIds, allIds, byId));

  const suggestions: StackAssessment["suggestions"] = [];
  const suggest = (id: string, why: string) => {
    const spec = byId.get(id);
    if (spec && !allIds.has(id) && !suggestions.some((s) => s.id === id)) suggestions.push({ id, name: spec.name, why });
  };
  for (const play of plays) {
    if (play.status !== "missing") continue;
    for (const m of play.missing) if (m.suggest) suggest(m.suggest, `unlocks "${play.title}"`);
  }

  const plan = spinUpPlan(systems, byId);
  const enableIntegrations = uniqueSorted([...dayOneIds].filter((id) => byId.get(id)?.status === "built")).sort((a, b) => domainRank(byId.get(a)!.domain) - domainRank(byId.get(b)!.domain) || a.localeCompare(b));
  const mapped = systems.length;
  return {
    segment,
    systems,
    counts,
    dayOneCoverage: mapped === 0 ? 0 : Math.round((dayOne.length / mapped) * 100),
    departmentsDayOne,
    departmentsLater,
    plays,
    plan,
    suggestions,
    enableIntegrations,
  };
}

function assessPlay(play: StackPlay, now: ReadonlySet<string>, all: ReadonlySet<string>, byId: ReadonlyMap<string, IntegrationSpec>): AssessedPlay {
  const meets = (need: PlayNeed, ids: ReadonlySet<string>) => {
    const hits = [...ids].filter((id) => need.ids?.includes(id) || (need.domains && byId.get(id) && need.domains.includes(byId.get(id)!.domain)));
    return { ok: hits.length >= (need.min ?? 1), hits };
  };
  const nowResults = play.needs.map((n) => meets(n, now));
  const allResults = play.needs.map((n) => meets(n, all));
  const status: PlayStatus = nowResults.every((r) => r.ok) ? "ready" : allResults.every((r) => r.ok) ? "after_build" : "missing";
  const using = uniqueSorted((status === "ready" ? nowResults : allResults).flatMap((r) => r.hits));
  const missing = play.needs.filter((_, i) => !allResults[i]!.ok).map((n) => ({ label: n.label, suggest: n.suggest ?? null }));
  return { id: play.id, title: play.title, result: play.result, status, using, missing };
}

function spinUpPlan(systems: readonly AssessedSystem[], byId: ReadonlyMap<string, IntegrationSpec>): SpinUpStep[] {
  const steps: SpinUpStep[] = [];
  const routeAdded = new Set<string>();
  for (const s of systems) {
    if (s.tier === "live_checked") steps.push({ phase: "day_one", id: s.id, name: s.name, why: `Built and already run on a live account (${s.liveCheckedOn}). Collect ${describeNeeds(s.needs)}.` });
    else if (s.tier === "built") steps.push({ phase: "day_one", id: s.id, name: s.name, why: `Built and tested on a sandbox or samples; this account is its first live check, so verify synced numbers against the system. Collect ${describeNeeds(s.needs)}.` });
  }
  const exportsRoute = (route: string, because: string) => {
    if (routeAdded.has(route)) return;
    routeAdded.add(route);
    const spec = byId.get(route);
    if (spec) steps.push({ phase: "exports", id: route, name: spec.name, why: because });
  };
  for (const s of systems) {
    if (s.tier === "file_route") {
      const routes = (FALLBACK_ROUTES[s.domain!] ?? []).filter((r) => byId.get(r)?.status === "built");
      steps.push({ phase: "exports", id: s.id, name: s.name, why: `No API; schedule its exports into ${routes.map((r) => byId.get(r)!.name).join(" or ")}.` });
    } else if (s.routes.length) {
      exportsRoute(s.routes[0]!, `Carries ${s.name}'s data from its exports until a direct connector exists.`);
    }
  }
  for (const s of systems) {
    if (s.tier === "partner") steps.push({ phase: "partner_or_build", id: s.id, name: s.name, why: "Needs a vendor partnership or approval; file it under partnerships." });
    else if (s.tier === "to_build") steps.push({ phase: "partner_or_build", id: s.id, name: s.name, why: "Reachable, not built yet; add it to the connector build queue." });
    else if (s.tier === "deferred") steps.push({ phase: "partner_or_build", id: s.id, name: s.name, why: `Set aside for now${s.note ? `: ${s.note}` : "."}` });
  }
  for (const s of systems) {
    if (s.tier !== "unmapped") continue;
    const close = s.candidates.length ? ` Did they mean ${s.candidates.map((c) => byId.get(c)?.name ?? c).join(", ")}?` : "";
    steps.push({ phase: "add_to_map", id: null, name: s.name, why: `Not on the map. Find out what it is and how it can be reached, then add it to the catalog.${close}` });
  }
  return steps;
}

function describeNeeds(needs: readonly string[]): string {
  return needs.length ? needs.map((n) => `\`${n}\``).join(", ") : "nothing beyond turning it on";
}

function domainRank(domain: IntegrationDomain | null): number {
  if (!domain) return CONNECT_ORDER.length + 1;
  const i = CONNECT_ORDER.indexOf(domain);
  return i < 0 ? CONNECT_ORDER.length : i;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

// ---------------------------------------------------------------------------
// Rendering

export const TIER_LABELS: Readonly<Record<ReadinessTier, string>> = {
  live_checked: "Ready, run live",
  built: "Built, first live check",
  file_route: "Through its exports",
  partner: "Needs a partnership",
  to_build: "On the map, to build",
  deferred: "Set aside",
  unmapped: "Not on the map",
};

const PHASE_LABELS: Readonly<Record<SpinUpStep["phase"], string>> = {
  day_one: "1. Day one: connect these",
  exports: "2. Exports: bring these in by file",
  partner_or_build: "3. Needs a partnership or a connector",
  add_to_map: "4. Add to the map",
};

const PLAY_LABELS: Readonly<Record<PlayStatus, string>> = {
  ready: "Ready on day one",
  after_build: "Once a connector is built",
  missing: "Missing a system",
};

/** Settings described for the owner; the names come from the secrets manifest when given. */
export interface SettingInfo {
  name: string;
  kind: string;
  description: string;
}

export interface StackReportOptions {
  business: string;
  /** Department id to display name. */
  departmentNames?: ReadonlyMap<string, string>;
  /** Setting name to what it is, from secrets/manifest.json. */
  settings?: ReadonlyMap<string, SettingInfo>;
  /** Where the website check came from, if one ran. */
  website?: string | null;
  /** YYYY-MM-DD. */
  date: string;
}

const cell = (value: string) => value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

/** The assessment as a Markdown report for the onboarding call and the client's instance repo. */
export function renderStackReport(a: StackAssessment, o: StackReportOptions): string {
  const dept = (id: string) => o.departmentNames?.get(id) ?? id;
  const lines: string[] = [];
  const ready = a.plays.filter((p) => p.status === "ready");
  const dayOne = a.systems.filter((s) => DAY_ONE_TIERS.has(s.tier));
  lines.push(`# Stack assessment: ${o.business}`, "");
  lines.push(`Run ${o.date}${o.website ? ` · website read: ${o.website}` : ""} · segment: ${a.segment}`, "");
  lines.push("## Summary", "");
  lines.push(
    `- **${dayOne.length} of ${a.systems.length}** systems bring data on day one (${a.dayOneCoverage}%).`,
    `- **${ready.length} of ${a.plays.length}** cross-system plays work on day one${ready.length ? `: ${ready.map((p) => p.title).join("; ")}.` : "."}`,
    `- **Departments with data on day one:** ${a.departmentsDayOne.length ? a.departmentsDayOne.map(dept).join(", ") : "none yet"}.`,
  );
  if (a.departmentsLater.length) lines.push(`- **Departments that light up later:** ${a.departmentsLater.map(dept).join(", ")}.`);
  if (a.counts.unmapped) lines.push(`- **${a.counts.unmapped}** system${a.counts.unmapped === 1 ? " isn't" : "s aren't"} on the map yet.`);
  lines.push("");

  lines.push("## Systems", "", "| System | Where it stands | Feeds | Found by |", "| --- | --- | --- | --- |");
  for (const s of a.systems) {
    const found = s.source === "website" ? `website (\`${cell(s.evidence ?? "")}\`)` : s.evidence ? `named; also on website (\`${cell(s.evidence)}\`)` : "named";
    lines.push(`| ${cell(s.name)}${s.id ? ` (\`${s.id}\`)` : ""} | ${TIER_LABELS[s.tier]} | ${s.departments.map(dept).join(", ") || "—"} | ${found} |`);
  }
  lines.push("");

  lines.push("## Plays", "");
  for (const status of ["ready", "after_build", "missing"] as const) {
    const group = a.plays.filter((p) => p.status === status);
    if (!group.length) continue;
    lines.push(`### ${PLAY_LABELS[status]}`, "");
    for (const p of group) {
      const tail = status === "missing" ? ` Missing ${p.missing.map((m) => m.label + (m.suggest ? ` (add ${a.suggestions.find((s) => s.id === m.suggest)?.name ?? m.suggest})` : "")).join(" and ")}.` : ` Uses ${p.using.join(", ")}.`;
      lines.push(`- **${p.title}.** ${p.result}${tail}`);
    }
    lines.push("");
  }

  lines.push("## Spin-up plan", "");
  for (const phase of ["day_one", "exports", "partner_or_build", "add_to_map"] as const) {
    const group = a.plan.filter((s) => s.phase === phase);
    if (!group.length) continue;
    lines.push(`### ${PHASE_LABELS[phase]}`, "");
    group.forEach((s, i) => lines.push(`${i + 1}. **${s.name}**${s.id ? ` (\`${s.id}\`)` : ""}. ${s.why}`));
    lines.push("");
  }

  const needs = uniqueSorted(a.systems.flatMap((s) => s.needs));
  if (needs.length) {
    lines.push("## What to collect", "", "Secrets go straight into the instance's secret store (Railway variables). Never into chat, email or a repo.", "", "| Setting | Kind | What it is |", "| --- | --- | --- |");
    for (const n of needs) {
      const info = o.settings?.get(n);
      lines.push(`| \`${n}\` | ${info?.kind ?? "?"} | ${cell(info?.description ?? "See docs/integrations.md")} |`);
    }
    lines.push("");
  }

  if (a.suggestions.length) {
    lines.push("## Worth adding", "");
    for (const s of a.suggestions) lines.push(`- **${s.name}** (\`${s.id}\`): ${s.why}.`);
    lines.push("");
  }

  lines.push("## Instance settings draft", "", "```sh", ...instanceEnvLines(a, o.business), "```", "");
  return lines.join("\n");
}

export function organizationIdFor(business: string): string {
  const id = normalizeSystemName(business).replace(/ /g, "-").slice(0, 63).replace(/-+$/, "");
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(id) ? id : "new-store";
}

/** A first instance.env: no secrets, integrations listed in the order to turn them on. */
export function instanceEnvLines(a: StackAssessment, business: string): string[] {
  return [
    `INSTANCE_NAME=${business.replace(/[\r\n]/g, " ")}`,
    `ORGANIZATION_ID=${organizationIdFor(business)}`,
    "# Turn these on one at a time, in this order, as each one's settings are in:",
    `# ${a.enableIntegrations.join(",") || "(none yet)"}`,
    "ENABLED_INTEGRATIONS=",
    "# Empty runs every department. Departments with data on day one:",
    `# ${a.departmentsDayOne.join(",") || "(none yet)"}`,
    "ENABLED_DEPARTMENTS=",
    "SYNC_INTERVAL_MINUTES=60",
    "MIGRATE_ON_START=true",
  ];
}
