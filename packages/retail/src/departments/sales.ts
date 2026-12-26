import { z } from "zod";
import { returnReasonOf } from "@karatos/core";
import type { DepartmentModule } from "../department.js";
import { ASSUMPTIONS, dollars, entityFrom, estimate, extractor, recommend, signalFrom, value } from "../department.js";

export const PAYMENT_METHODS = ["card", "cash", "check", "financing", "trade_in", "gift_card", "wire", "other"] as const;

const SaleCompleted = z.object({
  saleId: z.string().min(1),
  customerId: z.string().min(1).optional(),
  channel: z.enum(["store", "online", "phone", "event"]),
  lines: z
    .array(
      z.object({
        sku: z.string().min(1),
        quantity: z.number().int().positive(),
        unitPriceCents: z.number().int().nonnegative(),
        discountCents: z.number().int().nonnegative().default(0),
        /** The line sells a gift card (Shopify's isGiftCard, Square's GIFT_CARD line, a POS export's gift card column). */
        giftCard: z.boolean().optional(),
        /** The card's keyed reference, when the system names the card; never its number. */
        giftCardRef: z.string().min(1).optional(),
        /** Who the card is for, as a keyed customer reference, when the system says. */
        recipientId: z.string().min(1).optional(),
      }),
    )
    .min(1),
  totalCents: z.number().int().nonnegative(),
  /** A gift card payment may carry the card's keyed reference (giftCardRef), never its number. */
  payments: z.array(z.object({ method: z.enum(PAYMENT_METHODS), amountCents: z.number().int().positive(), giftCardRef: z.string().min(1).optional() })).min(1),
  salespersonId: z.string().optional(),
});

const SaleReturned = z.object({
  saleId: z.string().min(1),
  returnId: z.string().min(1),
  lines: z.array(z.object({ sku: z.string().min(1), quantity: z.number().int().positive(), refundCents: z.number().int().nonnegative() })).min(1),
  reason: z.string().optional(),
});

export type SaleCompletedPayload = z.infer<typeof SaleCompleted>;

/**
 * Sales and point of sale, in store and online. Its signals feed inventory
 * (sell-through), clienteling (lifetime value) and compliance (cash).
 */
export const sales: DepartmentModule = {
  id: "sales",
  name: "Sales and POS",
  purpose: "Every sale and return, across the counter, website, phone and trunk shows.",
  events: { "sale.completed": SaleCompleted, "sale.returned": SaleReturned },
  normalizers: [
    entityFrom<SaleCompletedPayload>("sales-orders", "sale.completed", (p) => ({
      ref: { kind: "order", id: p.saleId },
      attributes: { channel: p.channel, totalCents: p.totalCents, customerId: p.customerId ?? null, lines: p.lines },
    })),
  ],
  extractors: [
    extractor("sales-signals", (event) => {
      if (event.type === "sale.completed") {
        const p = SaleCompleted.parse(event.payload);
        const lines = p.lines.map((line, part) =>
          signalFrom(
            event,
            "sale.line",
            { kind: "product", id: line.sku },
            // A gift card line says so, so pairings can leave it out of what sells together.
            { sku: line.sku, quantity: line.quantity, revenueCents: line.unitPriceCents * line.quantity - line.discountCents, ...(line.giftCard ? { giftCard: true } : {}) },
            { part },
          ),
        );
        const customer = p.customerId
          ? [signalFrom(event, "sale.customer_purchase", { kind: "customer", id: p.customerId }, { saleId: p.saleId, totalCents: p.totalCents })]
          : [];
        const cash = p.payments
          .filter((pay) => pay.method === "cash")
          .map((pay, i) =>
            signalFrom(event, "payment.cash_received", { kind: "order", id: `${p.saleId}#${i}` }, {
              saleId: p.saleId,
              customerId: p.customerId ?? null,
              amountCents: pay.amountCents,
            }),
          );
        // Store credit (a gift card) spent on the sale: the returns desk's and money list results' credit redeemed, and the
        // gift card desk's redemptions, with the card's keyed reference when the system names the card.
        const credit = p.payments
          .filter((pay) => pay.method === "gift_card")
          .map((pay, i) =>
            signalFrom(event, "sale.credit_redeemed", { kind: "order", id: `${p.saleId}#credit${i}` }, {
              saleId: p.saleId,
              customerId: p.customerId ?? null,
              amountCents: pay.amountCents,
              ...(pay.giftCardRef ? { giftCardRef: pay.giftCardRef } : {}),
            }),
          );
        return [...lines, ...customer, ...cash, ...credit];
      }
      if (event.type === "sale.returned") {
        const p = SaleReturned.parse(event.payload);
        // Why it came back, as a code only: the reason's text can name a person and isn't kept past retention, the
        // code is, so the returns desk reads the same reason before and after.
        const code = returnReasonOf(p.reason);
        const why = code ? [signalFrom(event, "sale.return_reason", { kind: "return", id: p.returnId }, { returnId: p.returnId, saleId: p.saleId, reason: code })] : [];
        return [...why, ...p.lines.map((line, part) =>
          signalFrom(
            event,
            "sale.return_line",
            { kind: "product", id: line.sku },
            { sku: line.sku, quantity: line.quantity, refundCents: line.refundCents, reason: p.reason ?? null },
            { part },
          ),
        )];
      }
      if (event.type === "payment.refund_updated") {
        // A refund that says why (Square, WooCommerce): the reason's code, by the order or sale it refunded.
        const p = event.payload;
        const code = returnReasonOf(p.reason);
        const orderId = typeof p.orderId === "string" && p.orderId ? p.orderId : null;
        const saleId = typeof p.saleId === "string" && p.saleId ? p.saleId : null;
        const on = orderId ?? saleId;
        if (!code || !on) return [];
        return [signalFrom(event, "payment.refund_reason", { kind: "order", id: on }, { orderId, saleId, reason: code })];
      }
      return [];
    }),
  ],
  reasoners: [
    {
      name: "sales.high-return-rate",
      reason: ({ organizationId, signals, now }) => {
        const bySku = new Map<string, { sold: number; returned: number; basedOn: typeof signals }>();
        for (const s of signals) {
          if (s.kind !== "sale.line" && s.kind !== "sale.return_line") continue;
          const v = value<{ sku: string; quantity: number }>(s);
          const row = bySku.get(v.sku) ?? { sold: 0, returned: 0, basedOn: [] };
          if (s.kind === "sale.line") row.sold += v.quantity;
          else row.returned += v.quantity;
          row.basedOn.push(s);
          bySku.set(v.sku, row);
        }
        return [...bySku.entries()]
          .filter(([, r]) => r.sold >= 4 && r.returned / r.sold >= 0.25)
          .map(([sku, r]) =>
            recommend({
              department: "sales",
              key: `returns_${sku}`,
              organizationId,
              summary: `${sku} has been returned ${r.returned} of ${r.sold} times (${Math.round((r.returned / r.sold) * 100)}%). Check its photos, description, sizing and build quality before restocking.`,
              confidence: Math.min(0.95, 0.5 + r.sold / 40),
              expectedImpact: "Fewer refunds and restocking costs",
              impact: estimate(
                "saves",
                `Handling ${r.returned} ${r.returned === 1 ? "return" : "returns"} again over the next ${r.sold} sold, at ${dollars(ASSUMPTIONS.returnCostCents.likely)} each for shipping, repacking, card fees and staff time, if the cause is fixed.`,
                (a) => r.returned * a("returnCostCents"),
              ),
              basedOn: r.basedOn,
              now,
            }),
          );
      },
    },
  ],
};
