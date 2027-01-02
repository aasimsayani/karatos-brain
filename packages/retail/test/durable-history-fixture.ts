/**
 * A store's history for the durable history harness: a year and a half of
 * sales across Shopify, Square and Wix with where each online visit came
 * from, returns, the catalog and its stock readings, unpaid orders on every
 * storefront and marketplace sales pace knows, abandoned checkouts, product
 * views, CRM deals, ad rows with revisions, analytics rows, email campaigns,
 * repairs, bench jobs, payouts, custom quotes and orders, messages and calls,
 * reviews, help desk tickets, refunds, bookings and memo stock. Generated
 * from a fixed seed so every run is the same. Every name, id and reference is
 * made up.
 */

/** Friday 2026-12-18, 10:00 in New York. */
export const NOW = "2026-12-18T15:00:00.000Z";
export const ORG = "example-jewelers";
export const TZ = "America/New_York";
const DAY = 86_400_000;

export interface FixtureEvent {
  source: string;
  type: string;
  occurredAt: string;
  receivedAt: string;
  payload: Record<string, unknown>;
}

const localDay = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

export function storeHistory(now: string = NOW): FixtureEvent[] {
  const NOW_MS = Date.parse(now);
  const TODAY = localDay(NOW_MS);
  const ago = (days: number) => new Date(NOW_MS - days * DAY).toISOString();
  let seed = 20261218;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const events: FixtureEvent[] = [];
  const push = (source: string, type: string, occurredAt: string, payload: Record<string, unknown>, receivedAt = occurredAt) => events.push({ source, type, occurredAt, receivedAt, payload });

  // ---------------------------------------------------------------------------
  // Sales: most days for 130 days, a week a year back, and a lapsed best customer's purchases.
  const SKUS = ["RING-1", "BAND-2", "PEND-3", "EAR-4", "CHAIN-5"];
  const CUSTOMERS = Array.from({ length: 14 }, (_, i) => `shopify:customer:c${i + 1}`);
  const ATTRIBUTION: (Record<string, string> | null)[] = [
    { utmSource: "google", utmMedium: "cpc", utmCampaign: "holiday-rings" },
    { clickId: "gclid", landingPath: "/products/ring" },
    { utmSource: "facebook", utmMedium: "paid_social", utmCampaign: "gift-guide" },
    { referrerHost: "pinterest.com" },
    { landingPath: "/" },
    { sourceName: "typein" },
    { utmSource: "klaviyo", utmMedium: "email", utmCampaign: "december-drop" },
    { clickId: "ttclid" },
    { referrerHost: "google.com" },
    { clickId: "fbclid" },
    null,
  ];
  let saleN = 0;
  const sale = (at: string, source: string, channel: string, customer: string | null, lines: { sku: string; quantity: number; unitPriceCents: number; discountCents: number }[], attribution: Record<string, string> | null = null, saleId?: string) => {
    saleN++;
    const totalCents = lines.reduce((n, l) => n + l.unitPriceCents * l.quantity - l.discountCents, 0);
    push(source, "sale.completed", at, {
      saleId: saleId ?? `${source}:order:${1000 + saleN}`,
      ...(customer ? { customerId: customer } : {}),
      channel,
      lines,
      totalCents,
      payments: [{ method: channel === "store" ? pick(["card", "cash"] as const) : "card", amountCents: totalCents }],
      ...(channel === "store" ? { salespersonId: "staff:7" } : {}),
      ...(attribution ? { attribution } : {}),
    });
    return saleId ?? `${source}:order:${1000 + saleN}`;
  };
  const someLines = () =>
    Array.from({ length: 1 + Math.floor(rand() * 2) }, () => {
      const unit = 10_000 + Math.floor(rand() * 40) * 2_500;
      const quantity = 1 + Math.floor(rand() * 2);
      return { sku: pick(SKUS), quantity, unitPriceCents: unit, discountCents: rand() < 0.2 ? 1_500 : 0 };
    });
  for (let d = 130; d >= 0; d--) {
    const day = addDays(TODAY, -d);
    const online = d === 0 ? 1 : Math.floor(rand() * 4);
    for (let i = 0; i < online; i++) {
      const hour = 13 + Math.floor(rand() * 10);
      const at = new Date(Date.parse(`${day}T${String(hour).padStart(2, "0")}:15:00.000Z`)).toISOString();
      if (Date.parse(at) >= NOW_MS) continue;
      sale(at, "shopify", "online", rand() < 0.75 ? pick(CUSTOMERS) : null, someLines(), pick(ATTRIBUTION));
    }
    if (rand() < 0.6) sale(`${day}T16:30:00.000Z`, "square", "store", rand() < 0.5 ? pick(CUSTOMERS) : null, someLines());
    if (rand() < 0.15) sale(`${day}T18:45:00.000Z`, "wix", "online", null, someLines(), { utmSource: "instagram", utmMedium: "social" });
  }
  // The same week a year back, for last year's figures.
  for (let d = 368; d >= 360; d--) sale(`${addDays(TODAY, -d)}T17:00:00.000Z`, "shopify", "online", pick(CUSTOMERS), someLines(), pick(ATTRIBUTION));
  // A best customer, $7,500 over two orders, the last 400 days ago: lapsed.
  sale(ago(500), "shopify", "online", "shopify:customer:vip", [{ sku: "RING-1", quantity: 1, unitPriceCents: 300_000, discountCents: 0 }]);
  sale(ago(400), "square", "store", "shopify:customer:vip", [{ sku: "CHAIN-5", quantity: 1, unitPriceCents: 450_000, discountCents: 0 }]);
  // An engagement ring bought a year ago, ten days from now: a purchase anniversary, if the catalog still says it is bridal.
  const anniversary = addDays(TODAY, 10);
  sale(`${Number(anniversary.slice(0, 4)) - 1}${anniversary.slice(4)}T17:00:00.000Z`, "shopify", "online", "shopify:customer:hal", [{ sku: "ENG-1", quantity: 1, unitPriceCents: 500_000, discountCents: 0 }]);
  const anniversary2 = addDays(TODAY, 12);
  sale(`${Number(anniversary2.slice(0, 4)) - 1}${anniversary2.slice(4)}T17:00:00.000Z`, "shopify", "online", "shopify:customer:ivo", [{ sku: "WB-7", quantity: 1, unitPriceCents: 150_000, discountCents: 0 }]);
  // A pending order since paid: it came back on its own.
  const paidLater = sale(ago(2), "shopify", "online", "shopify:customer:c3", [{ sku: "BAND-2", quantity: 1, unitPriceCents: 60_000, discountCents: 0 }], null, "shopify:order:9001");

  // Returns.
  for (const d of [80, 45, 20, 10, 3]) {
    push("shopify", "sale.returned", ago(d), { saleId: `shopify:order:${1000 + d}`, returnId: `shopify:return:${d}`, lines: [{ sku: pick(SKUS), quantity: 1, refundCents: 5_000 + d * 100 }], reason: "Customer changed their mind" });
  }

  // ---------------------------------------------------------------------------
  // The catalog and stock: titles, bridal tags, prices and stock readings, most of them past any retention window.
  const product = (d: number, id: string, title: string, extra: Record<string, unknown>, variants: { sku: string; variantId?: string; priceCents: number; inventoryQuantity: number }[]) =>
    push("shopify", "product.updated", ago(d), { productId: `shopify:product:${id}`, title, vendor: "Example Supply", ...extra, variants: variants.map((v) => ({ ...v, barcode: `BC-${v.sku}` })) });
  // Bridal by its tags alone, and another by its product type alone.
  product(300, "eng", "Oval Ring", { productType: "Rings", tags: ["bridal", "oval"] }, [{ sku: "ENG-1", priceCents: 500_000, inventoryQuantity: 2 }]);
  product(100, "eng", "Oval Ring", { productType: "Rings", tags: ["bridal", "oval"] }, [{ sku: "ENG-1", priceCents: 500_000, inventoryQuantity: 1 }]);
  product(250, "classic", "Classic Band", { productType: "Wedding Bands", tags: [] }, [{ sku: "WB-7", priceCents: 150_000, inventoryQuantity: 3 }]);
  product(120, "ring", "Stacking Ring", { productType: "Rings", tags: [] }, [{ sku: "RING-1", variantId: "shopify:variant:4401", priceCents: 30_000, inventoryQuantity: 9 }, { sku: "RING-1-S", variantId: "shopify:variant:4402", priceCents: 30_000, inventoryQuantity: 4 }]);
  product(60, "pend", "Pearl Pendant", { productType: "Necklaces", tags: ["pearl"] }, [{ sku: "PEND-3", priceCents: 90_000, inventoryQuantity: 0 }]);
  product(9, "pend", "Pearl Pendant", { productType: "Necklaces", tags: ["pearl"] }, [{ sku: "PEND-3", priceCents: 90_000, inventoryQuantity: 3 }]);
  // Taken off the storefront: product performance doesn't call it dead weight online.
  product(200, "slow", "Vintage Brooch", { productType: "Brooches", tags: [], status: "ARCHIVED" }, [{ sku: "BROOCH-9", priceCents: 120_000, inventoryQuantity: 4 }]);
  product(40, "band", "Wedding Band", { productType: "Bands", tags: ["wedding"] }, [{ sku: "BAND-2", priceCents: 60_000, inventoryQuantity: 1 }]);
  push("manual", "wishlist.item_added", ago(50), { customerId: "shopify:customer:c5", sku: "PEND-3" });
  push("inventory_pos", "inventory.counted", ago(50), { sku: "EAR-4", title: "Diamond Studs", onHand: 6, location: "front case" });
  // A watch known only from the count and a receipt, long unsold: its title from the count, its price from the receipt.
  push("inventory_pos", "inventory.received", ago(310), { sku: "WATCH-6", title: "Steel Watch", category: "watch", costCents: 90_000, retailPriceCents: 210_000, quantity: 2 });
  push("inventory_pos", "inventory.counted", ago(300), { sku: "WATCH-6", title: "Steel Watch, Gift Box", onHand: 2 });
  push("inventory_pos", "inventory.counted", ago(290), { sku: "GEM-8", title: "Loose Sapphire", onHand: 1 });
  push("inventory_pos", "inventory.counted", ago(12), { sku: "CHAIN-5", onHand: 1 });
  push("inventory_pos", "inventory.received", ago(70), { sku: "EAR-4", title: "Diamond Studs", category: "earrings", costCents: 40_000, retailPriceCents: 95_000, quantity: 6, vendorId: "vendor:acme" });
  push("inventory_pos", "inventory.received", ago(35), { sku: "CHAIN-5", title: "Rope Chain", category: "necklace", metal: "gold", costCents: 20_000, retailPriceCents: 55_000, quantity: 3 });
  push("inventory_pos", "inventory.adjusted", ago(50), { sku: "EAR-4", delta: -1, reason: "damage" });
  push("inventory_pos", "inventory.adjusted", ago(20), { sku: "RING-1", delta: 2, reason: "count" });
  // Catalog gaps: the website's listings against the store's own counts. Hoops show 0 online while two of the store's
  // locations have them, with no photo or description; a sapphire ring is active but not on the online store; a pair
  // counted by case name alone isn't on the website at all; a Clover item with its cost isn't either; a Squarespace
  // cuff is hidden and its bangle shows stock the store doesn't have.
  push("shopify", "product.updated", ago(40), { productId: "shopify:product:hoop", title: "Gold Hoop Earrings", status: "ACTIVE", published: true, imageCount: 0, described: false, productType: "Earrings", tags: [], variants: [{ sku: "HOOP-11", variantId: "shopify:variant:5501", priceCents: 40_000, inventoryQuantity: 0 }] });
  push("shopify", "product.updated", ago(40), { productId: "shopify:product:saph", title: "Sapphire Ring", status: "ACTIVE", published: false, imageCount: 2, described: true, productType: "Rings", tags: ["14k gold"], variants: [{ sku: "SAPH-12", variantId: "shopify:variant:5502", priceCents: 120_000, inventoryQuantity: 1 }] });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "HOOP-11", onHand: 2, locationId: "pos:location:main" });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "HOOP-11", onHand: 1, locationId: "pos:location:mall" });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "SAPH-12", onHand: 1 });
  push("inventory_pos", "inventory.received", ago(45), { sku: "LOC-13", title: "Opal Studs", category: "earrings", costCents: 15_000, retailPriceCents: 45_000, quantity: 1 });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "LOC-13", onHand: 1, location: "front case" });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "LOC-13", onHand: 1, location: "back case" });
  push("clover", "product.updated", ago(38), { productId: "clover:item:c14", title: "Garnet Pendant", status: "active", costCents: 8_000, variants: [{ variantId: "clover:item:c14", sku: "CLV-14", priceCents: 25_000, inventoryQuantity: 1 }] });
  push("squarespace", "product.updated", ago(40), { system: "Squarespace", productId: "squarespace:product:sq15", name: "Silver Cuff", visible: false, variants: [{ variantId: "squarespace:variant:sq15", sku: "SQ-15", priceCents: 30_000, stock: 2 }] });
  push("squarespace", "product.updated", ago(40), { system: "Squarespace", productId: "squarespace:product:sq16", name: "Silver Bangle", visible: true, variants: [{ variantId: "squarespace:variant:sq16", sku: "SQ-16", priceCents: 20_000, stock: 3 }] });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "SQ-15", onHand: 2 });
  push("inventory_pos", "inventory.counted", ago(39), { sku: "SQ-16", onHand: 0 });
  // Open to buy: Cin7 Core counts a box of beads by bin and batch, each with what is on order; the buying desk's
  // purchase orders (one received) and the books' (one closed), not split by piece.
  push("cin7", "inventory.received", ago(130), { sku: "BEAD-20", title: "Pearl Strand", category: "necklace", costCents: 12_000, retailPriceCents: 30_000, quantity: 4 });
  push("cin7", "inventory.counted", ago(100), { system: "cin7", sku: "BEAD-20", onHand: 1, location: "Main", bin: "A", batch: null, onOrder: 2 });
  push("cin7", "inventory.counted", ago(99), { system: "cin7", sku: "BEAD-20", onHand: 1, location: "Main", bin: "B", batch: null, onOrder: 3 });
  push("cin7", "inventory.counted", ago(98), { system: "cin7", sku: "BEAD-20", onHand: 1, location: "Main", bin: "A", batch: "L1", onOrder: 4 });
  push("karatos", "purchase_order.created", ago(60), { poId: "PO-A", vendorId: "vendor:acme", expectedBy: "2027-01-20", totalCents: 50_000 });
  push("karatos", "purchase_order.created", ago(90), { poId: "PO-B", vendorId: "vendor:acme", expectedBy: "2026-11-01", totalCents: 70_000 });
  push("karatos", "purchase_order.received", ago(70), { poId: "PO-B" });
  push("karatos", "purchase_order.created", ago(40), { poId: "PO-C", vendorId: "vendor:acme", expectedBy: "2027-02-15", totalCents: 30_000 });
  push("quickbooks", "accounting.purchase_order_updated", ago(80), { purchaseOrderId: "QB-1", status: "open", requiredBy: "2027-02-10", totalCents: 40_000, vendorName: "Example Findings", memo: "rush" });
  push("quickbooks", "accounting.purchase_order_updated", ago(75), { purchaseOrderId: "QB-2", status: "closed", requiredBy: "2026-12-30", totalCents: 25_000, vendorName: "Example Findings" });
  // The vendor desk: Example Vendor One's orders with their lines, one received short (and closed short) and billed
  // above its cost on an invoice naming it, with a natural diamond and no warranty statement; one received earlier at
  // another cost; one open with no expected date, late by the vendor's lead time. NetSuite's order from another vendor,
  // dated by its order date, received late.
  const v1 = { vendorId: "vendor:v1", vendorName: "Example Vendor One" };
  push("karatos", "purchase_order.created", ago(95), { poId: "PO-V0", ...v1, expectedBy: localDay(NOW_MS - 85 * DAY), totalCents: 21_000, lines: [{ sku: "VD-1", quantity: 2, unitCostCents: 10_500, category: "ring" }] });
  push("karatos", "purchase_order.received", ago(88), { poId: "PO-V0", closedShort: true });
  push("karatos", "purchase_order.created", ago(100), { poId: "PO-V1", ...v1, expectedBy: localDay(NOW_MS - 90 * DAY), totalCents: 60_000, lines: [{ sku: "VD-1", quantity: 4, unitCostCents: 10_000, category: "ring" }, { sku: "VD-2", quantity: 2, unitCostCents: 10_000, category: "necklace" }] });
  push("karatos", "purchase_order.received", ago(84), { poId: "PO-V1", lines: [{ sku: "VD-1", quantity: 4 }, { sku: "VD-2", quantity: 1 }], note: "short a chain" });
  push("karatos", "purchase_order.created", ago(50), { poId: "PO-V2", ...v1, totalCents: 20_000, lines: [{ sku: "VD-1", quantity: 2, unitCostCents: 10_000, category: "ring" }] });
  push("supplier_invoices", "supplier_invoice.line_imported", ago(83), { lineId: "supplier:example-vendor-one:invoice:EV-1:0", supplier: "example-vendor-one", documentType: "invoice", documentNumber: "EV-1", documentDate: localDay(NOW_MS - 83 * DAY), sku: "VD-1", quantity: 4, unitCostCents: 11_000, amountCents: 44_000, poId: "PO-V1", description: "Diamond ring", diamond: "natural", warrantyStatement: "none", kimberleyProcess: false, currency: "USD" });
  push("supplier_invoices", "supplier_invoice.line_imported", ago(83), { lineId: "supplier:example-vendor-one:invoice:EV-2:0", supplier: "example-vendor-one", documentType: "invoice", documentNumber: "EV-2", documentDate: localDay(NOW_MS - 83 * DAY), sku: "VD-2", quantity: 1, unitCostCents: 10_000, amountCents: 10_000, diamond: "natural", warrantyStatement: "current", kimberleyProcess: true, currency: "USD" });
  push("netsuite", "accounting.purchase_order_updated", ago(30), { purchaseOrderId: "netsuite:purchase_order:9", status: "fully_billed", orderDate: localDay(NOW_MS - 45 * DAY), requiredBy: localDay(NOW_MS - 38 * DAY), totalCents: 15_000, vendorId: "netsuite:vendor:77" });

  // ---------------------------------------------------------------------------
  // Orders waiting on payment, on each system sales pace reads, and one cancelled.
  const order = (d: number, source: string, id: string, totalCents: number, fields: Record<string, unknown>) =>
    push(source, "order.updated", ago(d), { orderId: `${source}:order:${id}`, createdAt: ago(d + 0.4), customerId: `${source}:customer:${id}`, totalCents, shippingAddress: "12 Example St", email: "buyer@example.test", ...fields });
  order(5, "shopify", "77", 180_000, { name: "#1077", financialStatus: "PENDING", channel: "online" });
  order(4, "shopify", "78", 50_000, { name: "#1078", financialStatus: "PENDING", cancelledAt: ago(3) });
  push("shopify", "order.updated", ago(3), { orderId: paidLater, createdAt: ago(3), customerId: "shopify:customer:c3", totalCents: 60_000, financialStatus: "PENDING" });
  order(6, "woocommerce", "12", 40_000, { status: "on-hold" });
  order(6, "bigcommerce", "13", 41_000, { statusId: 7, status: "Awaiting Payment" });
  order(7, "bigcommerce", "14", 42_000, { statusId: 1 });
  order(5, "square", "15", 43_000, { state: "OPEN", amountDueCents: 43_000, channel: "store" });
  order(5, "clover", "16", 44_000, { state: "open", financialStatus: "open" });
  order(4, "squarespace", "17", 45_000, { payment: "pending", fulfillment: "pending", testMode: false });
  order(4, "squarespace", "18", 46_000, { payment: "pending", testMode: true });
  order(3, "ebay", "19", 47_000, { paymentStatus: "pending" });
  order(3, "amazon", "20", 48_000, { status: "Pending" });
  order(2, "etsy", "21", 49_000, { paid: false });
  order(2, "whatnot", "22", 39_000, { status: "pending", cancelled: false });
  order(3, "woocommerce", "25", 36_000, { status: "pending", cancelled: true });
  order(4, "squarespace", "26", 35_000, { payment: "pending", fulfillment: "canceled" });
  order(2, "wix", "23", 38_000, { financialStatus: "NOT_PAID", status: "APPROVED" });
  order(1, "manual", "24", 37_000, { financialStatus: "unpaid" });

  // Abandoned checkouts in the last week: one with a customer, one guest, one completed later.
  push("shopify", "checkout.abandoned", ago(2), { checkoutId: "shopify:checkout:1", createdAt: ago(2.3), customerId: "shopify:customer:c9", email: "c9@example.test", totalCents: 400_000, currency: "USD", lines: [{ sku: "ENG-1", quantity: 1, unitPriceCents: 400_000, title: "Oval" }] });
  push("wix", "checkout.abandoned", ago(1), { checkoutId: "wix:checkout:2", createdAt: ago(1.2), totalCents: 90_000, lines: [{ sku: "PEND-3", quantity: 2 }] });
  push("shopify", "checkout.abandoned", ago(4), { checkoutId: "shopify:checkout:3", createdAt: ago(4), customerId: "shopify:customer:c10", totalCents: 70_000, completedAt: ago(3), lines: [] });

  // Product views: added to carts far more than bought.
  // Each row is dated by its property's day and kept at its latest version: a revised day, a second property's row for
  // the same item and day (withheld in part to protect small groups), a Shopify Google channel id (its variant), a
  // product id, and a revenue figure, for product performance.
  const ga4 = (d: number, payload: Record<string, unknown>, receivedLater = 0) => {
    const day = localDay(NOW_MS - d * DAY);
    push("ga4", "analytics.product_views_reported", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:1", day, ...payload }, new Date(Date.parse(`${day}T06:00:00.000Z`) + receivedLater * DAY).toISOString());
  };
  for (const d of [2, 3, 4]) ga4(d, { itemId: "ENG-1", itemName: "Oval Ring", views: 40 + d, addedToCart: 6, purchased: 1, revenueCents: 500_000 });
  ga4(4, { itemId: "ENG-1", itemName: "Oval Ring", views: 60, addedToCart: 9, purchased: 1, revenueCents: 500_000 }, 1);
  ga4(3, { propertyId: "ga4:property:2", itemId: "ENG-1", itemName: "Oval Ring", views: 7, addedToCart: 1, purchased: 0, revenueCents: 0, thresholded: true });
  for (const d of [5, 9, 20, 40]) ga4(d, { itemId: "shopify_US_ring_4401", itemName: "Stacking Ring", views: 30, addedToCart: 4, purchased: 3, revenueCents: 90_000 });
  for (const d of [6, 30]) ga4(d, { itemId: "classic", itemName: "Classic", views: 80, addedToCart: 2, purchased: 0, revenueCents: 0 });
  ga4(8, { itemId: "BROOCH-9", itemName: "Vintage Brooch", views: 25, addedToCart: 0, purchased: 0, revenueCents: 0 });

  // CRM deals: one closing in a week, last touched 40 days ago; one won; one in euros.
  push("hubspot", "crm.deal_updated", ago(40), { dealId: "hubspot:deal:9", name: "Tennis bracelet for a client", stage: "contractsent", amountCents: 700_000, currency: "USD", closeDate: addDays(TODAY, 6), contactIds: ["hubspot:contact:kai"], ownerEmail: "owner@example.test" });
  push("hubspot", "crm.deal_updated", ago(35), { dealId: "hubspot:deal:10", name: "Studs", stage: "closedwon", amountCents: 90_000, currency: "USD", closeDate: addDays(TODAY, 1), contactIds: ["hubspot:contact:won"] });
  push("hubspot", "crm.deal_updated", ago(33), { dealId: "hubspot:deal:11", name: "Euro deal", stage: "appointmentscheduled", amountCents: 90_000, currency: "EUR", closeDate: addDays(TODAY, 2), contactIds: ["hubspot:contact:eu"] });
  push("hubspot", "crm.deal_updated", ago(31), { dealId: "hubspot:deal:12", name: "Pendant", stage: "qualifiedtobuy", amountCents: 120_000, currency: "USD", closeDate: addDays(TODAY, -10), contactIds: ["hubspot:contact:late"] });

  // ---------------------------------------------------------------------------
  // Marketing: Google and Meta ad rows for 60 days (a few days revised later), GA4 rows, and email campaigns.
  for (let d = 60; d >= 1; d--) {
    const day = addDays(TODAY, -d);
    const rowAt = `${day}T00:00:00.000Z`;
    const received = `${addDays(day, 1)}T06:00:00.000Z`;
    const cost = 4_000 + Math.floor(rand() * 20) * 500;
    const ga = { day, channel: pick(["Organic Search", "Paid Search", "Direct", "Email"]), source: pick(["google", "(direct)", "klaviyo"]), medium: pick(["organic", "cpc", "(none)", "email"]) };
    push("google_ads", "ads.campaign_reported", rowAt, { customerId: "google_ads:customer:1234567890", day, campaignId: "google_ads:campaign:1", campaignName: "Holiday rings", impressions: 1000 + d, clicks: 40, costCents: cost, conversions: 1.5, conversionValueCents: 30_000, currency: "USD" }, received);
    if (d % 9 === 0) push("google_ads", "ads.campaign_reported", rowAt, { customerId: "google_ads:customer:1234567890", day, campaignId: "google_ads:campaign:1", campaignName: "Holiday rings", impressions: 1100 + d, clicks: 44, costCents: cost + 700, conversions: 2, conversionValueCents: 35_000, currency: "USD" }, `${addDays(day, 3)}T06:00:00.000Z`);
    // A second Google Ads account running a campaign with the same id: its rows are its own, not revisions.
    if (d % 5 === 0) push("google_ads", "ads.campaign_reported", rowAt, { customerId: "google_ads:customer:2222222222", day, campaignId: "google_ads:campaign:1", campaignName: "Holiday rings", impressions: 500, clicks: 10, costCents: 1_000, conversions: 0, conversionValueCents: 0, currency: d === 10 ? "CAD" : "USD" }, received);
    // A second GA4 property with the same channel and source, and rows whose source isn't set.
    if (d % 6 === 0) push("ga4", "analytics.traffic_reported", rowAt, { propertyId: "ga4:property:2", ...ga, sessions: 30, purchases: 1, revenueCents: 10_000 }, received);
    // A second Meta ad account with a campaign of the same id.
    if (d % 8 === 0) push("meta_ads", "ads.campaign_reported", rowAt, { accountId: "meta_ads:account:3", day, campaignId: "meta_ads:campaign:7", campaignName: "Gift guide", impressions: 800, clicks: 9, costCents: 900, conversions: 0, conversionValueCents: 0, currency: "USD" }, received);
    if (d % 7 === 0) push("ga4", "analytics.traffic_reported", rowAt, { propertyId: "ga4:property:1", day, channel: pick(["Organic Social", "Referral"]), source: "(not set)", medium: "(not set)", sessions: 12, purchases: 1, revenueCents: 9_000 }, received);
    if (d <= 45) push("meta_ads", "ads.campaign_reported", rowAt, { accountId: "meta_ads:account:2", day, campaignId: "meta_ads:campaign:7", campaignName: "Gift guide", impressions: 3000, clicks: 25, costCents: 2_500, conversions: 0, conversionValueCents: 0, currency: "USD" }, received);
    push("ga4", "analytics.traffic_reported", rowAt, { propertyId: "ga4:property:1", ...ga, sessions: 100 + d, purchases: d % 4, revenueCents: (d % 4) * 25_000, thresholded: d % 17 === 0 }, received);
  }
  // Pinterest Ads and Microsoft Ads rows as their connectors write them (status, objective and time zone included, which
  // durable history doesn't keep), a few revised later, and the online orders their click IDs trace to them.
  for (let d = 50; d >= 1; d--) {
    const day = addDays(TODAY, -d);
    const rowAt = `${day}T00:00:00.000Z`;
    const received = `${addDays(day, 1)}T06:00:00.000Z`;
    const pin = { accountId: "pinterest_ads:account:549755885175", day, campaignId: "pinterest_ads:campaign:626736533506", campaignName: "Bridal boards", status: "ACTIVE", objective: "WEB_CONVERSION", impressions: 3000 + d, clicks: 35, costCents: 3_000 + (d % 5) * 100, conversions: d % 3 ? 0 : 0.5, conversionValueCents: d % 3 ? 0 : 47_500, currency: "USD", timeZone: "UTC" };
    push("pinterest_ads", "ads.campaign_reported", rowAt, pin, received);
    if (d % 10 === 0) push("pinterest_ads", "ads.campaign_reported", rowAt, { ...pin, conversions: 1, conversionValueCents: 95_000 }, `${addDays(day, 4)}T06:00:00.000Z`);
    if (d <= 40) {
      const ms = { accountId: "microsoft_ads:account:987654321", day, campaignId: "microsoft_ads:campaign:804000001", campaignName: "Bridal search", status: "Active", impressions: 900, clicks: 22, costCents: 2_250, conversions: d % 4 ? 0 : 1, conversionValueCents: d % 4 ? 0 : 64_000, currency: "USD", timeZone: "EasternTimeUSCanada" };
      push("microsoft_ads", "ads.campaign_reported", rowAt, ms, received);
      if (d % 9 === 0) push("microsoft_ads", "ads.campaign_reported", rowAt, { ...ms, costCents: 2_400 }, `${addDays(day, 2)}T06:00:00.000Z`);
    }
    const at = `${day}T16:00:00.000Z`;
    if (d % 4 === 0) sale(at, "shopify", "online", null, [{ sku: "RING-1", quantity: 1, unitPriceCents: 35_000, discountCents: 0 }], { clickId: "epik", landingPath: "/collections/bridal" });
    if (d % 6 === 0) sale(at, "shopify", "online", null, [{ sku: "BAND-2", quantity: 1, unitPriceCents: 42_000, discountCents: 0 }], { utmSource: "bing", utmMedium: "cpc", utmCampaign: "bridal search", clickId: "msclkid" });
  }
  for (const [d, id, name] of [[45, "c1", "November drop"], [20, "c2", "December drop"]] as const) {
    push("klaviyo", "campaign.sent", ago(d), { campaignId: `klaviyo:campaign:${id}`, name, channel: "email", costCents: 0, subject: "For you" });
    push("klaviyo", "marketing.campaign_metrics_reported", ago(d - 1), { campaignId: `klaviyo:campaign:${id}`, messageId: `klaviyo:message:${id}`, channel: "email", year: 2026, from: ago(d), conversions: 3, revenueCents: 60_000, recipients: 900 });
  }
  // The same campaign's second message, and its figures reported again for the year before.
  push("klaviyo", "marketing.campaign_metrics_reported", ago(18), { campaignId: "klaviyo:campaign:c2", messageId: "klaviyo:message:c2b", channel: "email", year: 2026, from: ago(20), conversions: 2, revenueCents: 30_000 });
  push("klaviyo", "marketing.campaign_metrics_reported", ago(17), { campaignId: "klaviyo:campaign:c2", messageId: "klaviyo:message:c2", channel: "email", year: 2025, from: ago(20), conversions: 1, revenueCents: 5_000 });
  push("klaviyo", "marketing.campaign_metrics_reported", ago(15), { campaignId: "klaviyo:campaign:s1", messageId: "klaviyo:message:s1", channel: "sms", year: 2026, from: ago(16), conversions: 1, revenueCents: 20_000 });

  // ---------------------------------------------------------------------------
  // Repairs, bench jobs, payouts, custom orders, messages and calls, for views.
  for (const [d, id, status] of [[90, "R-1", "ready"], [60, "R-2", "picked_up"], [40, "R-3", "at_bench"], [10, "R-4", null]] as const) {
    push("inventory_pos", "repair.received", ago(d), { ticketId: id, customerId: `pos_customer:${id}`, itemDescription: "Gold chain", work: "Solder clasp", promisedBy: addDays(TODAY, -d + 7), estimateCents: 8_000 + d * 10 });
    if (status) push("inventory_pos", "repair.status_changed", ago(d - 5), { ticketId: id, status });
  }
  // A job reported as a sizing whose type-of-work field reads as a clasp, ready and waiting.
  push("inventory_pos", "repair.received", ago(15), { ticketId: "R-5", customerId: "pos_customer:R-5", itemDescription: "Gold ring", work: "Solder clasp", workType: "Ring Sizing", promisedBy: addDays(TODAY, -10), estimateCents: 4_500 });
  push("inventory_pos", "repair.status_changed", ago(5), { ticketId: "R-5", status: "ready" });
  // RepairShopr tickets, each first read after it was opened: one open and late, three finished and paid (each by one of
  // the invoice's paid flags alone), one finished with its invoice unpaid.
  const rsTicket = (n: number) => `repairshopr:ticket:${n}`;
  push("repairshopr", "repair.ticket_updated", ago(28), { system: "RepairShopr", ticketId: rsTicket(1), number: "1001", status: "In Progress", customerId: "repairshopr:customer:1", openedAt: ago(30), dueDate: addDays(TODAY, -20), problemType: "Watch Battery", subject: "Example subject", updatedAt: ago(28) });
  for (const [n, flag, problemType] of [[2, "paid", "Chain Repair"], [3, "verifiedPaid", "Prong Retipping"], [4, "techMarkedPaid", "Stone Setting"], [5, null, "Ring Sizing"]] as const) {
    const at = 40 + n;
    push("repairshopr", "repair.ticket_updated", ago(at - 2), { system: "RepairShopr", ticketId: rsTicket(n), number: `100${n}`, status: "New", customerId: `repairshopr:customer:${n}`, openedAt: ago(at), dueDate: addDays(TODAY, -at + 7), problemType, updatedAt: ago(at - 2) });
    push("repairshopr", "repair.ticket_updated", ago(at - 10), { system: "RepairShopr", ticketId: rsTicket(n), number: `100${n}`, status: "Resolved", customerId: `repairshopr:customer:${n}`, openedAt: ago(at), dueDate: addDays(TODAY, -at + 7), problemType, updatedAt: ago(at - 10) });
    const invoice = { system: "RepairShopr", invoiceId: `repairshopr:invoice:${n}`, ticketId: rsTicket(n), number: `500${n}`, customerId: `repairshopr:customer:${n}`, subtotalCents: 10_000 * n, taxCents: 800 * n, totalCents: 10_800 * n, paid: false, verifiedPaid: false, techMarkedPaid: false, note: "Example note" };
    push("repairshopr", "repair.invoice_updated", ago(at - 10), { ...invoice, updatedAt: ago(at - 10) });
    if (flag) push("repairshopr", "repair.invoice_updated", ago(at - 14), { ...invoice, [flag]: true, updatedAt: ago(at - 14) });
  }
  for (const d of [80, 50, 25]) {
    push("bench", "bench_job.opened", ago(d), { jobId: `job-${d}`, metal: d === 50 ? "platinum" : "gold", description: "Ring for Example Client" });
    push("bench", "bench_job.stage_recorded", ago(d - 2), { jobId: `job-${d}`, stage: "casting", laborMinutes: 45, jeweler: d === 50 ? "bench:3" : "bench:2" });
    push("bench", "bench_job.stage_recorded", ago(d - 3), { jobId: `job-${d}`, stage: "qc", jeweler: "bench:4", qcResult: d === 25 ? "fail" : "pass", ...(d === 25 ? { failedStage: "setting" } : {}) });
  }
  for (const [d, status] of [[70, "paid"], [40, "paid"], [12, "in_transit"]] as const) {
    push("stripe", "payout.updated", ago(d), { payoutId: `stripe:payout:${d}`, amountCents: 120_000 + d, status, bankLast4: "0000" });
  }
  push("stripe", "payout.updated", ago(11), { payoutId: "stripe:payout:12", amountCents: 120_012, status: "paid" });
  // Custom quotes, for the custom deal funnel: accepted and signed, run out, still waiting, declined, and accepted with no deposit.
  push("manual", "custom_quote.sent", ago(60), { quoteId: "Q-1", customerId: "pos_customer:co1", amountCents: 600_000, sentAt: ago(60), description: "Sapphire ring" });
  push("manual", "custom_quote.status_changed", ago(57), { quoteId: "Q-1", status: "accepted" });
  push("manual", "custom_quote.sent", ago(45), { quoteId: "Q-2", customerId: "pos_customer:q2", amountCents: 300_000, sentAt: ago(45), expiresOn: addDays(TODAY, -20) });
  push("manual", "custom_quote.sent", ago(10), { quoteId: "Q-3", customerId: "pos_customer:q3", amountCents: 250_000, sentAt: ago(10) });
  push("manual", "custom_quote.sent", ago(40), { quoteId: "Q-4", customerId: "pos_customer:q4", amountCents: 150_000, sentAt: ago(40) });
  push("manual", "custom_quote.status_changed", ago(35), { quoteId: "Q-4", status: "declined" });
  push("manual", "custom_quote.sent", ago(20), { quoteId: "Q-5", customerId: "pos_customer:q5", amountCents: 400_000, sentAt: ago(20) });
  push("manual", "custom_quote.status_changed", ago(16), { quoteId: "Q-5", status: "accepted" });
  push("manual", "custom_order.created", ago(55), { orderId: "CO-1", customerId: "pos_customer:co1", description: "Sapphire ring", quotedCents: 600_000, dueBy: addDays(TODAY, 20), quoteId: "Q-1" });
  push("manual", "custom_order.payment_received", ago(54), { orderId: "CO-1", amountCents: 200_000 });
  push("manual", "custom_order.created", ago(15), { orderId: "CO-2", customerId: "pos_customer:co2", description: "Band", quotedCents: 100_000, dueBy: addDays(TODAY, 30) });
  for (const d of [75, 42, 18, 2]) {
    push("podium", "communication.message_logged", ago(d), { messageId: `podium:message:${d}`, contactRef: `podium:contact:${d}`, direction: d % 2 ? "inbound" : "outbound", body: "Is my ring ready?" });
    push("ringcentral", "communication.call_logged", ago(d), { callId: `ringcentral:call:${d}`, contactRef: `ringcentral:contact:${d}`, direction: "inbound", status: "completed", missed: d === 42, durationSeconds: 60 });
  }

  // ---------------------------------------------------------------------------
  // The review desk: reviews on Google, Judge.me and through Birdeye, online orders shipped this week, and the help
  // desk tickets, refunds and returns that keep some of those customers off the ask list.
  const review = (source: string, d: number, id: string, fields: Record<string, unknown>, updated = d) =>
    push(source, "review.updated", ago(updated), { reviewId: `${source}:review:${id}`, publishedAt: ago(d), excerpt: "Lovely service, will be back", ...fields });
  const google = (d: number, id: string, rating: number, repliedHours: number | null, updated = d) =>
    review("google_business_profile", d, id, { publisher: "Google", rating, awaitingReply: repliedHours === null, ...(repliedHours !== null ? { repliedAt: new Date(Date.parse(ago(d)) + repliedHours * 3_600_000).toISOString() } : {}), anonymous: false }, repliedHours === null ? updated : Math.min(updated, d - repliedHours / 24));
  google(25, "g1", 5, 5);
  google(20, "g2", 4, 30);
  google(15, "g3", 5, 2);
  google(12, "g4", 5, null);
  google(8, "g5", 1, null);
  google(6, "g6", 2, 50);
  // Written 40 days ago, its reply 20 days ago: it counts on the day it was written.
  google(40, "g7", 3, 480, 20);
  google(70, "g8", 5, 12);
  google(75, "g9", 4, 24);
  // Judge.me links the customer by keyed references; it says nothing of replies, and some reviews are held back.
  const judgeme = (d: number, id: string, rating: number, fields: Record<string, unknown>) => review("judgeme", d, id, { publisher: "Judge.me", rating, published: true, hidden: false, ...fields });
  judgeme(9, "j1", 1, { customerRefs: ["shopify:customer:h14"] });
  judgeme(7, "j2", 5, { customerRefs: ["shopify:customer:h15"] });
  judgeme(18, "j3", 1, { published: false });
  judgeme(16, "j4", 2, { hidden: true });
  judgeme(50, "j5", 4, {});
  // Birdeye names the site each review came from; one taken down since.
  review("birdeye", 11, "b1", { publisher: "Facebook", rating: 4, awaitingReply: true });
  review("birdeye", 14, "b2", { publisher: "Yelp", rating: 1, awaitingReply: true, status: "deleted" });
  // Online orders shipped five days ago (so in their customers' hands two days ago), one customer each.
  const shipped = (n: number) => {
    push("shopify", "order.updated", ago(5.5), { orderId: `shopify:order:70${String(n).padStart(2, "0")}`, createdAt: ago(6), customerId: `shopify:customer:h${n}`, channel: "online", financialStatus: "PAID", fulfillmentStatus: "UNFULFILLED", totalCents: 30_000 + n * 100 });
    push("shopify", "order.updated", ago(5), { orderId: `shopify:order:70${String(n).padStart(2, "0")}`, createdAt: ago(6), customerId: `shopify:customer:h${n}`, channel: "online", financialStatus: "PAID", fulfillmentStatus: "FULFILLED", totalCents: 30_000 + n * 100 });
  };
  for (let n = 1; n <= 15; n++) shipped(n);
  // Help desk tickets: open on Gorgias and Zendesk, closed, spam, trashed, and closed but rated poorly.
  const ticket = (source: string, d: number, id: string, fields: Record<string, unknown>) => push(source, "communication.ticket_updated", ago(d), { ticketId: `${source}:ticket:${id}`, subject: "Where is my order", ...fields });
  ticket("gorgias", 4, "t1", { status: "open", customerRefs: ["shopify:customer:h2"] });
  ticket("zendesk", 4, "t2", { status: "pending", requester: "shopify:customer:h3" });
  ticket("gorgias", 6, "t3", { status: "open", customerRefs: ["shopify:customer:h4"] });
  ticket("gorgias", 3, "t3", { status: "closed", customerRefs: ["shopify:customer:h4"] });
  ticket("gorgias", 4, "t4", { status: "open", spam: true, customerRefs: ["shopify:customer:h5"] });
  ticket("gorgias", 4, "t5", { status: "open", trashed: true, customerRefs: ["shopify:customer:h6"] });
  ticket("gorgias", 10, "t6", { status: "closed", satisfactionScore: 1, customerRefs: ["shopify:customer:h7"] });
  ticket("zendesk", 10, "t7", { status: "solved", satisfaction: "bad", requester: "shopify:customer:h8" });
  // Refunds by order, by customer and by sale, one that failed, and a return on a sale.
  sale(ago(40), "shopify", "online", "shopify:customer:h11", [{ sku: "RING-1", quantity: 1, unitPriceCents: 30_000, discountCents: 0 }], null, "shopify:order:7111");
  sale(ago(35), "shopify", "online", "shopify:customer:h13", [{ sku: "EAR-4", quantity: 1, unitPriceCents: 95_000, discountCents: 0 }], null, "shopify:order:7113");
  push("stripe", "payment.refund_updated", ago(8), { refundId: "stripe:refund:r1", orderId: "shopify:order:7009", status: "succeeded", reason: "requested_by_customer" });
  push("stripe", "payment.refund_updated", ago(8), { refundId: "stripe:refund:r2", customerId: "shopify:customer:h10", status: "succeeded" });
  push("stripe", "payment.refund_updated", ago(8), { refundId: "stripe:refund:r3", saleId: "shopify:order:7111", status: "succeeded" });
  push("stripe", "payment.refund_updated", ago(8), { refundId: "stripe:refund:r4", customerId: "shopify:customer:h12", status: "failed" });
  push("shopify", "sale.returned", ago(9), { saleId: "shopify:order:7113", returnId: "shopify:return:7113", lines: [{ sku: "EAR-4", quantity: 1, refundCents: 95_000 }], reason: "Customer changed their mind" });

  // ---------------------------------------------------------------------------
  // The appointment desk: Calendly bookings (dated when booked, cancelled or missed) and Acuity Scheduling ones (dated
  // when they start), kept, cancelled, missed, moved and still to come, some by customers who buy and some by new ones.
  const at = (days: number, hours = 0) => new Date(NOW_MS - days * DAY + hours * 3_600_000).toISOString();
  const calendly = (type: string, d: number, id: string, startDays: number, fields: Record<string, unknown>, occurred = d) =>
    push("calendly", `appointment.${type}`, at(occurred), { system: "Calendly", appointmentId: id, startAt: at(startDays), endAt: at(startDays, 1), durationMinutes: 60, location: "in_person", rescheduled: false, ...fields }, at(d));
  const acuity = (type: string, d: number, id: string, startDays: number, fields: Record<string, unknown>) =>
    push("acuity", `appointment.${type}`, at(startDays), { system: "Acuity Scheduling", appointmentId: id, startAt: at(startDays), endAt: at(startDays, 0.5), durationMinutes: 30, ...fields }, at(d));
  // Kept: its kind says bridal though its title doesn't.
  calendly("booked", 35, "cal-1", 20, { kind: "bridal", title: "Consultation", customerRefs: ["shopify:customer:c3"], skus: ["MEMO-EAR"] });
  // Moved: the first booking cancelled as rescheduled, the one it became naming it.
  calendly("booked", 70, "cal-2", 50, { kind: "custom_design", title: "Custom design consult", customerRefs: ["shopify:customer:c5"] });
  calendly("canceled", 60, "cal-2", 50, { kind: "custom_design", title: "Custom design consult", customerRefs: ["shopify:customer:c5"], rescheduled: true, replacedByAppointmentId: "cal-3", canceledAt: at(60) });
  calendly("booked", 60, "cal-3", 45, { kind: "custom_design", title: "Custom design consult", customerRefs: ["shopify:customer:c5"], replacesAppointmentId: "cal-2" });
  // Moved here from a booking not on record, then cancelled days before it was read, and never rebooked.
  calendly("booked", 30, "cal-4", 10, { kind: "custom_design", title: "Consultation", customerRefs: ["calendly:ref:n1"], replacesAppointmentId: "cal-gone-4" });
  calendly("canceled", 12, "cal-4", 10, { kind: "custom_design", title: "Consultation", customerRefs: ["calendly:ref:n1"], replacesAppointmentId: "cal-gone-4", canceledAt: at(14) }, 14);
  // Missed, marked an hour after it started.
  calendly("booked", 20, "cal-5", 8, { kind: "bridal", title: "Consultation", customerRefs: ["calendly:ref:n2"] });
  calendly("no_show", 7.9, "cal-5", 8, { kind: "bridal", title: "Consultation", customerRefs: ["calendly:ref:n2"], noShowAt: at(8, 1) }, 7.9);
  // Kept, moved here from a booking not on record, with no follow-up since.
  calendly("booked", 40, "cal-7", 15, { kind: "custom_design", title: "Custom design consult", customerRefs: ["calendly:ref:n3"], replacesAppointmentId: "cal-gone" });
  // Still to come, booked weeks ago by a customer who buys.
  calendly("booked", 40, "cal-6", -2, { kind: "bridal", title: "Engagement ring consult", customerRefs: ["shopify:customer:c3"], location: "phone" });
  // Acuity: a repair kept, and an appraisal moved to another time on the same booking.
  acuity("booked", 30, "acu-1", 25, { kind: "repair", title: "Repair drop-off", customerRefs: ["shopify:customer:c2"] });
  acuity("booked", 40, "acu-2", 33, { kind: "appraisal", title: "Appraisal", customerRefs: ["shopify:customer:c4"] });
  acuity("booked", 36, "acu-2", 31, { kind: "appraisal", title: "Appraisal", customerRefs: ["shopify:customer:c4"] });

  // ---------------------------------------------------------------------------
  // Audiences: first-time buyers, a profile with contact details (cleared by retention), consent changes from Klaviyo
  // and Attentive (by profile and by contact references, dated when they changed, one transactional), a Mailchimp
  // campaign to an audience and one only scheduled, and an Attentive one-time campaign sent to two subscribers.
  const au = (n: number) => `shopify:customer:au${n}`;
  const first = (n: number, d: number, cents = 40_000) => sale(ago(d), "square", "store", au(n), [{ sku: "PEND-3", quantity: 1, unitPriceCents: cents, discountCents: 0 }], null, `square:order:au${n}-${d}`);
  for (const [n, d] of [[1, 50], [2, 45], [3, 48], [4, 52], [5, 44], [6, 60], [7, 70]] as const) first(n, d);
  first(6, 25, 30_000);
  push("pos", "customer.profile_updated", ago(300), { customerId: au(1), name: "Audience Example", firstName: "Audience", email: "au1@example.test", phone: "212-555-0111", marketingConsent: true });
  push("pos", "customer.profile_updated", ago(200), { customerId: au(2), name: "Audience Two", marketingConsent: true });
  push("attentive", "marketing.consent_changed", ago(100), { contactRefs: [au(2)], channel: "email", consent: "unsubscribed", changedAt: ago(100) });
  push("pos", "customer.profile_updated", ago(150), { customerId: au(3), name: "Audience Three", marketingConsent: false });
  push("klaviyo", "marketing.consent_changed", ago(10), { profileRef: au(3), channel: "email", consent: "subscribed", changedAt: ago(200) });
  push("klaviyo", "marketing.consent_changed", ago(20), { profileRef: au(4), channel: "email", consent: "unsubscribed", changedAt: ago(20) });
  push("pos", "customer.profile_updated", ago(200), { customerId: au(5), name: "Audience Five", marketingConsent: true });
  push("klaviyo", "marketing.consent_changed", ago(15), { profileRef: au(5), channel: "email", consent: "unsubscribed", subscriptionType: "TRANSACTIONAL", changedAt: ago(15) });
  push("mailchimp", "marketing.group_membership_seen", ago(120), { groupId: "mailchimp:list:F1", groupKind: "list", profileRef: au(1) });
  push("mailchimp", "marketing.campaign_updated", ago(5), { campaignId: "mailchimp:campaign:m1", name: "December letter", kind: "regular", status: "sent", listId: "mailchimp:list:F1", sentAt: ago(5) });
  push("mailchimp", "marketing.campaign_updated", ago(3), { campaignId: "mailchimp:campaign:m2", name: "Next letter", kind: "regular", status: "schedule", listId: "mailchimp:list:F1", sentAt: ago(3) });
  const attentive = (id: string, refs: Record<string, unknown>) =>
    push("attentive", "communication.message_logged", ago(30), { messageId: `attentive:message:${id}`, system: "Attentive", channel: "sms", direction: "outbound", status: "sent", messageType: "ONE_TIME", campaignMessageId: "attentive:campaign:w1", ...refs });
  push("pos", "customer.profile_updated", ago(200), { customerId: au(6), name: "Audience Six", marketingConsent: true, customerRefs: ["attentive_subscriber:au6"] });
  attentive("a1", { contactRef: "attentive_subscriber:au6" });
  attentive("a2", { customerRefs: [au(7)] });

  // ---------------------------------------------------------------------------
  // The returns desk: a counter return that says why only on its refund (as Square does: the return names its refund
  // order, which the refund names), saved when the customer spends the store credit on another piece; and an online
  // return whose reason is text, still open.
  push("square", "sale.completed", ago(14), { saleId: "square:order:rd1", customerId: "square:customer:rd1", channel: "store", lines: [{ sku: "PEND-3", quantity: 1, unitPriceCents: 40_000, discountCents: 0 }], totalCents: 40_000, payments: [{ method: "card", amountCents: 40_000 }] });
  push("square", "sale.returned", ago(6), { saleId: "square:order:rd1", returnId: "square:return:rd1:u1", orderId: "square:order:rd1-return", lines: [{ sku: "PEND-3", quantity: 1, refundCents: 40_000 }] });
  push("square", "payment.refund_updated", ago(6), { refundId: "square:refund:rd1", orderId: "square:order:rd1-return", amountCents: 40_000, status: "completed", reason: "gift" });
  push("square", "sale.completed", ago(4), { saleId: "square:order:rd2", customerId: "square:customer:rd1", channel: "store", lines: [{ sku: "EAR-4", quantity: 1, unitPriceCents: 30_000, discountCents: 0 }], totalCents: 30_000, payments: [{ method: "gift_card", amountCents: 30_000 }] });
  push("shopify", "sale.completed", ago(16), { saleId: "shopify:order:rd3", customerId: "shopify:customer:rd3", channel: "online", lines: [{ sku: "RING-1", quantity: 2, unitPriceCents: 45_000, discountCents: 0 }], totalCents: 90_000, payments: [{ method: "card", amountCents: 90_000 }] });
  push("shopify", "sale.returned", ago(2), { saleId: "shopify:order:rd3", returnId: "shopify:refund:rd3", lines: [{ sku: "RING-1", quantity: 1, refundCents: 45_000 }], reason: "Ring was too big" });


  // ---------------------------------------------------------------------------
  // The gift card desk: a holiday card sold at the counter for a named recipient with its keyed card reference, spent
  // by that card with spend over it; a holiday card sold online for a recipient who agreed to hear from the store and
  // hasn't been in (past the nudge age: the brief, the money list and the audience); and a paid Squarespace order's
  // gift card line, never spent.
  const card = "pos:generic:gift_card:5e1f00d2a9c4b7e3";
  push("inventory_pos", "sale.completed", ago(30), { saleId: "pos:sale:gc1", customerId: "pos:customer:gb1", channel: "store", lines: [{ sku: "GIFT-150", quantity: 1, unitPriceCents: 15_000, discountCents: 0, giftCard: true, giftCardRef: card, recipientId: "pos:customer:gr1" }], totalCents: 15_000, payments: [{ method: "card", amountCents: 15_000 }] });
  push("inventory_pos", "sale.completed", ago(10), { saleId: "pos:sale:gc2", customerId: "pos:customer:gr1", channel: "store", lines: [{ sku: "RING-9", quantity: 1, unitPriceCents: 32_000, discountCents: 0 }], totalCents: 32_000, payments: [{ method: "gift_card", amountCents: 15_000, giftCardRef: card }, { method: "card", amountCents: 17_000 }] });
  push("shopify", "sale.completed", ago(31), { saleId: "shopify:order:gc3", customerId: "shopify:customer:gb2", channel: "online", lines: [{ sku: "EGIFT-100", quantity: 1, unitPriceCents: 10_000, discountCents: 0, giftCard: true, recipientId: "shopify:customer:gr2" }], totalCents: 10_000, payments: [{ method: "card", amountCents: 10_000 }] });
  push("shopify", "customer.profile_updated", ago(31), { customerId: "shopify:customer:gr2", name: "Gift Recipient", marketingConsent: true });
  push("squarespace", "order.updated", ago(20), { orderId: "squarespace:order:gc4", createdAt: ago(20), customerId: "squarespace:customer:gb3", totalCents: 5_000, payment: "PAID", testMode: false, lines: [{ type: "GIFT_CARD", quantity: 1, unitPriceCents: 5_000 }] });

  // The website funnel: GA4's funnel rows every other day for 80 days, desktop organic search to the home page and
  // mobile paid social to the sale page, as the connector writes them (with the event count and the property's time zone,
  // which durable history doesn't keep). A second property's sessions on the same dimensions on two days, a day GA4
  // revised a day later, and a day it withheld rows on (thresholding).
  const funnelRow = (d: number, payload: Record<string, unknown>, receivedLater = 0) => {
    const day = localDay(NOW_MS - d * DAY);
    push("ga4", "analytics.funnel_reported", `${day}T00:00:00.000Z`, { propertyId: "ga4:property:1", day, timeZone: TZ, ...payload }, new Date(Date.parse(`${day}T06:00:00.000Z`) + (1 + receivedLater) * DAY).toISOString());
  };
  const FUNNEL_SEGMENTS = [
    { device: "desktop", channel: "Organic Search", source: "google", medium: "organic", landingPage: "/", counts: [60, 30, 6, 3, 2], engaged: 40 },
    { device: "mobile", channel: "Paid Social", source: "instagram", medium: "paid", landingPage: "/sale", counts: [50, 15, 2, 1, 0], engaged: 15 },
  ] as const;
  const FUNNEL_STEPS = ["sessions", "product_view", "add_to_cart", "checkout", "purchase"] as const;
  for (let d = 2; d <= 80; d += 2) {
    for (const seg of FUNNEL_SEGMENTS) {
      FUNNEL_STEPS.forEach((step, i) => {
        // A month back, more mobile shoppers reached a cart; GA4 sends no row for an event no session had.
        const sessions = seg.counts[i]! + (seg.device === "mobile" && step === "add_to_cart" && d > 28 ? 2 : 0) + (step === "sessions" ? d % 5 : 0);
        if (!sessions) return;
        const dims = { device: seg.device, channel: seg.channel, source: seg.source, medium: seg.medium, landingPage: seg.landingPage };
        funnelRow(d, { step, ...dims, sessions, ...(step === "sessions" ? { engagedSessions: seg.engaged + (d % 3) } : { engagedSessions: sessions }), events: sessions + 1, ...(d === 12 ? { thresholded: true } : {}) });
      });
    }
  }
  for (const d of [10, 40]) funnelRow(d, { propertyId: "ga4:property:2", step: "sessions", device: "desktop", channel: "Organic Search", source: "google", medium: "organic", landingPage: "/", sessions: 9, engagedSessions: 4, events: 9 }, 1);
  funnelRow(40, { step: "sessions", device: "desktop", channel: "Organic Search", source: "google", medium: "organic", landingPage: "/", sessions: 75, engagedSessions: 52, events: 76 }, 2);
  // ---------------------------------------------------------------------------
  // Store goals' custom leads: three custom order requests on the website's form this week, one for an engagement
  // ring with a $5,000 budget, one for earrings budgeting $500 to $1,000, and one for a pendant from a customer whose
  // $3,200 quote (Q-SG) makes it quality. Their budgets live on the lead desk's inquiry signals, which outlast retention.
  push("custom_forms", "forms.submission_received", ago(3), { submissionId: "webhook:site:sg1", kind: "custom_order_request", itemType: "Engagement ring", budgetAmount: 5000, customerRef: "form_customer:sg1", contactRefs: ["form_customer:sg1"] });
  push("custom_forms", "forms.submission_received", ago(4), { submissionId: "webhook:site:sg2", kind: "custom_order_request", itemType: "Earrings", budgetRange: "$500 - $1,000", customerRef: "form_customer:sg2", contactRefs: ["form_customer:sg2"] });
  push("custom_forms", "forms.submission_received", ago(2), { submissionId: "webhook:site:sg3", kind: "custom_order_request", itemType: "Pendant", customerRef: "form_customer:sg3", contactRefs: ["form_customer:sg3", "pos_customer:sg3"] });
  push("manual", "custom_quote.sent", ago(1), { quoteId: "Q-SG", customerId: "pos_customer:sg3", amountCents: 320_000, sentAt: ago(1) });
  // The price check: a year of gold closes ($2,000 an ounce until 60 days ago, $2,300 since), a 14k gold ring whose
  // price last changed when gold was $2,000 (its metal value has risen 15% since) and that sells about once a week, a
  // pendant whose only cost is a Stuller invoice line (below the target margin), and two pieces costed from a
  // supplier's invoice lines: one by its unit cost, one by its amount over its units.
  for (let d = 210; d >= 0; d -= d > 7 ? 5 : 1) push("metals_api", "metal.price_updated", ago(d), { metal: "gold", spotPerTroyOunceCents: d >= 60 ? 200_000 : 230_000, quote: "close", priceDate: localDay(NOW_MS - d * DAY) });
  push("inventory_pos", "inventory.received", ago(205), { sku: "PC-RING", title: "Gold Signet Ring", category: "ring", metal: "gold", karat: 14, weightGrams: 6, costCents: 30_000, retailPriceCents: 75_000, quantity: 8 });
  product(200, "pcring", "Gold Signet Ring", { productType: "Rings", tags: [] }, [{ sku: "PC-RING", variantId: "shopify:variant:6601", priceCents: 75_000, inventoryQuantity: 8 }]);
  product(150, "pcring", "Gold Signet Ring", { productType: "Rings", tags: [] }, [{ sku: "PC-RING", variantId: "shopify:variant:6601", priceCents: 80_000, inventoryQuantity: 8 }]);
  for (const d of [26, 19, 12, 5]) push("shopify", "sale.completed", ago(d), { saleId: `shopify:order:pc${d}`, channel: "online", lines: [{ sku: "PC-RING", quantity: 1, unitPriceCents: 80_000, discountCents: 0 }], totalCents: 80_000, payments: [{ method: "card", amountCents: 80_000 }] });
  product(120, "pcpend", "Gold Bar Pendant", { productType: "Pendants", tags: [] }, [{ sku: "PC-PEND", variantId: "shopify:variant:6602", priceCents: 70_000, inventoryQuantity: 2 }]);
  push("stuller", "vendor_invoice.received", ago(100), {
    vendor: "Stuller",
    invoiceNumber: "90001234",
    status: "Invoiced",
    invoiceDate: ago(100),
    currency: "USD",
    trackingNumber: "TRACK-EXAMPLE",
    lines: [{ lineNumber: 1, itemNumber: "PC-PEND", description: "Bar pendant", shipQuantity: 2, unitPriceCents: 50_000, lineTotalCents: 100_000, notes: "For the front case" }],
  });
  product(110, "pcband", "Plain Band", { productType: "Rings", tags: [] }, [{ sku: "PC-BAND", variantId: "shopify:variant:6603", priceCents: 40_000, inventoryQuantity: 1 }, { sku: "PC-HOOP", variantId: "shopify:variant:6604", priceCents: 30_000, inventoryQuantity: 2 }, { sku: "PC-MEMO", variantId: "shopify:variant:6605", priceCents: 60_000, inventoryQuantity: 1 }]);
  const supplierLine = (n: number, line: Record<string, unknown>) =>
    push("supplier_invoices", "supplier_invoice.line_imported", ago(90), { lineId: `supplier:example-supply:invoice:INV-77:${n}`, supplier: "example-supply", documentType: "invoice", documentNumber: "INV-77", documentDate: localDay(NOW_MS - 90 * DAY), description: "Gold piece", diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD", ...line });
  // The band's line amount carries a $15 finishing charge: its unit cost is what it cost.
  supplierLine(0, { sku: "PC-BAND", quantity: 1, unitCostCents: 25_000, amountCents: 26_500 });
  supplierLine(1, { sku: "PC-HOOP", quantity: 2, amountCents: 36_000 });
  // A piece on memo is the supplier's until sold: its line is no cost of the store's.
  push("supplier_invoices", "supplier_invoice.line_imported", ago(90), { lineId: "supplier:example-supply:memo:M-5:0", supplier: "example-supply", documentType: "memo", documentNumber: "M-5", documentDate: localDay(NOW_MS - 90 * DAY), sku: "PC-MEMO", quantity: 1, amountCents: 40_000, diamond: "none", warrantyStatement: "none", kimberleyProcess: false, currency: "USD" });
  // ---------------------------------------------------------------------------
  // The website's details (Shopify's detail metafields, read by the sync): two pieces only on the website, what each
  // is made of, its taxonomy category, its shipping weight, and which products its page pairs it with. The price check
  // weighs them, catalog gaps places the first by its taxonomy category, and pairings reads that the first's page
  // already shows the second (bought together twice online) while the second's doesn't show the first.
  const detailed = (d: number, id: string, title: string, related: string[], variant: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    push("shopify", "product.updated", ago(d), { productId: `shopify:product:${id}`, title, vendor: "Example Supply", status: "ACTIVE", productType: "", tags: [], detailsRead: true, relatedProductIds: related.map((r) => `shopify:product:${r}`), ...extra, variants: [{ inventoryQuantity: 3, ...variant }] });
  detailed(45, "pda", "Twist Piece", ["pdb"], { sku: "PD-A", variantId: "shopify:variant:7701", priceCents: 50_000, metal: "gold", karat: 14, weightGrams: 3, shippingWeightGrams: 20, stone: "Diamond", stoneCarat: 0.1, size: "7", finish: "Polished" }, { taxonomyCategory: "Rings" });
  detailed(45, "pdb", "Knot Piece", [], { sku: "PD-B", variantId: "shopify:variant:7702", priceCents: 20_000, metal: "gold", karat: 18, weightGrams: 2 });
  for (const d of [40, 33]) push("shopify", "sale.completed", ago(d), { saleId: `shopify:order:pd${d}`, channel: "online", lines: [{ sku: "PD-A", quantity: 1, unitPriceCents: 50_000, discountCents: 0 }, { sku: "PD-B", quantity: 1, unitPriceCents: 20_000, discountCents: 0 }], totalCents: 70_000, payments: [{ method: "card", amountCents: 70_000 }] });
  // ---------------------------------------------------------------------------
  // The memo desk: pieces on memo from two vendors. MEMO-RING came in with its vendor, memo date and due-back day on
  // the receipt and sold one of two (buy); MEMO-PEND with only its vendor's reference and a memo line overdue (send
  // back); MEMO-EAR only as a memo line, named by a booking (ask to extend); MEMO-BAND's memo went back.
  push("inventory_pos", "inventory.received", ago(80), { sku: "MEMO-RING", title: "Memo Halo Ring", category: "ring", costCents: 50_000, retailPriceCents: 120_000, quantity: 2, onMemo: true, vendorId: "pos:generic:vendor:Example Memo Co", memoVendor: "Example Memo Co", memoDate: localDay(NOW_MS - 82 * DAY), memoDueAt: addDays(TODAY, 3) });
  sale(ago(40), "square", "store", null, [{ sku: "MEMO-RING", quantity: 1, unitPriceCents: 120_000, discountCents: 0 }], null, "pos:sale:memo1");
  push("inventory_pos", "inventory.received", ago(100), { sku: "MEMO-PEND", title: "Opal Memo Bangle", category: "bracelet", costCents: 25_000, retailPriceCents: 60_000, quantity: 1, onMemo: true, vendorId: "pos:generic:vendor:Example Memo Two" });
  push("supplier_invoices", "memo.received", ago(100), { memoId: "MM-1", vendorId: "Example Memo Two", sku: "MEMO-PEND", costCents: 25_000, dueBack: addDays(TODAY, -10), note: "hold for the window" });
  push("supplier_invoices", "memo.received", ago(60), { memoId: "MM-2", vendorId: "Example Memo Co", sku: "MEMO-EAR", costCents: 30_000, dueBack: addDays(TODAY, 40) });
  push("supplier_invoices", "memo.received", ago(150), { memoId: "MM-3", vendorId: "Example Memo Co", sku: "MEMO-BAND", costCents: 15_000, dueBack: addDays(TODAY, -60) });
  push("supplier_invoices", "memo.settled", ago(60), { memoId: "MM-3", outcome: "returned", note: "sent back by courier" });
  // ---------------------------------------------------------------------------
  // The gold buying desk: purchases from the public (a seller id and item descriptions that retention clears), two
  // refiner lots (one named by its purchases, one not) and silver spot beside the gold above.
  for (const d of [30, 20, 3]) push("metals_api", "metal.price_updated", ago(d), { metal: "silver", spotPerTroyOunceCents: 2_500 + d, quote: "close" });
  const goldBuy = (d: number, id: string, items: Record<string, unknown>[], paidCents: number, paymentMethod: string, sellerIdVerified: boolean, lot?: string) =>
    push("counter", "gold_purchase.completed", ago(d), { purchaseId: id, sellerId: `seller-${id}`, items, paidCents, paymentMethod, sellerIdVerified, ...(lot ? { lot } : {}) });
  goldBuy(200, "GB-1", [{ description: "Old chain", metal: "gold", karat: 14, weightGrams: 20 }], 40_000, "cash", true, "LOT-A");
  goldBuy(150, "GB-2", [{ description: "Class ring", metal: "gold", karat: 10, weightGrams: 12 }, { description: "Spoons", metal: "silver", weightGrams: 90 }], 30_000, "check", false);
  goldBuy(40, "GB-3", [{ description: "Bar", metal: "gold", karat: 24, weightGrams: 50 }], 1_050_000, "cash", true, "LOT-B");
  goldBuy(25, "GB-4", [{ description: "Earrings", metal: "gold", karat: 18, weightGrams: 6 }], 20_000, "transfer", true);
  goldBuy(2, "GB-5", [{ description: "Scrap", metal: "gold", weightGrams: 4 }], 9_000, "cash", true);
  push("refiner_statements", "refining.settlement_line_imported", ago(180), { lineId: "rs-1", refiner: "Example Refining", lot: "LOT-A", settledOn: localDay(NOW_MS - 180 * DAY), metal: "gold", fineGrams: 11.6, fineTroyOunces: 0.373, creditCents: 74_000, feeCents: 1_500, netCents: 72_000, fineWeightCheck: "differs", expectedFineGrams: 11.67, description: "Lot A melt" });
  push("refiner_statements", "refining.settlement_line_imported", ago(12), { lineId: "rs-2", refiner: "Second Refining", lot: "R-77", settledOn: localDay(NOW_MS - 12 * DAY), metal: "gold", fineGrams: 5, fineTroyOunces: 0.161, creditCents: 32_000, fineWeightCheck: "matches" });
  push("refiner_statements", "refining.settlement_line_imported", ago(12), { lineId: "rs-3", refiner: "Second Refining", lot: "R-77", settledOn: localDay(NOW_MS - 12 * DAY), metal: "silver", fineGrams: 40, fineTroyOunces: 1.286, creditCents: 3_000, feeCents: 200, fineWeightCheck: "not_checked" });
  return events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.type.localeCompare(b.type));
}
