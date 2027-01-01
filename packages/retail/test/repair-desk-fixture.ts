import type { Signal, StoredEvent } from "@karatos/core";
import type { PaceRead } from "../src/index.js";
import { ORG, TZ, stored } from "./product-fixture.js";

/**
 * The repair desk, worked by hand (shared by the retail and server tests). Today is Friday 2027-01-01, 10:00 in New
 * York (15:00Z); REPAIR_LATE_GRACE_DAYS 0, REPAIR_PICKUP_REMINDER_DAYS 30, REPAIR_UNCLAIMED_DAYS 180. Events are at noon
 * New York (17:00Z). Every reference is made up.
 *
 * Point-of-sale tickets (repair.received and repair.status_changed, inventory_pos):
 * - P1 "Size ring down 2" (sizing, from the type field), pos:customer:1, in 2026-12-20, promised 12-28, $60; at the
 *   bench 12-21. Open 11 days, 4 days late.
 * - P2 workType "Watch Battery" (watch, reported), pos:customer:2, in 12-26, promised 2027-01-05, $25. Open 5 days.
 * - P3 "Retip 4 prongs" (prong), pos:customer:3, in 2026-11-10, promised 11-20, $120; ready 11-18 (8 days, on time),
 *   picked up 11-25.
 * - P4 "Chain solder" (chain), pos:customer:1, in 12-05, promised 12-10, $40; ready 12-15 (10 days, 5 late). Waiting
 *   16 days, $40 due, no follow-up yet.
 * - P5 "Rhodium plate" (plating), pos:customer:4, in 2026-08-01, promised 08-10, $80; ready 08-09 (8 days, on time).
 *   Waiting 144 days: the follow-up rule's reminder, raised as rec_repairs_pickup_P5_2027-01-01.
 * - P6 "Engrave" pos:customer:9, in 12-01, cancelled 12-02: not a job.
 * - History for repair to sale: P7 "Ring sizing" pos:customer:5, in 2026-05-01, ready 05-06, picked up 05-10, $50;
 *   P8 "Clean and polish" pos:customer:6, in 06-01, ready 06-02, picked up 06-05, $30; P9 "Ring resize"
 *   pos:customer:7, in 03-01, ready 03-04, picked up 03-06, $40; P10 "Sizing" pos:customer:8, in 07-01, promised 07-07,
 *   ready 07-06 (5 days, on time), picked up 07-08, $55.
 *
 * RepairShopr tickets (repair.ticket_updated and repair.invoice_updated, repairshopr):
 * - 1011 "Ring Sizing", repairshopr:customer:7, opened 2026-12-01, due 12-08: New, In Progress 12-06, Resolved 12-09
 *   (8 days, 1 late); invoice $90 + tax, paid 12-12: picked up 12-12.
 * - 1012 "Watch service", repairshopr:customer:8, opened 12-10, due 12-17: Waiting on Parts 12-16. Open 21 days, 15
 *   late, no invoice: value not known.
 * - 1013 "Stone setting", repairshopr:customer:9, opened 12-14, due 12-21: Ready for Pickup 12-20 (6 days, on time);
 *   invoice $150.00 + $10.50 tax unpaid. Waiting 11 days, $160.50 due.
 * - 1014 no problem type (other), repairshopr:customer:7, opened 2026-10-01, due 10-10: Resolved 10-08 (7 days, on
 *   time); invoice $200 + tax, verified paid 10-09: picked up 10-09.
 *
 * Open: 3 jobs, $85 known; late 2 (P1 and 1012), $60, 1 of unknown value. By stage: received 1, at the bench 1 (late),
 * waiting 1 (late).
 * Turnaround, last 30 days (from 12-03): P4 10, 1011 8, 1013 6: median 8, p90 10, 1 of 3 on time (0.333); by type
 * chain 10, sizing 8, stone setting 6. The 30 before: P3 8, on time. Last 90 days (from 10-04): 6, 7, 8, 8, 10: median 8,
 * p90 10, 3 of 5 on time (0.6). The 90 before: P10 5, P5 8: median 6.5, p90 8, 2 of 2 on time.
 * Pickups: 1013 $160.50 (11 days), P5 $80 (144 days, reminder), P4 $40 (16 days): $280.50 waiting.
 * Revenue: last 30 days 1011 $90; the 30 before P3 $120; last 90 days $90 + $120 + $200 = $410 from 3, average $136.67;
 * the 90 before P10 $55.
 * Repair to sale (pickups 2025-10-04 to 2026-10-03, each with its 90 days): P7 (c5) bought $800 on 06-15; P8 (c6)
 * only the $30 repair rung up on its pickup day; P9 (c7) bought $500 on 09-01, 179 days on; P10 (c8) bought $1,200 on
 * 08-01. 2 of 4 (0.5), $2,000. Sizing 2 of 3 (0.667); polishing 1 customer, too few. Converts best: sizing.
 * Overall: 11 repair customers (P6's is cancelled); ever bought: c3 ($300 12-01), c5, c6, c7, c8 and
 * repairshopr:customer:7 (linked to shopify:customer:7, $450 on 12-20): 6 of 11; 5 never bought.
 * Money list: pickups 1013 (P4 is repair_ready's, P5 has its recommendation); late P1 ($60) and 1012 (the 90-day
 * average, $136.67).
 * Lateness (for REPAIR_LATE_GRACE_DAYS), 2026: P4 5 days, 1011 1 day.
 */

export const NOW = "2027-01-01T15:00:00.000Z";
export { ORG, TZ };
export const at = (day: string) => `${day}T17:00:00.000Z`;

let n = 0;
export const ev = (type: string, day: string, payload: Record<string, unknown>, source = "inventory_pos"): StoredEvent => stored(`r${++n}`, type, at(day), payload, source);
export const read = (events: readonly StoredEvent[], truncated = false): PaceRead => ({ events: [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || (a.id < b.id ? -1 : 1)), truncated });

const received = (day: string, ticketId: string, customer: string, work: string, promisedBy: string, estimateCents: number, extra: Record<string, unknown> = {}) =>
  ev("repair.received", day, { ticketId, customerId: customer, itemDescription: "A piece", work, promisedBy, estimateCents, ...extra });
const status = (day: string, ticketId: string, s: string) => ev("repair.status_changed", day, { ticketId, status: s });
const ticket = (day: string, id: number, status: string, fields: Record<string, unknown>) =>
  ev("repair.ticket_updated", day, { system: "RepairShopr", ticketId: `repairshopr:ticket:${id}`, number: String(1000 + id), status, updatedAt: at(day), ...fields }, "repairshopr");
const invoice = (day: string, id: number, subtotalCents: number, taxCents: number, paid: Record<string, boolean>) =>
  ev("repair.invoice_updated", day, { system: "RepairShopr", invoiceId: `repairshopr:invoice:${id}`, ticketId: `repairshopr:ticket:${id}`, customerId: null, subtotalCents, taxCents, totalCents: subtotalCents + taxCents, paid: false, verifiedPaid: false, techMarkedPaid: false, ...paid }, "repairshopr");
export const sale = (day: string, customer: string, totalCents: number, source = "shopify") => ev("sale.completed", day, { saleId: `${source}:sale:${++n}`, customerId: customer, channel: "store", totalCents, lines: [{ sku: "RING-1", quantity: 1, unitPriceCents: totalCents, discountCents: 0 }], payments: [{ method: "card", amountCents: totalCents }] }, source);

const rs = (id: number, customer: number, opened: string, due: string, problemType: string | null) => ({ customerId: `repairshopr:customer:${customer}`, openedAt: at(opened), dueDate: due, problemType });

export function repairEvents() {
  n = 0;
  const repairs = [
    received("2026-12-20", "P1", "pos:customer:1", "Size ring down 2", "2026-12-28", 6_000),
    status("2026-12-21", "P1", "at_bench"),
    received("2026-12-26", "P2", "pos:customer:2", "Replace battery", "2027-01-05", 2_500, { workType: "Watch Battery" }),
    received("2026-11-10", "P3", "pos:customer:3", "Retip 4 prongs", "2026-11-20", 12_000),
    status("2026-11-18", "P3", "ready"),
    status("2026-11-25", "P3", "picked_up"),
    received("2026-12-05", "P4", "pos:customer:1", "Chain solder", "2026-12-10", 4_000),
    status("2026-12-15", "P4", "ready"),
    received("2026-08-01", "P5", "pos:customer:4", "Rhodium plate", "2026-08-10", 8_000),
    status("2026-08-09", "P5", "ready"),
    received("2026-12-01", "P6", "pos:customer:9", "Engrave", "2026-12-08", 3_500),
    status("2026-12-02", "P6", "cancelled"),
    received("2026-05-01", "P7", "pos:customer:5", "Ring sizing", "2026-05-08", 5_000),
    status("2026-05-06", "P7", "ready"),
    status("2026-05-10", "P7", "picked_up"),
    received("2026-06-01", "P8", "pos:customer:6", "Clean and polish", "2026-06-03", 3_000),
    status("2026-06-02", "P8", "ready"),
    status("2026-06-05", "P8", "picked_up"),
    received("2026-03-01", "P9", "pos:customer:7", "Ring resize", "2026-03-05", 4_000),
    status("2026-03-04", "P9", "ready"),
    status("2026-03-06", "P9", "picked_up"),
    received("2026-07-01", "P10", "pos:customer:8", "Sizing", "2026-07-07", 5_500),
    status("2026-07-06", "P10", "ready"),
    status("2026-07-08", "P10", "picked_up"),
    ticket("2026-12-01", 11, "New", rs(11, 7, "2026-12-01", "2026-12-08", "Ring Sizing")),
    ticket("2026-12-06", 11, "In Progress", rs(11, 7, "2026-12-01", "2026-12-08", "Ring Sizing")),
    ticket("2026-12-09", 11, "Resolved", rs(11, 7, "2026-12-01", "2026-12-08", "Ring Sizing")),
    invoice("2026-12-12", 11, 9_000, 630, { paid: true }),
    ticket("2026-12-10", 12, "New", rs(12, 8, "2026-12-10", "2026-12-17", "Watch service")),
    ticket("2026-12-16", 12, "Waiting on Parts", rs(12, 8, "2026-12-10", "2026-12-17", "Watch service")),
    ticket("2026-12-14", 13, "New", rs(13, 9, "2026-12-14", "2026-12-21", "Stone setting")),
    ticket("2026-12-20", 13, "Ready for Pickup", rs(13, 9, "2026-12-14", "2026-12-21", "Stone setting")),
    invoice("2026-12-20", 13, 15_000, 1_050, {}),
    ticket("2026-10-08", 14, "Resolved", rs(14, 7, "2026-10-01", "2026-10-10", null)),
    invoice("2026-10-09", 14, 20_000, 1_400, { verifiedPaid: true }),
  ];
  const sales = [
    sale("2026-06-15", "pos:customer:5", 80_000, "inventory_pos"),
    sale("2026-06-05", "pos:customer:6", 3_000, "inventory_pos"),
    sale("2026-09-01", "pos:customer:7", 50_000, "inventory_pos"),
    sale("2026-08-01", "pos:customer:8", 120_000, "inventory_pos"),
    sale("2026-12-01", "pos:customer:3", 30_000, "inventory_pos"),
    sale("2026-12-20", "shopify:customer:7", 45_000),
  ];
  return { repairs, sales };
}

/** The identity signal that links RepairShopr's customer 7 to the store's. */
export const identity = (): Signal => ({
  id: "sig_identity_7",
  organizationId: ORG,
  kind: "customer.identity",
  subject: { kind: "customer_identity", id: "repairshopr:customer:7" },
  value: { refs: ["repairshopr:customer:7", "shopify:customer:7"] },
  confidence: 1,
  derivedFromEventIds: ["evt_identity_7"],
  observedAt: at("2026-12-01"),
});

/** The follow-up rule's reminder for P5, as the reasoner stores it. */
export const reminder = { id: "rec_repairs_pickup_P5_2027-01-01", createdAt: NOW };
