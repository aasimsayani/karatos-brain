import { describe, expect, it } from "vitest";
import {
  asksRepairs,
  briefRepairDesk,
  buildDailyBrief,
  buildMoneyList,
  buildSalesPace,
  FEED_IDS,
  buildRepairDesk,
  classifyJob,
  jobTypeOf,
  medianOf,
  p90Of,
  readMoneyOutcomes,
  readRepairJobs,
  repairAnswerText,
  repairDeskSettings,
  repairFacts,
  repairFocus,
  repairLatenessSample,
  repairMilestones,
  repairsForMoneyList,
  repairStageOf,
  repairsWithoutCustomers,
  routeQuestion,
  answerQuestion,
  MONEY_RESULT_RULES,
  REPAIR_LATE_GRACE_DAYS_RANGE,
  type RepairDesk,
  type RepairDeskInput,
} from "../src/index.js";
import { NOW, ORG, TZ, ev, identity, read, reminder, repairEvents, sale } from "./repair-desk-fixture.js";

const input = (over: Partial<RepairDeskInput> = {}): RepairDeskInput => {
  const e = repairEvents();
  return { organizationId: ORG, timeZone: TZ, now: NOW, repairs: read(e.repairs), sales: read(e.sales), signals: [identity()], recommendations: [reminder], ...over };
};
const desk = (over: Partial<RepairDeskInput> = {}) => buildRepairDesk(input(over));
const openJobs = (d: RepairDesk) => d.open.byStage.flatMap((s) => s.jobs);
const none = { events: [], truncated: false };
const emptyPace = () =>
  buildSalesPace({ organizationId: ORG, timeZone: TZ, generatedAt: NOW, date: "2026-12-31", asOf: NOW, recent: none, lastYear: none, history: none, firstSale: null, orders: none, checkouts: none, stock: none, intent: none, recoverableShown: Number.MAX_SAFE_INTEGER });

describe("the repair desk", () => {
  it("groups open jobs by stage with their age, promise and late flag, and counts and values the late ones", () => {
    const d = desk();
    expect(d.status).toBe("ok");
    expect(d.open).toMatchObject({ count: 3, valueCents: 8_500, late: { count: 2, valueCents: 6_000, valueUnknown: 1 } });
    expect(d.open.byStage.map((s) => [s.stage, s.count, s.late, s.valueCents])).toEqual([
      ["received", 1, 0, 2_500],
      ["at_bench", 1, 1, 6_000],
      ["sent_out", 0, 0, 0],
      ["waiting", 1, 1, 0],
    ]);
    expect(openJobs(d).map((j) => [j.number ?? j.ticketId, j.type, j.ageDays, j.promisedDay, j.daysPastPromise, j.late, j.valueCents])).toEqual([
      ["P2", "watch", 5, "2027-01-05", -4, false, 2_500],
      ["P1", "sizing", 11, "2026-12-28", 4, true, 6_000],
      ["1012", "watch", 21, "2026-12-17", 15, true, null],
    ]);
    expect(d.missing).toContain("1 late job has no estimate or invoice yet, so it isn't in the late value.");
  });

  it("works out turnaround by type over 30 and 90 days against the period before, with the on-time rate", () => {
    const t = desk().turnaround;
    expect(t.last30).toMatchObject({ fromDay: "2026-12-03", toDay: "2027-01-01", finished: 3, medianDays: 8, p90Days: 10, onTime: { judged: 3, onTime: 1, rate: 0.333 } });
    expect(t.last30.byType.map((r) => [r.type, r.finished, r.medianDays, r.p90Days, r.onTimeRate])).toEqual([
      ["sizing", 1, 8, 8, 0],
      ["stone_setting", 1, 6, 6, 1],
      ["chain", 1, 10, 10, 0],
    ]);
    expect(t.last30.previous).toEqual({ fromDay: "2026-11-03", toDay: "2026-12-02", finished: 1, medianDays: 8, p90Days: 8, onTimeRate: 1 });
    expect(t.last90).toMatchObject({ fromDay: "2026-10-04", finished: 5, medianDays: 8, p90Days: 10, onTime: { judged: 5, onTime: 3, rate: 0.6 } });
    expect(t.last90.previous).toEqual({ fromDay: "2026-07-06", toDay: "2026-10-03", finished: 2, medianDays: 6.5, p90Days: 8, onTimeRate: 1 });
    // A grace of 1 day puts 1011 (finished a day late) on time.
    expect(desk({ settings: { lateGraceDays: 1 } }).turnaround.last30.onTime).toEqual({ judged: 3, onTime: 2, rate: 0.667 });
  });

  it("lists pickups waiting with the balance due, the follow-up rule's step and its recommendation", () => {
    const p = desk().pickups;
    expect(p).toMatchObject({ count: 3, valueWaitingCents: 28_050, balanceUnknown: 0, reminders: 1, finalNotices: 0 });
    expect(p.items.map((i) => [i.number ?? i.ticketId, i.type, i.daysWaiting, i.balanceDueCents, i.followUp.step, i.followUp.recommendationId])).toEqual([
      ["1013", "stone_setting", 11, 16_050, null, null],
      ["P5", "plating", 144, 8_000, "reminder", "rec_repairs_pickup_P5_2027-01-01"],
      ["P4", "chain", 16, 4_000, null, null],
    ]);
    expect(p.items.every((i) => i.followUp.rule === "repairs.follow-up")).toBe(true);
    // The rule's limits are the store's: a final notice at 140 days, with no recommendation stored for it.
    const tight = desk({ settings: { reminderDays: 10, unclaimedDays: 140 } }).pickups.items;
    expect(tight.map((i) => [i.ticketId, i.followUp.step, i.followUp.recommendationId])).toEqual([
      ["repairshopr:ticket:13", "reminder", null],
      ["P5", "final_notice", null],
      ["P4", "reminder", null],
    ]);
    // The latest of several recommendations is linked.
    const again = desk({ recommendations: [{ id: "rec_repairs_pickup_P5_2026-12-30", createdAt: "2026-12-30T15:00:00.000Z" }, reminder, { id: "rec_repairs_pickup_P50_2027-01-01", createdAt: NOW }] });
    expect(again.pickups.items[1]!.followUp.recommendationId).toBe(reminder.id);
  });

  it("works out repair revenue and the average ticket by type and period", () => {
    const r = desk().revenue;
    expect(r.last30).toMatchObject({ jobs: 1, revenueCents: 9_000, averageCents: 9_000, valueUnknown: 0, previous: { jobs: 1, revenueCents: 12_000, averageCents: 12_000 } });
    expect(r.last90).toMatchObject({ jobs: 3, revenueCents: 41_000, averageCents: 13_667, previous: { jobs: 1, revenueCents: 5_500, averageCents: 5_500 } });
    expect(r.last90.byType.map((x) => [x.type, x.jobs, x.revenueCents, x.averageCents])).toEqual([
      ["sizing", 1, 9_000, 9_000],
      ["prong", 1, 12_000, 12_000],
      ["other", 1, 20_000, 20_000],
    ]);
  });

  it("works out repair to sale against repair customers overall, the best types and those who never bought", () => {
    const s = desk().repairToSale;
    expect(s).toMatchObject({ windowDays: 90, fromDay: "2025-10-04", toDay: "2026-10-03", customers: 4, bought: 2, rate: 0.5, revenueCents: 200_000, overall: { customers: 11, bought: 6, rate: 0.545 }, bestTypes: ["sizing"], withoutCustomer: 0 });
    expect(s.byType).toEqual([
      { type: "sizing", customers: 3, bought: 2, rate: 0.667 },
      { type: "polishing", customers: 1, bought: 0, rate: null },
    ]);
    expect(s.neverBought).toEqual({ count: 5, audience: { segmentId: "repair_never_bought", path: "/v1/audiences/repair_never_bought/export.csv" } });
    // Without the identity link, RepairShopr's customer 7 has never bought.
    expect(desk({ signals: [] }).repairToSale.overall).toEqual({ customers: 11, bought: 5, rate: 0.455 });
  });

  it("says so when no ticket has come in, and notes what it can't see", () => {
    const d = desk({ repairs: read([]) });
    expect(d.status).toBe("no_data");
    expect(d.text).toBe("No repair tickets have come in yet, so there is nothing to read repairs from.");
    expect(briefRepairDesk(d)).toBeNull();
    expect(repairsForMoneyList(d)).toBeNull();
    const t = desk({ repairs: read(repairEvents().repairs, true), sales: read(repairEvents().sales, true) });
    expect(t.missing.slice(0, 2)).toEqual(["More than 50000 repair events were found and only the first were read, so the oldest jobs may be missing.", "More than 50000 sales were found and only the first were read, so repair to sale may be short."]);
  });

  it("counts a job late only past the grace, a pickup with no value as unknown revenue, and a sale after two pickups once", () => {
    // Grace 4: P1, 4 days past its promise, is on the line and not late; 1012, 15 days past, is.
    const graced = desk({ settings: { lateGraceDays: 4 } });
    expect(openJobs(graced).filter((j) => j.late).map((j) => j.ticketId)).toEqual(["repairshopr:ticket:12"]);
    // A RepairShopr ticket picked up with no invoice: in revenue's jobs as a value not known, not as $0.
    const e = repairEvents();
    const unvalued = ev("repair.ticket_updated", "2026-12-28", { ticketId: "repairshopr:ticket:20", status: "Picked Up", openedAt: "2026-12-20T17:00:00.000Z" }, "repairshopr");
    const d = desk({ repairs: read([...e.repairs, unvalued]) });
    expect(d.revenue.last30).toMatchObject({ jobs: 1, revenueCents: 9_000, valueUnknown: 1 });
    // pos:customer:5 picks up P7 on 05-10 and P11 on 05-20, then buys $800 on 06-15: 1 customer, $800 once.
    const p11 = [ev("repair.received", "2026-05-15", { ticketId: "P11", customerId: "pos:customer:5", itemDescription: "A piece", work: "Ring sizing", promisedBy: "2026-05-20", estimateCents: 2_000 }), ev("repair.status_changed", "2026-05-20", { ticketId: "P11", status: "picked_up" })];
    const two = desk({ repairs: read([...e.repairs, ...p11]) });
    expect([two.repairToSale.customers, two.repairToSale.bought, two.repairToSale.revenueCents]).toEqual([4, 2, 200_000]);
  });

  it("checks its settings", () => {
    expect(repairDeskSettings()).toEqual({ lateGraceDays: 0, reminderDays: 30, unclaimedDays: 180 });
    expect(REPAIR_LATE_GRACE_DAYS_RANGE).toEqual({ min: 0, max: 30 });
    expect(repairDeskSettings({ lateGraceDays: 30 }).lateGraceDays).toBe(30);
    for (const bad of [-1, 31, 1.5]) expect(() => repairDeskSettings({ lateGraceDays: bad })).toThrow(/lateGraceDays/);
    expect(() => repairDeskSettings({ reminderDays: 0 })).toThrow(/reminderDays/);
    expect(() => repairDeskSettings({ reminderDays: 30, unclaimedDays: 30 })).toThrow(/unclaimedDays/);
    expect(() => desk({ now: "soon" })).toThrow(/now/);
  });
});

describe("reading jobs", () => {
  it("takes the type from the reported type, else a word scan of the type field, never the description", () => {
    expect(classifyJob("Watch Battery", "Size ring")).toEqual({ type: "watch", typeFrom: "reported" });
    expect(classifyJob("Misc", "Size ring down 2")).toEqual({ type: "sizing", typeFrom: "type_field" });
    expect(classifyJob(null, null)).toEqual({ type: "other", typeFrom: "none" });
    expect([jobTypeOf("Retip prongs"), jobTypeOf("Re-tip"), jobTypeOf("Reset stone"), jobTypeOf("Lobster clasp"), jobTypeOf("Engraving"), jobTypeOf("Rhodium"), jobTypeOf("Cleaning"), jobTypeOf("Solder link"), jobTypeOf("Watch band sizing"), jobTypeOf("Mystery")]).toEqual(["prong", "prong", "stone_setting", "clasp", "engraving", "plating", "polishing", "chain", "watch", null]);
    // The item description says "diamond watch" but the job is sizing: the description is never read.
    const jobs = readRepairJobs([ev("repair.received", "2026-12-20", { ticketId: "X", customerId: "pos:customer:1", itemDescription: "Diamond watch", work: "Sizing", promisedBy: "2026-12-28", estimateCents: 100 })]);
    expect(jobs[0]).toMatchObject({ type: "sizing", typeFrom: "type_field" });
  });

  it("reads statuses as stages by plain words", () => {
    expect(["New", "In Progress", "Waiting on Parts", "Waiting for Customer Approval", "Sent out to vendor", "Ready for Pickup", "Resolved", "Invoiced", "Picked up", "Closed", "Cancelled", "at_bench", "sent_out", "picked_up", "Mystery", null].map((s) => repairStageOf(s))).toEqual([
      "received", "at_bench", "waiting", "waiting", "sent_out", "ready", "ready", "ready", "picked_up", "picked_up", "cancelled", "at_bench", "sent_out", "picked_up", null, null,
    ]);
  });

  it("counts a ticket with a status it doesn't know as at the bench, and says so", () => {
    const d = desk({ repairs: read([ev("repair.ticket_updated", "2026-12-20", { ticketId: "repairshopr:ticket:99", status: "Limbo", customerId: "repairshopr:customer:1", dueDate: "2026-12-30" }, "repairshopr")]) });
    expect(openJobs(d).map((j) => [j.stage, j.system, j.valueCents])).toEqual([["at_bench", "RepairShopr", null]]);
    expect(d.missing[0]).toBe("1 open ticket has a status the desk doesn't know, so it is counted as at the bench.");
    expect(d.missing).toContain("1 job names no job type the desk knows, so it counts as other.");
  });

  it("counts a finished RepairShopr job with its invoice paid as picked up at the later of the two, and a prepaid one at its finish", () => {
    const paidFirst = [
      ev("repair.invoice_updated", "2026-12-02", { ticketId: "repairshopr:ticket:5", subtotalCents: 1_000, totalCents: 1_070, techMarkedPaid: true }, "repairshopr"),
      ev("repair.ticket_updated", "2026-12-01", { ticketId: "repairshopr:ticket:5", status: "New", openedAt: "2026-11-30T17:00:00.000Z" }, "repairshopr"),
      ev("repair.ticket_updated", "2026-12-05", { ticketId: "repairshopr:ticket:5", status: "Resolved" }, "repairshopr"),
    ];
    expect(readRepairJobs(paidFirst)[0]).toMatchObject({ stage: "picked_up", receivedAt: "2026-11-30T17:00:00.000Z", finishedAt: "2026-12-05T17:00:00.000Z", pickedUpAt: "2026-12-05T17:00:00.000Z", valueCents: 1_000, balanceDueCents: 0 });
    const unpaid = [paidFirst[1]!, paidFirst[2]!, ev("repair.invoice_updated", "2026-12-06", { ticketId: "repairshopr:ticket:5", totalCents: 1_070, paid: false }, "repairshopr")];
    expect(readRepairJobs(unpaid)[0]).toMatchObject({ stage: "ready", pickedUpAt: null, valueCents: 1_070, balanceDueCents: 1_070 });
    const noInvoice = readRepairJobs(paidFirst.slice(1))[0]!;
    expect([noInvoice.valueCents, noInvoice.balanceDueCents]).toEqual([null, null]);
    // A paid invoice on a ticket that isn't finished doesn't pick it up.
    expect(readRepairJobs([paidFirst[0]!, paidFirst[1]!])[0]).toMatchObject({ stage: "received", pickedUpAt: null });
  });

  it("keeps the reported type over the type field's words, an invoice's first paid time, and a job picked up with no ready as finished then", () => {
    // "Solder clasp" scans as a clasp; the system says it is a sizing.
    const typed = readRepairJobs([ev("repair.received", "2026-12-20", { ticketId: "W", customerId: "pos:customer:1", itemDescription: "A ring", work: "Solder clasp", workType: "Ring Sizing", promisedBy: "2026-12-28", estimateCents: 100 })]);
    expect(typed[0]).toMatchObject({ type: "sizing", typeFrom: "reported" });
    // Paid on 12-06, then read again on 12-08 (still paid): picked up at the first.
    const inv = (day: string) => ev("repair.invoice_updated", day, { ticketId: "repairshopr:ticket:6", subtotalCents: 1_000, totalCents: 1_070, paid: true }, "repairshopr");
    const twice = readRepairJobs([ev("repair.ticket_updated", "2026-12-01", { ticketId: "repairshopr:ticket:6", status: "Resolved" }, "repairshopr"), inv("2026-12-06"), inv("2026-12-08")]);
    expect(twice[0]!.pickedUpAt).toBe("2026-12-06T17:00:00.000Z");
    // Taken in and picked up with no ready between: finished when picked up.
    const straight = readRepairJobs([ev("repair.received", "2026-12-01", { ticketId: "Q", customerId: "pos:customer:1", itemDescription: "A ring", work: "Polish", promisedBy: "2026-12-03", estimateCents: 100 }), ev("repair.status_changed", "2026-12-04", { ticketId: "Q", status: "picked_up" })]);
    expect(straight[0]).toMatchObject({ finishedAt: "2026-12-04T17:00:00.000Z", pickedUpAt: "2026-12-04T17:00:00.000Z" });
  });

  it("skips events without a ticket or a time, and payloads retention cleared with nothing kept", () => {
    const e = repairEvents().repairs[0]!;
    expect(readRepairJobs([{ ...e, payload: {} }, { ...e, occurredAt: "soon" }, { ...e, payloadClearedAt: NOW, payload: {} }])).toEqual([]);
    expect(readRepairJobs([{ ...e, payloadClearedAt: NOW, payload: {}, kept: e.payload }])).toHaveLength(1);
    // A status before its intake dates the job from the status.
    expect(readRepairJobs([ev("repair.status_changed", "2026-12-01", { ticketId: "Z", status: "at_bench" })])[0]).toMatchObject({ receivedAt: "2026-12-01T17:00:00.000Z", stage: "at_bench", customerRef: null });
  });

  it("works out medians and 90th percentiles by hand", () => {
    expect([medianOf([]), medianOf([3]), medianOf([1, 4]), medianOf([1, 2, 10])]).toEqual([null, 3, 2.5, 2]);
    expect([p90Of([]), p90Of([1]), p90Of([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), p90Of([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])]).toEqual([null, 1, 9, 10]);
  });

  it("gives the milestones money list results read, and the lateness calibration reads", () => {
    const m = repairMilestones(repairEvents().repairs);
    expect(m.find((x) => x.ticketId === "repairshopr:ticket:11")).toMatchObject({ system: "RepairShopr", finishedAt: Date.parse("2026-12-09T17:00:00.000Z"), pickedUpAt: Date.parse("2026-12-12T17:00:00.000Z"), valueCents: 9_000 });
    expect(m.find((x) => x.ticketId === "P1")).toMatchObject({ finishedAt: null, pickedUpAt: null });
    expect(repairLatenessSample(repairEvents().repairs, TZ, "2026-01-01T05:00:00.000Z", "2027-01-01T05:00:00.000Z")).toEqual([1, 5]);
    expect(repairLatenessSample(repairEvents().repairs, TZ, "2026-12-10T05:00:00.000Z", "2026-12-14T05:00:00.000Z")).toEqual([]);
  });
});

describe("the repair desk in the brief, the money list and its results", () => {
  it("gives the brief a section only when jobs are late or pickups wait", () => {
    const b = briefRepairDesk(desk())!;
    expect(b).toMatchObject({ late: 2, lateValueCents: 6_000, pickups: 3, valueWaitingCents: 28_050 });
    expect(b.text.split("\n")[0]).toBe("2 late ($60.00), 3 pickups waiting with $280.50 due.");
    expect(b.text).toContain("Repair 1012 (watch, waiting on parts or the customer) was promised by 2026-12-17 and is 15 days late.");
    expect(b.text).toContain("Repair P5 (plating) has been ready 144 days, $80.00 due. The follow-up rule raised a pickup reminder (rec_repairs_pickup_P5_2027-01-01).");
    const base = { organizationId: ORG, date: "2026-12-31", timeZone: TZ, generatedAt: NOW, day: none, lastWeek: none, lastSaleBefore: null, recommendations: [], feedback: [], repairs: b };
    const brief = buildDailyBrief(base);
    expect(brief.repairs).toBe(b);
    expect(brief.text).toContain("\nRepairs\n2 late ($60.00)");
    const feeds = (shown: boolean) => ({ generatedAt: NOW, text: "", feeds: Object.fromEntries(FEED_IDS.map((id) => [id, { feed: id, shown: id === "repairs" ? shown : true, text: `${id}: connected` }])) }) as never;
    expect(buildDailyBrief({ ...base, coverage: feeds(true) }).repairs).toBe(b);
    expect(buildDailyBrief({ ...base, coverage: feeds(false) }).repairs).toBeUndefined();
    const quiet = repairEvents().repairs.filter((e) => ["P2", "P3"].includes(String(e.payload.ticketId)));
    expect(briefRepairDesk(desk({ repairs: read(quiet) }))).toBeNull();
  });

  it("lists the largest waiting balances the follow-up rule hasn't raised and the late jobs, each with a stable id", () => {
    const m = repairsForMoneyList(desk())!;
    expect(m.pickups.map((p) => p.ticketId)).toEqual(["repairshopr:ticket:13", "P4"]);
    expect(m.late.map((j) => [j.ticketId, j.valueCents])).toEqual([["P1", 6_000], ["repairshopr:ticket:12", null]]);
    expect(m).toMatchObject({ averageCents: 13_667, lateGraceDays: 0 });
    const list = () =>
      buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, repairs: m, limit: 100 });
    const opps = (l: ReturnType<typeof list>) => l.items.flatMap((i) => i.opportunities).filter((o) => o.source.startsWith("repair_"));
    const first = opps(list());
    expect(first.map((o) => [o.source, o.record.id, o.baseCents, o.rate, o.valueCents, o.urgency.level])).toEqual([
      ["repair_pickup", "repairshopr:ticket:13", 16_050, 0.9, 14_445, "open"],
      ["repair_late", "repairshopr:ticket:12", 13_667, 0.3, 4_100, "overdue"],
      ["repair_late", "P1", 6_000, 0.3, 1_800, "overdue"],
      ["repair_pickup", "P4", 4_000, 0.9, 3_600, "open"],
    ]);
    expect(opps(list()).map((o) => o.id)).toEqual(first.map((o) => o.id));
    // A late job is due the day after its promise and the grace: P1 promised 2026-12-28.
    expect(first.find((o) => o.record.id === "P1")!.urgency.dueAt).toBe("2026-12-29T00:00:00.000Z");
    const graced = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, repairs: { ...m, lateGraceDays: 2 }, limit: 100 });
    expect(opps(graced).find((o) => o.record.id === "P1")!.urgency.dueAt).toBe("2026-12-31T00:00:00.000Z");
    expect(first.find((o) => o.source === "repair_pickup")!.why).toBe("Repair 1013 (stone setting) has been ready since 2026-12-20 with $160.50 still due.");
    // A new promised day is a new entry.
    const moved = { ...m, late: m.late.map((j) => (j.ticketId === "P1" ? { ...j, promisedDay: "2026-12-30" } : j)) };
    const again = buildMoneyList({ organizationId: ORG, timeZone: TZ, now: NOW, pace: emptyPace(), sales: [], products: none, deals: none, signals: [], leads: null, repairs: moved, limit: 100 });
    expect(opps(again).find((o) => o.record.id === "P1")!.id).not.toBe(first.find((o) => o.record.id === "P1")!.id);
    expect(MONEY_RESULT_RULES.repair_pickup).toEqual({ outcomes: ["repair_collected", "repair_picked_up"], match: "record" });
    expect(MONEY_RESULT_RULES.repair_late).toEqual({ outcomes: ["repair_completed"], match: "record" });
  });

  it("reads a late job completing and a RepairShopr pickup as outcomes, by ticket", () => {
    const out = readMoneyOutcomes({ sales: [], signals: [], events: repairEvents().repairs });
    const of = (ticket: string) => out.filter((o) => o.keys.includes(`repair_ticket:${ticket}`)).map((o) => [o.kind, o.cents, new Date(o.at).toISOString().slice(0, 10)]);
    expect(of("repairshopr:ticket:11")).toEqual([
      ["repair_completed", 0, "2026-12-09"],
      ["repair_picked_up", 9_000, "2026-12-12"],
    ]);
    // A point-of-sale ticket's pickup is repair_collected, from its signals; here only its completion.
    expect(of("P3")).toEqual([["repair_completed", 0, "2026-11-18"]]);
    expect(of("P1")).toEqual([]);
  });
});

describe("asking about repairs", () => {
  it("knows a repair question by plain words and routes it after audiences and returns", () => {
    for (const q of ["How are repairs?", "What repairs are late?", "Which repairs are waiting for pickup?", "What's our repair turnaround?", "How much repair revenue did we make?", "Do repair customers buy?"]) {
      expect(asksRepairs(q), q).toBe(true);
      expect(routeQuestion(q, { now: new Date(NOW), timeZone: TZ }), q).toMatchObject({ kind: "intent", intent: "repairs" });
    }
    const stays: [string, string][] = [
      ["Which payouts are late?", "payouts"],
      ["Is RepairShopr syncing?", "sync_health"],
      ["Who should we email about repairs?", "audiences"],
      ["How are returns?", "returns"],
      ["Any new repair leads?", "leads"],
      ["What sold this week?", "sales"],
      ["What's waiting on me?", "open_recommendations"],
    ];
    for (const [q, intent] of stays) expect((routeQuestion(q, { now: new Date(NOW), timeZone: TZ }) as { intent?: string }).intent, q).toBe(intent);
    expect(asksRepairs("How is the weather?")).toBe(false);
    // A repair question that names email, a text or a campaign is a send, not the desk's; one about winning repair
    // customers back is audiences'.
    for (const q of ["Which repair customers should we email?", "Text our repair customers", "Should we run a repair campaign?"]) expect(asksRepairs(q), q).toBe(false);
    expect((routeQuestion("Which repair customers should we win back?", { now: new Date(NOW), timeZone: TZ }) as { intent?: string }).intent).toBe("audiences");
    expect([repairFocus("what repairs are late?"), repairFocus("which are waiting for pickup?"), repairFocus("repair turnaround?"), repairFocus("do repair customers buy?"), repairFocus("how are repairs?")]).toEqual(["late", "pickups", "turnaround", "sale", "all"]);
  });

  it("answers with the desk's cited counts and dollars, leading with what was asked, and never a customer", () => {
    const d = desk();
    const shared = repairsWithoutCustomers(d);
    expect([...shared.open.byStage.flatMap((s) => s.jobs), ...shared.pickups.items].every((j) => j.customerRef === null)).toBe(true);
    expect(openJobs(d).some((j) => j.customerRef !== null)).toBe(true);
    expect(repairFacts(d).map((f) => [f.label, f.value])).toEqual([
      ["open repair jobs", 3],
      ["late repair jobs", 2],
      ["value of late repair jobs", 6_000],
      ["repairs waiting for pickup", 3],
      ["balance due on repairs waiting for pickup", 28_050],
      ["repair revenue, last 30 days", 9_000],
      ["sales to repair customers within 90 days of a pickup", 200_000],
    ]);
    expect(repairAnswerText(d, "what repairs are late?").split("\n")[0]).toBe("2 repairs late ($60.00):");
    expect(repairAnswerText(d, "what's waiting for pickup?").split("\n")[0]).toBe("3 repairs waiting for pickup, $280.50 due:");
    expect(repairAnswerText(d, "how are repairs?")).toContain("Repair to sale: 2 of 4 repair customers with a pickup from 2025-10-04 to 2026-10-03 bought within 90 days (50%), $2,000.00; against 54.5% of all 11 repair customers who ever bought.");
    const route = routeQuestion("What repairs are late?", { now: new Date(NOW), timeZone: TZ });
    const answer = answerQuestion("What repairs are late?", route, { organizationId: ORG, timeZone: TZ, now: new Date(NOW), repairs: d } as never);
    expect(answer).toMatchObject({ intent: "repairs", status: "answered" });
    expect(JSON.stringify(answer)).not.toContain("pos:customer");
    const none = answerQuestion("How are repairs?", route, { organizationId: ORG, timeZone: TZ, now: new Date(NOW) } as never);
    expect(none).toMatchObject({ status: "no_data", text: "The repair desk isn't set up on this instance." });
    const empty = answerQuestion("How are repairs?", route, { organizationId: ORG, timeZone: TZ, now: new Date(NOW), repairs: desk({ repairs: read([]) }) } as never);
    expect(empty.status).toBe("no_data");
    expect(sale).toBeTypeOf("function");
  });
});
