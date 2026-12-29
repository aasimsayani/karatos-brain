import { BrainPipeline, InMemoryStore, type Lead, type Signal } from "@karatos/core";
import { describe, expect, it } from "vitest";
import {
  addBusinessHours,
  answerQuestion,
  buildDailyBrief,
  businessHoursBetween,
  combineDepartments,
  detectLeads,
  inferLeadKind,
  LEAD_CLOSE_AFTER_DAYS,
  LEAD_LINES_SHOWN,
  LEAD_LOOKBACK_DAYS,
  LEAD_NEW_AFTER_DAYS,
  LEAD_QUIET_DAYS,
  LEAD_REPLY_TARGET_HOURS,
  LEAD_SIGNAL_KINDS,
  LEAD_WON_WITHIN_DAYS,
  leadDeskSettings,
  leadDeskText,
  leadDeskExtractor,
  leadId,
  leadKindWords,
  leadLine,
  mentionsLeads,
  RETAIL_DEPARTMENTS,
  routeQuestion,
  STORE_HOURS,
  storeHours,
  summarizeLeads,
  type LeadInquiry,
} from "../src/index.js";

/**
 * The lead desk: every reference here is made up; none is a real digest,
 * address or number.
 */

const ORG = "lead-test";
// Wednesday 2026-11-18, 18:00 in New York (UTC-5), when the store's default hours close.
const NOW = "2026-11-18T23:00:00.000Z";
/** Wednesday 10:00 in New York, when the store opens. */
const WED_OPEN = "2026-11-18T15:00:00.000Z";
const at = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
const daysBefore = (iso: string, days: number) => at(iso, -days * 24 * 60);
const ref = (name: string) => `form_customer:${name}`;

function brain() {
  const memory = new InMemoryStore();
  let n = 0;
  let m = 0;
  const pipeline = new BrainPipeline({
    memory,
    ...combineDepartments(RETAIL_DEPARTMENTS),
    documentation: { current: () => ({ documentIds: [], stale: false }) },
    now: () => new Date(NOW),
  });
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string, receivedAt = occurredAt) => {
    n++;
    return pipeline.ingest({ id: `evt_${source}_${n}`, organizationId: ORG, source, type, occurredAt, receivedAt, idempotencyKey: `${source}:${n}`, payload });
  };
  const b = {
    memory,
    send,
    message: (system: string, channel: string, direction: string, refs: string[], occurredAt: string, extra: Record<string, unknown> = {}) =>
      send(system.toLowerCase(), "communication.message_logged", { system, channel, messageId: `${system.toLowerCase()}:message:${++m}`, direction, customerRefs: refs, ...extra }, occurredAt),
    form: (kind: string, refs: string[], occurredAt: string, extra: Record<string, unknown> = {}) =>
      send("custom_forms", "forms.submission_received", { submissionId: `webhook:site:${++m}`, provider: "webhook", formId: "site", kind, customerRef: refs[0], contactRefs: refs, ...extra }, occurredAt),
    profile: (customerId: string, refs: string[], occurredAt = "2026-09-01T12:00:00.000Z") =>
      send("shopify", "customer.profile_updated", { customerId, name: "Synthetic profile", marketingConsent: false, contactRefs: refs }, occurredAt),
    sale: (saleId: string, customerId: string, totalCents: number, occurredAt: string) =>
      send("shopify", "sale.completed", { saleId, customerId, channel: "online", lines: [{ sku: "RG-1", quantity: 1, unitPriceCents: totalCents }], totalCents, payments: [{ method: "card", amountCents: totalCents }] }, occurredAt),
    leads: async (now = NOW, settings = {}) => detectLeads(await memory.recentSignals(ORG, 5000, LEAD_SIGNAL_KINDS), ORG, now, settings),
  };
  return b;
}

const only = (leads: Lead[]) => {
  expect(leads).toHaveLength(1);
  return leads[0]!;
};

describe("adding the store's open hours", () => {
  it("lands where businessHoursBetween counts the same hours, waiting for the store to open", () => {
    // Wednesday 16:30 in New York plus 2 open hours: 1.5 that day, then 0.5 from Thursday's 10:00.
    expect(addBusinessHours("2026-11-18T21:30:00.000Z", 2)).toBe("2026-11-19T15:30:00.000Z");
    // Saturday 17:00 plus 2: one hour Saturday, Sunday closed, one hour Monday.
    expect(addBusinessHours("2026-11-21T22:00:00.000Z", 2)).toBe("2026-11-23T16:00:00.000Z");
    // Before opening, the clock starts at 10:00.
    expect(addBusinessHours("2026-11-18T12:00:00.000Z", 1)).toBe("2026-11-18T16:00:00.000Z");
    for (const [from, hours] of [
      ["2026-11-18T21:30:00.000Z", 2],
      ["2026-11-21T22:07:13.000Z", 3.25],
      ["2026-11-18T15:00:00.000Z", 8],
      ["2026-11-18T15:00:00.000Z", 0.1],
    ] as const) {
      expect(businessHoursBetween(from, addBusinessHours(from, hours)!)).toBeCloseTo(hours, 6);
    }
    expect(addBusinessHours(WED_OPEN, 0)).toBe(WED_OPEN);
  });

  it("skips closed dates, and gives up when the store never opens that long", () => {
    const hours = storeHours("America/New_York", "mon-sat 10:00-18:00", "2026-11-19");
    expect(addBusinessHours("2026-11-18T22:00:00.000Z", 2, hours)).toBe("2026-11-20T16:00:00.000Z");
    const tiny = storeHours("America/New_York", "mon 10:00-10:15");
    expect(addBusinessHours(WED_OPEN, 14, tiny)).toBeNull();
    expect(() => addBusinessHours("not a time", 1)).toThrow(RangeError);
    expect(() => addBusinessHours(WED_OPEN, -1)).toThrow(RangeError);
  });
});

describe("the lead desk's settings", () => {
  it("fills in the defaults and turns down limits that can't work", () => {
    expect(leadDeskSettings()).toEqual({
      storeHours: STORE_HOURS,
      replyTargetHours: LEAD_REPLY_TARGET_HOURS,
      quietDays: LEAD_QUIET_DAYS,
      newAfterDays: LEAD_NEW_AFTER_DAYS,
      closeAfterDays: LEAD_CLOSE_AFTER_DAYS,
      wonWithinDays: LEAD_WON_WITHIN_DAYS,
      lookbackDays: LEAD_LOOKBACK_DAYS,
    });
    expect([LEAD_REPLY_TARGET_HOURS, LEAD_QUIET_DAYS, LEAD_NEW_AFTER_DAYS, LEAD_CLOSE_AFTER_DAYS, LEAD_WON_WITHIN_DAYS, LEAD_LOOKBACK_DAYS]).toEqual([2, 3, 30, 30, 90, 60]);
    expect(() => leadDeskSettings({ replyTargetHours: 0 })).toThrow("more than 0 hours");
    expect(() => leadDeskSettings({ quietDays: 0 })).toThrow("quiet limit must be at least 1 day");
    expect(() => leadDeskSettings({ newAfterDays: 0.5 })).toThrow("new-lead limit");
    expect(() => leadDeskSettings({ wonWithinDays: 0 })).toThrow("won limit");
    expect(() => leadDeskSettings({ lookbackDays: 0 })).toThrow("lookback limit");
    expect(() => leadDeskSettings({ closeAfterDays: 0 })).toThrow("close limit must be at least 1 day");
    expect(() => leadDeskSettings({ quietDays: 5, closeAfterDays: 5 })).toThrow("must go quiet before it is closed");
    expect(leadDeskSettings({ quietDays: 5, closeAfterDays: 6 }).closeAfterDays).toBe(6);
  });
});

describe("what a lead is about", () => {
  const form = (extra: Partial<LeadInquiry>): LeadInquiry => ({ recordId: "r", origin: "form", system: "web form", channel: "web_form", refs: ["x:y"], ...extra });
  it("takes a form's kind first, then a booking's, then words, then a budget", () => {
    expect(inferLeadKind([form({ formKind: "custom_order_request" })])).toEqual({ kind: "custom_design", reason: "the web form was a custom order request" });
    expect(inferLeadKind([form({ formKind: "repair_intake", itemType: "insurance appraisal" })])).toEqual({ kind: "repair", reason: "the web form was a repair intake" });
    const booking = { ...form({}), origin: "appointment" as const, system: "Acuity" };
    expect(inferLeadKind([form({ formKind: "other" }), { ...booking, appointmentKind: "appraisal" }])).toEqual({ kind: "appraisal", reason: "the Acuity booking was a appraisal appointment" });
    expect(inferLeadKind([{ ...booking, appointmentKind: "bridal" }]).kind).toBe("purchase_question");
    expect(inferLeadKind([{ ...booking, appointmentKind: "custom_design" }]).kind).toBe("custom_design");
    expect(inferLeadKind([{ ...booking, appointmentKind: "repair" }]).kind).toBe("repair");
    expect(inferLeadKind([{ ...booking, appointmentKind: "pickup", title: "Ring Resizing Drop-off" }])).toEqual({ kind: "repair", reason: 'the booking name "Ring Resizing Drop-off" mentions resiz' });
    expect(inferLeadKind([form({ itemType: "Insurance Appraisal" })])).toEqual({ kind: "appraisal", reason: 'the item type "Insurance Appraisal" mentions apprais' });
    expect(inferLeadKind([form({ itemType: "Custom engagement ring" })]).kind).toBe("custom_design");
    expect(inferLeadKind([form({ itemType: "Engagement ring" })])).toEqual({ kind: "purchase_question", reason: 'the item type "Engagement ring" mentions engagement' });
    // Appraisal words win over repair words: kinds are tried in the order of LEAD_KIND_WORDS.
    expect(inferLeadKind([form({ itemType: "clean and appraise" })]).kind).toBe("appraisal");
    expect(inferLeadKind([form({ itemType: "necklace", budget: true })])).toEqual({ kind: "purchase_question", reason: "the web form gave a budget" });
    expect(inferLeadKind([form({ itemType: "necklace" })])).toEqual({ kind: "other", reason: "nothing the inquiry kept says what it is about" });
    expect(inferLeadKind([])).toEqual({ kind: "other", reason: "messages keep no text, so nothing says what it is about" });
    expect(leadKindWords("purchase_question")).toBe("purchase question");
  });
});

describe("the lead desk's signals", () => {
  const event = (type: string, payload: Record<string, unknown>, occurredAt = WED_OPEN, receivedAt = WED_OPEN) => ({
    id: "evt_x",
    organizationId: ORG,
    source: "test",
    type,
    occurredAt,
    receivedAt,
    idempotencyKey: "k",
    payload,
  });
  const extract = (type: string, payload: Record<string, unknown>, occurredAt?: string, receivedAt?: string) => leadDeskExtractor.extract([], event(type, payload, occurredAt, receivedAt)) as Signal[];

  it("keeps a form, a self-booked appointment and a missed inbound call as inquiries, with references and categories only", () => {
    const [form] = extract("forms.submission_received", { submissionId: "webhook:site:1", kind: "custom_order_request", itemType: "Ring", budgetRange: "$2k-$5k", customerRef: ref("a"), contactRefs: [ref("a"), ref("b")] });
    expect(form).toMatchObject({ kind: "lead.inquiry", subject: { kind: "lead_inquiry", id: "webhook:site:1" }, observedAt: WED_OPEN });
    expect(form!.value).toEqual({ recordId: "webhook:site:1", origin: "form", system: "web form", channel: "web_form", refs: [ref("a"), ref("b")], formKind: "custom_order_request", itemType: "Ring", budget: true, budgetCents: 200_000 });
    // A booking is dated by its start; it counts from when it reached the instance when that is earlier.
    const [booked] = extract("appointment.booked", { system: "Acuity", appointmentId: "A1", kind: "appraisal", title: "Appraisal", customerRefs: [ref("a")] }, "2026-12-01T15:00:00.000Z", WED_OPEN);
    expect(booked).toMatchObject({ observedAt: WED_OPEN, value: { recordId: "appointment:A1", origin: "appointment", system: "Acuity", channel: "booking", appointmentKind: "appraisal", title: "Appraisal" } });
    const [past] = extract("appointment.booked", { appointmentId: "A2", customerRefs: [ref("a")] }, "2026-11-01T15:00:00.000Z", WED_OPEN);
    expect(past).toMatchObject({ observedAt: "2026-11-01T15:00:00.000Z", value: { system: "test" } });
    expect(extract("appointment.booked", { appointmentId: "A3", canceled: true, customerRefs: [ref("a")] })).toEqual([]);
    const [missed] = extract("communication.call_logged", { system: "Twilio", callId: "twilio:call:1", direction: "inbound", missed: true, contactRef: "twilio:contact:a", customerRefs: [ref("a")] });
    expect(missed!.value).toEqual({ recordId: "twilio:call:1", origin: "missed_call", system: "Twilio", channel: "missed_call", refs: ["form_customer:a", "twilio:contact:a"] });
    expect(extract("communication.call_logged", { callId: "c2", direction: "inbound", missed: false, customerRefs: [ref("a")] })).toEqual([]);
    expect(extract("communication.call_logged", { callId: "c3", direction: "outbound", missed: true, customerRefs: [ref("a")] })).toEqual([]);
    // Nothing to key it by, or nobody to tie it to, and it isn't kept.
    expect(extract("forms.submission_received", { kind: "other", customerRef: ref("a") })).toEqual([]);
    expect(extract("forms.submission_received", { submissionId: "s", kind: "other" })).toEqual([]);
    expect(extract("forms.submission_received", { submissionId: "s", contactRefs: Array.from({ length: 9 }, (_, i) => ref(`p${i}`)) })).toEqual([]);
    expect(extract("appointment.booked", { customerRefs: [ref("a")] })).toEqual([]);
  });

  it("keeps paid charges and paid or part-paid orders as payments that can win a lead", () => {
    const [charge] = extract("payment.charge_updated", { chargeId: "stripe:charge:c1", status: "succeeded", paid: true, amountCents: 50_000, capturedCents: 25_000, customerRefs: [ref("a")] });
    expect(charge).toMatchObject({ kind: "lead.payment", subject: { kind: "lead_payment", id: "stripe:charge:c1" }, value: { recordId: "stripe:charge:c1", kind: "payment", cents: 25_000, refs: [ref("a")] } });
    const [uncaptured] = extract("payment.charge_updated", { chargeId: "c4", status: "succeeded", amountCents: 900, capturedCents: 0, customerRefs: [ref("a")] });
    expect(uncaptured!.value).toMatchObject({ cents: 900 });
    expect(extract("payment.charge_updated", { chargeId: "c2", status: "failed", paid: false, amountCents: 100, customerRefs: [ref("a")] })).toEqual([]);
    expect(extract("payment.charge_updated", { chargeId: "c3", status: "succeeded", amountCents: 100 })).toEqual([]);
    expect(extract("payment.charge_updated", { chargeId: "c5", status: "pending", paid: true, amountCents: 100, customerId: "stripe:customer:9" })).toHaveLength(1);
    expect(extract("payment.charge_updated", { chargeId: "c6", status: "succeeded", amountCents: 0, customerRefs: [ref("a")] })).toEqual([]);
    const [deposit] = extract("order.updated", { orderId: "shopify:order:1", financialStatus: "PARTIALLY_PAID", totalCents: 120_000, customerId: "shopify:customer:1" });
    expect(deposit!.value).toEqual({ recordId: "shopify:order:1", kind: "sale", cents: 120_000, refs: ["shopify:customer:1"] });
    expect(extract("order.updated", { orderId: "o2", financialStatus: "PENDING", customerId: "shopify:customer:1" })).toEqual([]);
    expect(extract("order.updated", { orderId: "o3", financialStatus: "PAID", cancelledAt: "2026-11-18T00:00:00Z", customerId: "shopify:customer:1" })).toEqual([]);
    expect(extract("order.updated", { orderId: "o4", financialStatus: "PAID" })).toEqual([]);
    expect(extract("sale.completed", { saleId: "s" })).toEqual([]);
  });
});

describe("working out the leads", () => {
  it("raises a new web form inquiry as waiting, past due once 2 of the store's open hours go by without a reply", async () => {
    const b = brain();
    await b.form("custom_order_request", [ref("ana")], WED_OPEN, { itemType: "Ring" });
    const before = only(await b.leads(at(WED_OPEN, 119)));
    expect(before).toMatchObject({
      organizationId: ORG,
      customerRef: ref("ana"),
      knownCustomer: true,
      priorSpendCents: 0,
      source: "web form",
      channel: "web_form",
      sources: ["web form"],
      kind: "custom_design",
      kindReason: "the web form was a custom order request",
      status: "waiting",
      statusReason: "nobody has answered yet",
      firstSeenAt: WED_OPEN,
      inquiries: 1,
      replyDueAt: "2026-11-18T17:00:00.000Z",
      firstReplyAt: null,
      firstReplyBusinessHours: null,
      pastDue: false,
      lastStoreAt: null,
      followUp: null,
      won: null,
      closedAt: null,
      closedBy: null,
      pastDueSignaledAt: null,
    });
    expect(before.waitingBusinessHours).toBeCloseTo(119 / 60, 6);
    expect(before.id).toMatch(/^lead_[0-9a-f]{16}$/);
    expect(before.eventIds).toEqual(["evt_custom_forms_1"]);
    const due = only(await b.leads(at(WED_OPEN, 120)));
    expect(due).toMatchObject({ pastDue: true, waitingBusinessHours: 2, updatedAt: at(WED_OPEN, 120) });
    // The same inquiry is the same lead whenever it is worked out.
    expect(due.id).toBe(before.id);
    expect(due.id).toBe(leadId(ref("ana"), "webhook:site:1"));
  });

  it("counts the reply clock in open hours only, overnight and over a weekend", async () => {
    const b = brain();
    // Saturday 17:30 in New York: half an hour that day, Sunday closed, then Monday from 10:00.
    await b.message("Instagram", "instagram", "inbound", ["meta_customer:ben"], "2026-11-21T22:30:00.000Z");
    await b.form("other", ["meta_customer:ben"], "2026-11-21T22:31:00.000Z");
    const sunday = only(await b.leads("2026-11-22T20:00:00.000Z"));
    expect(sunday).toMatchObject({ source: "Instagram", channel: "instagram", inquiries: 2, sources: ["Instagram", "web form"], replyDueAt: "2026-11-23T16:30:00.000Z", pastDue: false, waitingBusinessHours: 0.5 });
    expect(only(await b.leads("2026-11-23T16:30:00.000Z")).pastDue).toBe(true);
    // With the store's own target the clock is the same, just longer.
    expect(only(await b.leads("2026-11-23T16:30:00.000Z", { replyTargetHours: 4 })).replyDueAt).toBe("2026-11-23T18:30:00.000Z");
  });

  it("marks a lead replied when the store answers on any channel, with how long the first reply took", async () => {
    const b = brain();
    await b.form("repair_intake", [ref("cy"), ref("cyphone")], daysBefore(WED_OPEN, 1));
    await b.message("Quo", "sms", "outbound", [ref("cyphone")], at(daysBefore(WED_OPEN, 1), 90));
    const lead = only(await b.leads());
    expect(lead).toMatchObject({
      kind: "repair",
      status: "replied",
      statusReason: "the store first answered on 2026-11-17 16:30 UTC",
      firstReplyAt: at(daysBefore(WED_OPEN, 1), 90),
      firstReplyBusinessHours: 1.5,
      pastDue: false,
      waitingBusinessHours: 0,
      lastStoreAt: at(daysBefore(WED_OPEN, 1), 90),
      awaitingAnswerSince: null,
      followUp: {
        dueAt: at(daysBefore(WED_OPEN, 1 - LEAD_QUIET_DAYS), 90),
        suggestion: "No word from the customer since the store answered on Quo on 2026-11-17 16:30 UTC. Follow up on web form, where they wrote last, about their repair inquiry.",
      },
    });
    expect(lead.eventIds).toHaveLength(2);
  });

  it("keeps a customer writing again as the same lead, waiting on an answer, and a failed send is no reply", async () => {
    const b = brain();
    await b.message("Quo", "sms", "inbound", [ref("di")], daysBefore(WED_OPEN, 2));
    await b.message("Quo", "sms", "outbound", [ref("di")], at(daysBefore(WED_OPEN, 2), 30));
    await b.message("WhatsApp", "whatsapp", "inbound", [ref("di")], at(WED_OPEN, 60));
    const lead = only(await b.leads());
    expect(lead).toMatchObject({ status: "replied", inquiries: 2, sources: ["Quo", "WhatsApp"], awaitingAnswerSince: at(WED_OPEN, 60), followUp: null, lastCustomerAt: at(WED_OPEN, 60) });
    expect(lead.statusReason).toContain("is waiting on an answer");
    const fresh = brain();
    await fresh.message("Quo", "sms", "inbound", [ref("ed")], WED_OPEN);
    await fresh.message("Quo", "sms", "outbound", [ref("ed")], at(WED_OPEN, 10), { status: "undelivered" });
    expect(only(await fresh.leads())).toMatchObject({ status: "waiting", pastDue: true });
  });

  it("says a lead has gone quiet after the quiet days with no word from the customer, and closes it after the close days", async () => {
    const b = brain();
    await b.message("Gmail", "email", "received", [ref("fay")], daysBefore(WED_OPEN, 5));
    await b.form("other", [ref("fay")], at(daysBefore(WED_OPEN, 5), 1));
    await b.message("Gmail", "email", "sent", [ref("fay")], at(daysBefore(WED_OPEN, 5), 20));
    const quiet = only(await b.leads());
    expect(quiet.status).toBe("gone_quiet");
    expect(quiet.statusReason).toBe("no word from the customer for 5 days since the store answered on 2026-11-13 15:20 UTC");
    expect(quiet.followUp?.suggestion).toContain("Follow up on web form");
    expect(only(await b.leads(NOW, { quietDays: 6, closeAfterDays: 7 })).status).toBe("replied");
    const closed = only(await b.leads(at(daysBefore(WED_OPEN, 5 - LEAD_CLOSE_AFTER_DAYS), 20)));
    expect(closed).toMatchObject({ status: "closed", closedBy: "auto", closedAt: at(daysBefore(WED_OPEN, 5 - LEAD_CLOSE_AFTER_DAYS), 20), statusReason: "no word either way for 30 days", followUp: null });
    expect(only(await b.leads(at(daysBefore(WED_OPEN, 5 - LEAD_CLOSE_AFTER_DAYS), 19))).status).toBe("gone_quiet");
  });

  it("is won by a sale, a custom order, a deposit or a part-paid order from the same customer after it started", async () => {
    const b = brain();
    // Gus: a sale through his Shopify profile, which names the same reference as his form.
    await b.profile("shopify:customer:7101", [ref("gus")]);
    await b.form("custom_order_request", [ref("gus")], daysBefore(WED_OPEN, 3));
    await b.sale("shopify:order:9101", "shopify:customer:7101", 420_000, daysBefore(WED_OPEN, 1));
    // Hana: a custom order opened for her.
    await b.message("Instagram", "instagram", "inbound", ["meta_customer:hana"], daysBefore(WED_OPEN, 4));
    await b.profile("shopify:customer:7102", ["meta_customer:hana"]);
    await b.send("pos", "custom_order.created", { orderId: "CO-7", customerId: "shopify:customer:7102", description: "Halo ring", quotedCents: 300_000, dueBy: "2027-01-15" }, daysBefore(WED_OPEN, 2));
    // Ivy: a Stripe deposit.
    await b.form("other", [ref("ivy")], daysBefore(WED_OPEN, 2), { itemType: "Gold necklace" });
    await b.send("stripe", "payment.charge_updated", { chargeId: "stripe:charge:dep1", status: "succeeded", paid: true, amountCents: 50_000, capturedCents: 50_000, customerRefs: [ref("ivy")] }, daysBefore(WED_OPEN, 1));
    // Jo: a Shopify order part paid, after a purchase made before the lead that doesn't win it.
    await b.profile("shopify:customer:7103", [ref("jo")]);
    await b.sale("shopify:order:9100", "shopify:customer:7103", 10_000, daysBefore(WED_OPEN, 50));
    await b.form("other", [ref("jo")], daysBefore(WED_OPEN, 2), { budgetAmount: 4000 });
    await b.send("shopify", "order.updated", { orderId: "shopify:order:9102", financialStatus: "PARTIALLY_PAID", totalCents: 400_000, customerId: "shopify:customer:7103" }, daysBefore(WED_OPEN, 1));
    const leads = await b.leads();
    const won = Object.fromEntries(leads.map((l) => [l.customerRef, l]));
    expect(leads.map((l) => l.status)).toEqual(["won", "won", "won", "won"]);
    expect(won[ref("gus")]!.won).toEqual({ kind: "sale", recordId: "shopify:order:9101", cents: 420_000, at: daysBefore(WED_OPEN, 1) });
    expect(won[ref("gus")]!.statusReason).toBe("won by a sale (shopify:order:9101) of $4,200.00 on 2026-11-17 15:00 UTC");
    expect(won["meta_customer:hana"]!.won).toMatchObject({ kind: "custom_order", recordId: "CO-7", cents: 300_000 });
    expect(won["meta_customer:hana"]!.statusReason).toContain("a custom order (CO-7)");
    expect(won[ref("ivy")]!.won).toMatchObject({ kind: "payment", recordId: "stripe:charge:dep1", cents: 50_000 });
    expect(won[ref("ivy")]!.statusReason).toContain("a payment (stripe:charge:dep1) of $500.00");
    expect(won[ref("ivy")]!.kind).toBe("other");
    expect(won[ref("jo")]).toMatchObject({ kind: "purchase_question", priorSpendCents: 10_000, won: { kind: "sale", recordId: "shopify:order:9102" } });
    expect(won[ref("gus")]!.eventIds).toHaveLength(2);
  });

  it("isn't won by a purchase before it started, or long after", async () => {
    const b = brain();
    await b.profile("shopify:customer:7201", [ref("kai")]);
    await b.sale("shopify:order:9201", "shopify:customer:7201", 80_000, at(WED_OPEN, -1));
    await b.form("other", [ref("kai")], WED_OPEN);
    expect(only(await b.leads())).toMatchObject({ status: "waiting", priorSpendCents: 80_000 });
    const late = brain();
    await late.profile("shopify:customer:7202", [ref("lu")]);
    await late.form("other", [ref("lu")], daysBefore(WED_OPEN, 40));
    await late.message("Quo", "sms", "outbound", [ref("lu")], at(daysBefore(WED_OPEN, 40), 5));
    await late.sale("shopify:order:9202", "shopify:customer:7202", 80_000, daysBefore(WED_OPEN, 1));
    expect(only(await late.leads(NOW, { wonWithinDays: 30, closeAfterDays: 45 })).status).toBe("gone_quiet");
    expect(only(await late.leads(NOW, { wonWithinDays: 39 })).status).toBe("won");
  });

  it("starts a new lead when a customer writes after a long quiet, or after buying, but not when answering the store", async () => {
    const b = brain();
    await b.message("Quo", "sms", "inbound", [ref("mo")], daysBefore(WED_OPEN, 45));
    await b.message("Quo", "sms", "outbound", [ref("mo")], at(daysBefore(WED_OPEN, 45), 5));
    await b.message("Quo", "sms", "inbound", [ref("mo")], WED_OPEN);
    const [newer, older] = await b.leads();
    expect(newer).toMatchObject({ status: "waiting", firstSeenAt: WED_OPEN, inquiries: 1 });
    expect(older).toMatchObject({ status: "closed", firstSeenAt: daysBefore(WED_OPEN, 45) });
    expect(newer!.id).not.toBe(older!.id);
    // 15 days apart is one conversation, unless the store sets a shorter quiet.
    const close = brain();
    await close.message("Quo", "sms", "inbound", [ref("ned")], daysBefore(WED_OPEN, 15));
    await close.message("Quo", "sms", "inbound", [ref("ned")], WED_OPEN);
    expect(only(await close.leads())).toMatchObject({ inquiries: 2, firstSeenAt: daysBefore(WED_OPEN, 15), status: "waiting" });
    expect(await close.leads(NOW, { newAfterDays: 10 })).toHaveLength(2);
    // The store wrote first (a pickup reminder): the customer's answer isn't a new inquiry.
    const store = brain();
    await store.message("Quo", "sms", "outbound", [ref("oz")], daysBefore(WED_OPEN, 1));
    await store.message("Quo", "sms", "inbound", [ref("oz")], WED_OPEN);
    expect(await store.leads()).toEqual([]);
    // A long-quiet lead isn't revived by the store writing again; the customer's answer to that isn't new either.
    const revived = brain();
    await revived.message("Quo", "sms", "inbound", [ref("pia")], daysBefore(WED_OPEN, 50));
    await revived.message("Quo", "sms", "outbound", [ref("pia")], daysBefore(WED_OPEN, 2));
    await revived.message("Quo", "sms", "inbound", [ref("pia")], WED_OPEN);
    expect(only(await revived.leads())).toMatchObject({ status: "waiting", inquiries: 1, firstSeenAt: daysBefore(WED_OPEN, 50) });
    // After a win, a new question is a new lead.
    const after = brain();
    await after.profile("shopify:customer:7301", [ref("quin")]);
    await after.form("other", [ref("quin")], daysBefore(WED_OPEN, 3));
    await after.sale("shopify:order:9301", "shopify:customer:7301", 5_000, daysBefore(WED_OPEN, 2));
    await after.message("Quo", "sms", "inbound", [ref("quin")], WED_OPEN);
    expect((await after.leads()).map((l) => l.status)).toEqual(["waiting", "won"]);
  });

  it("leaves out email from an address nothing else says is a customer, as the awaiting-reply rule does", async () => {
    const b = brain();
    await b.message("Gmail", "email", "received", ["gmail:correspondent:vendor"], WED_OPEN);
    expect(await b.leads()).toEqual([]);
    await b.profile("shopify:customer:7401", ["gmail:correspondent:vendor"]);
    expect(only(await b.leads())).toMatchObject({ source: "Gmail", channel: "email", knownCustomer: true, kind: "other", kindReason: "messages keep no text, so nothing says what it is about" });
    const texts = brain();
    await texts.message("Quo", "sms", "inbound", [ref("rae")], WED_OPEN);
    expect(only(await texts.leads())).toMatchObject({ knownCustomer: false });
  });

  it("takes a self-booked appointment as answered, and a missed call as waiting until the store calls back", async () => {
    const b = brain();
    await b.send("acuity", "appointment.booked", { system: "Acuity", appointmentId: "77", kind: "appraisal", title: "Insurance appraisal", customerRefs: [ref("sal")] }, "2026-11-25T15:00:00.000Z", WED_OPEN);
    expect(only(await b.leads())).toMatchObject({ kind: "appraisal", status: "replied", statusReason: "the customer booked an appointment themselves on 2026-11-18 15:00 UTC", replyDueAt: null, firstReplyAt: null, pastDue: false, followUp: null, source: "Acuity" });
    const c = brain();
    await c.send("twilio", "communication.call_logged", { system: "Twilio", channel: "voice", callId: "twilio:call:m1", direction: "inbound", status: "no-answer", missed: true, customerRefs: [ref("tom")] }, WED_OPEN);
    expect(only(await c.leads())).toMatchObject({ status: "waiting", pastDue: true, source: "Twilio", channel: "missed_call" });
    await c.send("twilio", "communication.call_logged", { system: "Twilio", channel: "voice", callId: "twilio:call:m2", direction: "outbound", status: "completed", customerRefs: [ref("tom")] }, at(WED_OPEN, 200));
    expect(only(await c.leads())).toMatchObject({ status: "replied", firstReplyAt: at(WED_OPEN, 200) });
    // A missed call, then the caller books a time themselves: the booking answers the wait, and says what it is about.
    const d = brain();
    await d.send("twilio", "communication.call_logged", { system: "Twilio", channel: "voice", callId: "twilio:call:m3", direction: "inbound", status: "no-answer", missed: true, customerRefs: [ref("uri")] }, WED_OPEN);
    await d.send("calendly", "appointment.booked", { system: "Calendly", appointmentId: "c9", kind: "custom_design", customerRefs: [ref("uri")] }, "2026-11-30T15:00:00.000Z", at(WED_OPEN, 30));
    expect(only(await d.leads())).toMatchObject({ source: "Twilio", kind: "custom_design", status: "replied", statusReason: "the customer booked an appointment themselves on 2026-11-18 15:30 UTC", pastDue: false, replyDueAt: "2026-11-18T17:00:00.000Z", inquiries: 2 });
    expect(only(await d.leads(at(WED_OPEN, 29)))).toMatchObject({ status: "waiting", inquiries: 1 });
  });

  it("works from what had happened by the time asked, within the lookback", async () => {
    const b = brain();
    await b.form("other", [ref("uma")], daysBefore(WED_OPEN, LEAD_LOOKBACK_DAYS + 1));
    await b.form("other", [ref("vic")], at(NOW, 60));
    expect(await b.leads()).toEqual([]);
    expect(await b.leads(NOW, { lookbackDays: LEAD_LOOKBACK_DAYS + 2 })).toHaveLength(1);
    expect(() => detectLeads([], ORG, "yesterday")).toThrow("now must be a time");
  });

  it("orders leads latest first seen first", async () => {
    const b = brain();
    await b.form("other", [ref("w1")], daysBefore(WED_OPEN, 2));
    await b.form("other", [ref("w2")], WED_OPEN);
    await b.form("other", [ref("w3")], daysBefore(WED_OPEN, 1));
    expect((await b.leads()).map((l) => l.customerRef)).toEqual([ref("w2"), ref("w3"), ref("w1")]);
  });
});

describe("reporting the leads", () => {
  async function desk() {
    const b = brain();
    await b.form("custom_order_request", [ref("ana")], WED_OPEN);
    await b.message("Instagram", "instagram", "inbound", ["meta_customer:ben"], at(NOW, -60));
    await b.profile("shopify:customer:7501", [ref("cy")]);
    await b.sale("shopify:order:9501", "shopify:customer:7501", 250_000, daysBefore(WED_OPEN, 40));
    await b.form("repair_intake", [ref("cy")], daysBefore(WED_OPEN, 6));
    await b.message("Quo", "sms", "outbound", [ref("cy")], at(daysBefore(WED_OPEN, 6), 30));
    return b.leads();
  }

  it("lists past due first, then waiting, then gone quiet, naming no customer", async () => {
    const leads = await desk();
    const summary = summarizeLeads(leads, NOW);
    expect(summary.counts).toEqual({ waiting: 2, replied: 0, gone_quiet: 1, won: 0, closed: 0 });
    expect(summary.pastDueCount).toBe(1);
    expect(summary.pastDue.map((l) => l.kind)).toEqual(["custom_design"]);
    expect(summary.dueSoon.map((l) => l.source)).toEqual(["Instagram"]);
    expect(summary.goneQuiet.map((l) => l.kind)).toEqual(["repair"]);
    expect(summary.more).toBe(0);
    expect(summary.text.split("\n")).toEqual([
      "3 open leads: 2 waiting for a first reply (1 past the 2 business hours target), 0 replied, 1 gone quiet; 0 won and 0 closed.",
      "Past due, answer these first:",
      `- custom design lead from a known customer on web form, first seen 2026-11-18 15:00 UTC: waiting 8 business hours with no reply, past due since 2026-11-18 17:00 UTC. {${summary.pastDue[0]!.id}}`,
      "Waiting, not yet due:",
      `- general lead from a new contact on Instagram, first seen 2026-11-18 22:00 UTC: waiting 1 business hour, reply due by 2026-11-19 16:00 UTC. {${summary.dueSoon[0]!.id}}`,
      "Gone quiet (no word for 3 days after the store answered), follow up:",
      `- repair lead from a past customer who has spent $2,500.00 on web form, first seen 2026-11-12 15:00 UTC: no word from the customer for 6 days since the store answered on 2026-11-12 15:30 UTC. No word from the customer since the store answered on Quo on 2026-11-12 15:30 UTC. Follow up on web form, where they wrote last, about their repair inquiry. {${summary.goneQuiet[0]!.id}}`,
    ]);
    expect(summary.goneQuiet[0]!.followUp).toContain("Follow up on web form");
    expect(summary.pastDue[0]!.eventIds).toEqual(["evt_custom_forms_1"]);
    expect(summarizeLeads(leads, NOW, { replyTargetHours: 1, quietDays: 1 }).text).toContain("past the 1 business hour target");
  });

  it("says when there are no leads, and counts what it doesn't list", () => {
    expect(summarizeLeads([], NOW).text).toBe("No leads: no new inquiries have come in through the connected forms, messages, calls or bookings.");
    const base = { at: NOW, replyTargetHours: 2, quietDays: 3, pastDueCount: 0, pastDue: [], dueSoon: [], goneQuiet: [] };
    expect(leadDeskText({ ...base, counts: { waiting: 0, replied: 0, gone_quiet: 0, won: 1, closed: 0 }, more: 0 })).toBe("0 open leads: 0 waiting for a first reply (0 past the 2 business hours target), 0 replied, 0 gone quiet; 1 won and 0 closed.");
    expect(leadDeskText({ ...base, counts: { waiting: 1, replied: 1, gone_quiet: 0, won: 0, closed: 0 }, more: 4 })).toBe("2 open leads: 1 waiting for a first reply (0 past the 2 business hours target), 1 replied, 0 gone quiet; 0 won and 0 closed.\nand 4 more.");
  });

  it("shows at most LEAD_LINES_SHOWN leads a list, longest waits first", async () => {
    const b = brain();
    for (let i = 0; i < LEAD_LINES_SHOWN + 2; i++) await b.form("other", [ref(`many${i}`)], at(WED_OPEN, i));
    const summary = summarizeLeads(await b.leads(), NOW);
    expect(summary.pastDue).toHaveLength(LEAD_LINES_SHOWN);
    expect(summary.more).toBe(2);
    expect(summary.pastDue[0]!.firstSeenAt).toBe(WED_OPEN);
    expect(summary.text.endsWith("and 2 more.")).toBe(true);
  });

  it("writes each lead's line from where it stands", async () => {
    const [lead] = await (async () => {
      const b = brain();
      await b.form("other", [ref("x")], WED_OPEN);
      return b.leads(at(WED_OPEN, 30));
    })();
    expect(leadLine(lead!).text).toContain("waiting 0.5 business hours, reply due by 2026-11-18 17:00 UTC");
    expect(leadLine({ ...lead!, replyDueAt: null }).text).toContain(": waiting 0.5 business hours. {");
    expect(leadLine({ ...lead!, status: "won", statusReason: "won by a sale" }).text).toContain(": won by a sale. {");
    expect(leadLine({ ...lead!, status: "replied", followUp: { dueAt: NOW, suggestion: "Follow up." } }).followUp).toBeNull();
  });

  it("knows a question about leads by its words", () => {
    for (const q of ["What leads are waiting?", "any new INQUIRIES today", "Enquiry from Instagram?", "show me prospects", "lead"]) expect(mentionsLeads(q), q).toBe(true);
    for (const q of ["what sold today", "misleading figures", "leadership", "payouts", ""]) expect(mentionsLeads(q), q).toBe(false);
  });
});

describe("the brief and ask", () => {
  const sync = { scheduled: [], statuses: [], skipped: [] };
  async function summary() {
    const b = brain();
    await b.form("custom_order_request", [ref("ana")], WED_OPEN);
    return summarizeLeads(await b.leads(), NOW);
  }

  it("puts a Leads section in the brief, and counts leads as data", async () => {
    const leads = await summary();
    const input = { organizationId: ORG, date: "2026-11-18", timeZone: "America/New_York", generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [] };
    const without = buildDailyBrief({ ...input, sync });
    expect(without.hasData).toBe(false);
    expect(without.leads).toBeUndefined();
    const brief = buildDailyBrief({ ...input, sync, leads });
    expect(brief.hasData).toBe(true);
    expect(brief.leads).toEqual(leads);
    const text = brief.text.split("\n");
    expect(text.slice(text.indexOf("Leads"), text.indexOf("Leads") + 4)).toEqual(["Leads", leads.text.split("\n")[0], "Past due, answer these first:", leads.pastDue.map((l) => `- ${l.text}`)[0]]);
    expect(text.indexOf("Leads")).toBeLessThan(text.indexOf("Waiting on you"));
    expect(buildDailyBrief({ ...input, sync, leads: summarizeLeads([], NOW) }).hasData).toBe(false);
  });

  it("routes lead questions to the lead desk and answers from it, citing the events", async () => {
    const clock = { now: new Date(NOW), timeZone: "America/New_York" };
    expect(routeQuestion("What leads are waiting?", clock)).toEqual({ kind: "intent", intent: "leads" });
    expect(routeQuestion("Any new inquiries this week?", clock)).toMatchObject({ kind: "intent", intent: "leads", period: { label: "this week (2026-11-16 to 2026-11-18)" } });
    expect(routeQuestion("Who is waiting on a reply?", clock)).toEqual({ kind: "intent", intent: "awaiting_reply" });
    const data = { organizationId: ORG, timeZone: "America/New_York", generatedAt: NOW };
    const route = { kind: "intent" as const, intent: "leads" as const };
    expect(answerQuestion("leads?", route, data)).toMatchObject({ status: "no_data", intent: "leads", text: "The lead desk isn't set up on this instance, so I can't list its leads." });
    expect(answerQuestion("leads?", route, { ...data, leads: summarizeLeads([], NOW) })).toMatchObject({ status: "no_data", text: expect.stringContaining("Nothing has synced for that yet") });
    const leads = await summary();
    const answer = answerQuestion("leads?", route, { ...data, leads, latestSynced: null });
    expect(answer).toMatchObject({ status: "answered", intent: "leads", text: leads.text, leads });
    expect(answer.facts).toEqual([{ label: "leads past due for a first reply", value: 1, unit: "count", citation: { eventIds: ["evt_custom_forms_1"], systems: ["web form"] } }]);
    const empty = answerQuestion("leads?", route, { ...data, leads: summarizeLeads([], NOW), latestSynced: { id: "e1", source: "quo", occurredAt: NOW } as never });
    expect(empty).toMatchObject({ status: "answered", text: summarizeLeads([], NOW).text });
    const period = { label: "this week", fromDay: "2026-11-16", toDay: "2026-11-18", from: "a", to: "b", days: 3, defaulted: false };
    const withPeriod = answerQuestion("leads this week?", { ...route, period }, { ...data, leads });
    expect(withPeriod.period).toEqual(period);
    expect(withPeriod.text).toContain("Leads are as they stand now; the period asked about (this week) doesn't narrow them.");
  });
});

describe("the lead desk's edges", () => {
  const signals = async (b: ReturnType<typeof brain>) => b.memory.recentSignals(ORG, 5000, LEAD_SIGNAL_KINDS);
  /** The same leads whichever order the signals come in. */
  const bothWays = async (b: ReturnType<typeof brain>, now = NOW, settings = {}) => {
    const s = await signals(b);
    const forward = detectLeads(s, ORG, now, settings);
    expect(detectLeads([...s].reverse(), ORG, now, settings)).toEqual(forward);
    return forward;
  };

  it("lands exactly at closing time when the hours run out there, and adds nothing to a closed time", () => {
    // Wednesday 16:00 in New York plus 2 open hours is 18:00, when the store closes, not Thursday's opening.
    expect(addBusinessHours("2026-11-18T21:00:00.000Z", 2)).toBe("2026-11-18T23:00:00.000Z");
    // Sunday, closed: no hours to add is the time itself.
    expect(addBusinessHours("2026-11-22T20:00:00.000Z", 0)).toBe("2026-11-22T20:00:00.000Z");
  });

  it("looks a whole year ahead for open hours", () => {
    // Open Mondays only, and every Monday closed for the next 45 weeks: the hour is found in week 46.
    const closed: string[] = [];
    for (let week = 0; week < 45; week++) closed.push(new Date(Date.parse("2026-11-23T12:00:00.000Z") + week * 7 * 86_400_000).toISOString().slice(0, 10));
    const hours = storeHours("America/New_York", "mon 10:00-18:00", closed.join(","));
    expect(addBusinessHours(WED_OPEN, 1, hours)).toBe("2027-10-04T15:00:00.000Z");
  });

  it("keeps only paid charges, and each sale once", async () => {
    const b = brain();
    await b.form("other", [ref("kim")], daysBefore(WED_OPEN, 2));
    await b.send("stripe", "payment.charge_updated", { chargeId: "stripe:charge:p1", status: "pending", paid: false, amountCents: 50_000, customerRefs: [ref("kim")] }, daysBefore(WED_OPEN, 1));
    expect(only(await b.leads()).status).toBe("waiting");
    // A sale before the lead, reported twice, counts once toward what the customer has spent.
    const c = brain();
    await c.profile("shopify:customer:7501", [ref("lou")]);
    await c.sale("shopify:order:9501", "shopify:customer:7501", 25_000, daysBefore(WED_OPEN, 20));
    await c.sale("shopify:order:9501", "shopify:customer:7501", 25_000, daysBefore(WED_OPEN, 20));
    await c.form("other", [ref("lou")], WED_OPEN);
    expect(only(await c.leads()).priorSpendCents).toBe(25_000);
    // However many signals stand for one sale, it counts once, as first seen.
    const s = await signals(c);
    const sale = s.find((x) => x.kind === "sale.customer_purchase")!;
    const again = { ...sale, id: `${sale.id}_again`, value: { ...(sale.value as object), totalCents: 99_000 } };
    expect(only(detectLeads([...s, again], ORG, NOW)).priorSpendCents).toBe(25_000);
  });

  it("is won by the first purchase after it started, not a later one", async () => {
    const b = brain();
    await b.profile("shopify:customer:7502", [ref("max")]);
    await b.form("other", [ref("max")], daysBefore(WED_OPEN, 3));
    await b.message("Quo", "sms", "outbound", [ref("max")], at(daysBefore(WED_OPEN, 3), 30));
    await b.sale("shopify:order:9502", "shopify:customer:7502", 10_000, daysBefore(WED_OPEN, 2));
    await b.sale("shopify:order:9503", "shopify:customer:7502", 20_000, daysBefore(WED_OPEN, 1));
    expect(only(await b.leads()).won).toMatchObject({ recordId: "shopify:order:9502", cents: 10_000 });
  });

  it("takes a record's latest status and an inquiry's first sighting, whatever order the signals come in", async () => {
    const b = brain();
    await b.message("Quo", "sms", "inbound", [ref("ned")], WED_OPEN);
    await b.message("Quo", "sms", "outbound", [ref("ned")], at(WED_OPEN, 10), { messageId: "quo:message:x1", status: "sent" });
    await b.message("Quo", "sms", "outbound", [ref("ned")], at(WED_OPEN, 12), { messageId: "quo:message:x1", status: "undelivered" });
    expect(only(await bothWays(b))).toMatchObject({ status: "waiting", firstReplyAt: null });
    const c = brain();
    await c.form("other", [ref("ola")], daysBefore(WED_OPEN, 1), { submissionId: "webhook:site:same" });
    await c.form("other", [ref("ola")], WED_OPEN, { submissionId: "webhook:site:same" });
    expect(only(await bothWays(c))).toMatchObject({ firstSeenAt: daysBefore(WED_OPEN, 1), inquiries: 1 });
  });

  it("takes a customer and the store at the same moment as asked, then answered", async () => {
    const b = brain();
    await b.message("Quo", "sms", "outbound", [ref("pia")], WED_OPEN);
    await b.message("Quo", "sms", "inbound", [ref("pia")], WED_OPEN);
    expect(only(await bothWays(b))).toMatchObject({ status: "replied", firstReplyAt: WED_OPEN });
  });

  it("starts a new lead exactly the new-lead days after the last word", async () => {
    const b = brain();
    await b.message("Quo", "sms", "inbound", [ref("quin")], daysBefore(WED_OPEN, LEAD_NEW_AFTER_DAYS));
    await b.message("Quo", "sms", "inbound", [ref("quin")], WED_OPEN);
    expect(await b.leads()).toHaveLength(2);
  });

  it("keeps the first reply's time, the first unanswered message, and clears the wait when the store answers", async () => {
    const b = brain();
    const start = daysBefore(WED_OPEN, 2);
    await b.message("Quo", "sms", "inbound", [ref("ros")], start);
    await b.message("Quo", "sms", "outbound", [ref("ros")], at(start, 30));
    await b.message("Quo", "sms", "inbound", [ref("ros")], at(start, 60));
    await b.message("Quo", "sms", "inbound", [ref("ros")], at(start, 70));
    expect(only(await b.leads())).toMatchObject({ status: "replied", firstReplyAt: at(start, 30), awaitingAnswerSince: at(start, 60) });
    await b.message("Quo", "sms", "outbound", [ref("ros")], at(start, 90));
    expect(only(await b.leads())).toMatchObject({ firstReplyAt: at(start, 30), lastStoreAt: at(start, 90), awaitingAnswerSince: null });
    // Gone quiet exactly the quiet days after the store's last answer.
    expect(only(await b.leads(at(start, 90 + LEAD_QUIET_DAYS * 24 * 60))).status).toBe("gone_quiet");
    expect(only(await b.leads(at(start, 89 + LEAD_QUIET_DAYS * 24 * 60))).status).toBe("replied");
  });

  it("isn't waiting on the store when the customer booked and wrote, and shows no wait once closed", async () => {
    const b = brain();
    await b.send("acuity", "appointment.booked", { system: "Acuity", appointmentId: "78", kind: "repair", customerRefs: [ref("sue")] }, "2026-11-25T15:00:00.000Z", WED_OPEN);
    await b.message("Quo", "sms", "inbound", [ref("sue")], at(WED_OPEN, 30));
    expect(only(await b.leads())).toMatchObject({ status: "replied", awaitingAnswerSince: null });
    const c = brain();
    const start = daysBefore(WED_OPEN, 40);
    await c.message("Quo", "sms", "inbound", [ref("tad")], start);
    await c.message("Quo", "sms", "outbound", [ref("tad")], at(start, 30));
    await c.message("Quo", "sms", "inbound", [ref("tad")], at(start, 60));
    // Closed on its own 30 days after the last word, however long ago that was.
    expect(only(await c.leads())).toMatchObject({ status: "closed", awaitingAnswerSince: null, closedAt: at(start, 60 + LEAD_CLOSE_AFTER_DAYS * 24 * 60) });
  });

  it("counts a missed call as an inquiry that isn't email, without calling the caller a known customer", async () => {
    const b = brain();
    await b.message("Gmail", "email", "received", [ref("una")], at(WED_OPEN, -30));
    await b.send("twilio", "communication.call_logged", { system: "Twilio", channel: "voice", callId: "twilio:call:u1", direction: "inbound", status: "no-answer", missed: true, customerRefs: [ref("una")] }, WED_OPEN);
    expect(only(await b.leads())).toMatchObject({ source: "Gmail", inquiries: 2, knownCustomer: false });
  });

  it("gives each customer's lead its own id, and lists waiting leads due soonest first, ten at most", async () => {
    expect(leadId(ref("a"), "x")).not.toBe(leadId(ref("b"), "x"));
    expect(LEAD_LINES_SHOWN).toBe(10);
    const b = brain();
    await b.message("Quo", "sms", "inbound", [ref("vi")], at(WED_OPEN, 30));
    await b.message("Quo", "sms", "inbound", [ref("wes")], WED_OPEN);
    const summary = summarizeLeads(await b.leads(at(WED_OPEN, 31)), at(WED_OPEN, 31));
    expect(summary.dueSoon.map((l) => l.replyDueAt)).toEqual([at(WED_OPEN, 120), at(WED_OPEN, 150)]);
  });
});
