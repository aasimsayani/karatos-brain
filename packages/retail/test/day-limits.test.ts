import { describe, expect, it } from "vitest";
import {
  AGED_STOCK_RULE,
  agedStockReasoner,
  AWAITING_REPLY_RULE,
  configureDepartments,
  CUSTOM_ORDER_PROGRESS_RULE,
  CUSTOM_ORDER_STALLED_DAYS,
  customOrderProgressReasoner,
  INVENTORY_AGED_DAYS,
  RETAIL_DEPARTMENTS,
  REPAIR_FOLLOW_UP_RULE,
  REPAIR_PICKUP_REMINDER_DAYS,
  REPAIR_UNCLAIMED_DAYS,
  repairFollowUpReasoner,
  selectDepartments,
  type RetailSettings,
} from "../src/index.js";
import { about, store } from "./harness.js";

/** The retail rules' day limits an instance can set: aged stock, repair pickups and stalled custom orders. Everything here is made up. */

const NOW = "2026-10-02T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const received = (sku: string, extra: Record<string, unknown> = {}) => ({ sku, title: `Item ${sku}`, category: "ring", costCents: 40_000, retailPriceCents: 100_000, quantity: 1, ...extra });
const sale = (saleId: string, sku: string) => ({ saleId, channel: "store", lines: [{ sku, quantity: 1, unitPriceCents: 1_000 }], totalCents: 1_000, payments: [{ method: "card", amountCents: 1_000 }] });
const ticket = { ticketId: "R1", customerId: "c1", itemDescription: "Engagement ring", work: "Retip prongs", promisedBy: "2027-01-01", estimateCents: 8_500 };
const order = { orderId: "CO1", customerId: "c1", description: "Custom halo ring", quotedCents: 450_000, dueBy: "2027-06-01" };

const configured = (settings: RetailSettings) => store(selectDepartments([], settings));

describe("the defaults stay as they were", () => {
  it("keeps 270, 30, 180 and 14 days, and the same departments when nothing is set", () => {
    expect([INVENTORY_AGED_DAYS, REPAIR_PICKUP_REMINDER_DAYS, REPAIR_UNCLAIMED_DAYS, CUSTOM_ORDER_STALLED_DAYS]).toEqual([270, 30, 180, 14]);
    expect(selectDepartments([], {})).toBe(RETAIL_DEPARTMENTS);
    expect(configureDepartments(RETAIL_DEPARTMENTS, {})).toBe(RETAIL_DEPARTMENTS);
    const names = RETAIL_DEPARTMENTS.flatMap((d) => d.reasoners.map((r) => r.name));
    expect(names).toEqual(expect.arrayContaining([AGED_STOCK_RULE, REPAIR_FOLLOW_UP_RULE, CUSTOM_ORDER_PROGRESS_RULE]));
  });

  it("raises at the defaults' edges exactly as before", async () => {
    const s = store();
    await s.send("inventory.received", received("AT"), ago(270));
    await s.send("inventory.received", received("UNDER"), ago(269));
    await s.send("repair.received", ticket, ago(400));
    await s.send("repair.status_changed", { ticketId: "R1", status: "ready" }, ago(30));
    await s.send("repair.received", { ...ticket, ticketId: "R2" }, ago(400));
    await s.send("repair.status_changed", { ticketId: "R2", status: "ready" }, ago(29));
    await s.send("repair.received", { ...ticket, ticketId: "R3" }, ago(400));
    await s.send("repair.status_changed", { ticketId: "R3", status: "ready" }, ago(180));
    await s.send("custom_order.created", order, ago(14));
    await s.send("custom_order.created", { ...order, orderId: "CO2" }, ago(13));
    const recs = await s.ask(NOW);
    expect(about(recs, "has sat").map((r) => r.summary)).toEqual([expect.stringContaining("(AT) has sat for 270 days")]);
    expect(about(recs, "Remind the customer").map((r) => r.summary)).toEqual([expect.stringContaining("Repair R1 ")]);
    expect(about(recs, "final notice").map((r) => r.summary)).toEqual([expect.stringContaining("Repair R3 has been ready for 180 days")]);
    expect(about(recs, "Find out what's holding it up").map((r) => r.summary)).toEqual([expect.stringContaining("CO1 (Custom halo ring) has been in design for 14 days")]);
  });
});

describe("INVENTORY_AGED_DAYS", () => {
  it("raises a piece that has sat the instance's own days, since received and since it last sold", async () => {
    const s = configured({ inventoryAgedDays: 90 });
    await s.send("inventory.received", received("OLD", { quantity: 2 }), ago(200));
    await s.send("sale.completed", sale("S1", "OLD"), ago(90));
    await s.send("inventory.received", received("SOLD-LATELY", { quantity: 2 }), ago(200));
    await s.send("sale.completed", sale("S2", "SOLD-LATELY"), ago(89));
    await s.send("inventory.received", received("NEW"), ago(89));
    await s.send("inventory.received", received("MEMO", { onMemo: true }), ago(200));
    expect(about(await s.ask(NOW), "has sat").map((r) => r.summary)).toEqual([expect.stringContaining("(OLD) has sat for 90 days with 1 on hand")]);
  });

  it("can be longer than the default too", async () => {
    const s = configured({ inventoryAgedDays: 365 });
    await s.send("inventory.received", received("YEAR"), ago(300));
    expect(about(await s.ask(NOW), "has sat")).toEqual([]);
    expect(about(await s.ask(new Date(Date.parse(NOW) + 65 * DAY).toISOString()), "has sat")).toHaveLength(1);
  });

  it("rejects a limit that isn't above 0", () => {
    for (const days of [0, -1, Number.NaN]) expect(() => agedStockReasoner(days), String(days)).toThrow(RangeError);
    expect(agedStockReasoner(1).name).toBe(AGED_STOCK_RULE);
  });
});

describe("REPAIR_PICKUP_REMINDER_DAYS and REPAIR_UNCLAIMED_DAYS", () => {
  async function readyFor(settings: RetailSettings, days: number) {
    const s = configured(settings);
    await s.send("repair.received", ticket, ago(400));
    await s.send("repair.status_changed", { ticketId: "R1", status: "ready" }, ago(days));
    const recs = await s.ask(NOW);
    return { reminder: about(recs, "Remind the customer").length, notice: about(recs, "final notice").length };
  }

  it("reminds and then sends a final notice at the instance's own days", async () => {
    expect(await readyFor({ repairPickupReminderDays: 10 }, 9)).toEqual({ reminder: 0, notice: 0 });
    expect(await readyFor({ repairPickupReminderDays: 10 }, 10)).toEqual({ reminder: 1, notice: 0 });
    expect(await readyFor({ repairPickupReminderDays: 10 }, 179)).toEqual({ reminder: 1, notice: 0 });
    expect(await readyFor({ repairPickupReminderDays: 10 }, 180)).toEqual({ reminder: 0, notice: 1 });
    expect(await readyFor({ repairUnclaimedDays: 365 }, 29)).toEqual({ reminder: 0, notice: 0 });
    expect(await readyFor({ repairUnclaimedDays: 365 }, 300)).toEqual({ reminder: 1, notice: 0 });
    expect(await readyFor({ repairUnclaimedDays: 365 }, 365)).toEqual({ reminder: 0, notice: 1 });
    expect(await readyFor({ repairPickupReminderDays: 7, repairUnclaimedDays: 60 }, 59)).toEqual({ reminder: 1, notice: 0 });
    expect(await readyFor({ repairPickupReminderDays: 7, repairUnclaimedDays: 60 }, 60)).toEqual({ reminder: 0, notice: 1 });
  });

  it("rejects limits that would never send the reminder", () => {
    expect(() => repairFollowUpReasoner({ reminderDays: 0 })).toThrow(/pickup reminder must be more than 0 days/);
    expect(() => repairFollowUpReasoner({ reminderDays: 180 })).toThrow(/final notice must come more days/);
    expect(() => repairFollowUpReasoner({ unclaimedDays: 30 })).toThrow(/final notice must come more days/);
    expect(() => repairFollowUpReasoner({ reminderDays: 30, unclaimedDays: 31 })).not.toThrow();
    expect(repairFollowUpReasoner().name).toBe(REPAIR_FOLLOW_UP_RULE);
  });
});

describe("CUSTOM_ORDER_STALLED_DAYS", () => {
  it("raises an order at one unfinished stage the instance's own days, and never a finished one", async () => {
    const s = configured({ customOrderStalledDays: 5 });
    await s.send("custom_order.created", order, ago(30));
    await s.send("custom_order.stage_changed", { orderId: "CO1", stage: "casting" }, ago(5));
    await s.send("custom_order.created", { ...order, orderId: "CO2" }, ago(30));
    await s.send("custom_order.stage_changed", { orderId: "CO2", stage: "setting" }, ago(4));
    await s.send("custom_order.created", { ...order, orderId: "CO3" }, ago(30));
    await s.send("custom_order.stage_changed", { orderId: "CO3", stage: "delivered" }, ago(20));
    await s.send("custom_order.created", { ...order, orderId: "CO4" }, ago(30));
    await s.send("custom_order.stage_changed", { orderId: "CO4", stage: "cancelled" }, ago(20));
    const stalled = about(await s.ask(NOW), "Find out what's holding it up");
    expect(stalled.map((r) => r.summary)).toEqual(["Custom order CO1 (Custom halo ring) has been in casting for 5 days. Find out what's holding it up."]);
  });

  it("rejects a limit that isn't above 0", () => {
    expect(() => customOrderProgressReasoner(0)).toThrow(RangeError);
    expect(customOrderProgressReasoner(1).name).toBe(CUSTOM_ORDER_PROGRESS_RULE);
  });
});

describe("putting the instance's rules in place", () => {
  it("rebuilds only the rules a setting changes, and leaves the other departments as they are", () => {
    const departments = selectDepartments(["inventory", "repairs", "custom_orders", "clienteling", "sales"], { inventoryAgedDays: 90 });
    const byId = Object.fromEntries(departments.map((d) => [d.id, d]));
    const original = Object.fromEntries(RETAIL_DEPARTMENTS.map((d) => [d.id, d]));
    expect(byId.inventory).not.toBe(original.inventory);
    expect(byId.inventory!.reasoners.map((r) => r.name)).toEqual(original.inventory!.reasoners.map((r) => r.name));
    expect(byId.inventory!.reasoners.filter((r, i) => r !== original.inventory!.reasoners[i]).map((r) => r.name)).toEqual([AGED_STOCK_RULE]);
    for (const id of ["repairs", "custom_orders", "clienteling", "sales"]) expect(byId[id], id).toBe(original[id]);

    const all = configureDepartments(RETAIL_DEPARTMENTS, { repairUnclaimedDays: 365, customOrderStalledDays: 7, awaitingReplyHours: 2 });
    const changed = all.flatMap((d, i) => d.reasoners.filter((r, j) => r !== RETAIL_DEPARTMENTS[i]!.reasoners[j]).map((r) => r.name));
    expect(changed.sort()).toEqual([AWAITING_REPLY_RULE, CUSTOM_ORDER_PROGRESS_RULE, REPAIR_FOLLOW_UP_RULE].sort());
    expect(configureDepartments(RETAIL_DEPARTMENTS, { repairPickupReminderDays: 14 }).find((d) => d.id === "repairs")).not.toBe(original.repairs);
  });
});
