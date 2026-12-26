import type { Signal, StoredEvent } from "@karatos/core";
import { stored } from "./product-fixture.js";

/**
 * The gift card desk fixture: a store with a Shopify site, a Square counter and a point-of-sale export, the day after the
 * holidays (2026-12-26). Every time is 15:00 UTC, so a store-local day in New York is the UTC day and days are whole.
 * Every figure the tests check is worked out by hand here. Every reference is made up.
 *
 * Cards sold:
 * - G1: Shopify gs1, 2025-12-10 (holiday 2025), online, buyer b1, $100. b1 pays $100 of a $180 sale with it on
 *   2026-01-20: matched by buyer, 41 days, $80 over the card. Balance 0.
 * - G2: point-of-sale gs2, 2026-11-20 (holiday 2026), store, buyer p1, recipient p9, card CARD-A, $200. Spent by card
 *   on 2026-12-05: $200 of a $350 sale, 15 days, $150 over. Balance 0.
 * - G3a, G3b: Shopify gs3, 2026-11-25 (holiday 2026), online, buyer b3, a line of 2 × $50. Never spent: 31 days old,
 *   past the 30-day nudge age. Balance $50 each.
 * - G4: Square gs4, 2026-12-20 (holiday 2026), store, no customer, $75. Never spent, 6 days old. Balance $75.
 * - G5: Shopify gs5, 2026-06-15, online, buyer b5, recipient r5, $150. r5 spends $60 of a $60 sale on 2026-07-01:
 *   matched by recipient, 16 days, $0 over. Balance $90.
 * - G6: Square gs6, 2026-09-01, store, no customer, $100. Square customer q spends $30 of a $50 sale on 2026-09-10:
 *   no card of theirs, so allocated to the oldest Square card with a balance (G6; G5 is r5's), 9 days, $20 over.
 *   Balance $70.
 * And a Square redemption on 2026-03-01 by u: $40 of a $40 sale, when no card had a balance: unmatched, $0 over.
 *
 * Issued: 7 cards, $725. Last 30 days (from 2026-11-27): G4, 1, $75. Last 90 (from 2026-09-28): G2, G3a, G3b, G4, 4,
 * $375. Last 365 (from 2025-12-27): all but G1, 6, $625. By channel over the year: store G2+G4+G6 3, $375; online
 * G3a+G3b+G5 3, $250. Holiday 2026 (under way): 4 cards, $375, 4 of the year's 6 (66.67%). Holiday 2025: 1, $100, 1 of 1.
 *
 * Outstanding: G3a $50 + G3b $50 (31 days: 31 to 90) + G4 $75 (6: 0 to 30) + G5 $90 (194 days: 181 to 365) + G6 $70
 * (116 days: 91 to 180) = 5 cards, $335; on holiday cards G3a + G3b + G4 = $175.
 *
 * Redeemed: 4 of 7 (57.14%); $100 + $200 + $60 + $30 = $390 of $725 (53.79%). Methods: card 1, recipient 1, buyer 1,
 * allocated 1. Unmatched: 1, $40.
 *
 * Spend over the card, the last year's visits with a total (all 5): overs 80, 150, 0, 20, 0. Median $20; total $250;
 * card $430; ratio 250 / 430 = 0.5814; 3 visits over. Fewer than 10 visits: the planning 40% uplift.
 *
 * Days to first: 41, 15, 16, 9: median 15.5, p75 16; observed (not allocated) 41, 15, 16: median 16.
 *
 * Nudge: cards at least 120 days old unredeemed at 30 days: G1 only (redeemed at 41, within 120: later 1 of 1), fewer
 * than 10, so the planning 25%. Unredeemed past 30 days: G3a, G3b, $100, both holiday, both with a known buyer.
 * Value: $100 × 25% × 1.4 = $35.00, of which $100 × 25% × 0.4 = $10.00 is spend above the cards. Each item:
 * round(5000 × 1.4) = 7000, × 25% = $17.50.
 */

export const ORG = "example-jewelers";
export const NOW = "2026-12-26T15:00:00.000Z";
export const TZ = "America/New_York";
const at = (day: string) => `${day}T15:00:00.000Z`;

let n = 0;
const ev = (source: string, type: string, day: string, payload: Record<string, unknown>, id = `e${++n}`): StoredEvent => stored(id, type, at(day), payload, source);

interface Line {
  sku: string;
  quantity: number;
  unitPriceCents: number;
  giftCard?: true;
  giftCardRef?: string;
  recipientId?: string;
}
type Pay = { method: string; amountCents: number; giftCardRef?: string };

export const giftSale = (source: string, saleId: string, day: string, customerId: string | null, channel: string, lines: Line[], payments?: Pay[]) => {
  const totalCents = lines.reduce((t, l) => t + l.quantity * l.unitPriceCents, 0);
  return ev(source, "sale.completed", day, { saleId, ...(customerId ? { customerId } : {}), channel, lines: lines.map((l) => ({ ...l, discountCents: 0 })), totalCents, payments: payments ?? [{ method: "card", amountCents: totalCents }] }, `sale_${saleId}`);
};

/** A `sale.credit_redeemed` signal, as the sales department writes one for a gift card payment. */
export const redeemed = (saleId: string, day: string, customerId: string | null, amountCents: number, giftCardRef?: string, part = 0): Signal => ({
  id: `sig_sale.credit_redeemed_order_${saleId}#credit${part}_sale_${saleId}`,
  organizationId: ORG,
  kind: "sale.credit_redeemed",
  subject: { kind: "order", id: `${saleId}#credit${part}` },
  value: { saleId, customerId, amountCents, ...(giftCardRef ? { giftCardRef } : {}) },
  confidence: 1,
  derivedFromEventIds: [`sale_${saleId}`],
  observedAt: at(day),
});

export const CARD_A = "pos:generic:gift_card:0a1b2c3d4e5f6a7b";
const gc = (sku: string, cents: number, extra: Partial<Line> = {}): Line => ({ sku, quantity: 1, unitPriceCents: cents, giftCard: true, ...extra });
const ring = (cents: number): Line => ({ sku: "RING-1", quantity: 1, unitPriceCents: cents });

export function giftCardEvents(): StoredEvent[] {
  return [
    // Cards sold.
    giftSale("shopify", "shopify:order:gs1", "2025-12-10", "shopify:customer:b1", "online", [gc("GIFT-100", 10_000)]),
    giftSale("inventory_pos", "pos:sale:gs2", "2026-11-20", "pos:customer:p1", "store", [gc("GIFT-200", 20_000, { giftCardRef: CARD_A, recipientId: "pos:customer:p9" })]),
    giftSale("shopify", "shopify:order:gs3", "2026-11-25", "shopify:customer:b3", "online", [{ ...gc("GIFT-50", 5_000), quantity: 2 }]),
    giftSale("square", "square:order:gs4", "2026-12-20", null, "store", [gc("GIFT-75", 7_500)]),
    giftSale("shopify", "shopify:order:gs5", "2026-06-15", "shopify:customer:b5", "online", [gc("GIFT-150", 15_000, { recipientId: "shopify:customer:r5" })]),
    giftSale("square", "square:order:gs6", "2026-09-01", null, "store", [gc("GIFT-100", 10_000)]),
    // Visits paid in part with a card.
    giftSale("shopify", "shopify:order:rd1", "2026-01-20", "shopify:customer:b1", "online", [ring(18_000)], [{ method: "gift_card", amountCents: 10_000 }, { method: "card", amountCents: 8_000 }]),
    giftSale("inventory_pos", "pos:sale:rd2", "2026-12-05", "pos:customer:p9", "store", [ring(35_000)], [{ method: "gift_card", amountCents: 20_000, giftCardRef: CARD_A }, { method: "card", amountCents: 15_000 }]),
    giftSale("shopify", "shopify:order:rd5", "2026-07-01", "shopify:customer:r5", "online", [ring(6_000)], [{ method: "gift_card", amountCents: 6_000 }]),
    giftSale("square", "square:order:rd6", "2026-09-10", "square:customer:q", "store", [ring(5_000)], [{ method: "gift_card", amountCents: 3_000 }, { method: "cash", amountCents: 2_000 }]),
    giftSale("square", "square:order:rdu", "2026-03-01", "square:customer:u", "store", [ring(4_000)], [{ method: "gift_card", amountCents: 4_000 }]),
  ];
}

export function giftCardSignals(): Signal[] {
  return [
    redeemed("shopify:order:rd1", "2026-01-20", "shopify:customer:b1", 10_000),
    redeemed("pos:sale:rd2", "2026-12-05", "pos:customer:p9", 20_000, CARD_A),
    redeemed("shopify:order:rd5", "2026-07-01", "shopify:customer:r5", 6_000),
    redeemed("square:order:rd6", "2026-09-10", "square:customer:q", 3_000),
    redeemed("square:order:rdu", "2026-03-01", "square:customer:u", 4_000),
  ];
}
