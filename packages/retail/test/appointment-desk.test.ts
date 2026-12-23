import { describe, expect, it } from "vitest";
import { sha256Json, type Lead, type Signal, type StoredEvent } from "@karatos/core";
import {
  APPOINTMENT_DEFAULT_BASES,
  APPOINTMENT_RATES,
  APPOINTMENT_TYPES,
  appointmentActionId,
  appointmentConversionLags,
  appointmentDeskSettings,
  appointmentType,
  asksAppointments,
  asksWhoIsComing,
  briefAppointments,
  buildAppointmentDesk,
  CUSTOM_FUNNEL_RATES,
  readAppointments,
  type AppointmentDeskInput,
  type CustomFollowUp,
} from "../src/index.js";

const ORG = "example-jewelers";
const TZ = "America/New_York";
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";

let n = 0;
function event(source: string, type: "booked" | "canceled" | "no_show", receivedAt: string, payload: Record<string, unknown>, occurredAt = receivedAt): StoredEvent {
  n++;
  const p = { system: source === "acuity" ? "Acuity Scheduling" : "Calendly", ...payload };
  return {
    id: `evt_${String(n).padStart(4, "0")}`,
    organizationId: ORG,
    source,
    type: `appointment.${type}`,
    occurredAt,
    receivedAt,
    idempotencyKey: `${source}:${n}`,
    payload: p,
    sourceRef: { system: source, recordId: String(n) },
    payloadSha256: sha256Json(p),
    payloadClearedAt: null,
  };
}
const booking = (id: string, startAt: string, fields: Record<string, unknown> = {}) => ({ appointmentId: id, startAt, endAt: new Date(Date.parse(startAt) + 3_600_000).toISOString(), durationMinutes: 60, location: "in_person", ...fields });

function signal(id: string, kind: string, subject: { kind: string; id: string }, value: Record<string, unknown>, observedAt: string): Signal {
  return { id, organizationId: ORG, kind, subject, value, confidence: 1, derivedFromEventIds: [`ev_${id}`], observedAt };
}
const purchase = (id: string, customer: string, cents: number, at: string) => signal(`sig_${id}`, "sale.customer_purchase", { kind: "customer", id: customer }, { saleId: `shopify:order:${id}`, totalCents: cents }, at);
const quote = (id: string, customer: string, cents: number, at: string) =>
  signal(`sig_q_${id}`, "custom.quote", { kind: "custom_quote", id }, { quoteId: id, leadId: null, customerId: customer, amountCents: cents, sentAt: at, expiresOn: null, description: null }, at);
const answered = (customer: string, at: string) =>
  signal(`sig_touch_${customer}`, "customer.touch", { kind: "customer", id: customer }, { recordId: "m1", conversationId: null, kind: "message", role: "answered", channel: "sms", system: "Podium", refs: [customer], onePerson: false }, at);

/**
 * A store's bookings on Friday 2026-12-18, worked by hand:
 *
 * - k1 bridal, kept 12-01, cust:a bought $4,000 on 12-05: converted in 4 days.
 * - k2 custom, kept 12-10, cust:b, nothing since: to follow up; its 14-day window is open, so not settled.
 * - ns bridal, a no-show 12-12 (marked 16:00), cust:c: to rebook, due 3 + 5 days after the miss.
 * - cx custom, for 12-20, cancelled 12-16 by cust:h: too soon to rebook, and in no period (it was for a day to come).
 * - old/new: a Calendly booking cancelled as rescheduled into `new`, tomorrow 10:00 for cust:a (who has spent
 *   $5,500, so to prepare for).
 * - acu-1 Acuity appraisal 12-21 for cust:d, with open quote Q-9 for $2,000: to prepare for.
 * - acu-2 Acuity repair kept 12-14 for cust:e: never a follow-up.
 * - anon, kept 12-15, naming no customer.
 * - k3 custom, kept 12-11, cust:f, whom the custom funnel also follows up.
 * - k4 bridal, kept 12-09, cust:g, whom the store answered on 12-10.
 * - k5 bridal, kept 11-20, by form:x, linked to shopify:customer:z, who bought $3,000 on 11-25.
 */
function store(): AppointmentDeskInput {
  const events = [
    event("calendly", "booked", "2026-11-25T15:00:00.000Z", booking("k1", "2026-12-01T15:00:00.000Z", { kind: "bridal", title: "Engagement ring consult", customerRefs: ["cust:a"] })),
    event("calendly", "booked", "2026-12-01T15:00:00.000Z", booking("k2", "2026-12-10T15:00:00.000Z", { kind: "custom_design", title: "Custom design consult", customerRefs: ["cust:b"] })),
    event("calendly", "booked", "2026-12-01T15:00:00.000Z", booking("ns", "2026-12-12T15:00:00.000Z", { kind: "bridal", title: "Consultation", customerRefs: ["cust:c"] })),
    event("calendly", "no_show", "2026-12-12T16:00:00.000Z", booking("ns", "2026-12-12T15:00:00.000Z", { kind: "bridal", title: "Consultation", customerRefs: ["cust:c"], noShowAt: "2026-12-12T16:00:00.000Z" })),
    event("calendly", "booked", "2026-12-02T15:00:00.000Z", booking("cx", "2026-12-20T15:00:00.000Z", { kind: "custom_design", title: "Custom design consult", customerRefs: ["cust:h"] })),
    event("calendly", "canceled", "2026-12-16T15:30:00.000Z", booking("cx", "2026-12-20T15:00:00.000Z", { kind: "custom_design", title: "Custom design consult", customerRefs: ["cust:h"], canceledAt: "2026-12-16T15:00:00.000Z" })),
    event("calendly", "booked", "2026-12-03T15:00:00.000Z", booking("old", "2026-12-17T15:00:00.000Z", { kind: "bridal", title: "Engagement ring consult", customerRefs: ["cust:a"] })),
    event("calendly", "canceled", "2026-12-15T15:00:00.000Z", booking("old", "2026-12-17T15:00:00.000Z", { kind: "bridal", title: "Engagement ring consult", customerRefs: ["cust:a"], rescheduled: true, replacedByAppointmentId: "new", canceledAt: "2026-12-15T15:00:00.000Z" })),
    event("calendly", "booked", "2026-12-15T15:00:00.000Z", booking("new", "2026-12-19T15:00:00.000Z", { kind: "bridal", title: "Engagement ring consult", customerRefs: ["cust:a"], replacesAppointmentId: "old" })),
    event("acuity", "booked", "2026-12-10T15:00:00.000Z", booking("acu-1", "2026-12-21T16:00:00.000Z", { kind: "appraisal", title: "Appraisal", customerRefs: ["cust:d"] }), "2026-12-21T16:00:00.000Z"),
    event("acuity", "booked", "2026-12-10T15:00:00.000Z", booking("acu-2", "2026-12-14T15:00:00.000Z", { kind: "repair", title: "Repair drop-off", customerRefs: ["cust:e"] }), "2026-12-14T15:00:00.000Z"),
    event("calendly", "booked", "2026-12-10T15:00:00.000Z", booking("anon", "2026-12-15T15:00:00.000Z", { kind: "bridal", title: "Consultation" })),
    event("calendly", "booked", "2026-12-01T15:00:00.000Z", booking("k3", "2026-12-11T15:00:00.000Z", { kind: "custom_design", title: "Custom design consult", customerRefs: ["cust:f"] })),
    event("calendly", "booked", "2026-12-01T15:00:00.000Z", booking("k4", "2026-12-09T15:00:00.000Z", { kind: "bridal", title: "Consultation", customerRefs: ["cust:g"] })),
    event("calendly", "booked", "2026-11-10T15:00:00.000Z", booking("k5", "2026-11-20T15:00:00.000Z", { kind: "bridal", title: "Consultation", customerRefs: ["form:x"] })),
  ];
  const signals = [
    purchase("a1", "cust:a", 400_000, "2026-12-05T15:00:00.000Z"),
    purchase("a0", "cust:a", 150_000, "2026-06-01T15:00:00.000Z"),
    quote("Q-9", "cust:d", 200_000, "2026-12-14T15:00:00.000Z"),
    answered("cust:g", "2026-12-10T15:00:00.000Z"),
    signal("sig_id_x", "customer.identity", { kind: "customer", id: "form:x" }, { refs: ["form:x", "shopify:customer:z"] }, "2026-11-10T15:00:00.000Z"),
    purchase("z1", "shopify:customer:z", 300_000, "2026-11-25T15:00:00.000Z"),
  ];
  const funnel = { id: "cfu_k3", customerRef: "cust:f" } as unknown as CustomFollowUp;
  return { organizationId: ORG, timeZone: TZ, now: NOW, events, signals, customFunnel: { followUps: [funnel], quoteClose: CUSTOM_FUNNEL_RATES.quoteClose } };
}

describe("appointment desk: reading the bookings", () => {
  it("maps the connectors' kinds, then the title's words, to five types", () => {
    expect(APPOINTMENT_TYPES).toEqual(["bridal", "custom", "repair", "appraisal", "other"]);
    expect(appointmentType("bridal", "Consultation")).toBe("bridal");
    expect(appointmentType("custom_design", null)).toBe("custom");
    expect(appointmentType("repair", null)).toBe("repair");
    expect(appointmentType("appraisal", null)).toBe("appraisal");
    expect(appointmentType("general", "Engagement ring consult")).toBe("bridal");
    expect(appointmentType(null, "CAD design review")).toBe("custom");
    expect(appointmentType(null, "Ring resizing")).toBe("repair");
    expect(appointmentType(null, "Insurance valuation")).toBe("appraisal");
    expect(appointmentType(null, "Pick up")).toBe("other");
    expect(appointmentType(null, null)).toBe("other");
    // Words, not parts of words.
    expect(appointmentType(null, "Designer visit")).toBe("other");
  });

  it("takes each booking's latest version, folds a Calendly reschedule into the booking it became, and sees Acuity's moved start", () => {
    const list = readAppointments(store().events, NOW);
    const by = new Map(list.map((a) => [a.appointmentId, a]));
    expect(by.has("old")).toBe(false);
    expect(by.get("new")).toMatchObject({ outcome: "upcoming", rescheduled: true, type: "bridal" });
    expect(by.get("new")!.eventIds).toHaveLength(3);
    expect(by.get("ns")).toMatchObject({ outcome: "no_show", missedAt: "2026-12-12T16:00:00.000Z" });
    expect(by.get("cx")).toMatchObject({ outcome: "cancelled", missedAt: "2026-12-16T15:00:00.000Z", rescheduled: false });
    expect(by.get("k1")).toMatchObject({ outcome: "kept", system: "Calendly", key: "calendly:k1", customer: "cust:a" });
    expect(by.get("acu-1")).toMatchObject({ outcome: "upcoming", system: "Acuity Scheduling", type: "appraisal" });
    expect(by.get("anon")!.customer).toBeNull();
    // Acuity moves a booking by changing its start on the same id, and names no cancel time: the earlier of the start and when it was first seen cancelled.
    const moved = readAppointments(
      [
        event("acuity", "booked", "2026-12-01T15:00:00.000Z", booking("m", "2026-12-05T15:00:00.000Z")),
        event("acuity", "booked", "2026-12-02T15:00:00.000Z", booking("m", "2026-12-07T15:00:00.000Z")),
        event("acuity", "canceled", "2026-12-08T15:00:00.000Z", booking("m", "2026-12-07T15:00:00.000Z")),
        event("acuity", "booked", "2026-12-01T15:00:00.000Z", booking("e", "2026-12-09T15:00:00.000Z")),
        event("acuity", "canceled", "2026-12-03T15:00:00.000Z", booking("e", "2026-12-09T15:00:00.000Z")),
      ],
      NOW,
    );
    expect(moved.map((a) => [a.appointmentId, a.outcome, a.rescheduled, a.startAt, a.missedAt])).toEqual([
      ["m", "cancelled", true, "2026-12-07T15:00:00.000Z", "2026-12-07T15:00:00.000Z"],
      ["e", "cancelled", false, "2026-12-09T15:00:00.000Z", "2026-12-03T15:00:00.000Z"],
    ]);
  });

  it("calls a Calendly booking moved to one not on record rescheduled, reads nothing received after now, and skips unreadable versions", () => {
    const list = readAppointments(
      [
        event("calendly", "canceled", "2026-12-10T15:00:00.000Z", booking("gone", "2026-12-12T15:00:00.000Z", { rescheduled: true, replacedByAppointmentId: "elsewhere" })),
        event("calendly", "booked", "2026-12-19T15:00:00.000Z", booking("later", "2026-12-21T15:00:00.000Z")),
        event("calendly", "booked", "2026-12-10T15:00:00.000Z", { appointmentId: "nostart" }),
        event("calendly", "booked", "2026-12-10T15:00:00.000Z", { startAt: "2026-12-12T15:00:00.000Z" }),
        // Moved here from a booking not on record: rescheduled, by the link alone.
        event("calendly", "booked", "2026-12-01T15:00:00.000Z", booking("here", "2026-12-14T15:00:00.000Z", { replacesAppointmentId: "not-on-record" })),
        // Moved, and the new booking doesn't name the old one: still one booking, rescheduled.
        event("calendly", "canceled", "2026-12-02T15:00:00.000Z", booking("from", "2026-12-05T15:00:00.000Z", { rescheduled: true, replacedByAppointmentId: "to" })),
        event("calendly", "booked", "2026-12-02T15:00:00.000Z", booking("to", "2026-12-06T15:00:00.000Z")),
      ],
      NOW,
    );
    expect(list.map((a) => [a.appointmentId, a.outcome, a.rescheduled])).toEqual([
      ["to", "kept", true],
      ["gone", "rescheduled", true],
      ["here", "kept", true],
    ]);
  });
});

describe("appointment desk: outcomes, conversion and actions, worked by hand", () => {
  const desk = buildAppointmentDesk(store());

  it("counts the last 30 days by start time, and says too few to judge under five", () => {
    const p = desk.last30.current;
    expect(p.label).toBe("2026-11-19 to 2026-12-18");
    // k1, k2, ns, acu-2, anon, k3, k4, k5: cx is for a day to come, old became new.
    expect(p).toMatchObject({ booked: 8, kept: 7, noShow: 1, cancelled: 0, rescheduled: 0 });
    expect(p.noShowRate).toBe(0.125);
    expect(p.cancelRate).toBe(0);
    // Settled: k1 and k5 converted; every other kept consult's 14-day window is still open.
    expect(p).toMatchObject({ settled: 2, converted: 2, convertedToSale: 2, convertedToQuote: 0, conversion: null, sales: 2, saleCents: 700_000, averageSaleCents: null });
    expect(p.byType.map((r) => [r.type, r.booked, r.kept])).toEqual([
      ["bridal", 5, 4],
      ["custom", 2, 2],
      ["repair", 1, 1],
    ]);
    expect(p.bySource.map((r) => [r.source, r.booked])).toEqual([
      ["Calendly", 7],
      ["Acuity Scheduling", 1],
    ]);
    expect(desk.last30.previous.booked).toBe(0);
    expect(desk.last30.trend.text).toBe(
      "Against the 30 days before: bookings up 8, from 0 to 8; kept up 7, from 0 to 7; no-show rate too few to compare (each side needs 5); conversion too few to compare (each side needs 5); average sale after a consult too few to compare.",
    );
    expect(desk.text).toContain("conversion to a sale or quote too few to judge (2 settled)");
    expect(desk.missing).toEqual(["1 booking in the last 90 days names no customer, so it isn't linked to sales or quotes or listed to rebook or follow up."]);
  });

  it("lists who is coming in the next 7 days with only what the store's records say", () => {
    expect(desk.upcoming.count).toBe(2);
    expect(desk.upcoming.byType).toEqual({ bridal: 1, custom: 0, repair: 0, appraisal: 1, other: 0 });
    const [a, d] = desk.upcoming.items;
    expect(a).toMatchObject({ appointmentId: "new", who: "a past customer who has spent $5,500.00", rescheduled: true, durationMinutes: 60, location: "in_person" });
    expect(a!.prep).toEqual({ purchases: { count: 2, totalCents: 550_000, lastAt: "2026-12-05T15:00:00.000Z" }, openQuote: null, openLead: null, pastRepair: null, highValue: true });
    expect(a!.text).toBe(
      '2026-12-19 10:00 AM: bridal appointment ("Engagement ring consult") on Calendly with a past customer who has spent $5,500.00, rescheduled. Before they come in: 2 purchases for $5,500.00, the last on 2026-12-05. {calendly:new}',
    );
    expect(d).toMatchObject({ appointmentId: "acu-1", who: "a known customer" });
    expect(d!.prep.openQuote).toEqual({ quoteId: "Q-9", amountCents: 200_000, sentAt: "2026-12-14T15:00:00.000Z", expiresOn: null });
    // Nothing that names, reaches or describes the person.
    expect(JSON.stringify(desk.upcoming)).not.toMatch(/email|phone|example\.test|555-01/);
  });

  it("values each action as base × named rate, with a stable id and a next step", () => {
    expect(desk.actions.rebook.map((a) => a.appointmentId)).toEqual(["ns"]);
    expect(desk.actions.rebook[0]).toMatchObject({
      id: appointmentActionId("rebook", "calendly:ns"),
      kind: "rebook",
      type: "bridal",
      baseCents: APPOINTMENT_DEFAULT_BASES.bridal.cents,
      rateName: "consultRebook",
      rate: APPOINTMENT_RATES.consultRebook.rate,
      valueCents: 150_000,
      dueAt: "2026-12-20T16:00:00.000Z",
      daysWaiting: 5,
      customFunnelFollowUpId: null,
    });
    expect(desk.actions.rebook[0]!.why).toBe('A bridal appointment ("Consultation") on Calendly for 2026-12-12 was a no-show, and they haven\'t booked again in 5 days.');
    expect(desk.actions.rebook[0]!.formula).toBe(
      "$5,000.00 a typical bridal sale, a planning figure until the store has 5 sales after kept consults × 30% (of missed consults called back rebook and go on to buy or take a quote) = $1,500.00",
    );
    // k2 and k3; k3's customer is in the custom funnel, so it names that follow-up. k4 was answered, k1 and k5 bought, acu-2 is a repair, anon names no one.
    expect(desk.actions.followUp.map((a) => [a.appointmentId, a.valueCents, a.customFunnelFollowUpId, a.daysWaiting, a.dueAt])).toEqual([
      ["k2", 105_000, null, 8, "2026-12-17T15:00:00.000Z"],
      ["k3", 105_000, "cfu_k3", 7, "2026-12-18T15:00:00.000Z"],
    ]);
    expect(desk.actions.followUp[1]!.why).toContain("The custom deal funnel also lists this customer (cfu_k3).");
    // new: spent $5,500, bridal base × consultClose. acu-1: the open quote × quoteClose.
    expect(desk.actions.prepare.map((a) => [a.appointmentId, a.baseCents, a.rateName, a.valueCents, a.dueAt])).toEqual([
      ["new", 500_000, "consultClose", 175_000, "2026-12-19T15:00:00.000Z"],
      ["acu-1", 200_000, "quoteClose", Math.round(200_000 * CUSTOM_FUNNEL_RATES.quoteClose.rate), "2026-12-21T16:00:00.000Z"],
    ]);
    expect(desk.actions.valueCents).toEqual({ rebook: 150_000, followUp: 210_000, prepare: 175_000 + Math.round(200_000 * CUSTOM_FUNNEL_RATES.quoteClose.rate) });
    expect(JSON.stringify(desk.actions)).toContain("KaratOS sends nothing");
    // The same input, the same ids.
    expect(buildAppointmentDesk(store()).actions.followUp.map((a) => a.id)).toEqual(desk.actions.followUp.map((a) => a.id));
  });

  it("does not ask to rebook a miss rebooked, bought after, too fresh or too old, nor follow up one followed by a later booking or a quote", () => {
    const input = store();
    const later = event("calendly", "booked", "2026-12-13T15:00:00.000Z", booking("ns2", "2026-12-22T15:00:00.000Z", { kind: "bridal", customerRefs: ["cust:c"] }));
    const q = quote("Q-10", "cust:b", 90_000, "2026-12-12T15:00:00.000Z");
    const d = buildAppointmentDesk({ ...input, events: [...input.events, later], signals: [...input.signals, q] });
    expect(d.actions.rebook).toEqual([]);
    expect(d.actions.followUp.map((a) => a.appointmentId)).toEqual(["k3"]);
    // k2 converted by quote within the window.
    expect(d.last30.current.convertedToQuote).toBe(1);
    // A miss 31 days ago is stale; one bought after is done.
    const old = buildAppointmentDesk({
      ...input,
      events: [event("calendly", "no_show", "2026-11-17T14:00:00.000Z", booking("o", "2026-11-17T14:00:00.000Z", { customerRefs: ["cust:q"] })), event("calendly", "no_show", "2026-12-10T15:00:00.000Z", booking("p", "2026-12-10T15:00:00.000Z", { customerRefs: ["cust:p"] }))],
      signals: [purchase("p1", "cust:p", 10_000, "2026-12-11T15:00:00.000Z")],
    });
    expect(old.actions.rebook).toEqual([]);
    // A miss quoted since is done too; a kept consult the customer booked again after is followed up already.
    const quoted = buildAppointmentDesk({ ...input, signals: [...input.signals, quote("Q-11", "cust:c", 50_000, "2026-12-14T15:00:00.000Z")] });
    expect(quoted.actions.rebook).toEqual([]);
    const again = event("calendly", "booked", "2026-12-12T15:00:00.000Z", booking("k2b", "2026-12-28T15:00:00.000Z", { kind: "custom_design", customerRefs: ["cust:b"] }));
    expect(buildAppointmentDesk({ ...input, events: [...input.events, again] }).actions.followUp.map((a) => a.appointmentId)).toEqual(["k3"]);
    // The customer writing in again isn't the store following up.
    const asked = signal("sig_asked_b", "customer.touch", { kind: "customer", id: "cust:b" }, { recordId: "m2", conversationId: null, kind: "message", role: "asked", channel: "sms", system: "Podium", refs: ["cust:b"], onePerson: false }, "2026-12-12T15:00:00.000Z");
    expect(buildAppointmentDesk({ ...input, signals: [...input.signals, asked] }).actions.followUp.map((a) => a.appointmentId)).toEqual(["k2", "k3"]);
    // A sale read twice (its signal recorded again) counts once.
    const twice = buildAppointmentDesk({ ...input, signals: [...input.signals, { ...purchase("a1", "cust:a", 400_000, "2026-12-05T15:00:00.000Z"), id: "sig_a1_again" }] });
    expect(twice.upcoming.items[0]!.prep.purchases).toEqual({ count: 2, totalCents: 550_000, lastAt: "2026-12-05T15:00:00.000Z" });
    // A quote the customer has accepted isn't open: nothing to prepare for appraise.
    const accepted = signal("sig_q9_ok", "custom.quote_status", { kind: "custom_quote", id: "Q-9" }, { quoteId: "Q-9", status: "accepted", amountCents: null, expiresOn: null }, "2026-12-16T15:00:00.000Z");
    const settledQuote = buildAppointmentDesk({ ...input, signals: [...input.signals, accepted] });
    expect(settledQuote.upcoming.items.find((u) => u.appointmentId === "acu-1")!.prep.openQuote).toBeNull();
    expect(settledQuote.actions.prepare.map((a) => a.appointmentId)).toEqual(["new"]);
    // Only the next 7 days are upcoming.
    const far = event("calendly", "booked", "2026-12-10T15:00:00.000Z", booking("far", "2026-12-28T15:00:00.000Z", { kind: "bridal", customerRefs: ["cust:far"] }));
    expect(buildAppointmentDesk({ ...input, events: [...input.events, far] }).upcoming.items.map((u) => u.appointmentId)).toEqual(["new", "acu-1"]);
  });

  it("works out no-show and cancel rates from five or more, each over its own count", () => {
    // Four kept, a no-show and a cancellation in the last 30 days: no-shows over kept and no-shows (1 of 5), cancellations over bookings (1 of 6).
    const events = [
      ...[1, 2, 3, 4].map((i) => event("calendly", "booked", "2026-11-25T15:00:00.000Z", booking(`r${i}`, `2026-12-0${i}T15:00:00.000Z`, { kind: "bridal", customerRefs: [`cust:r${i}`] }))),
      event("calendly", "no_show", "2026-12-05T16:00:00.000Z", booking("r5", "2026-12-05T15:00:00.000Z", { kind: "bridal", customerRefs: ["cust:r5"] })),
      event("calendly", "canceled", "2026-12-05T15:00:00.000Z", booking("r6", "2026-12-06T15:00:00.000Z", { kind: "bridal", customerRefs: ["cust:r6"] })),
    ];
    const p = buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events, signals: [] }).last30.current;
    expect([p.booked, p.kept, p.noShow, p.cancelled, p.noShowRate, p.cancelRate]).toEqual([6, 4, 1, 1, 0.2, 0.167]);
  });

  it("sums the money for the brief and leaves funnel follow-ups to the funnel", () => {
    const b = briefAppointments(desk, "2026-12-19");
    expect(b).toMatchObject({ date: "2026-12-19", status: "ok", count: 1, actionCount: 2, actionValueCents: 255_000 });
    expect(b.today.map((u) => u.appointmentId)).toEqual(["new"]);
    expect(b.actions.map((a) => a.appointmentId)).toEqual(["ns", "k2"]);
    expect(b.text.split("\n")[0]).toBe("1 appointment on 2026-12-19:");
    expect(b.text).toContain("To rebook or follow up, about $2,550.00 in expected value:");
    expect(briefAppointments(desk, "2026-12-25").text.split("\n")[0]).toBe("No appointments booked for 2026-12-25.");
  });

  it("works out the conversion, the average sale and the store's own rates once there are enough", () => {
    const events: StoredEvent[] = [];
    const signals: Signal[] = [];
    for (let i = 0; i < 10; i++) {
      const start = new Date(Date.parse("2026-10-20T15:00:00.000Z") + i * 86_400_000).toISOString();
      events.push(event("calendly", "booked", "2026-10-01T15:00:00.000Z", booking(`c${i}`, start, { kind: "bridal", customerRefs: [`cust:${i}`] })));
      // Six buy: three within the window ($1,000 to $3,000 the day after), three too late (20 days after).
      if (i < 3) signals.push(purchase(`s${i}`, `cust:${i}`, 100_000 * (i + 1), new Date(Date.parse(start) + 86_400_000).toISOString()));
      else if (i < 6) signals.push(purchase(`s${i}`, `cust:${i}`, 500_000, new Date(Date.parse(start) + 20 * 86_400_000).toISOString()));
    }
    // Two more kept and bought within the window, so five sales after kept consults.
    for (const i of [10, 11]) {
      events.push(event("calendly", "booked", "2026-10-01T15:00:00.000Z", booking(`c${i}`, "2026-11-01T15:00:00.000Z", { kind: "custom_design", customerRefs: [`cust:${i}`] })));
      signals.push(purchase(`s${i}`, `cust:${i}`, 400_000, "2026-11-03T15:00:00.000Z"));
    }
    const d = buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events, signals });
    const p = d.last90.current;
    expect(p).toMatchObject({ booked: 12, kept: 12, settled: 12, converted: 5, conversion: 0.417, sales: 5, saleCents: 1_400_000, averageSaleCents: 280_000, noShowRate: 0 });
    expect(p.byType.map((r) => [r.type, r.conversion, r.averageSaleCents])).toEqual([
      ["bridal", 0.3, null],
      ["custom", null, null],
    ]);
    // Five kept consults with a sale: every type's base is the store's own average, $2,800.
    expect(d.bases.bridal).toMatchObject({ cents: 280_000, from: "store" });
    expect(d.bases.repair).toMatchObject({ cents: 280_000, from: "store" });
    // Twelve settled consults with a customer: the store's own close rate.
    expect(d.rates.consultClose).toMatchObject({ rate: 0.417, from: "store" });
    expect(d.rates.consultRebook).toEqual(APPOINTMENT_RATES.consultRebook);
    // Five bridal consults followed by a sale give bridal its own base; the others take the average of all.
    const more = [...events, ...[13, 14].map((i) => event("calendly", "booked", "2026-10-01T15:00:00.000Z", booking(`c${i}`, "2026-11-05T15:00:00.000Z", { kind: "bridal", customerRefs: [`cust:${i}`] })))];
    const moreSignals = [...signals, purchase("s13", "cust:13", 1_000_000, "2026-11-06T15:00:00.000Z"), purchase("s14", "cust:14", 1_000_000, "2026-11-06T15:00:00.000Z")];
    const own = buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events: more, signals: moreSignals });
    // Bridal: $1,000 + $2,000 + $3,000 + $10,000 + $10,000 over 5. All: those and two $4,000 custom sales over 7.
    expect(own.bases.bridal).toMatchObject({ cents: 520_000, from: "store" });
    expect(own.bases.bridal.label).toContain("kept bridal consult (over 5 consults)");
    expect(own.bases.custom).toMatchObject({ cents: Math.round(3_400_000 / 7), from: "store" });
    // A longer window takes in the three late buyers.
    const longer = buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events, signals, settings: { conversionDays: 30 } });
    expect(longer.last90.current.converted).toBe(8);
    expect(longer.settings.conversionDays).toBe(30);
    // Days to convert, for calibration.
    expect(appointmentConversionLags(events, signals, "2026-10-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", NOW, TZ).sort((a, b) => a - b)).toEqual([1, 1, 1, 2, 2, 20, 20, 20]);
  });

  it("reports no data, not zeros, before any booking comes in, and bounds its settings", () => {
    const d = buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: NOW, events: [], signals: [] });
    expect(d.status).toBe("no_data");
    expect(d.text).toBe("Appointment desk: no bookings have come in from a booking system yet, so there is nothing to report.");
    expect(briefAppointments(d, "2026-12-19").status).toBe("no_data");
    expect(appointmentDeskSettings().conversionDays).toBe(14);
    expect(() => appointmentDeskSettings({ conversionDays: 0 })).toThrow(RangeError);
    expect(() => appointmentDeskSettings({ conversionDays: 61 })).toThrow(RangeError);
    expect(() => appointmentDeskSettings({ conversionDays: 2.5 })).toThrow(RangeError);
    expect(appointmentDeskSettings({ conversionDays: 60 }).conversionDays).toBe(60);
    expect(() => appointmentDeskSettings({ rebookDays: 0 })).toThrow(RangeError);
    expect(() => buildAppointmentDesk({ organizationId: ORG, timeZone: TZ, now: "never", events: [], signals: [] })).toThrow(RangeError);
  });

  it("names an open lead and a past repair in the prep, from the lead desk and the repair signals", () => {
    const input = store();
    const lead = { id: "lead_aaaaaaaaaaaaaaa1", customerRef: "cust:d", kind: "bridal", status: "waiting", firstSeenAt: "2026-12-10T15:00:00.000Z", knownCustomer: true } as unknown as Lead;
    const ticket = signal("sig_rt", "repair.ticket", { kind: "repair_ticket", id: "R-1" }, { ticketId: "R-1", customerId: "cust:d" }, "2026-11-01T15:00:00.000Z");
    const status = signal("sig_rs", "repair.status", { kind: "repair_ticket", id: "R-1" }, { status: "picked_up" }, "2026-11-08T15:00:00.000Z");
    const d = buildAppointmentDesk({ ...input, signals: [...input.signals, ticket, status], leads: [lead] });
    const item = d.upcoming.items.find((u) => u.appointmentId === "acu-1")!;
    expect(item.prep.openLead).toEqual({ leadId: "lead_aaaaaaaaaaaaaaa1", kind: "bridal", status: "waiting" });
    expect(item.prep.pastRepair).toEqual({ ticketId: "R-1", at: "2026-11-01T15:00:00.000Z", status: "picked_up" });
    expect(item.text).toContain("repair R-1 from 2026-11-01 (picked up)");
    expect(item.text).toContain("open quote Q-9 for $2,000.00, sent 2026-12-14");
  });
});

describe("appointment desk: questions", () => {
  it("knows an appointment question and one about who is coming", () => {
    for (const q of ["Who's coming in today?", "How do consultations convert?", "any no-shows this week?", "What's on the calendar tomorrow?", "how many bookings did we get", "consult follow ups"]) expect(asksAppointments(q), q).toBe(true);
    for (const q of ["How were sales last month?", "Which products should we push?", "How are our reviews?", "Show me the bookkeeping"]) expect(asksAppointments(q), q).toBe(false);
    expect(asksWhoIsComing("Who's coming in today?")).toBe(true);
    expect(asksWhoIsComing("How do consultations convert?")).toBe(false);
  });
});
