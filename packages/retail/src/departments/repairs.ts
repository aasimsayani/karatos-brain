import type { Reasoner } from "@karatos/core";
import { z } from "zod";
import type { DepartmentModule } from "../department.js";
import { calendarDaysSince, daysBetween, dollars, entityFrom, estimate, extractor, latestBySubject, recommend, signalFrom, value } from "../department.js";

export const REPAIR_STATUSES = ["received", "at_bench", "sent_out", "ready", "picked_up", "cancelled"] as const;
type RepairStatus = (typeof REPAIR_STATUSES)[number];

const RepairReceived = z.object({
  ticketId: z.string().min(1),
  customerId: z.string().min(1),
  itemDescription: z.string().min(1),
  work: z.string().min(1),
  /** The kind of job as the system names it from its own list (Sizing, Watch battery), when it reports one. */
  workType: z.string().min(1).max(60).optional(),
  promisedBy: z.iso.date(),
  estimateCents: z.number().int().nonnegative(),
  declaredValueCents: z.number().int().nonnegative().optional(),
});

const RepairStatusChanged = z.object({ ticketId: z.string().min(1), status: z.enum(REPAIR_STATUSES) });

type Ticket = z.infer<typeof RepairReceived>;
const OPEN: RepairStatus[] = ["received", "at_bench", "sent_out"];
/** Days a finished repair waits for its customer before the follow-up rule says to remind them: REPAIR_PICKUP_REMINDER_DAYS's default. */
export const REPAIR_PICKUP_REMINDER_DAYS = 30;
/** Days a finished repair waits before the follow-up rule says to send a final notice instead: REPAIR_UNCLAIMED_DAYS's default. */
export const REPAIR_UNCLAIMED_DAYS = 180;
/** The follow-up rule's name, by which an instance's own pickup limits put its rule in place of the default. */
export const REPAIR_FOLLOW_UP_RULE = "repairs.follow-up";

export interface RepairPickupLimits {
  /** Days ready before a pickup reminder. */
  reminderDays?: number;
  /** Days ready before a final notice. More than reminderDays, or the reminder is never raised. */
  unclaimedDays?: number;
}

/**
 * Builds the follow-up rule: an open repair past its promised date, and a finished one waiting for its
 * customer `reminderDays` or more (a reminder) or `unclaimedDays` or more (a final notice).
 */
export function repairFollowUpReasoner(limits: RepairPickupLimits = {}): Reasoner {
  const reminderDays = limits.reminderDays ?? REPAIR_PICKUP_REMINDER_DAYS;
  const unclaimedDays = limits.unclaimedDays ?? REPAIR_UNCLAIMED_DAYS;
  if (!(reminderDays > 0)) throw new RangeError("the pickup reminder must be more than 0 days");
  if (!(unclaimedDays > reminderDays)) throw new RangeError("the final notice must come more days after a repair is ready than the pickup reminder");
  return {
    name: REPAIR_FOLLOW_UP_RULE,
    reason: ({ organizationId, signals, now }) => {
      const tickets = latestBySubject(signals, ["repair.ticket"]);
      const statuses = latestBySubject(signals, ["repair.status"]);
      return [...tickets.entries()].flatMap(([key, ticketSignal]) => {
        const statusSignal = statuses.get(key);
        if (!statusSignal) return [];
        const t = value<Ticket>(ticketSignal);
        const status = value<{ status: RepairStatus }>(statusSignal).status;
        const basedOn = [ticketSignal, statusSignal];
        const base = { department: "repairs", organizationId, basedOn, now };

        if (OPEN.includes(status)) {
          const late = calendarDaysSince(t.promisedBy, now);
          if (late <= 0) return [];
          return [
            recommend({
              ...base,
              key: `late_${t.ticketId}`,
              summary: `Repair ${t.ticketId} (${t.itemDescription}) is ${late} days past its promised date and still ${status.replace("_", " ")}. Call the customer with an update today.`,
              confidence: 0.9,
              expectedImpact: "Keeps the customer's trust on a late repair",
            }),
          ];
        }
        if (status === "ready") {
          const waiting = daysBetween(statusSignal.observedAt, now);
          if (waiting >= unclaimedDays) {
            return [
              recommend({
                ...base,
                key: `unclaimed_${t.ticketId}`,
                summary: `Repair ${t.ticketId} has been ready for ${waiting} days. Send a written final notice and follow your state's rules for unclaimed property before taking any other action.`,
                confidence: 0.7,
                expectedImpact: "Clears the safe and limits liability for unclaimed items",
              }),
            ];
          }
          if (waiting >= reminderDays) {
            return [
              recommend({
                ...base,
                key: `pickup_${t.ticketId}`,
                summary: `Repair ${t.ticketId} (${t.itemDescription}) has been ready for ${waiting} days. Remind the customer to pick it up.`,
                confidence: 0.85,
                expectedImpact: "Collects the repair payment and frees safe space",
                impact: estimate("protects", `The repair's ${dollars(t.estimateCents)} estimate, collected at pickup.`, () => t.estimateCents),
              }),
            ];
          }
        }
        return [];
      });
    },
  };
}

/** Repairs and service: every ticket from intake to pickup. */
export const repairs: DepartmentModule = {
  id: "repairs",
  name: "Repairs and Service",
  purpose: "Every repair ticket from intake to pickup, so nothing is late or forgotten in the safe.",
  events: { "repair.received": RepairReceived, "repair.status_changed": RepairStatusChanged },
  normalizers: [
    entityFrom<Ticket>("repair-tickets", "repair.received", (p) => ({
      ref: { kind: "repair_ticket", id: p.ticketId },
      attributes: { ...p, status: "received" },
    })),
  ],
  extractors: [
    extractor("repair-signals", (event) => {
      const ref = (id: string) => ({ kind: "repair_ticket", id });
      if (event.type === "repair.received") {
        const p = RepairReceived.parse(event.payload);
        return [
          signalFrom(event, "repair.ticket", ref(p.ticketId), { ...p }),
          signalFrom(event, "repair.status", ref(p.ticketId), { status: "received" }),
        ];
      }
      if (event.type === "repair.status_changed") {
        const p = RepairStatusChanged.parse(event.payload);
        return [signalFrom(event, "repair.status", ref(p.ticketId), { status: p.status })];
      }
      return [];
    }),
  ],
  reasoners: [repairFollowUpReasoner()],
};
