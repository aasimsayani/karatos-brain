import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import { checkCustomerRefKey } from "../custom_forms/customer.js";
import { ShopifyApiError, shopifyClient, type ShopifyClient, type ShopifyClientOptions } from "./client.js";
import {
  checkoutEvents,
  customerEvents,
  orderEvents,
  productEvents,
  type ShopifyCheckout,
  type ShopifyCustomer,
  type ShopifyEvent,
  type ShopifyOrder,
  type ShopifyProduct,
} from "./normalize.js";
import { shopifyVerify } from "./verify.js";
import { shopifyWebhookEvents, type ShopifyWebhookDelivery } from "./webhooks.js";

/**
 * Reads orders (with refunds and fulfillments), products with their variants
 * and stock, customers, and abandoned checkouts. Each stream is filtered by
 * `updated_at` and the cursor keeps the latest seen, so the cursor can always
 * resume exactly where the last batch ended.
 *
 * Abandoned checkouts need no scope beyond `read_orders`, which orders already
 * need, but Shopify also asks that the store's staff account may manage
 * abandoned checkouts and that the app has protected customer data access. An
 * app without them is answered ACCESS_DENIED: the stream is then skipped, so
 * orders, products and customers still sync.
 */

export const SHOPIFY_STREAMS = ["orders", "products", "customers", "checkouts"] as const;
export type ShopifyStream = (typeof SHOPIFY_STREAMS)[number];

/** Declared so they can be gated and audited; none runs while writes are off, and no write scope is requested. */
export const SHOPIFY_WRITES: WriteAction[] = [
  { integration: "shopify", name: "adjust_inventory", description: "Adjust a variant's available stock at a location" },
  { integration: "shopify", name: "tag_customer", description: "Add tags to a customer" },
  { integration: "shopify", name: "tag_order", description: "Add tags to an order" },
  { integration: "shopify", name: "create_draft_order", description: "Create a draft order for a customer to pay" },
  // Both change what a customer pays, so each needs a named person's approval and is capped low.
  { integration: "shopify", name: "set_variant_price", description: "Change a variant's price, such as after a move in the metal price", kind: "update", approval: "each", dailyCap: 10 },
  { integration: "shopify", name: "create_discount_code", description: "Create a single-use discount code for one customer", kind: "append", approval: "each", dailyCap: 10 },
  // Refunds, returns and exchanges move a customer's money, so each is declared to be gated and audited, needs a named
  // person's approval and is capped low. The returns desk only suggests a save; KaratOS never refunds or exchanges.
  { integration: "shopify", name: "refund_order", description: "Refund an order's returned items or an amount", kind: "update", approval: "each", dailyCap: 5 },
  { integration: "shopify", name: "create_return", description: "Open a return on an order", kind: "append", approval: "each", dailyCap: 5 },
  { integration: "shopify", name: "create_exchange", description: "Exchange an order's returned items for others", kind: "append", approval: "each", dailyCap: 5 },
  // A gift card is money the store owes, so issuing one, changing its balance or turning it off each needs a named
  // person's approval and is capped low. The gift card desk only suggests a reminder; KaratOS never touches a card, and
  // the read_gift_cards and write_gift_cards scopes aren't asked for.
  { integration: "shopify", name: "issue_gift_card", description: "Issue a new gift card", kind: "append", approval: "each", dailyCap: 5 },
  { integration: "shopify", name: "adjust_gift_card", description: "Credit or debit a gift card's balance", kind: "update", approval: "each", dailyCap: 5 },
  { integration: "shopify", name: "deactivate_gift_card", description: "Deactivate a gift card so it can't be spent", kind: "update", approval: "each", dailyCap: 5 },
];

const money = "shopMoney { amount currencyCode }";

// Page sizes keep each query's cost under Shopify's single-query limit of 1,000 points.
export const SHOPIFY_QUERIES: Record<ShopifyStream, { query: string; first: number }> = {
  orders: {
    first: 10,
    query: `query Orders($first: Int!, $after: String, $query: String) {
  orders(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt processedAt cancelledAt sourceName
      displayFinancialStatus displayFulfillmentStatus paymentGatewayNames currencyCode
      totalPriceSet { ${money} }
      customer { id }
      lineItems(first: 50) {
        pageInfo { hasNextPage }
        nodes { id sku quantity isGiftCard variant { id } originalUnitPriceSet { ${money} } totalDiscountSet { ${money} } }
      }
      transactions(first: 20) { gateway kind status amountSet { ${money} } }
      refunds(first: 10) {
        id createdAt note
        refundLineItems(first: 50) { nodes { quantity lineItem { id sku variant { id } } subtotalSet { ${money} } } }
      }
      fulfillments(first: 10) { id status createdAt updatedAt }
      customerJourneySummary {
        firstVisit { landingPage referrerUrl utmParameters { source medium campaign } }
        lastVisit { landingPage referrerUrl utmParameters { source medium campaign } }
      }
    }
  }
}`,
  },
  products: {
    first: 15,
    query: `query Products($first: Int!, $after: String, $query: String) {
  products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id title status vendor productType tags updatedAt onlineStoreUrl
      mediaCount { count }
      description(truncateAt: 40)
      variants(first: 50) { nodes { id sku price inventoryQuantity } }
    }
  }
}`,
  },
  customers: {
    first: 100,
    query: `query Customers($first: Int!, $after: String, $query: String) {
  customers(first: $first, after: $after, query: $query, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes { id displayName updatedAt emailMarketingConsent { marketingState } }
  }
}`,
  },
  // Abandoned checkouts can't be sorted by update; within one pass the filter fixes the set and ids page through it.
  // Never read: the recovery URL (it completes the purchase), email, phone or addresses.
  checkouts: {
    first: 25,
    query: `query Checkouts($first: Int!, $after: String, $query: String) {
  checkouts: abandonedCheckouts(first: $first, after: $after, query: $query, sortKey: ID) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt completedAt
      totalPriceSet { ${money} }
      customer { id }
      lineItems(first: 50) {
        pageInfo { hasNextPage }
        nodes { id sku quantity variant { id } originalUnitPriceSet { ${money} } }
      }
    }
  }
}`,
  },
};

/**
 * The customers query when customer linking is on: the email address and phone number too, read only to be
 * hashed into references. The app needs Shopify's protected customer data access to the email and phone fields.
 */
export const SHOPIFY_LINKED_CUSTOMERS_QUERY = SHOPIFY_QUERIES.customers.query.replace(
  "emailMarketingConsent { marketingState } }",
  "emailMarketingConsent { marketingState } defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }",
);

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface ShopifyCursor {
  /** The stream being read, or "done" once every stream finished. */
  stream: ShopifyStream | "done";
  /** Shopify's page cursor within that stream. */
  after: string | null;
  /**
   * Lower bound on `updated_at` per stream for this pass, fixed when the pass starts. A checkpoint written
   * before the checkouts stream existed has none for it, and that stream falls back to the history start or
   * the lookback.
   */
  since: Record<Exclude<ShopifyStream, "checkouts">, string> & { checkouts?: string };
  /** Latest `updated_at` seen per stream; the next incremental pass starts there. */
  latest: Partial<Record<ShopifyStream, string>>;
  /** Set once a pass has read customers with linking on, so customers read before it was on are read again once. */
  customersLinked?: true;
}

export interface ShopifyConnectorOptions extends ShopifyClientOptions {
  /** Years of history the first import reads. */
  historyYears?: number;
  /** How far back an incremental sync with no checkpoint looks. */
  incrementalLookbackHours?: number;
  now?: () => Date;
  /** Injected client, for tests; built from the other options otherwise. */
  client?: ShopifyClient;
  /**
   * The instance's CUSTOMER_REF_KEY, to link customers: each customer's email address and phone number are read
   * and become `contactRefs`, never kept. Off when not given.
   */
  customerKey?: string | undefined;
}

interface Page<T> {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: T[];
}

export function parseShopifyCursor(raw: string | null): ShopifyCursor | null {
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as ShopifyCursor;
  if (!parsed || typeof parsed !== "object" || !parsed.since || !(parsed.stream === "done" || SHOPIFY_STREAMS.includes(parsed.stream))) {
    throw new Error("Shopify checkpoint is not in the expected shape");
  }
  return parsed;
}

const byStream = (value: string) => Object.fromEntries(SHOPIFY_STREAMS.map((s) => [s, value])) as Record<ShopifyStream, string>;

/** Shopify's search syntax; quotes keep the timestamp one term. */
export const updatedSince = (iso: string) => `updated_at:>='${iso}'`;

export function shopifyConnector(options: ShopifyConnectorOptions): Connector {
  const client = options.client ?? shopifyClient(options);
  const now = options.now ?? (() => new Date());
  const historyYears = options.historyYears ?? 5;
  const lookbackHours = options.incrementalLookbackHours ?? 48;
  const customerKey = options.customerKey === undefined ? undefined : checkCustomerRefKey(options.customerKey);

  const linked = customerKey === undefined ? {} : { customersLinked: true as const };

  function historyStart(): string {
    const start = new Date(now());
    start.setUTCFullYear(start.getUTCFullYear() - historyYears);
    return start.toISOString();
  }

  function startPass(mode: "historical" | "incremental", previous: ShopifyCursor | null): ShopifyCursor {
    if (mode === "historical") return { stream: SHOPIFY_STREAMS[0], after: null, since: byStream(historyStart()), latest: {}, ...linked };
    const fallback = new Date(now().getTime() - lookbackHours * 3_600_000).toISOString();
    const since = Object.fromEntries(
      SHOPIFY_STREAMS.map((s) => [s, previous?.latest[s] ?? previous?.since[s] ?? fallback]),
    ) as Record<ShopifyStream, string>;
    // The first pass after linking is turned on reads every customer again, so those read before get their references.
    if (customerKey !== undefined && previous !== null && previous.customersLinked !== true) since.customers = historyStart();
    return { stream: SHOPIFY_STREAMS[0], after: null, since, latest: { ...previous?.latest }, ...linked };
  }

  async function* pages(mode: "historical" | "incremental", context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseShopifyCursor(context.cursor);
    // A finished import stays finished; incremental syncs start a new pass from where the last one got to.
    if (saved?.stream === "done" && mode === "historical") return;
    let cursor: ShopifyCursor = saved === null ? startPass(mode, null) : saved.stream === "done" ? startPass(mode, saved) : saved;

    while (cursor.stream !== "done") {
      const stream: ShopifyStream = cursor.stream;
      const { first }: { query: string; first: number } = SHOPIFY_QUERIES[stream];
      const query = stream === "customers" && customerKey !== undefined ? SHOPIFY_LINKED_CUSTOMERS_QUERY : SHOPIFY_QUERIES[stream].query;
      // A checkpoint saved before checkouts were read has no lower bound for them: an import reads its whole history.
      const since = cursor.since[stream] ?? (mode === "historical" ? historyStart() : new Date(now().getTime() - lookbackHours * 3_600_000).toISOString());
      let data: Record<ShopifyStream, Page<{ updatedAt?: string }>>;
      try {
        data = await client.query<Record<ShopifyStream, Page<{ updatedAt?: string }>>>(query, { first, after: cursor.after, query: updatedSince(since) });
      } catch (error) {
        // Without the abandoned-checkout permission or protected customer data access, the rest still syncs.
        if (stream !== "checkouts" || !(error instanceof ShopifyApiError) || error.code !== "ACCESS_DENIED") throw error;
        cursor = { ...cursor, stream: "done", after: null };
        yield { events: [], cursor: JSON.stringify(cursor) };
        continue;
      }
      const page: Page<{ updatedAt?: string }> = data[stream];
      if (!page || !Array.isArray(page.nodes)) throw new Error(`Shopify ${stream} response has no nodes`);
      const receivedAt = now().toISOString();
      const events: ShopifyEvent[] = page.nodes.flatMap((node) => {
        if (stream === "orders") return orderEvents(node as ShopifyOrder, receivedAt);
        if (stream === "products") return productEvents(node as ShopifyProduct, receivedAt);
        if (stream === "checkouts") return checkoutEvents(node as ShopifyCheckout, receivedAt);
        return customerEvents(node as ShopifyCustomer, receivedAt, customerKey);
      });

      const latest: ShopifyCursor["latest"] = { ...cursor.latest };
      for (const node of page.nodes) {
        if (node.updatedAt && (!latest[stream] || node.updatedAt > latest[stream]!)) latest[stream] = node.updatedAt;
      }
      const nextStream: ShopifyCursor["stream"] = SHOPIFY_STREAMS[SHOPIFY_STREAMS.indexOf(stream) + 1] ?? "done";
      cursor = page.pageInfo.hasNextPage && page.pageInfo.endCursor
        ? { ...cursor, after: page.pageInfo.endCursor, latest }
        : { ...cursor, stream: nextStream, after: null, latest };
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  return {
    source: "shopify",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    handleWebhook: (body) => shopifyWebhookEvents(body as ShopifyWebhookDelivery, now().toISOString(), customerKey),
    writes: SHOPIFY_WRITES,
    verify: (period) => shopifyVerify(client, period),
  };
}
