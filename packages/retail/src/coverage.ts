import { INTEGRATIONS } from "@karatos/core";

/**
 * Coverage: which of the systems that feed a figure this instance has
 * connected, and how their syncs stand, so a figure is never shown as 0 when
 * nothing that could count it is connected. Zero means "connected and synced,
 * and nothing happened"; a figure nothing feeds is null, with the systems that
 * would feed it named.
 *
 * Every report that shows a count reads its coverage from here: the lead desk,
 * the lead scorecard, sales pace, the money list, marketing return, the custom
 * deal funnel, the review desk, product performance, the appointment desk, the website funnel, the daily brief, ask and
 * the Slack agents' context. Each figure is in one of three states, written the same way
 * everywhere:
 *
 * - not connected: none of the systems that feed it is connected. Null, with
 *   the systems that would feed it ("not connected: lead forms, Quo, booking").
 * - connected, not synced yet (or its sync failed, or has gone stale): it is
 *   connected but hasn't finished a sync (null), or its last sync failed or is
 *   old, so what is shown may be behind.
 * - connected and synced: the figure stands, and 0 is a real 0.
 *
 * Worked out from what the instance already knows: ENABLED_INTEGRATIONS, the
 * connectors the sync runner schedules and skips, their last runs and
 * historical-import checkpoints, the webhook route and its delivery health,
 * and, for data sent another way (POST /v1/events), every system that has sent
 * the events a figure reads within COVERAGE_LOOKBACK_DAYS, not only the one
 * that sent the latest. Pure: the server gathers the facts. Read-only. See
 * docs/coverage.md.
 */

// ---------------------------------------------------------------------------
// Which systems feed what

/** A kind of system, by the label a person knows it by, with every connector that counts as one. */
export interface SourceGroup {
  id: SourceGroupId;
  /** How a sentence names it: "not connected: Shopify, lead forms". */
  label: string;
  integrations: readonly string[];
}

export type SourceGroupId = "store" | "website" | "stock" | "pos" | "forms" | "phone" | "booking" | "messages" | "analytics" | "ads" | "email" | "books" | "crm" | "repairs" | "custom_records" | "reviews" | "sends" | "gift_cards" | "metal_prices" | "product_details" | "on_order" | "memo" | "refiner" | "vendors";

/**
 * Every kind of system a figure can be fed by. The first connector of each is the one named when the label is a
 * product name (Shopify, Quo); any of them connected counts.
 */
export const SOURCE_GROUPS: Readonly<Record<SourceGroupId, SourceGroup>> = {
  store: { id: "store", label: "Shopify", integrations: ["shopify", "woocommerce", "bigcommerce", "wix", "squarespace", "etsy", "amazon", "ebay", "whatnot", "watchtraderhub"] },
  // Catalog gaps: the website's own store, and whatever counts the store's stock (a point of sale or an inventory system).
  website: { id: "website", label: "a website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace)", integrations: ["shopify", "woocommerce", "bigcommerce", "wix", "squarespace"] },
  stock: {
    id: "stock",
    label: "point of sale or inventory",
    integrations: ["square", "clover", "lightspeed", "lightspeed_r", "inventory_pos", "sftp_exports", "cin7", "acumatica_jewelshop", "katana", "netsuite", "business_central", "gem_logic"],
  },
  pos: { id: "pos", label: "point of sale", integrations: ["square", "clover", "lightspeed", "lightspeed_r", "inventory_pos", "sftp_exports", "cin7", "acumatica_jewelshop"] },
  forms: { id: "forms", label: "lead forms", integrations: ["custom_forms"] },
  phone: { id: "phone", label: "Quo", integrations: ["openphone", "ringcentral", "twilio"] },
  booking: { id: "booking", label: "booking", integrations: ["calendly", "acuity"] },
  messages: { id: "messages", label: "messages", integrations: ["meta", "gmail", "imap_email", "microsoft_outlook", "gorgias", "attentive"] },
  analytics: { id: "analytics", label: "Google Analytics", integrations: ["google_analytics"] },
  ads: { id: "ads", label: "ad platforms", integrations: ["google_ads", "meta_ads", "tiktok_ads", "pinterest_ads", "microsoft_ads"] },
  email: { id: "email", label: "email marketing", integrations: ["klaviyo", "mailchimp"] },
  books: { id: "books", label: "the books", integrations: ["quickbooks", "xero", "netsuite", "business_central", "bci_e_jewelry"] },
  crm: { id: "crm", label: "CRM", integrations: ["hubspot"] },
  repairs: { id: "repairs", label: "repair tickets", integrations: ["repairshopr", "inventory_pos", "custom_forms"] },
  custom_records: { id: "custom_records", label: "quotes and custom orders", integrations: ["custom_forms", "docusign", "quickbooks", "xero", "hubspot"] },
  reviews: { id: "reviews", label: "review sites", integrations: ["google_business_profile", "judgeme", "yotpo", "trustpilot", "birdeye", "yext"] },
  // Audiences' cooldown and results: the email and text tools whose records say who a campaign reached. Klaviyo's
  // campaign figures are per message, not per person, so it isn't one of them.
  sends: { id: "sends", label: "Mailchimp or Attentive (campaign sends that say who they reached)", integrations: ["mailchimp", "attentive"] },
  // The gift card desk: the store and point-of-sale systems whose records say when a gift card is sold or spent (see
  // gift-cards.ts GIFT_CARD_SYSTEMS). Wix, Etsy, Amazon, eBay, Lightspeed R-Series and the others say neither.
  gift_cards: {
    id: "gift_cards",
    label: "a store or point of sale that reports gift cards (Shopify, Square, Lightspeed X-Series, point-of-sale exports, Squarespace, WooCommerce, BigCommerce or Clover)",
    integrations: ["shopify", "square", "lightspeed", "inventory_pos", "sftp_exports", "squarespace", "woocommerce", "bigcommerce", "clover"],
  },
  // The price check's metal values: spot prices from a metal price feed.
  metal_prices: { id: "metal_prices", label: "a metal price feed (Metals-API or nFusion)", integrations: ["metals_api", "nfusion"] },
  // What each website piece is made of and what its page pairs it with: only Shopify's connector reads its metafields.
  product_details: { id: "product_details", label: "Shopify (its product detail and pairing metafields)", integrations: ["shopify"] },
  // Open to buy's on order: the stock systems whose connectors read what is on order (Cin7 Core's and NetSuite's
  // on-order counts and purchase orders).
  on_order: { id: "on_order", label: "a stock system that reads purchase orders (Cin7 Core or NetSuite)", integrations: ["cin7", "netsuite"] },
  // The memo desk: the systems whose connectors mark a piece as on memo (a point-of-sale or inventory export with a memo
  // column) or carry memo lines (supplier memo exports).
  memo: { id: "memo", label: "a point-of-sale or inventory export that marks memo pieces, or supplier memo exports", integrations: ["inventory_pos", "sftp_exports", "supplier_invoices"] },
  // The gold buying desk: refiner and scrap settlement statements. Gold purchases have no connector; sent to
  // POST /v1/events, they count as connected by the events themselves (COVERAGE_LOOKBACK_DAYS).
  refiner: { id: "refiner", label: "refiner statements", integrations: ["refiner_statements"] },

  // The vendor desk: the systems whose connectors read purchase orders (Cin7 Core, NetSuite) or supplier invoice lines.
  vendors: { id: "vendors", label: "a stock system that reads purchase orders (Cin7 Core or NetSuite), or supplier invoice exports", integrations: ["cin7", "netsuite", "supplier_invoices"] },

};

export type FeedId = "sales" | "leads" | "money_list" | "marketing" | "custom_deals" | "reviews" | "products" | "catalog" | "appointments" | "audiences" | "campaign_sends" | "returns" | "gift_cards" | "funnel" | "prices" | "metal_prices" | "product_details" | "open_to_buy" | "stock" | "on_order" | "customer_value" | "ad_spend" | "repairs" | "memo" | "gold_buying" | "vendors";

/** A set of figures and the kinds of system that feed them, with the event types they are counted from. */
export interface Feed {
  id: FeedId;
  /** What the figures are, for a sentence: "Leads: not connected: …". */
  label: string;
  groups: readonly SourceGroupId[];
  /** The event types the figures are read from, so data sent another way (POST /v1/events) still counts as connected. */
  eventTypes: readonly string[];
  /**
   * True when the figures compare two kinds of system, so every one of its groups must be connected: with any of them
   * not connected the figures are not connected, never a comparison against nothing (catalog gaps).
   */
  needsEvery?: boolean;
}

const SALE_TYPES = ["sale.completed", "sale.returned"] as const;
const LEAD_TYPES = ["forms.submission_received", "communication.message_logged", "communication.call_logged", "appointment.booked"] as const;
const CUSTOM_TYPES = ["custom_quote.sent", "custom_quote.status_changed", "custom_order.created"] as const;

export const FEEDS: Readonly<Record<FeedId, Feed>> = {
  // Orders and sales: the brief's Sales section, sales pace, and sales and pace questions.
  sales: { id: "sales", label: "Orders and sales", groups: ["store", "pos"], eventTypes: SALE_TYPES },
  // The lead desk and the lead scorecard.
  leads: { id: "leads", label: "Leads", groups: ["forms", "phone", "booking", "messages"], eventTypes: LEAD_TYPES },
  money_list: {
    id: "money_list",
    label: "Money list",
    groups: ["store", "pos", "forms", "phone", "booking", "messages", "books", "crm", "repairs", "custom_records", "analytics", "reviews", "gift_cards", "ads", "memo", "refiner", "vendors"],
    eventTypes: [...SALE_TYPES, ...LEAD_TYPES, ...CUSTOM_TYPES, "accounting.invoice_updated", "crm.deal_updated", "repair.received", "repair.ticket_updated", "order.updated", "checkout.abandoned", "review.updated", "memo.received", "gold_purchase.completed", "refining.settlement_line_imported", "purchase_order.created", "supplier_invoice.line_imported"],
  },
  marketing: {
    id: "marketing",
    label: "Marketing return",
    groups: ["ads", "store", "analytics", "email"],
    eventTypes: ["ads.campaign_reported", "sale.completed", "analytics.traffic_reported", "marketing.campaign_metrics_reported", "campaign.sent"],
  },
  // The review desk: reviews from Google and the website's review apps.
  reviews: { id: "reviews", label: "Reviews", groups: ["reviews"], eventTypes: ["review.updated"] },
  custom_deals: { id: "custom_deals", label: "Custom deals", groups: ["forms", "phone", "booking", "messages", "custom_records"], eventTypes: [...LEAD_TYPES, ...CUSTOM_TYPES] },
  products: { id: "products", label: "Online products", groups: ["analytics", "store"], eventTypes: ["analytics.product_views_reported", "sale.completed"] },
  // Catalog gaps: what the website lists against what the store's own systems count, so it needs both.
  catalog: { id: "catalog", label: "Catalog gaps", groups: ["website", "stock"], eventTypes: ["product.updated", "inventory.counted", "inventory.received"], needsEvery: true },
  // The appointment desk: bookings from Acuity Scheduling and Calendly.
  appointments: { id: "appointments", label: "Appointments", groups: ["booking"], eventTypes: ["appointment.booked", "appointment.canceled", "appointment.no_show"] },
  // Audiences: the store's customers by their sales, repairs and storefront checkouts.
  audiences: { id: "audiences", label: "Audiences", groups: ["store", "pos", "repairs"], eventTypes: [...SALE_TYPES, "repair.received", "checkout.abandoned"] },
  // Audiences' cooldown and campaign results: sends that say who they reached.
  campaign_sends: { id: "campaign_sends", label: "Campaign sends", groups: ["sends"], eventTypes: ["marketing.campaign_updated", "marketing.group_membership_seen"] },
  // The returns desk: returns and the sales they came from, from the store and the point of sale.
  returns: { id: "returns", label: "Returns", groups: ["store", "pos"], eventTypes: SALE_TYPES },
  // The gift card desk: gift cards sold and spent, from the systems that report them.
  gift_cards: { id: "gift_cards", label: "Gift cards", groups: ["gift_cards"], eventTypes: ["sale.completed"] },
  // The website funnel: sessions, product views and adds to cart from Google Analytics; checkouts started and purchases
  // from the website store (or Google Analytics). Each step says which of the two it is missing.
  funnel: { id: "funnel", label: "Website funnel", groups: ["analytics", "website"], eventTypes: ["analytics.funnel_reported", "checkout.abandoned", "sale.completed"] },
  // The price check: the pieces for sale and their prices, from the website store or the store's own stock system.
  prices: { id: "prices", label: "Price check", groups: ["store", "stock"], eventTypes: ["product.updated", "inventory.received"] },
  // The price check's metal values: spot prices.
  metal_prices: { id: "metal_prices", label: "Metal prices", groups: ["metal_prices"], eventTypes: ["metal.price_updated"] },
  // The price check's pieces made known by the website's details, and pairings' pages that already show a partner:
  // Shopify's metafields, read only by its connector. No event type: a product record sent another way carries none.
  product_details: { id: "product_details", label: "Website product details", groups: ["product_details"], eventTypes: [] },
  // Open to buy: last year's sales by category, from the store and the point of sale.
  open_to_buy: { id: "open_to_buy", label: "Open to buy", groups: ["store", "pos"], eventTypes: ["sale.completed"] },
  // Open to buy's beginning inventory, weeks of supply, sell-through and aged stock: what the store has on hand.
  stock: { id: "stock", label: "Stock on hand", groups: ["stock", "website"], eventTypes: ["inventory.counted", "inventory.received", "product.updated"] },
  // Open to buy's on order: on-order counts and purchase orders.
  on_order: { id: "on_order", label: "On order", groups: ["on_order"], eventTypes: ["purchase_order.created", "accounting.purchase_order_updated"] },
  // Customer value: each customer's orders over time, from the store and the point of sale.
  customer_value: { id: "customer_value", label: "Customer value", groups: ["store", "pos"], eventTypes: ["sale.completed"] },
  // Customer value's cost per new customer and value-to-cost: what the ad connectors report spending.
  ad_spend: { id: "ad_spend", label: "Ad spend", groups: ["ads"], eventTypes: ["ads.campaign_reported"] },
  // The repair desk: repair tickets from RepairShopr, point-of-sale exports and repair forms (or POST /v1/events).
  repairs: { id: "repairs", label: "Repair desk", groups: ["repairs"], eventTypes: ["repair.received", "repair.ticket_updated"] },
  // The memo desk: pieces received on memo and memo lines, from the systems that mark them (or POST /v1/events).
  memo: { id: "memo", label: "Memo stock", groups: ["memo"], eventTypes: ["inventory.received", "memo.received"] },
  // The gold buying desk: purchases from the public (POST /v1/events) and refiner settlement lines.
  gold_buying: { id: "gold_buying", label: "Gold buying", groups: ["refiner"], eventTypes: ["gold_purchase.completed", "refining.settlement_line_imported"] },

  // The vendor desk: purchase orders and supplier invoice lines, from the systems that read them (or POST /v1/events).
  vendors: { id: "vendors", label: "Vendor desk", groups: ["vendors"], eventTypes: ["purchase_order.created", "accounting.purchase_order_updated", "supplier_invoice.line_imported"] },

};

export const FEED_IDS = Object.keys(FEEDS) as FeedId[];

/** Hours after the last successful sync before a connector's figures may be behind: the readiness report's stale sync rule. */
export const COVERAGE_STALE_HOURS = 24;
/** Days without an accepted webhook before a webhook-only source has gone quiet: the readiness report's quiet rule. */
export const COVERAGE_WEBHOOK_QUIET_DAYS = 7;
/**
 * COVERAGE_LOOKBACK_DAYS: how far back a record sent another way (POST /v1/events, an import) keeps its system
 * connected. A system whose newest record of a feed's kinds is older than this counts as not connected for that feed,
 * and the not-connected words say so.
 */
export const COVERAGE_LOOKBACK_DAYS = 90;
export const COVERAGE_LOOKBACK_DAYS_RANGE = { min: 7, max: 730 } as const;

// ---------------------------------------------------------------------------
// Facts and states

/** How one connected system stands, or that it isn't connected. */
export type SourceState = "not_connected" | "not_synced" | "sync_failed" | "stale" | "synced";

/** What the server knows about the instance's systems. Names and times only, never a setting's value. */
export interface CoverageFacts {
  /** When it was worked out. */
  now: string;
  /** ENABLED_INTEGRATIONS. */
  enabled: readonly string[];
  /** Connectors the sync runner schedules: turned on, with their settings. */
  scheduled: readonly string[];
  /** Turned on but not syncing, with why. */
  skipped: readonly { id: string; reason: string }[];
  /** Integrations whose webhooks the route takes. */
  webhooks: readonly string[];
  /** Each scheduled connector's last finished run since the instance started. */
  runs: readonly { id: string; outcome: "succeeded" | "failed"; finishedAt: string; error?: string }[];
  /** When each scheduled connector's historical import finished, from its checkpoint, or null when it hasn't. */
  imported: Readonly<Record<string, string | null>>;
  /** When each webhook integration's last delivery was accepted. Absent: not kept, so webhooks count as receiving. */
  webhookHealth?: readonly { integration: string; lastAcceptedAt: string | null }[] | null;
  /** SYNC_INTERVAL_MINUTES: a sync older than twice this (and COVERAGE_STALE_HOURS) is stale. */
  syncIntervalMinutes?: number;
  /**
   * Every system that has sent the events each feed reads, with its newest one's time, for data that came in without
   * a connector. Each one whose newest is within the lookback counts as connected, however many there are.
   */
  seen?: Partial<Record<FeedId, readonly { source: string; lastAt: string }[]>>;
  /** COVERAGE_LOOKBACK_DAYS. Absent: COVERAGE_LOOKBACK_DAYS. */
  lookbackDays?: number;
  /** The latest event a feed reads, as earlier readers gave it: counted the same way as one more `seen` system. */
  latest?: Partial<Record<FeedId, { source: string; occurredAt: string } | null>>;
}

/** A system that once sent a feed's records another way, and has sent none within the lookback: not connected. */
export interface SilentSource {
  id: string;
  name: string;
  /** When its newest record of the feed's kinds occurred. */
  lastAt: string;
}

/** One system a figure reads from, connected some way. */
export interface CoverageSource {
  id: string;
  name: string;
  state: Exclude<SourceState, "not_connected">;
  /** How it brings data in: a scheduled sync, the webhook route only, or events sent to the instance. */
  via: "sync" | "webhooks" | "events";
  /** Whether it has ever brought data in: a finished import, an accepted delivery or an event. */
  everSynced: boolean;
  /** When it last synced or delivered, when known. */
  lastAt: string | null;
  /** How it stands, in words. */
  detail: string;
}

/** A kind of system that would feed a figure and isn't connected. */
export interface NotConnected {
  group: SourceGroupId;
  label: string;
  /** Any of these connected would feed it. */
  integrations: string[];
}

/** How one set of figures is covered. */
export interface FeedCoverage {
  feed: FeedId;
  label: string;
  /**
   * not_connected: nothing that feeds it is connected. not_synced: connected, but no sync has finished. sync_failed:
   * the last sync failed. stale: the last sync or delivery is old. synced: connected and synced, so 0 is a real 0.
   */
  state: SourceState;
  /** Whether the figures stand: false when not connected or nothing connected has ever synced, so they are null. */
  shown: boolean;
  /** The systems that feed it and are connected. */
  connected: CoverageSource[];
  /** The kinds of system that would feed it and aren't connected, the same list `missing` names. */
  notConnected: NotConnected[];
  /**
   * The sentences a report's `missing` list carries for it: each kind of system not connected, and each connected one
   * not synced, failed or stale. Empty when everything that feeds it is connected and synced.
   */
  missing: string[];
  /** In words, the way the brief, ask and the agents say it. */
  text: string;
  /** Systems that sent its records another way but none within the lookback, so they count as not connected. */
  silent?: SilentSource[];
  /** The lookback, in days, a record sent another way keeps its system connected for. */
  lookbackDays?: number;
}

export interface InstanceCoverage {
  generatedAt: string;
  feeds: Record<FeedId, FeedCoverage>;
  /** Every feed's line, for the agents' snapshot. */
  text: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const nameOf = (id: string) => INTEGRATIONS.find((i) => i.id === id)?.name ?? id;
const list = (items: readonly string[]) => items.join(", ");

function ago(at: string, now: number): string {
  const hours = Math.floor((now - Date.parse(at)) / HOUR_MS);
  if (hours < 1) return "within the hour";
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

/** How one turned-on integration stands, or null when it isn't connected. */
export function sourceStatus(id: string, facts: CoverageFacts): CoverageSource | null {
  if (!facts.enabled.includes(id)) return null;
  const now = Date.parse(facts.now);
  const name = nameOf(id);
  if (facts.scheduled.includes(id)) {
    const run = facts.runs.find((r) => r.id === id);
    const importedAt = facts.imported[id] ?? null;
    const staleHours = Math.max(COVERAGE_STALE_HOURS, (2 * (facts.syncIntervalMinutes ?? 0)) / 60);
    if (run?.outcome === "failed") {
      const why = run.error ? `: ${run.error.slice(0, 120)}` : "";
      return importedAt
        ? { id, name, state: "sync_failed", via: "sync", everSynced: true, lastAt: run.finishedAt, detail: `${name}'s last sync failed ${ago(run.finishedAt, now)}${why}, so its figures may be behind` }
        : { id, name, state: "sync_failed", via: "sync", everSynced: false, lastAt: run.finishedAt, detail: `${name} is connected, but its first sync failed ${ago(run.finishedAt, now)}${why}, so there are no figures from it yet` };
    }
    if (run) {
      if (now - Date.parse(run.finishedAt) > staleHours * HOUR_MS) {
        return { id, name, state: "stale", via: "sync", everSynced: true, lastAt: run.finishedAt, detail: `${name} last synced ${ago(run.finishedAt, now)}, more than ${staleHours} hours ago, so its figures may be behind` };
      }
      return { id, name, state: "synced", via: "sync", everSynced: true, lastAt: run.finishedAt, detail: `${name} synced ${ago(run.finishedAt, now)}` };
    }
    // No run since the instance started: an import that finished before a restart still counts.
    if (importedAt) return { id, name, state: "synced", via: "sync", everSynced: true, lastAt: importedAt, detail: `${name} is connected and has synced; its first sync since the restart is under way` };
    return { id, name, state: "not_synced", via: "sync", everSynced: false, lastAt: null, detail: `${name} is connected, but hasn't finished a sync yet, so there are no figures from it yet` };
  }
  if (facts.webhooks.includes(id)) {
    if (facts.webhookHealth === undefined || facts.webhookHealth === null) {
      return { id, name, state: "synced", via: "webhooks", everSynced: true, lastAt: null, detail: `${name} sends its records to the webhook route` };
    }
    const at = facts.webhookHealth.find((h) => h.integration === id)?.lastAcceptedAt ?? null;
    if (!at) return { id, name, state: "not_synced", via: "webhooks", everSynced: false, lastAt: null, detail: `${name} is connected, but no delivery from it has been accepted yet, so there are no figures from it yet` };
    if (now - Date.parse(at) > COVERAGE_WEBHOOK_QUIET_DAYS * 24 * HOUR_MS) {
      return { id, name, state: "stale", via: "webhooks", everSynced: true, lastAt: at, detail: `no ${name} delivery has been accepted for more than ${COVERAGE_WEBHOOK_QUIET_DAYS} days (the last was ${ago(at, now)}), so its webhook may not be registered and its figures may be behind` };
    }
    return { id, name, state: "synced", via: "webhooks", everSynced: true, lastAt: at, detail: `${name}'s last delivery was accepted ${ago(at, now)}` };
  }
  // Turned on, but neither syncing nor taking webhooks: not connected.
  return null;
}

/** Best first: the state a set of figures takes from the systems that feed it. */
const RANK: Record<CoverageSource["state"], number> = { synced: 0, stale: 1, sync_failed: 2, not_synced: 3 };

/**
 * Every system that has sent a feed's records another way, each once with its newest time: the reader's `seen` list
 * and an earlier reader's `latest`.
 */
function sentAnotherWay(feedId: FeedId, facts: CoverageFacts): { source: string; lastAt: string }[] {
  const newest = new Map<string, string>();
  const latest = facts.latest?.[feedId];
  for (const s of [...(facts.seen?.[feedId] ?? []), ...(latest ? [{ source: latest.source, lastAt: latest.occurredAt }] : [])]) {
    const at = newest.get(s.source);
    if (at === undefined || Date.parse(s.lastAt) > Date.parse(at)) newest.set(s.source, s.lastAt);
  }
  return [...newest].map(([source, lastAt]) => ({ source, lastAt })).sort((a, b) => a.source.localeCompare(b.source));
}

/** How one set of figures is covered by the instance's systems. */
export function feedCoverage(feedId: FeedId, facts: CoverageFacts): FeedCoverage {
  const feed = FEEDS[feedId];
  const ids = [...new Set(feed.groups.flatMap((g) => SOURCE_GROUPS[g].integrations))];
  const connected = ids.flatMap((id) => {
    const s = sourceStatus(id, facts);
    return s ? [s] : [];
  });
  const has = new Set(connected.map((s) => s.id));
  // Data that came in another way (POST /v1/events, an import) from systems no connector here syncs: every one that
  // sent within the lookback counts, not only the latest. A connector that syncs here is judged by its syncs.
  const lookbackDays = facts.lookbackDays ?? COVERAGE_LOOKBACK_DAYS;
  const cutoff = Date.parse(facts.now) - lookbackDays * DAY_MS;
  const silent: SilentSource[] = [];
  for (const s of sentAnotherWay(feedId, facts)) {
    if (has.has(s.source)) continue;
    if (Date.parse(s.lastAt) < cutoff) {
      silent.push({ id: s.source, name: nameOf(s.source), lastAt: s.lastAt });
      continue;
    }
    connected.push({ id: s.source, name: nameOf(s.source), state: "synced", via: "events", everSynced: true, lastAt: s.lastAt, detail: `records from ${nameOf(s.source)} have come into the instance` });
    has.add(s.source);
  }
  const notConnected: NotConnected[] = feed.groups
    .filter((g) => !SOURCE_GROUPS[g].integrations.some((id) => has.has(id)))
    .map((g) => ({ group: g, label: SOURCE_GROUPS[g].label, integrations: [...SOURCE_GROUPS[g].integrations] }));
  connected.sort((a, b) => RANK[a.state] - RANK[b.state] || a.id.localeCompare(b.id));
  const best = connected[0];
  // A comparison of two kinds of system with one of them missing is not connected, whatever the other has.
  const lacking = feed.needsEvery === true && notConnected.length > 0;
  const state: SourceState = best && !lacking ? best.state : "not_connected";
  const shown = !lacking && connected.some((s) => s.everSynced);
  // The silent systems worth naming: those of a kind that isn't connected, or of no kind this feed names when nothing is.
  const named = silent.filter((s) => {
    const groups = feed.groups.filter((g) => (SOURCE_GROUPS[g].integrations as readonly string[]).includes(s.id));
    return groups.length ? groups.some((g) => notConnected.some((n) => n.group === g)) : state === "not_connected";
  });
  const quiet = { silent: named, lookbackDays };
  const text = lacking && connected.length ? lackingText(feed.label, connected, notConnected, quiet) : coverageText(feed.label, state, connected, notConnected, quiet);
  return { feed: feedId, label: feed.label, state, shown, connected, notConnected, missing: coverageMissing({ connected, notConnected, silent: named, lookbackDays }), text, silent: named, lookbackDays };
}

interface Quiet {
  silent: readonly SilentSource[];
  lookbackDays: number;
}

/**
 * The lookback in words, for a not-connected line: each system that has gone silent by name, or the rule when none
 * has (and `always`). "Square's newest records are from 2026-08-31, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so
 * it counts as not connected."
 */
export function lookbackText(quiet: { silent?: readonly SilentSource[] | undefined; lookbackDays?: number | undefined }, always = true): string {
  const days = quiet.lookbackDays ?? COVERAGE_LOOKBACK_DAYS;
  const silent = quiet.silent ?? [];
  if (silent.length) return silent.map((s) => `${s.name}${s.name.endsWith("s") ? "'" : "'s"} newest records are from ${s.lastAt.slice(0, 10)}, more than ${days} days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.`).join(" ");
  return always ? `A system that has sent nothing for it in the last ${days} days counts as not connected.` : "";
}

/** "not connected: Shopify, point of sale": the systems that would feed a figure. */
export function notConnectedText(notConnected: readonly NotConnected[]): string {
  return `not connected: ${list(notConnected.map((n) => n.label))}`;
}

/** A comparison with one side connected and the other not: which is missing, and that the connected side alone can't say. */
function lackingText(label: string, connected: readonly CoverageSource[], notConnected: readonly NotConnected[], quiet: Quiet): string {
  const names = connected.map((s) => s.name);
  const who = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? "");
  return `${label}: ${notConnectedText(notConnected)}. No figure is shown, not 0: it compares one kind of system with another, and ${who} alone can't say. ${lookbackText(quiet)}`;
}

function coverageText(label: string, state: SourceState, connected: readonly CoverageSource[], notConnected: readonly NotConnected[], quiet: Quiet): string {
  if (state === "not_connected") return `${label}: ${notConnectedText(notConnected)}. No figure is shown, not 0: nothing that would count it is connected. ${lookbackText(quiet)}`;
  const silent = lookbackText(quiet, false);
  const also = notConnected.length ? ` Also ${notConnectedText(notConnected)}.${silent ? ` ${silent}` : ""}` : "";
  const synced = connected.filter((s) => s.state === "synced");
  const problems = connected.filter((s) => s.state !== "synced").map((s) => s.detail);
  if (state === "synced") {
    const issues = problems.length ? ` ${problems.map((p) => `${p[0]!.toUpperCase()}${p.slice(1)}.`).join(" ")}` : "";
    return `${label}: connected and synced (${list(synced.map((s) => s.name))}), so a 0 is a real 0.${issues}${also}`;
  }
  const first = problems[0]!;
  const rest = problems.slice(1).map((p) => ` ${p[0]!.toUpperCase()}${p.slice(1)}.`).join("");
  const shown = connected.some((s) => s.everSynced);
  return `${label}: ${state === "not_synced" ? "connected, not synced yet" : state === "sync_failed" ? "connected, last sync failed" : "connected, sync stale"}: ${first}${shown ? "" : ". No figure is shown, not 0"}.${rest}${also}`;
}

/** Every feed's coverage, and the snapshot the agents get. */
export function instanceCoverage(facts: CoverageFacts): InstanceCoverage {
  const feeds = Object.fromEntries(FEED_IDS.map((id) => [id, feedCoverage(id, facts)])) as Record<FeedId, FeedCoverage>;
  return { generatedAt: facts.now, feeds, text: coverageSnapshot(feeds) };
}

/**
 * The lines the Slack agents get before anything else: which figures can be counted and which can't, so an agent
 * never reads "nothing came in" where nothing is connected.
 */
export function coverageSnapshot(feeds: Readonly<Record<FeedId, FeedCoverage>>): string {
  return [
    "What is connected, from this instance's settings and sync runs (a figure that is not connected is unknown, never 0; don't treat it as a problem with the store's sales or leads):",
    ...FEED_IDS.map((id) => `- ${feeds[id].text}`),
  ].join("\n");
}

/**
 * The sentences a report's `missing` list carries for its coverage: the kinds of system not connected, and any
 * connected one not synced, failed or stale. The same pattern marketing return and product performance already use.
 */
export function coverageMissing(coverage: Pick<FeedCoverage, "connected" | "notConnected" | "silent" | "lookbackDays">): string[] {
  const out: string[] = [];
  const silent = lookbackText(coverage, false);
  if (coverage.notConnected.length) out.push(`${capital(notConnectedText(coverage.notConnected))}: connect one to see its figures here; until then they are unknown, not 0.${silent ? ` ${silent}` : ""}`);
  for (const s of coverage.connected) if (s.state !== "synced") out.push(`${capital(s.detail)}.`);
  return out;
}

const capital = (s: string) => `${s[0]!.toUpperCase()}${s.slice(1)}`;

// ---------------------------------------------------------------------------
// Withholding figures

/** A report with its figures withheld: every number in it may be null. */
export type Withheld<T> = T extends number
  ? number | null
  : T extends readonly (infer U)[]
    ? Withheld<U>[]
    : T extends object
      ? { [K in keyof T]: Withheld<T[K]> }
      : T;

/**
 * Keys whose values are settings, not figures: kept as they are when a report's figures are withheld.
 */
export const COVERAGE_KEEP_KEYS: ReadonlySet<string> = new Set([
  "settings",
  "rates",
  "replyTargetHours",
  "quietDays",
  "minimumSample",
  "minimumMedianSample",
  "days",
  "lookbackDays",
  "coverDays",
  "noSalesDays",
]);

/**
 * The report with every figure withheld: each number becomes null, except settings (COVERAGE_KEEP_KEYS), so a
 * figure nothing could count is never read as 0. Lists and words stay as they are.
 */
export function withhold<T>(report: T, keep: ReadonlySet<string> = COVERAGE_KEEP_KEYS): Withheld<T> {
  const walk = (value: unknown): unknown => {
    if (typeof value === "number") return null;
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = keep.has(k) ? v : walk(v);
      return out;
    }
    return value;
  };
  return walk(report) as Withheld<T>;
}

/**
 * Which kinds of system feed each money list source, so a source none of them is connected for shows null, not 0.
 * Sources not listed (occasions, appraisals) are fed by records sent to the instance and stand as worked out.
 */
export const MONEY_SOURCE_GROUPS: Readonly<Record<string, readonly SourceGroupId[]>> = {
  lead_reply: ["forms", "phone", "booking", "messages"],
  lead_follow_up: ["forms", "phone", "booking", "messages"],
  abandoned_checkout: ["store"],
  unpaid_order: ["store"],
  lapsed_customer: ["store", "pos"],
  repair_ready: ["repairs"],
  custom_order_ready: ["custom_records"],
  invoice_due: ["books"],
  purchase_anniversary: ["store", "pos"],
  back_in_stock: ["store", "pos"],
  deal_closing: ["crm"],
  quote_follow_up: ["custom_records"],
  quote_expiring: ["custom_records"],
  deposit_due: ["custom_records"],
  custom_lead_no_quote: ["forms", "phone", "booking", "messages"],
  review_ask: ["store", "pos"],
  review_reply: ["reviews"],
  product_push: ["analytics", "store"],
  product_restock: ["analytics", "store"],
  catalog_unlisted: ["store", "pos"],
  catalog_sold_out_online: ["store", "pos"],
  consult_rebook: ["booking"],
  consult_follow_up: ["booking"],
  audience_campaign: ["store", "pos"],
  season_prep: ["store", "pos"],
  // Pairings: what sells together and next, from the store's own sales.
  pairing: ["store", "pos"],
  // The website funnel: Google Analytics' sessions and the website store's checkouts and orders.
  funnel_fix: ["analytics", "store"],
  // The price check: pieces for sale and their prices, from the website store or the stock system.
  price_fix: ["store", "pos"],
  // Open to buy: reorders from the store's own sales, and aged stock from what it has on hand.
  otb_reorder: ["store", "pos"],
  aged_stock: ["store", "pos"],
  return_save: ["store", "pos"],
  return_hotspot: ["store", "pos"],
  gift_card_nudge: ["gift_cards"],
  // Customer value: a channel's customers from the store's own sales, and its spend from the ad connectors.
  channel_value: ["ads", "store"],
  // The repair desk: repair tickets, from RepairShopr, point-of-sale exports and repair forms.
  repair_pickup: ["repairs"],
  repair_late: ["repairs"],
  // The memo desk: pieces on memo, from the systems that mark them.
  memo_action: ["memo"],
  // The gold buying desk: metal past the hold, followed by a refiner's settlement.
  gold_send: ["refiner"],

  // The vendor desk: purchase orders and supplier invoice lines.
  vendor_action: ["vendors"],

};

/**
 * Money list sources that compare two kinds of system, so they are null when any one of their groups isn't connected,
 * not only when all of them aren't.
 */
/**
 * Which kinds of system feed each audience segment, so a segment none of them is connected for shows null, not 0.
 * Occasions are fed by records sent to the instance and stand as worked out.
 */
export const AUDIENCE_SEGMENT_GROUPS: Readonly<Record<string, readonly SourceGroupId[]>> = {
  lapsed_best_customers: ["store", "pos"],
  bridal_follow_on: ["store", "pos"],
  anniversaries_next_30_days: ["store", "pos"],
  back_in_stock_wish_lists: ["store", "pos"],
  viewed_not_bought: ["website"],
  repair_never_bought: ["repairs"],
  second_purchase: ["store", "pos"],
  ready_for_next_piece: ["store", "pos"],
  gift_card_holders_yet_to_visit: ["gift_cards"],
};

export const MONEY_SOURCE_NEEDS_EVERY: ReadonlySet<string> = new Set(["catalog_unlisted", "catalog_sold_out_online", "channel_value"]);

/** The status a report takes when its figures are withheld. */
export const withheldStatus = (coverage: FeedCoverage): "not_connected" | "not_synced" => (coverage.state === "not_connected" ? "not_connected" : "not_synced");
