import { describe, expect, it } from "vitest";
import type { Signal, StoredEvent } from "@karatos/core";
import {
  AUDIENCE_COOLDOWN_DAYS,
  AUDIENCE_EXPORT_COLUMNS,
  AUDIENCE_SEGMENT_IDS,
  asksAudiences,
  audienceContacts,
  audienceExport,
  audienceForMoneyList,
  audienceSettings,
  audiencesSummary,
  audiencesWithoutMembers,
  briefAudiences,
  buildAudiences,
  campaignGaps,
  cleanEmail,
  cleanFirstName,
  cleanPhone,
  isAudienceSegmentId,
  isMonday,
  type AudienceInput,
  type PaceRead,
} from "../src/index.js";

/** Audiences, the pure report: each rule's edges, the exclusions, the export's cleaning and the brief's Monday line. Every reference is made up. */

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

let n = 0;
function ev(source: string, type: string, occurredAt: string, payload: Record<string, unknown>): StoredEvent {
  n++;
  return { id: `evt_${String(n).padStart(4, "0")}`, organizationId: ORG, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload, sourceRef: { system: source, recordId: String(n) }, payloadSha256: "a".repeat(64), payloadClearedAt: null };
}
const read = (events: StoredEvent[]): PaceRead => ({ events, truncated: false });
function sig(kind: string, subject: string, v: Record<string, unknown>, observedAt: string, event = `evt_s${++n}`): Signal {
  return { id: `sig_${kind}_${n}`, organizationId: ORG, kind, subject: { kind: "customer", id: subject }, value: v, confidence: 1, derivedFromEventIds: [event], observedAt };
}
/** A sale's purchase and line signals, as the sales department writes them. */
function sale(id: string, customer: string, sku: string, cents: number, at: string): Signal[] {
  const event = `evt_sale_${id}`;
  return [sig("sale.customer_purchase", customer, { saleId: `shopify:order:${id}`, totalCents: cents }, at, event), { ...sig("sale.line", sku, { sku, quantity: 1 }, at, event), subject: { kind: "product", id: sku } }];
}
const consent = (customer: string, agreed: boolean, at: string) => sig("customer.profile", customer, { name: "x", marketingConsent: agreed }, at);
const product = (sku: string, title: string, cents: number, onHand: number, at = ago(500)) => ev("shopify", "product.updated", at, { productId: `shopify:product:${sku}`, title, variants: [{ sku, priceCents: cents, inventoryQuantity: onHand }] });

const input = (over: Partial<AudienceInput>): AudienceInput => ({ organizationId: ORG, timeZone: TZ, now: NOW, sales: [], signals: [], products: read([]), ...over });
const seg = (r: ReturnType<typeof buildAudiences>, id: string) => r.segments.find((s) => s.id === id)!;
const who = (r: ReturnType<typeof buildAudiences>, id: string) => seg(r, id).members.map((m) => m.customer);

describe("audiences: each segment's rule", () => {
  it("says no_data with nothing in, and every segment is there, at 0", () => {
    const r = buildAudiences(input({}));
    expect(r.status).toBe("no_data");
    expect(r.segments.map((s) => s.id).sort()).toEqual([...AUDIENCE_SEGMENT_IDS].sort());
    expect(r.segments.every((s) => s.size === 0 && s.valueCents === 0 && s.results === null)).toBe(true);
    expect(r.text).toContain("nothing has synced yet");
    expect(() => buildAudiences(input({ now: "soon" }))).toThrow(RangeError);
  });

  it("lapsed: $5,000 or more and 365 days idle, not 364 or $4,999.99", () => {
    const sales = [...sale("1", "c:a", "X", 500_000, ago(365)), ...sale("2", "c:b", "X", 500_000, ago(364)), ...sale("3", "c:c", "X", 499_999, ago(400))];
    const r = buildAudiences(input({ sales }));
    expect(who(r, "lapsed_best_customers")).toEqual(["c:a"]);
    expect(seg(r, "lapsed_best_customers").members[0]).toMatchObject({ baseCents: 500_000, valueCents: 15_000, reason: "lapsed_12_months" });
  });

  it("bridal follow-on: an engagement ring 30 to 548 days ago and no band since; a band before the ring doesn't count", () => {
    const products = read([product("ER", "Solitaire Ring", 300_000, 1), product("WB", "Wedding Band", 100_000, 1), product("ERB", "Engagement Ring Band Set", 500_000, 1)]);
    const sales = [
      ...sale("1", "c:in", "ER", 300_000, ago(30)),
      ...sale("2", "c:young", "ER", 300_000, ago(29)),
      ...sale("3", "c:old", "ER", 300_000, ago(549)),
      ...sale("4", "c:banded", "ER", 300_000, ago(100)),
      ...sale("5", "c:banded", "WB", 100_000, ago(50)),
      ...sale("6", "c:before", "WB", 100_000, ago(200)),
      ...sale("7", "c:before", "ER", 300_000, ago(100)),
      // A set named engagement and band is an engagement piece, never the band.
      ...sale("8", "c:set", "ERB", 500_000, ago(100)),
      // 548 days is still in: eighteen months, the last day.
      ...sale("9", "c:edge", "ER", 300_000, ago(548)),
    ];
    const r = buildAudiences(input({ sales, products }));
    expect(who(r, "bridal_follow_on").sort()).toEqual(["c:before", "c:edge", "c:in", "c:set"]);
    // Only the plain band is a band: its price is the base.
    expect(seg(r, "bridal_follow_on").members.every((m) => m.baseCents === 100_000)).toBe(true);
    // No priced band in the catalog: the default.
    const bare = buildAudiences(input({ sales: sale("1", "c:x", "ER", 300_000, ago(60)), products: read([product("ER", "Solitaire Ring", 300_000, 1)]) }));
    expect(seg(bare, "bridal_follow_on").members[0]!.baseCents).toBe(150_000);
    expect(seg(bare, "bridal_follow_on").formula).toContain("a typical wedding band ($1,500.00)");
  });

  it("anniversaries: a bridal purchase a year or more ago, its anniversary 0 to 30 days ahead", () => {
    const products = read([product("WB", "Wedding Band", 100_000, 1), product("CH", "Chain", 10_000, 1)]);
    const sales = [
      ...sale("1", "c:today", "WB", 100_000, "2025-12-18T17:00:00.000Z"),
      ...sale("2", "c:thirty", "WB", 100_000, "2024-01-17T17:00:00.000Z"),
      ...sale("3", "c:thirtyone", "WB", 100_000, "2025-01-18T17:00:00.000Z"),
      ...sale("4", "c:yesterday", "WB", 100_000, "2025-12-17T17:00:00.000Z"),
      ...sale("5", "c:chain", "CH", 10_000, "2025-12-20T17:00:00.000Z"),
      ...sale("6", "c:recent", "WB", 100_000, ago(5)),
      // Bought this morning: its "anniversary" is today, but no year has passed.
      ...sale("7", "c:new", "WB", 100_000, "2026-12-18T14:00:00.000Z"),
      // Two bridal purchases with anniversaries ahead: one entry, the first reason, as neither is worth more.
      ...sale("8", "c:two", "WB", 100_000, "2024-12-25T17:00:00.000Z"),
      ...sale("9", "c:two", "WB", 100_000, "2025-01-05T17:00:00.000Z"),
    ];
    const r = buildAudiences(input({ sales, products }));
    expect(who(r, "anniversaries_next_30_days").sort()).toEqual(["c:thirty", "c:today", "c:two"]);
    expect(seg(r, "anniversaries_next_30_days").members.find((m) => m.customer === "c:thirty")!.why).toContain("3 years on 2027-01-17");
    expect(seg(r, "anniversaries_next_30_days").members.find((m) => m.customer === "c:two")!.why).toContain("2 years on 2026-12-25");
  });

  it("occasions: only with consent on record, in the next 30 days", () => {
    const signals = [
      sig("customer.occasion", "c:yes", { customerId: "c:yes", occasion: "anniversary", month: 1, day: 10 }, ago(50)),
      sig("customer.occasion", "c:unknown", { customerId: "c:unknown", occasion: "birthday", month: 1, day: 10 }, ago(50)),
      sig("customer.occasion", "c:no", { customerId: "c:no", occasion: "birthday", month: 1, day: 10 }, ago(50)),
      sig("customer.occasion", "c:far", { customerId: "c:far", occasion: "birthday", month: 3, day: 10 }, ago(50)),
      // 45 days ahead: past the 30.
      sig("customer.occasion", "c:mid", { customerId: "c:mid", occasion: "birthday", month: 2, day: 1 }, ago(50)),
      sig("customer.occasion", "c:odd", { customerId: "c:odd", occasion: "name day", month: 12, day: 25 }, ago(50)),
      sig("customer.occasion", "c:bad", { customerId: "c:bad", occasion: "birthday", month: 13, day: 1 }, ago(50)),
      consent("c:yes", true, ago(60)),
      consent("c:no", false, ago(60)),
      consent("c:far", true, ago(60)),
      consent("c:mid", true, ago(60)),
      consent("c:odd", true, ago(60)),
      consent("c:bad", true, ago(60)),
    ];
    const r = buildAudiences(input({ signals, sales: sale("1", "c:z", "X", 50_000, ago(400)) }));
    expect(who(r, "occasions_next_30_days").sort()).toEqual(["c:odd", "c:yes"]);
    expect(seg(r, "occasions_next_30_days").members.map((m) => m.reason).sort()).toEqual(["occasion_anniversary", "occasion_other"]);
  });

  it("back in stock: back within 14 days, priced, and not bought since the wish", () => {
    const products = read([
      product("P1", "Pendant", 90_000, 0, ago(40)),
      ev("pos", "inventory.counted", ago(14), { sku: "P1", onHand: 2 }),
      product("P2", "Earrings", 50_000, 0, ago(40)),
      ev("pos", "inventory.counted", ago(15), { sku: "P2", onHand: 2 }),
      product("P3", "Free", 0, 0, ago(40)),
      ev("pos", "inventory.counted", ago(3), { sku: "P3", onHand: 1 }),
      product("P4", "Never out", 70_000, 3, ago(40)),
      product("P5", "Studs", 30_000, 0, ago(40)),
      ev("pos", "inventory.counted", ago(5), { sku: "P5", onHand: 1 }),
    ]);
    const wish = (c: string, sku: string) => sig("customer.wishlist", c, { customerId: c, sku }, ago(30));
    // c:f and c:g each wished for two pieces back in stock: once each, at the dearer piece, whichever came first.
    const signals = [wish("c:a", "P1"), wish("c:b", "P2"), wish("c:c", "P3"), wish("c:d", "P4"), wish("c:e", "P1"), wish("c:f", "P1"), wish("c:f", "P5"), wish("c:g", "P5"), wish("c:g", "P1")];
    const r = buildAudiences(input({ products, signals, sales: sale("1", "c:e", "P1", 90_000, ago(2)) }));
    expect(who(r, "back_in_stock_wish_lists").sort()).toEqual(["c:a", "c:f", "c:g"]);
    expect(seg(r, "back_in_stock_wish_lists").members.map((m) => m.baseCents)).toEqual([90_000, 90_000, 90_000]);
  });

  it("viewed but not bought: a left checkout in 30 days with a customer and no purchase since", () => {
    const co = (id: string, customer: string | undefined, at: string, completed = false) => ev("shopify", "checkout.abandoned", at, { checkoutId: id, createdAt: at, completedAt: completed ? at : null, ...(customer ? { customerId: customer } : {}), totalCents: 100_000, lines: [{ sku: "X" }] });
    const checkouts = read([co("1", "c:a", ago(30)), co("2", "c:b", ago(31)), co("3", undefined, ago(2)), co("4", "c:d", ago(2), true), co("5", "c:e", ago(10))]);
    const r = buildAudiences(input({ checkouts, sales: sale("1", "c:e", "X", 1_000, ago(5)) }));
    expect(who(r, "viewed_not_bought")).toEqual(["c:a"]);
    expect(seg(r, "viewed_not_bought").members[0]!.why).toContain("$1,000.00 checkout (X)");
  });

  it("repair customers who've never bought, valued at the store's average or the planning figure", () => {
    const signals = [sig("repair.ticket", "R-1", { ticketId: "R-1", customerId: "c:r" }, ago(10)), sig("repair.ticket", "R-2", { ticketId: "R-2", customerId: "c:buyer" }, ago(10)), sig("repair.ticket", "R-3", { ticketId: "R-3" }, ago(10))];
    const r = buildAudiences(input({ signals, sales: sale("1", "c:buyer", "X", 40_000, ago(100)) }));
    expect(who(r, "repair_never_bought")).toEqual(["c:r"]);
    expect(seg(r, "repair_never_bought").members[0]!.baseCents).toBe(40_000);
    const bare = buildAudiences(input({ signals: signals.slice(0, 1) }));
    expect(seg(bare, "repair_never_bought").members[0]!.baseCents).toBeGreaterThan(0);
  });

  it("second purchase: exactly one purchase, 30 to 90 days ago", () => {
    const sales = [...sale("1", "c:30", "X", 10_000, ago(30)), ...sale("2", "c:90", "X", 10_000, ago(90)), ...sale("3", "c:29", "X", 10_000, ago(29)), ...sale("4", "c:91", "X", 10_000, ago(91)), ...sale("5", "c:two", "X", 10_000, ago(60)), ...sale("6", "c:two", "X", 10_000, ago(50))];
    expect(who(buildAudiences(input({ sales })), "second_purchase").sort()).toEqual(["c:30", "c:90"]);
    // A sale sent again under its id is still one sale.
    expect(who(buildAudiences(input({ sales: [...sale("7", "c:dup", "X", 10_000, ago(40)), ...sale("7", "c:dup", "X", 10_000, ago(40))] })), "second_purchase")).toEqual(["c:dup"]);
  });
});

describe("audiences: who is kept out", () => {
  const base = (c: string, days = 40) => sale(c, c, "X", 10_000, ago(days));

  it("no consent where it is tracked; the latest statement of each channel stands; transactional changes nothing", () => {
    const consents = read([
      ev("klaviyo", "marketing.consent_changed", ago(5), { profileRef: "c:b", channel: "email", consent: "subscribed", changedAt: ago(5) }),
      ev("klaviyo", "marketing.consent_changed", ago(4), { profileRef: "c:c", channel: "email", consent: "unsubscribed", subscriptionType: "transactional" }),
      ev("attentive", "marketing.consent_changed", ago(4), { contactRefs: ["c:d"], channel: "sms", consent: "subscribed" }),
      ev("klaviyo", "marketing.consent_changed", ago(4), { profileRef: "c:e", channel: "email", consent: "suppressed" }),
      ev("klaviyo", "marketing.consent_changed", ago(4), { profileRef: "c:f", channel: "push", consent: "unsubscribed" }),
      ev("klaviyo", "marketing.consent_changed", ago(4), { profileRef: "c:g", channel: "email", consent: "maybe" }),
    ]);
    const signals = [consent("c:a", false, ago(100)), consent("c:b", false, ago(100)), consent("c:c", true, ago(100)), consent("c:d", false, ago(100))];
    const sales = ["c:a", "c:b", "c:c", "c:d", "c:e", "c:f", "c:g", "c:h"].flatMap((c) => base(c));
    const r = buildAudiences(input({ sales, signals, consents }));
    expect(who(r, "second_purchase").sort()).toEqual(["c:b", "c:c", "c:d", "c:f", "c:g", "c:h"]);
    expect(seg(r, "second_purchase").excluded).toMatchObject({ no_consent: 2 });
    expect(seg(r, "second_purchase").members.find((m) => m.customer === "c:d")!.consent).toEqual({ email: false, sms: true });
    // On record for c:b, c:c and c:d (a consent record or profile says yes or no); c:e and c:a are kept out for no
    // consent, and c:f (push only), c:g (an unknown word) and c:h (nothing) have none on record.
    expect([r.customers, r.consentKnown]).toEqual([6, 3]);
  });

  it("orders consent changes by when they changed, not when they were read, and ignores a statement dated after now", () => {
    const consents = read([
      // Read late, changed early: the unsubscribe that followed it stands.
      ev("klaviyo", "marketing.consent_changed", ago(2), { profileRef: "c:a", channel: "email", consent: "subscribed", changedAt: ago(20) }),
      ev("klaviyo", "marketing.consent_changed", ago(10), { profileRef: "c:a", channel: "email", consent: "unsubscribed", changedAt: ago(15) }),
      // An unsubscribe dated tomorrow hasn't happened yet.
      ev("klaviyo", "marketing.consent_changed", ago(3), { profileRef: "c:b", channel: "email", consent: "subscribed", changedAt: ago(3) }),
      ev("klaviyo", "marketing.consent_changed", ago(1), { profileRef: "c:b", channel: "email", consent: "unsubscribed", changedAt: ago(-1) }),
    ]);
    const r = buildAudiences(input({ sales: [...base("c:a"), ...base("c:b")], consents }));
    expect(who(r, "second_purchase")).toEqual(["c:b"]);
    expect(seg(r, "second_purchase").members[0]!.consent).toEqual({ email: true, sms: null });
  });

  it("an open ticket, but not a closed, solved, spam or trashed one; a ticket is read at its latest", () => {
    const t = (id: string, ref: string, fields: Record<string, unknown>, at = ago(3)) => ev("zendesk", "communication.ticket_updated", at, { ticketId: id, customerRefs: [ref], ...fields });
    const tickets = read([t("1", "c:a", { status: "open" }), t("2", "c:b", { status: "Solved" }), t("3", "c:c", { status: "open", spam: true }), t("4", "c:d", { status: "open", trashed: true }), t("5", "c:e", { status: "open" }, ago(10)), t("5", "c:e", { status: "closed" }, ago(2)), t("6", "c:f", {}), ev("zendesk", "communication.ticket_updated", ago(3), { ticketId: "7", status: "open", requester: "c:g" })]);
    const sales = ["c:a", "c:b", "c:c", "c:d", "c:e", "c:f", "c:g"].flatMap((c) => base(c));
    const r = buildAudiences(input({ sales, tickets }));
    expect(who(r, "second_purchase").sort()).toEqual(["c:b", "c:c", "c:d", "c:e"]);
    expect(seg(r, "second_purchase").excluded.complaint).toBe(3);
  });

  it("a refund or return in 90 days, by the sale, the order or the customer; a failed refund doesn't count", () => {
    const returns = read([
      ev("stripe", "payment.refund_updated", ago(10), { saleId: "shopify:order:c:a", status: "succeeded" }),
      ev("stripe", "payment.refund_updated", ago(10), { saleId: "shopify:order:c:b", status: "failed" }),
      ev("shopify", "sale.returned", ago(10), { saleId: "shopify:order:c:c", returnId: "r1", lines: [{ sku: "X", quantity: 1, refundCents: 10_000 }] }),
      ev("stripe", "payment.refund_updated", ago(91), { saleId: "shopify:order:c:d", status: "succeeded" }),
      ev("stripe", "payment.refund_updated", ago(10), { customerId: "c:e", status: "succeeded" }),
      ev("stripe", "payment.refund_updated", ago(10), { orderId: "o-f", status: "succeeded" }),
    ]);
    const orders = read([ev("shopify", "order.updated", ago(20), { orderId: "o-f", customerId: "c:f", financialStatus: "paid" }), ev("shopify", "order.updated", ago(20), { orderId: "o-g", customerId: "c:g", financialStatus: "partially_refunded" })]);
    const sales = ["c:a", "c:b", "c:c", "c:d", "c:e", "c:f", "c:g"].flatMap((c) => base(c));
    const r = buildAudiences(input({ sales, returns, orders }));
    expect(who(r, "second_purchase").sort()).toEqual(["c:b", "c:d"]);
    expect(seg(r, "second_purchase").excluded.refund).toBe(5);
  });

  it("a campaign that says who it reached within the cooldown; Klaviyo's campaigns keep nobody out", () => {
    const sends = read([
      ev("mailchimp", "marketing.group_membership_seen", ago(200), { groupId: "L", profileRef: "c:a" }),
      ev("mailchimp", "marketing.group_membership_seen", ago(200), { groupId: "L2", profileRef: "c:b" }),
      ev("mailchimp", "marketing.campaign_updated", ago(10), { campaignId: "m1", status: "sent", listId: "L", sentAt: ago(13.9) }),
      ev("mailchimp", "marketing.campaign_updated", ago(10), { campaignId: "m2", status: "sent", listId: "L2", sentAt: ago(14.1) }),
      ev("mailchimp", "marketing.campaign_updated", ago(1), { campaignId: "m3", status: "save", listId: "L2" }),
      // Scheduled, not sent, even with a send time past: it reached nobody.
      ev("mailchimp", "marketing.campaign_updated", ago(1), { campaignId: "m4", status: "schedule", listId: "L2", sentAt: ago(2) }),
      ev("attentive", "communication.message_logged", ago(3), { messageId: "a1", system: "Attentive", direction: "outbound", status: "sent", messageType: "ONE_TIME", customerRefs: ["c:c"] }),
      ev("attentive", "communication.message_logged", ago(3), { messageId: "a2", system: "Attentive", direction: "outbound", status: "sent", messageType: "TRIGGERED", contactRef: "c:d" }),
      ev("attentive", "communication.message_logged", ago(3), { messageId: "a3", system: "Attentive", direction: "outbound", status: "failed", messageType: "one_time", contactRef: "c:e" }),
      ev("klaviyo", "campaign.sent", ago(2), { campaignId: "k1", name: "x", channel: "email", costCents: 0 }),
      ev("klaviyo", "campaign.sent", ago(2), { campaignId: "k1", name: "x", channel: "email", costCents: 0 }),
    ]);
    const sales = ["c:a", "c:b", "c:c", "c:d", "c:e", "c:f"].flatMap((c) => base(c, 60));
    const r = buildAudiences(input({ sales, sends }));
    expect(who(r, "second_purchase").sort()).toEqual(["c:b", "c:d", "c:e", "c:f"]);
    expect(r.sends).toEqual({ campaigns: 3, recentlyReached: 2, systems: ["attentive", "mailchimp"], withoutRecipients: 1 });
    // A 30-day cooldown keeps c:b out too.
    const long = buildAudiences(input({ sales, sends, settings: { cooldownDays: 30 } }));
    expect(who(long, "second_purchase").sort()).toEqual(["c:d", "c:e", "c:f"]);
    expect(long.settings.cooldownDays).toBe(30);
  });

  it("checks each exclusion in order, counting each customer once", () => {
    const signals = [consent("c:a", false, ago(100))];
    const tickets = read([ev("zendesk", "communication.ticket_updated", ago(3), { ticketId: "1", status: "open", customerRefs: ["c:a", "c:b"] })]);
    const r = buildAudiences(input({ sales: [...base("c:a"), ...base("c:b")], signals, tickets }));
    expect(seg(r, "second_purchase").excluded).toEqual({ no_consent: 1, complaint: 1, refund: 0, recently_sent: 0 });
  });
});

describe("audiences: later campaigns' results", () => {
  it("credits each purchase within 14 days to the latest campaign before it, for those in the segment when it went out", () => {
    const sends = read([
      ev("attentive", "communication.message_logged", ago(40), { messageId: "1", system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: "w1", contactRef: "c:a" }),
      ev("attentive", "communication.message_logged", ago(40), { messageId: "2", system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: "w1", contactRef: "c:b" }),
      ev("attentive", "communication.message_logged", ago(30), { messageId: "3", system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: "w2", contactRef: "c:a" }),
      ev("attentive", "communication.message_logged", ago(40), { messageId: "4", system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: "w1", contactRef: "c:out" }),
    ]);
    const sales = [
      ...sale("a1", "c:a", "X", 10_000, ago(80)),
      ...sale("a2", "c:a", "X", 25_000, ago(25)),
      ...sale("b1", "c:b", "X", 10_000, ago(80)),
      ...sale("b2", "c:b", "X", 99_000, ago(20)),
      // Not a first-time buyer when the campaign went out.
      ...sale("o1", "c:out", "X", 10_000, ago(200)),
      ...sale("o2", "c:out", "X", 10_000, ago(150)),
      ...sale("o3", "c:out", "X", 40_000, ago(35)),
    ];
    const r = buildAudiences(input({ sales, sends }));
    // w1 reached a and b, w2 reached a: three pairs. a bought 5 days after w2 (credited to w2); b 20 days after w1, too late.
    expect(seg(r, "second_purchase").results).toMatchObject({ campaigns: 2, reached: 3, converted: 1, revenueCents: 25_000, stillOpen: 0, systems: ["attentive"] });
    expect(seg(r, "lapsed_best_customers").results).toMatchObject({ campaigns: 0, reached: 0 });
  });

  it("credits a purchase after two campaigns to the later one, leaving the earlier one closed, not still open", () => {
    const msg = (id: string, campaign: string, days: number) => ev("attentive", "communication.message_logged", ago(days), { messageId: id, system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: campaign, contactRef: "c:a" });
    const sends = read([msg("1", "early", 20), msg("2", "late", 8)]);
    const sales = [...sale("a1", "c:a", "X", 10_000, ago(60)), ...sale("a2", "c:a", "X", 30_000, ago(7))];
    const r = buildAudiences(input({ sales, sends }));
    // Both campaigns reached c:a as a first-time buyer; the purchase came 13 days after the first and 1 after the second.
    // Credited to the later one; the earlier one's 14 days are over, so nothing is still open.
    expect(seg(r, "second_purchase").results).toMatchObject({ campaigns: 2, reached: 2, converted: 1, revenueCents: 30_000, stillOpen: 0 });
  });
});

describe("audiences: the export", () => {
  it("cleans email, phone and first name with a scan, never a formula", () => {
    expect(cleanEmail(" ana@example.test ")).toBe("ana@example.test");
    for (const bad of ["=cmd@example.test", "+x@example.test", "a@@example.test", "@example.test", "a b@example.test", "ana@sub..example.test", "ana@.example.test", "ana.example.test", "ana@", "a@b@example.test", 5, null, `${"a".repeat(250)}@example.test`]) expect(cleanEmail(bad), String(bad)).toBeNull();
    expect(cleanPhone("+1 (212) 555-0101")).toBe("+1 (212) 555-0101");
    expect(cleanPhone("212.555.0101")).toBe("212.555.0101");
    for (const bad of ["=1+2", "555-01", "212-555-0101 x9", "1+212-555-0101", "".padEnd(17, "5"), 2125550101]) expect(cleanPhone(bad), String(bad)).toBeNull();
    expect(cleanFirstName(" Zoë ")).toBe("Zoë");
    expect(cleanFirstName("Mary-Ann O'Neil")).toBe("Mary-Ann O'Neil");
    for (const bad of ["=HYPERLINK(1)", "-Ann", "@x", "Ann3", "", "x".repeat(61), 1]) expect(cleanFirstName(bad), String(bad)).toBeNull();
  });

  it("reads contact details from the latest uncleared profile, merged field by field, through identity", () => {
    const p = (at: string, fields: Record<string, unknown>) => ev("pos", "customer.profile_updated", at, { customerId: "c:a", name: "Ana Example", marketingConsent: true, ...fields });
    const cleared = { ...p(ago(1), { email: "late@example.test" }), payloadClearedAt: ago(0) };
    const contacts = audienceContacts(read([p(ago(10), { email: "old@example.test", phone: "212-555-0101" }), p(ago(5), { email: "ana@example.test", firstName: "Ana" }), p(ago(3), { phone: "212-555-0109" }), cleared, ev("pos", "customer.profile_updated", ago(5), { customerId: "c:b", name: "x", marketingConsent: true })]), (r) => (r === "c:a" ? "root:a" : r));
    expect([...contacts]).toEqual([["root:a", { email: "ana@example.test", phone: "212-555-0109", firstName: "Ana" }]]);
  });

  it("writes only the allowed columns, email unless opted out, phone only with text consent, quoting what needs it", () => {
    const member = (customer: string, email: boolean | null, sms: boolean | null) => ({ customer, reason: "first_purchase" as const, why: "", baseCents: 1, valueCents: 1, consent: { email, sms }, eventIds: [], signalIds: [] });
    const contacts = new Map([
      ["c:a", { email: "a@example.test", phone: "212-555-0101", firstName: "Ann Marie" }],
      ["c:b", { email: "b@example.test", phone: "212-555-0102", firstName: null }],
      ["c:c", { email: "c@example.test", phone: null, firstName: "Cy" }],
      ["c:d", { email: null, phone: "212-555-0104", firstName: "Di" }],
      ["c:q", { email: "q@example.test", phone: null, firstName: 'O"Q' }],
    ]);
    const out = audienceExport({ id: "second_purchase", members: [member("c:a", true, true), member("c:b", null, false), member("c:c", false, null), member("c:d", true, null), member("c:none", true, true), member("c:q", true, null)] }, contacts);
    expect(out.csv.split("\r\n")).toEqual([AUDIENCE_EXPORT_COLUMNS.join(","), "a@example.test,212-555-0101,Ann Marie,second_purchase,first_purchase", "b@example.test,,,second_purchase,first_purchase", 'q@example.test,,"O""Q",second_purchase,first_purchase', ""]);
    expect([out.rows, out.withoutContact]).toEqual([3, 3]);
    expect(AUDIENCE_EXPORT_COLUMNS).toEqual(["email", "phone", "first_name", "segment_id", "reason_code"]);
  });
});

describe("audiences: around the instance", () => {
  const sales = [...sale("1", "c:a", "X", 600_000, ago(400)), ...sale("2", "c:b", "X", 100_000, ago(40)), ...sale("3", "c:c", "X", 50_000, ago(40))];

  it("names the two biggest segments with anyone in them on Mondays only", () => {
    const r = buildAudiences(input({ sales }));
    expect(isMonday("2026-12-21")).toBe(true);
    expect(isMonday("2026-12-22")).toBe(false);
    expect(briefAudiences(r, "2026-12-22")).toBeNull();
    const b = briefAudiences(r, "2026-12-21")!;
    expect(b.top.map((s) => [s.id, s.size, s.valueCents])).toEqual([
      ["lapsed_best_customers", 1, 18_000],
      ["second_purchase", 2, 6_000],
    ]);
    expect(b.text).toContain("The two biggest audiences by value this week: Lapsed best customers (1 customer, about $180.00) and First-time buyers 30 to 90 days ago (2 customers, about $60.00).");
    const one = briefAudiences(buildAudiences(input({ sales: sales.slice(0, 2) })), "2026-12-21")!;
    expect(one.text).toContain("The biggest audience by value this week: Lapsed best customers");
    expect(briefAudiences(buildAudiences(input({})), "2026-12-21")).toBeNull();
    // Worked out as of now: a Monday weeks back or ahead has none.
    expect(briefAudiences(r, "2026-12-14")).not.toBeNull();
    expect(briefAudiences(r, "2026-12-07")).toBeNull();
    expect(briefAudiences(r, "2026-12-28")).toBeNull();
  });

  it("hands the money list the biggest segment, and nothing when every segment is empty", () => {
    expect(audienceForMoneyList(buildAudiences(input({ sales })))!.segment).toMatchObject({ id: "lapsed_best_customers", size: 1, valueCents: 18_000, rate: 0.03 });
    expect(audienceForMoneyList(buildAudiences(input({})))).toBeNull();
  });

  it("gives Slack and ask sizes and values only", () => {
    const r = buildAudiences(input({ sales }));
    const said = audiencesSummary(r);
    expect(said).toContain("Lapsed best customers (lapsed_best_customers): 1 customer, about $180.00");
    expect(said).not.toContain("c:a");
    expect(JSON.stringify(audiencesWithoutMembers(r))).not.toContain("c:a");
    expect(audiencesSummary({ ...r, customers: null, totalValueCents: null, segments: r.segments.map((s) => ({ ...s, size: null, valueCents: null })) })).toContain("not connected");
  });

  it("recognizes who to email, text or win back", () => {
    for (const q of ["Who should we email?", "which customers should we win back", "who to text this week", "Show audiences", "our segments", "who should we send a campaign to", "Which people should we reach out to?", "winback list"]) expect(asksAudiences(q), q).toBe(true);
    for (const q of ["Who is waiting on a reply?", "what sold today", "who emailed us", "Is Klaviyo syncing?", "who should we ask for a review"]) expect(asksAudiences(q), q).toBe(false);
  });

  it("bounds the cooldown and knows its segment ids", () => {
    expect(audienceSettings({})).toEqual({ cooldownDays: AUDIENCE_COOLDOWN_DAYS });
    expect(audienceSettings({ cooldownDays: 90 }).cooldownDays).toBe(90);
    for (const bad of [0, 91, 2.5, Number.NaN]) expect(() => audienceSettings({ cooldownDays: bad }), String(bad)).toThrow(RangeError);
    expect(isAudienceSegmentId("second_purchase")).toBe(true);
    expect(isAudienceSegmentId("everyone")).toBe(false);
  });

  it("measures days between campaigns that reached the same customer", () => {
    const m = (id: string, ref: string, at: string) => ev("attentive", "communication.message_logged", at, { messageId: id, system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: id, contactRef: ref });
    const sends = read([m("1", "c:a", ago(30)), m("2", "c:a", ago(23)), m("3", "c:a", ago(20.5)), m("4", "c:b", ago(200)), m("5", "c:b", ago(10)), m("6", "c:c", ago(5))]);
    expect(campaignGaps(sends, ago(25), NOW)).toEqual([7, 2.5, 190]);
    expect(campaignGaps(sends, ago(15), NOW, () => "one")).toEqual([10.5, 5]);
  });
});
