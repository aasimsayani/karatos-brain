import type { KeepPolicy, KeptField } from "@karatos/core";
import { BRIEF_SALE_TYPES } from "./brief.js";
import { MARKETING_AD_TYPES, MARKETING_ANALYTICS_TYPES, MARKETING_EMAIL_TYPES, MARKETING_SALE_TYPES } from "./marketing-return.js";
import { MONEY_DEAL_TYPES, MONEY_PRODUCT_TYPES } from "./money-list.js";
import { REVIEW_ORDER_TYPES, REVIEW_RETURN_TYPES, REVIEW_SALE_TYPES, REVIEW_TICKET_TYPES, REVIEW_TYPES } from "./review-desk.js";
import { CATALOG_SALE_TYPES, CATALOG_TYPES } from "./catalog-gaps.js";
import { PRODUCT_ANALYTICS_TYPES, PRODUCT_CATALOG_TYPES, PRODUCT_SALE_TYPES } from "./product-performance.js";
import { PACE_CHECKOUT_TYPES, PACE_INTENT_TYPES, PACE_ORDER_TYPES, PACE_SALE_TYPES, PACE_STOCK_TYPES } from "./sales-pace.js";
import { VIEW_MEASURES } from "./views.js";
import { APPOINTMENT_EVENT_TYPES } from "./appointment-desk.js";
import { AUDIENCE_CHECKOUT_TYPES, AUDIENCE_CONSENT_TYPES, AUDIENCE_ORDER_TYPES, AUDIENCE_PRODUCT_TYPES, AUDIENCE_RETURN_TYPES, AUDIENCE_SEND_TYPES, AUDIENCE_TICKET_TYPES } from "./audiences.js";
import { MONEY_RESULT_EVENT_TYPES } from "./money-results.js";
import { PAIRING_CATALOG_TYPES, PAIRING_SALE_TYPES } from "./pairings.js";
import { FUNNEL_ANALYTICS_TYPES, FUNNEL_CATALOG_TYPES, FUNNEL_CHECKOUT_TYPES, FUNNEL_PRODUCT_TYPES, FUNNEL_SALE_TYPES } from "./site-funnel.js";
import { PRICE_CATALOG_TYPES, PRICE_METAL_TYPES, PRICE_SALE_TYPES, PRICE_SUPPLIER_TYPES } from "./price-check.js";
import { SEASON_AD_TYPES, SEASON_CATALOG_TYPES, SEASON_EMAIL_TYPES, SEASON_SALE_TYPES } from "./season-plan.js";
import { OTB_CATALOG_TYPES, OTB_ORDER_TYPES, OTB_SALE_TYPES, OTB_SUPPLIER_TYPES } from "./open-to-buy.js";
import { RETURN_EVENT_TYPES, RETURN_PRODUCT_TYPES, RETURN_SALE_TYPES } from "./returns-desk.js";
import { GIFT_CARD_ORDER_TYPES, GIFT_CARD_SALE_TYPES } from "./gift-cards.js";
import { YEAR_REVIEW_EVENT_TYPES } from "./year-review.js";
import { CV_AD_TYPES, CV_SALE_TYPES } from "./customer-value.js";
import { REPAIR_EVENT_TYPES, REPAIR_SALE_TYPES } from "./repair-desk.js";
import { GOLD_EVENT_TYPES, GOLD_METAL_TYPES } from "./gold-buying-desk.js";

import { VENDOR_INVOICE_TYPES, VENDOR_ORDER_TYPES, VENDOR_SALE_TYPES, VENDOR_STOCK_TYPES } from "./vendor-desk.js";

import { MEMO_APPOINTMENT_TYPES, MEMO_SALE_TYPES, MEMO_STOCK_TYPES, MEMO_TYPES } from "./memo-desk.js";

/**
 * Durable history: what retention keeps of an event's payload when it clears
 * it (RAW_RETENTION_DAYS), so the reports that look back further than that
 * give the same answer for an old event as for a new one. Sales pace reads
 * three years of sales and a year of stock, the money list a year of pieces
 * and deals, marketing return eight weeks of ad rows, sales and analytics,
 * the review desk a year of reviews and half a year of sales, orders,
 * returns and help desk tickets, product performance eight weeks of GA4
 * product rows and a year of sales and the catalog, catalog gaps a year of
 * the catalog and stock readings, and views, ask and the
 * brief any period asked for, and the appointment desk 400 days of bookings
 * (Calendly dates a booking when it was made, often well before the consult),
 * audiences three years of the catalog and consent changes and 104 days of campaign sends,
 * pairings PAIRING_WINDOW_DAYS (up to three years) of sales with their lines, channel and keyed customer reference
 * and the catalog and stock that place each piece in its category and say whether its partner is in stock,
 * the website funnel 182 days of GA4 funnel rows (sessions by day, device, channel, source / medium, landing page and
 * step, never a visitor) and item rows, the website store's abandoned checkouts and online orders, and the catalog's
 * listing flags,
 * the price check a year of the catalog (with each piece's metal, karat, weight, cost and price over time, and a Shopify
 * piece's detail metafields and shipping weight), supplier
 * invoice lines (SKU or item number, units and cost only), sales and a year and a week of metal prices,
 * the season plan last year's window around the next peak and its 56-day baseline (sales with their lines and
 * channel, the catalog and stock to place and check each top mover, ad rows and email campaigns), customer value four years of
 * sales (each with its keyed customer reference, channel, total and where its visit came from) and ad rows, the repair desk
 * two years of repair tickets (point-of-sale, forms and RepairShopr's tickets and invoices) and sales, and money list results the orders, deals, reviews, bookings and listings an
 * entry marked done up to 240 days ago can be credited with (orders paid, deals
 * won, reviews written and answered, new bookings, listings live and stock, memo pieces bought or sent back), and the
 * memo desk two years of memo stock (receipts marked on memo with their vendor, memo and due-back dates, memo lines and
 * settlements, returns to vendors), sales and the SKUs a booking names, the gold buying desk two years of purchases
 * from the public (each item's metal, karat and weight, what was paid and how, whether the seller's ID was verified and
 * the refiner lot; never the seller or an item's description), refiner settlement lines and spot prices, and the vendor
 * desk two years of purchase orders (the vendor, a business; its expected date, total and lines; each receipt's lines and
 * whether it closed short), supplier invoice and memo lines (the supplier, the document, the SKU, units and cost, the
 * diamond kind and warranty statement) and receipts naming their vendor, and a year of sales.
 *
 * For each event type one of them reads, only the fields it reads are kept:
 * amounts, quantities, SKUs, channels, states, dates, record ids, catalog and
 * campaign names, and the customer and contact references signals already
 * hold. Never a person's name, an email address, a phone number, an address,
 * a note or a message. A sale keeps its lines and where its visit came from
 * (already reduced to tags and host names by the storefront connector), not
 * its payments or salesperson (store credit spent is kept as a signal, with a gift card's keyed reference); a gift card line keeps that it is one, its card's keyed reference and its recipient's keyed reference; a CRM deal keeps its amount, stage and dates,
 * not its name, which people often write a customer's name into. A review
 * keeps its rating, platform, whether and when the store replied, and the
 * keyed customer references it links, never its text, title, reviewer or
 * photos; a help desk ticket keeps its status and keyed references, never
 * its subject or messages. A return keeps its pieces, units and refund; its
 * reason is kept only as a code, in a signal. A booking keeps its id, system, kind and type name
 * (which the booking connectors keep only when it names no person), status,
 * times, whether and how it was moved, and its keyed customer references,
 * never a name, an email address, a phone number or an answer. Everything
 * else in a payload is cleared as before. See docs/architecture/data-retention.md.
 */

// The gift card desk: whether a line sells a gift card, the card's keyed reference (never its number) and the
// recipient's keyed customer reference.
const SALE_LINE: KeptField = { field: "lines", fields: ["sku", "quantity", "unitPriceCents", "discountCents", "giftCard", "giftCardRef", "recipientId"] };
const ATTRIBUTION: KeptField = { field: "attribution", fields: ["utmSource", "utmMedium", "utmCampaign", "referrerHost", "landingPath", "clickId", "sourceName"] };

/**
 * What a booking keeps, for the appointment desk: its latest version is read, so each status keeps what the desk reads
 * from a version of that status. A booked one: what it is, when and where, who, and the booking it replaces. A
 * cancelled one: whether it was moved, to which booking, and when it was cancelled. A no-show: when it was marked.
 */
const APPOINTMENT_COMMON = ["system", "appointmentId", "kind", "title", "startAt", "customerRefs"];
const APPOINTMENT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "appointment.booked": [...APPOINTMENT_COMMON, "endAt", "durationMinutes", "location", "replacesAppointmentId", "skus"],
  "appointment.canceled": [...APPOINTMENT_COMMON, "rescheduled", "replacesAppointmentId", "replacedByAppointmentId", "canceledAt"],
  "appointment.no_show": [...APPOINTMENT_COMMON, "noShowAt"],
};

export const DURABLE_FIELDS: KeepPolicy = {
  // Sales pace, the brief, ask, views, thresholds, marketing return (which credits online orders by attribution) and
  // customer value (which follows each keyed customer reference's orders, totals and first visit over four years).
  "sale.completed": ["saleId", "customerId", "channel", "totalCents", SALE_LINE, ATTRIBUTION],
  // The brief, ask and views: what each return refunded.
  // The returns desk: which return, of which order, and the pieces and units that came back. Never its reason's text:
  // the reason's code is a signal, which outlasts retention.
  "sale.returned": ["saleId", "returnId", "orderId", { field: "lines", fields: ["sku", "quantity", "refundCents"] }],
  // Sales pace's stock, the money list's pieces (bridal anniversaries, back in stock), product performance's catalog
  // (which product and variant a GA4 item is, whether a storefront still lists it, its category and metal): catalog
  // facts and stock readings.
  // Catalog gaps: whether the website shows a listing (its status, Squarespace's visible flag, Shopify's online-store
  // publishing), how many photos it has and whether it has a description (never the description itself), the cost a
  // POS gives, Squarespace's name and stock, and the location a count is for.
  "product.updated": [
    "productId",
    "title",
    "name",
    "status",
    "visible",
    "published",
    "imageCount",
    "described",
    "costCents",
    "productType",
    "tags",
    // The price check, catalog gaps and pairings: what a Shopify piece is made of, read from its detail metafields
    // (product facts only: metal, karat, weights, stone, size, finish), its taxonomy category, and the products its page
    // pairs it with, with the flag that says they were read (so a webhook's copy without them isn't "none set").
    "detailsRead",
    "taxonomyCategory",
    "relatedProductIds",
    { field: "variants", fields: ["sku", "variantId", "priceCents", "inventoryQuantity", "stock", "metal", "karat", "weightGrams", "shippingWeightGrams", "stone", "stoneCarat", "size", "finish"] },
  ],
  // Open to buy reads what a stock system says is on order of each piece, at each place, bin and batch (Cin7 Core splits a
  // location's count by bin and batch).
  "inventory.counted": ["sku", "title", "onHand", "locationId", "location", "bin", "batch", "onOrder"],
  // Open to buy's purchase orders not split by piece: the buying desk's and the books' own. Ids, dates, totals and
  // states only; never the vendor, a person or a note.
  // The vendor desk: the vendor (a business, never a person), the order's lines, and each receipt's lines and whether
  // the order closed short.
  "purchase_order.created": ["poId", "vendorId", "vendorName", "expectedBy", "totalCents", { field: "lines", fields: ["sku", "quantity", "unitCostCents", "category"] }],
  "purchase_order.received": ["poId", "closedShort", { field: "lines", fields: ["sku", "quantity"] }],
  "accounting.purchase_order_updated": ["purchaseOrderId", "status", "requiredBy", "totalCents", "vendorId", "vendorName", "orderDate"],
  // The price check: a piece's karat and weight, for its metal value. The memo desk: whether it came in on memo, from
  // which vendor (a business, never a person), and its memo and due-back days.
  "inventory.received": ["sku", "title", "quantity", "retailPriceCents", "costCents", "category", "metal", "karat", "weightGrams", "onMemo", "vendorId", "memoVendor", "memoDate", "memoDueAt"],
  // The memo desk: memo lines and how each was settled. Ids, SKUs, cost and dates only.
  "memo.received": ["memoId", "vendorId", "sku", "costCents", "dueBack"],
  "memo.settled": ["memoId", "outcome"],
  // The price check: spot prices, for metal value today and on the day a price last changed.
  "metal.price_updated": ["metal", "spotPerTroyOunceCents"],
  // The price check: a supplier's cost of a piece, by SKU (or Stuller's item number), units and amounts only: never a
  // description, note, address or tracking number. Each is dated by its event.
  // The vendor desk: which supplier (a business) and document a line is on, its purchase order, and what the
  // compliance check reads of it (the diamond kind and the warranty statement).
  "supplier_invoice.line_imported": ["sku", "documentType", "quantity", "unitCostCents", "amountCents", "lineId", "supplier", "documentNumber", "documentDate", "poId", "diamond", "warrantyStatement"],
  "vendor_invoice.received": ["vendor", { field: "lines", fields: ["itemNumber", "shipQuantity", "lineTotalCents"] }],
  "inventory.adjusted": ["sku", "delta", "reason"],
  // Sales pace's recoverable sales, for an instance whose window is shorter than the two weeks they look back.
  "order.updated": [
    "orderId",
    "name",
    "createdAt",
    "customerId",
    "channel",
    "totalCents",
    "amountDueCents",
    "financialStatus",
    "status",
    "statusId",
    "state",
    "payment",
    "paymentStatus",
    "paid",
    "fulfillment",
    "testMode",
    "cancelled",
    "cancelledAt",
    // The review desk: an online order delivered or shipped.
    "fulfillmentStatus",
    // The gift card desk: Squarespace's order lines, by type (GIFT_CARD), quantity and price only.
    { field: "lines", fields: ["type", "quantity", "unitPriceCents"] },
  ],
  "checkout.abandoned": ["checkoutId", "createdAt", "completedAt", "customerId", "totalCents", { field: "lines", fields: ["sku", "quantity"] }],
  // Sales pace's pieces added to carts, product performance and views: each item's day on its property, at its latest version.
  "analytics.product_views_reported": ["propertyId", "day", "itemId", "itemName", "views", "addedToCart", "purchased", "revenueCents", "thresholded"],
  // The website funnel: each GA4 funnel row's day, step and dimensions (device, channel, source / medium, landing page
  // path, already cut short and cleared of anything with an @ by the connector) and its counts. Aggregates only.
  "analytics.funnel_reported": ["propertyId", "day", "step", "device", "channel", "source", "medium", "landingPage", "sessions", "engagedSessions", "thresholded"],
  // The money list's CRM deals.
  "crm.deal_updated": ["dealId", "amountCents", "currency", "stage", "closeDate", "contactIds"],
  // Marketing return, views and thresholds: ad rows, analytics rows and email campaigns.
  "ads.campaign_reported": ["accountId", "customerId", "campaignId", "campaignName", "day", "costCents", "clicks", "impressions", "conversions", "conversionValueCents", "currency"],
  "analytics.traffic_reported": ["propertyId", "day", "channel", "source", "medium", "sessions", "purchases", "revenueCents", "thresholded"],
  "campaign.sent": ["campaignId", "name"],
  "marketing.campaign_metrics_reported": ["campaignId", "messageId", "channel", "year", "from", "conversions", "revenueCents"],
  // Views, and the repair desk: a ticket's keyed customer reference, its job type (the type the system reports and the
  // type-of-work field, never the item's description), its promised day and estimate, and each status it reached.
  "repair.received": ["ticketId", "estimateCents", "customerId", "work", "workType", "promisedBy"],
  "repair.status_changed": ["ticketId", "status"],
  // The repair desk: RepairShopr's tickets (number, status, keyed customer, when opened, due day and problem type) and
  // invoices (the ticket, amounts and whether paid). Never a subject, comment, note or customer detail.
  "repair.ticket_updated": ["ticketId", "number", "status", "customerId", "openedAt", "dueDate", "problemType"],
  "repair.invoice_updated": ["ticketId", "subtotalCents", "totalCents", "paid", "verifiedPaid", "techMarkedPaid"],
  // The gold buying desk: a purchase's reference, items (metal, karat, weight), amount, payment method, whether the
  // seller's ID was verified and its refiner lot. Never the seller's id or an item's description.
  "gold_purchase.completed": ["purchaseId", { field: "items", fields: ["metal", "karat", "weightGrams"] }, "paidCents", "paymentMethod", "sellerIdVerified", "lot"],
  // The gold buying desk: a refiner settlement line's refiner, lot, day, metal, fine weight, money and fine-weight check.
  "refining.settlement_line_imported": ["lineId", "refiner", "lot", "settledOn", "metal", "fineGrams", "creditCents", "feeCents", "netCents", "fineWeightCheck", "expectedFineGrams"],
  "bench_job.opened": ["jobId", "metal"],
  "bench_job.stage_recorded": ["stage", "laborMinutes", "jeweler", "qcResult", "failedStage"],
  "payout.updated": ["payoutId", "amountCents", "status"],
  "custom_order.created": ["orderId", "quotedCents"],
  // Audiences also read an Attentive campaign send's status, type, campaign message and keyed subscriber references.
  "communication.message_logged": ["messageId", "direction", "system", "status", "messageType", "campaignMessageId", "contactRef", "customerRefs"],
  "communication.call_logged": ["callId", "direction", "missed"],
  // The review desk: ratings, platforms and replies (never a review's text or reviewer), and refunds and help desk
  // tickets that keep a customer off the ask list, by their keyed references.
  "review.updated": ["reviewId", "publisher", "rating", "awaitingReply", "repliedAt", "publishedAt", "published", "hidden", "status", "customerRefs"],
  // (The returns desk reads a refund's reason from its code's signal, never from the payload, which may be text.)
  "payment.refund_updated": ["orderId", "saleId", "customerId", "status"],
  "communication.ticket_updated": ["ticketId", "status", "spam", "trashed", "satisfactionScore", "satisfaction", "customerRefs", "requester"],
  // Audiences: which campaigns went to which audience and when (Mailchimp), who is in each audience by keyed reference,
  // and each consent change by keyed reference, channel and outcome. Never an address, a number or a name; a customer's
  // contact details (customer.profile_updated) are deliberately not kept, so retention clears them.
  "marketing.campaign_updated": ["campaignId", "status", "listId", "sentAt"],
  "marketing.group_membership_seen": ["groupId", "profileRef"],
  "marketing.consent_changed": ["profileRef", "contactRefs", "channel", "consent", "changedAt", "subscriptionType"],
  // The appointment desk: each booking's shape, outcome and keyed customer references, never the person.
  "appointment.booked": APPOINTMENT_FIELDS["appointment.booked"]!,
  "appointment.canceled": APPOINTMENT_FIELDS["appointment.canceled"]!,
  "appointment.no_show": APPOINTMENT_FIELDS["appointment.no_show"]!,
};

/**
 * Every event type a report reads over a window that can be longer than the retention window: each has fields in
 * DURABLE_FIELDS (a test holds this), so a report added later that reads a new type fails until its fields are named.
 */
export const DURABLE_REPORT_TYPES: readonly string[] = [
  ...new Set([
    ...PACE_SALE_TYPES,
    ...PACE_STOCK_TYPES,
    ...PACE_ORDER_TYPES,
    ...PACE_CHECKOUT_TYPES,
    ...PACE_INTENT_TYPES,
    ...PRODUCT_ANALYTICS_TYPES,
    ...PRODUCT_SALE_TYPES,
    ...PRODUCT_CATALOG_TYPES,
    ...CATALOG_TYPES,
    ...CATALOG_SALE_TYPES,
    ...MONEY_PRODUCT_TYPES,
    ...MONEY_DEAL_TYPES,
    ...MARKETING_AD_TYPES,
    ...MARKETING_SALE_TYPES,
    ...MARKETING_ANALYTICS_TYPES,
    ...MARKETING_EMAIL_TYPES,
    ...BRIEF_SALE_TYPES,
    ...REVIEW_TYPES,
    ...REVIEW_SALE_TYPES,
    ...REVIEW_ORDER_TYPES,
    ...REVIEW_RETURN_TYPES,
    ...REVIEW_TICKET_TYPES,
    ...APPOINTMENT_EVENT_TYPES,
    ...AUDIENCE_PRODUCT_TYPES,
    ...AUDIENCE_CHECKOUT_TYPES,
    ...AUDIENCE_RETURN_TYPES,
    ...AUDIENCE_ORDER_TYPES,
    ...AUDIENCE_TICKET_TYPES,
    ...AUDIENCE_CONSENT_TYPES,
    ...AUDIENCE_SEND_TYPES,
    ...MONEY_RESULT_EVENT_TYPES,
    ...PAIRING_SALE_TYPES,
    ...PAIRING_CATALOG_TYPES,
    ...FUNNEL_ANALYTICS_TYPES,
    ...FUNNEL_PRODUCT_TYPES,
    ...FUNNEL_CHECKOUT_TYPES,
    ...FUNNEL_SALE_TYPES,
    ...FUNNEL_CATALOG_TYPES,
    ...PRICE_CATALOG_TYPES,
    ...PRICE_SUPPLIER_TYPES,
    ...PRICE_SALE_TYPES,
    ...PRICE_METAL_TYPES,
    ...SEASON_SALE_TYPES,
    ...SEASON_CATALOG_TYPES,
    ...SEASON_AD_TYPES,
    ...SEASON_EMAIL_TYPES,
    ...OTB_SALE_TYPES,
    ...OTB_CATALOG_TYPES,
    ...OTB_SUPPLIER_TYPES,
    ...OTB_ORDER_TYPES,
    ...RETURN_EVENT_TYPES,
    ...RETURN_SALE_TYPES,
    ...RETURN_PRODUCT_TYPES,
    ...GIFT_CARD_SALE_TYPES,
    ...GIFT_CARD_ORDER_TYPES,
    ...YEAR_REVIEW_EVENT_TYPES,
    ...CV_SALE_TYPES,
    ...CV_AD_TYPES,
    ...REPAIR_EVENT_TYPES,
    ...REPAIR_SALE_TYPES,
    ...MEMO_STOCK_TYPES,
    ...MEMO_TYPES,
    ...MEMO_SALE_TYPES,
    ...MEMO_APPOINTMENT_TYPES,
    ...GOLD_EVENT_TYPES,
    ...GOLD_METAL_TYPES,

    ...VENDOR_ORDER_TYPES,
    ...VENDOR_INVOICE_TYPES,
    ...VENDOR_STOCK_TYPES,
    ...VENDOR_SALE_TYPES,

    ...VIEW_MEASURES.flatMap((m) => m.eventTypes),
  ]),
].sort();
