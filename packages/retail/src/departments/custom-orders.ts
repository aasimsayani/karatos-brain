import type { Reasoner, Signal } from "@karatos/core";
import { z } from "zod";
import type { DepartmentModule } from "../department.js";
import { calendarDaysSince, daysBetween, dollars, entityFrom, estimate, extractor, latestBySubject, measured, recommend, signalFrom, value } from "../department.js";

export const CUSTOM_STAGES = ["design", "cad", "approval", "casting", "setting", "finishing", "ready", "delivered", "cancelled"] as const;
type Stage = (typeof CUSTOM_STAGES)[number];

const CustomOrderCreated = z.object({
  orderId: z.string().min(1),
  customerId: z.string().min(1),
  description: z.string().min(1),
  quotedCents: z.number().int().positive(),
  dueBy: z.iso.date(),
});
const StageChanged = z.object({ orderId: z.string().min(1), stage: z.enum(CUSTOM_STAGES) });
const PaymentReceived = z.object({ orderId: z.string().min(1), amountCents: z.number().int().positive() });

type Order = z.infer<typeof CustomOrderCreated>;
/** Days a custom order sits at one stage before the progress rule asks what's holding it up: CUSTOM_ORDER_STALLED_DAYS's default. */
export const CUSTOM_ORDER_STALLED_DAYS = 14;
/** The progress rule's name, by which an instance's own CUSTOM_ORDER_STALLED_DAYS puts its rule in place of the default. */
export const CUSTOM_ORDER_PROGRESS_RULE = "custom-orders.progress";
/** Days before its due date that an order still early in the work is raised as at risk: CUSTOM_ORDER_AT_RISK_DAYS's default. */
export const CUSTOM_ORDER_AT_RISK_DAYS = 7;
/** Stages a custom order is finished in, where the progress rule never calls it stalled. */
export const CUSTOM_DONE_STAGES: readonly (typeof CUSTOM_STAGES)[number][] = ["ready", "delivered", "cancelled"];
const DONE: readonly Stage[] = CUSTOM_DONE_STAGES;
/** Stages from which a custom order is no longer early in the work, so the progress rule never calls it at risk. */
export const CUSTOM_LATE_STAGES: readonly Stage[] = ["finishing", ...DONE];
const LATE_STAGES: readonly Stage[] = CUSTOM_LATE_STAGES;

/**
 * Builds the progress rule: a custom order at one unfinished stage `stalledAfterDays` or more, one due within
 * `atRiskDays` calendar days (or past due) that is still early in the work, and one ready with a balance to
 * collect. CUSTOM_ORDER_STALLED_DAYS and CUSTOM_ORDER_AT_RISK_DAYS set the days.
 */
export function customOrderProgressReasoner(stalledAfterDays: number = CUSTOM_ORDER_STALLED_DAYS, atRiskDays: number = CUSTOM_ORDER_AT_RISK_DAYS): Reasoner {
  if (!(stalledAfterDays > 0)) throw new RangeError("the stalled limit must be more than 0 days");
  if (!(atRiskDays >= 1)) throw new RangeError("the at-risk lead must be at least 1 day");
  return {
    name: CUSTOM_ORDER_PROGRESS_RULE,
    reason: ({ organizationId, signals, now }) => {
      const orders = latestBySubject(signals, ["custom.order"]);
      const stages = latestBySubject(signals, ["custom.stage"]);
      const payments = new Map<string, Signal[]>();
      for (const s of signals.filter((s) => s.kind === "custom.payment")) {
        payments.set(s.subject.id, [...(payments.get(s.subject.id) ?? []), s]);
      }

      return [...orders.entries()].flatMap(([key, orderSignal]) => {
        const stageSignal = stages.get(key);
        if (!stageSignal) return [];
        const o = value<Order>(orderSignal);
        const stage = value<{ stage: Stage }>(stageSignal).stage;
        const paid = (payments.get(o.orderId) ?? []).reduce((sum, s) => sum + value<{ amountCents: number }>(s).amountCents, 0);
        const basedOn = [orderSignal, stageSignal, ...(payments.get(o.orderId) ?? [])];
        const base = { department: "custom_orders", organizationId, basedOn, now };
        const out = [];

        const inStage = daysBetween(stageSignal.observedAt, now);
        if (!DONE.includes(stage) && inStage >= stalledAfterDays) {
          out.push(
            recommend({
              ...base,
              key: `stalled_${o.orderId}`,
              summary: `Custom order ${o.orderId} (${o.description}) has been in ${stage} for ${inStage} days. Find out what's holding it up.`,
              confidence: 0.75,
              expectedImpact: "Keeps custom work moving toward its due date",
            }),
          );
        }
        const daysLeft = -calendarDaysSince(o.dueBy, now);
        if (!LATE_STAGES.includes(stage) && daysLeft <= atRiskDays) {
          out.push(
            recommend({
              ...base,
              key: `at_risk_${o.orderId}`,
              summary: `Custom order ${o.orderId} ${daysLeft < 0 ? `was due ${-daysLeft} days ago` : `is due in ${daysLeft} days`} but is only at ${stage}. Tell the customer now or expedite the work.`,
              confidence: 0.85,
              expectedImpact: "Avoids a missed promise on a high-value order",
            }),
          );
        }
        if (stage === "ready" && paid < o.quotedCents) {
          out.push(
            recommend({
              ...base,
              key: `balance_${o.orderId}`,
              summary: `Custom order ${o.orderId} is ready with ${dollars(o.quotedCents - paid)} still due. Collect the balance when the customer picks it up.`,
              confidence: 0.9,
              expectedImpact: `Collects ${dollars(o.quotedCents - paid)}`,
              impact: measured(estimate("protects", `The ${dollars(o.quotedCents - paid)} balance, collected at pickup.`, () => o.quotedCents - paid), {
                signalKind: "custom.payment",
                subject: { kind: "custom_order", id: o.orderId },
                centsField: "amountCents",
                share: 1,
                windowDays: 30,
                label: "payments",
              }),
            }),
          );
        }
        return out;
      });
    },
  };
}

/** Custom design and special orders, from sketch to delivery. */
export const customOrders: DepartmentModule = {
  id: "custom_orders",
  name: "Custom and Special Orders",
  purpose: "Custom designs and special orders from first sketch to delivery, with deposits and deadlines.",
  events: {
    "custom_order.created": CustomOrderCreated,
    "custom_order.stage_changed": StageChanged,
    "custom_order.payment_received": PaymentReceived,
  },
  normalizers: [
    entityFrom<Order>("custom-orders", "custom_order.created", (p) => ({
      ref: { kind: "custom_order", id: p.orderId },
      attributes: { ...p, stage: "design" },
    })),
  ],
  extractors: [
    extractor("custom-order-signals", (event) => {
      const ref = (id: string) => ({ kind: "custom_order", id });
      switch (event.type) {
        case "custom_order.created": {
          const p = CustomOrderCreated.parse(event.payload);
          return [
            signalFrom(event, "custom.order", ref(p.orderId), { ...p }),
            signalFrom(event, "custom.stage", ref(p.orderId), { stage: "design" }),
          ];
        }
        case "custom_order.stage_changed": {
          const p = StageChanged.parse(event.payload);
          return [signalFrom(event, "custom.stage", ref(p.orderId), { stage: p.stage })];
        }
        case "custom_order.payment_received": {
          const p = PaymentReceived.parse(event.payload);
          return [signalFrom(event, "custom.payment", ref(p.orderId), { amountCents: p.amountCents })];
        }
        default:
          return [];
      }
    }),
  ],
  reasoners: [customOrderProgressReasoner()],
};
