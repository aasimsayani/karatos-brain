import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrainPipeline, InMemoryLeadStore, InMemoryMoneyListStore, InMemoryStore, InMemoryWorkStore, type MoneyListStore } from "@karatos/core";
import { combineDepartments, RETAIL_DEPARTMENTS } from "@karatos/retail";
import { combinedContext, createBrainApp, createLeadDesk, createMoneyList, MONEY_SALE_SIGNAL_LIMIT, moneyListContext, readDailyBrief, SUPPORT_KEY_REFUSAL, StaticDocumentationSource, TASK_KIND_NAMES } from "../src/index.js";

/**
 * The money list on a running instance: a store's leads, checkouts, orders,
 * repairs, custom orders, invoices, occasions, wish lists, appraisals and
 * deals sent as the connectors write them, the ranked list checked against
 * values worked out by hand, and marks that last. Every reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { list?: false; store?: MoneyListStore } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = new BrainPipeline({ memory, ...combineDepartments(RETAIL_DEPARTMENTS), documentation: new StaticDocumentationSource([]), now: () => clock.now });
  const desk = createLeadDesk({ memory, store: new InMemoryLeadStore(), organizationId: ORG, now: () => clock.now, log: () => undefined });
  const store = options.store ?? new InMemoryMoneyListStore();
  const moneyList = createMoneyList({ memory, store, organizationId: ORG, timeZone: TZ, now: () => clock.now, leads: () => desk.refresh() });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    leads: desk,
    work: { store: new InMemoryWorkStore(), now: () => clock.now },
    ...(options.list === false ? {} : { moneyList }),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key = KEY) => {
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, moneyList, memory, store };
}

type T = Awaited<ReturnType<typeof start>>;
const sale = (t: T, id: string, at: string, cents: number, customer: string, sku = "SKU-RING") =>
  t.send("shopify", "sale.completed", { saleId: `shopify:order:${id}`, customerId: customer, channel: "online", lines: [{ sku, quantity: 1, unitPriceCents: cents, discountCents: 0 }], totalCents: cents, payments: [{ method: "card", amountCents: cents }] }, at);

/** A store with one of each kind of opportunity. */
async function seed(t: T) {
  // Ana: a profile linking her web form to her Shopify customer, two sales ($2,500 average), an unanswered form, and a $4,000 checkout.
  await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:ana", name: "Ana", marketingConsent: false, contactRefs: ["form_customer:ana"] }, ago(300));
  await sale(t, "a1", ago(200), 200_000, "shopify:customer:ana");
  await sale(t, "a2", ago(100), 300_000, "shopify:customer:ana");
  await t.send("custom_forms", "forms.submission_received", { submissionId: "webhook:site:ana", provider: "webhook", formId: "site", kind: "custom_order_request", customerRef: "form_customer:ana", contactRefs: ["form_customer:ana"] }, ago(1));
  await t.send("shopify", "checkout.abandoned", { checkoutId: "shopify:checkout:1", createdAt: ago(2), customerId: "shopify:customer:ana", totalCents: 400_000, currency: "USD", lines: [{ sku: "SKU-BAND", quantity: 2, unitPriceCents: 200_000 }] }, ago(2));
  // Ben: a $1,800 order still pending.
  await t.send("shopify", "order.updated", { orderId: "shopify:order:77", name: "#1077", createdAt: ago(1), customerId: "shopify:customer:ben", totalCents: 180_000, financialStatus: "PENDING", channel: "online" }, ago(1));
  // Cara: a repair ready 38 days.
  await t.send("inventory_pos", "repair.received", { ticketId: "R-100", customerId: "pos_customer:cara", itemDescription: "Gold chain", work: "Solder clasp", promisedBy: "2026-11-08", estimateCents: 24_000 }, ago(45));
  await t.send("inventory_pos", "repair.status_changed", { ticketId: "R-100", status: "ready" }, ago(38));
  // Dev: a custom ring ready 3 days, $6,000 quoted and $2,000 paid.
  await t.send("manual", "custom_order.created", { orderId: "CO-7", customerId: "pos_customer:dev", description: "Sapphire ring", quotedCents: 600_000, dueBy: "2026-12-20" }, ago(40));
  await t.send("manual", "custom_order.payment_received", { orderId: "CO-7", amountCents: 200_000 }, ago(40));
  await t.send("manual", "custom_order.stage_changed", { orderId: "CO-7", stage: "ready" }, ago(3));
  // Eli: an invoice with $1,200 owed, due 2026-12-10.
  await t.send("quickbooks", "accounting.invoice_updated", { invoiceId: "quickbooks:Invoice:1", number: "1001", customerId: "quickbooks:Customer:eli", dueDate: "2026-12-10", totalCents: 150_000, balanceCents: 120_000, currency: "USD" }, ago(20));
  // Gia agreed to hear from the store, bought once for $800, and has a birthday on 2026-12-22.
  await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:gia", name: "Gia", marketingConsent: true }, ago(200));
  await sale(t, "g1", ago(180), 80_000, "shopify:customer:gia");
  await t.send("manual", "customer.occasion_recorded", { customerId: "shopify:customer:gia", occasion: "birthday", month: 12, day: 22 }, ago(90));
  // Ivy wished for a pendant that came back in stock on 2026-12-12.
  await t.send("manual", "wishlist.item_added", { customerId: "shopify:customer:ivy", sku: "PEND-2" }, ago(30));
  await t.send("shopify", "product.updated", { productId: "shopify:product:2", title: "Pearl Pendant", tags: [], variants: [{ sku: "PEND-2", priceCents: 90_000, inventoryQuantity: 0 }] }, "2026-12-01T15:00:00.000Z");
  await t.send("shopify", "product.updated", { productId: "shopify:product:2", title: "Pearl Pendant", tags: [], variants: [{ sku: "PEND-2", priceCents: 90_000, inventoryQuantity: 2 }] }, "2026-12-12T15:00:00.000Z");
  // Kai: a $7,000 HubSpot deal closing on 2026-12-20.
  await t.send("hubspot", "crm.deal_updated", { dealId: "hubspot:deal:9", name: "Custom tennis bracelet", stage: "contractsent", amountCents: 700_000, currency: "USD", closeDate: "2026-12-20", contactIds: ["hubspot:contact:kai"] }, ago(3));
}

/** What the scenario's list comes to, worked out by hand: [customer, sources, expected value in cents, urgency]. */
const EXPECTED = [
  ["pos_customer:dev", ["custom_order_ready"], 360_000, "open"],
  ["hubspot:contact:kai", ["deal_closing"], 210_000, "this_week"],
  ["quickbooks:Customer:eli", ["invoice_due"], 96_000, "overdue"],
  // Identity matching links her form to her Shopify customer, and knows her by the reference it keeps for both.
  ["form_customer:ana", ["lead_reply", "abandoned_checkout"], 110_000, "overdue"],
  ["shopify:customer:ben", ["unpaid_order"], 90_000, "this_week"],
  ["pos_customer:cara", ["repair_ready"], 21_600, "overdue"],
  ["shopify:customer:ivy", ["back_in_stock"], 22_500, "open"],
  ["shopify:customer:gia", ["occasion"], 8_000, "this_week"],
];
const rows = (items: any[]) => items.map((i) => [i.customer?.id ?? null, i.opportunities.map((o: any) => o.source), i.valueCents, i.urgency.level]);

describe("GET /v1/money-list", () => {
  it("lists the store's opportunities ranked by expected value times urgency, once per customer", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/money-list");
    expect(res.status).toBe(200);
    const list = res.body.moneyList;
    expect(rows(list.items)).toEqual(EXPECTED);
    expect(list.count).toBe(8);
    expect(list.totalValueCents).toBe(918_100);
    const ana = list.items[3];
    expect(ana.customer).toEqual({ id: "form_customer:ana", refs: ["form_customer:ana", "shopify:customer:ana"], name: "Ana", marketingConsent: false });
    expect(ana.opportunities[0].formula).toBe("$2,500.00 their average order ($2,500.00 over 2 orders) × 20% (of new inquiries become a sale) = $500.00");
    expect(ana.opportunities[0].record.kind).toBe("lead");
    expect(ana.evidence.eventIds.length).toBeGreaterThan(0);
    expect(list.text.split("\n")[0]).toBe("Money list for 2026-12-18: 8 actions worth about $9,181.00 in expected value.");
    expect((await t.call("GET", "/v1/money-list?limit=2")).body.moneyList.items).toHaveLength(2);
  });

  it("checks the limit, needs the instance key, and answers 503 without a money list", async () => {
    const t = await start();
    for (const bad of ["0", "101", "x", "2.5", ""]) expect((await t.call("GET", `/v1/money-list?limit=${bad}`)).status).toBe(400);
    expect((await t.call("GET", "/v1/money-list?limit=100")).status).toBe(200);
    const support = await t.call("GET", "/v1/money-list", undefined, SUPPORT);
    expect(support).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("POST", "/v1/money-list/ml_abcdefabcdefabcd/done", { actor: "Sam" }, SUPPORT)).status).toBe(403);
    expect((await t.call("GET", "/v1/money-list", undefined, "wrong")).status).toBe(401);
    const off = await start({ list: false });
    expect(await off.call("GET", "/v1/money-list")).toEqual({ status: 503, body: { error: "the money list isn't set up on this instance" } });
    expect((await off.call("POST", "/v1/money-list/ml_abcdefabcdefabcd/done", { actor: "Sam" })).status).toBe(503);
  });
  it("reads the newest sale signals up to its limit, and says when there were more", async () => {
    const memory = new InMemoryStore();
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ id: `sig_many_${i}`, organizationId: ORG, kind: "sale.customer_purchase", subject: { kind: "customer", id: `c_${i % 50}` }, value: { saleId: `s_${i}`, totalCents: 1_000 }, confidence: 1, derivedFromEventIds: [`ev_many_${i}`], observedAt: ago(1) }));
    // The sale read is stood in for, so a hundred thousand signals needn't pass through the pipeline.
    const reading = (count: number) =>
      new Proxy(memory, { get: (target, key) => (key === "recentSignals" ? async (org: string, limit: number, kinds?: readonly string[]) => (kinds?.includes("sale.line") ? many(Math.min(limit, count)) : target.recentSignals(org, limit, kinds)) : Reflect.get(target, key)) });
    const note = "More events were found than were read, so the list may be missing some opportunities.";
    const list = (count: number) => createMoneyList({ memory: reading(count), store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => new Date(NOW) }).list(5);
    expect((await list(MONEY_SALE_SIGNAL_LIMIT + 1)).notes).toContain(note);
    expect((await list(MONEY_SALE_SIGNAL_LIMIT)).notes).not.toContain(note);
  });
});

describe("POST /v1/money-list/:id/done and /snooze", () => {
  it("marks an entry done or snoozed, keeps the marks in the store, and leaves them out of the list", async () => {
    const store = new InMemoryMoneyListStore();
    const t = await start({ store });
    await seed(t);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const ben = list.items[4];
    const ana = list.items[3];
    const done = await t.call("POST", `/v1/money-list/${ben.id}/done`, { actor: "Sam", note: "Paid by phone" });
    expect(done.status).toBe(200);
    expect(done.body.item.id).toBe(ben.id);
    expect(done.body.actions).toEqual([{ organizationId: ORG, opportunityId: ben.opportunities[0].id, itemId: ben.id, state: "done", until: null, actor: "Sam", note: "Paid by phone", recordedAt: NOW }]);
    // One of Ana's two, by its own id, snoozed to the start of tomorrow on the store's clock.
    const snoozed = await t.call("POST", `/v1/money-list/${ana.opportunities[1].id}/snooze`, { actor: "Sam" });
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.actions).toMatchObject([{ opportunityId: ana.opportunities[1].id, itemId: ana.id, state: "snoozed", until: "2026-12-19T05:00:00.000Z", note: null }]);
    const after = (await t.call("GET", "/v1/money-list")).body.moneyList;
    expect(after.hidden).toEqual({ done: 1, snoozed: 1 });
    expect(after.items.find((i: any) => i.id === ben.id)).toBeUndefined();
    expect(after.items.find((i: any) => i.id === ana.id).opportunities.map((o: any) => o.source)).toEqual(["lead_reply"]);
    expect(await store.listActions(ORG)).toHaveLength(2);
    // The next store day the snooze is over; done stays done.
    t.clock.now = new Date("2026-12-19T06:00:00.000Z");
    const tomorrow = (await t.call("GET", "/v1/money-list")).body.moneyList;
    expect(tomorrow.hidden).toEqual({ done: 1, snoozed: 0 });
    expect(tomorrow.items.find((i: any) => i.id === ana.id).opportunities).toHaveLength(2);
    // A snoozed entry can still be marked done by its entry id.
    t.clock.now = new Date(NOW);
    expect((await t.call("POST", `/v1/money-list/${ana.id}/snooze`, { actor: "Sam", until: "2026-12-24" })).body.actions[0].until).toBe("2026-12-24T05:00:00.000Z");
    const anaDone = await t.call("POST", `/v1/money-list/${ana.id}/done`, { actor: "Sam" });
    expect(anaDone.body.actions.map((a: any) => a.state)).toEqual(["done", "done"]);
  });

  it("checks the body, the time and the id, and changes nothing when they're wrong", async () => {
    const store = new InMemoryMoneyListStore();
    const t = await start({ store });
    await seed(t);
    const id = (await t.call("GET", "/v1/money-list")).body.moneyList.items[0].id;
    for (const body of [{}, { actor: "" }, { actor: "Sam", extra: 1 }, { actor: "Sam", note: "x".repeat(501) }]) expect((await t.call("POST", `/v1/money-list/${id}/done`, body)).status).toBe(400);
    expect((await t.call("POST", `/v1/money-list/${id}/done`, { actor: "Sam", until: "2026-12-24" })).status).toBe(400);
    const bad = await t.call("POST", `/v1/money-list/${id}/snooze`, { actor: "Sam", until: "soon" });
    expect(bad).toEqual({ status: 400, body: { error: "until must be a day, such as 2026-12-24, or an ISO 8601 time" } });
    expect((await t.call("POST", `/v1/money-list/${id}/snooze`, { actor: "Sam", until: "2026-12-17" })).body.error).toBe("until must be in the future");
    // Today means its start, which has passed.
    expect((await t.call("POST", `/v1/money-list/${id}/snooze`, { actor: "Sam", until: "2026-12-18" })).body.error).toBe("until must be in the future");
    expect((await t.call("POST", `/v1/money-list/${id}/snooze`, { actor: "Sam", until: "2027-03-19T15:00:00.001Z" })).body.error).toBe("a snooze is at most 90 days");
    expect((await t.call("POST", `/v1/money-list/${id}/snooze`, { actor: "Sam", until: "2027-03-18T15:00:00.000Z" })).status).toBe(200);
    expect(await t.call("POST", "/v1/money-list/ml_abcdefabcdefabcd/done", { actor: "Sam" })).toEqual({ status: 404, body: { error: "nothing on the money list has that id" } });
    expect((await t.call("POST", `/v1/money-list/${id}/keep`, { actor: "Sam" })).status).toBe(404);
    expect((await t.call("GET", `/v1/money-list/${id}/done`)).status).toBe(405);
    expect(await store.listActions(ORG)).toHaveLength(1);
  });
});

describe("the money list in the brief, ask, tasks and Slack", () => {
  it("puts the top five and the value at stake in the daily brief", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief")).body.brief;
    expect(brief.moneyList.top.map((i: any) => i.customer.id)).toEqual(EXPECTED.slice(0, 5).map((e) => e[0]));
    expect(brief.moneyList.totalValueCents).toBe(918_100);
    expect(brief.text).toContain("Money list for 2026-12-18: about $9,181.00 at stake\n8 actions worth about $9,181.00 in expected value today. The top 5:\n1. customer pos_customer:dev");
    // A money list that fails leaves the section out, and the brief stands.
    const failing = await readDailyBrief({ memory: t.memory, organizationId: ORG, timeZone: TZ, now: () => new Date(NOW), moneyList: () => Promise.reject(new Error("boom")) }, "2026-12-17");
    expect(failing.moneyList).toBeUndefined();
  });

  it("answers \"what should we do today to make money?\" in ask, and runs as a task", async () => {
    const t = await start();
    await seed(t);
    const answer = (await t.call("POST", "/v1/ask", { question: "What should we do today to make money?" })).body.answer;
    expect(answer.intent).toBe("money_list");
    expect(answer.status).toBe("answered");
    expect(answer.text.split("\n")[0]).toBe("Money list for 2026-12-18: 8 actions worth about $9,181.00 in expected value.");
    expect(answer.facts.map((f: any) => [f.label, f.value])).toEqual([
      ["actions on the money list", 8],
      ["expected value on the money list", 918_100],
    ]);
    const off = await start({ list: false });
    expect((await off.call("GET", "/v1/ask?q=money+list")).body.answer).toMatchObject({ intent: "money_list", status: "no_data" });
    expect(TASK_KIND_NAMES).toContain("money_list");
    const kinds = (await t.call("GET", "/v1/tasks/kinds")).body.kinds;
    expect(kinds.find((k: any) => k.kind === "money_list")).toMatchObject({ operation: "GET /v1/money-list" });
  });

  it("gives an agent the top of the list when a request asks how to bring in money, and nothing otherwise", async () => {
    const t = await start();
    await seed(t);
    const context = moneyListContext(t.moneyList);
    expect(await context("what's the weather")).toBeNull();
    const text = await context("@sales who should we call today?");
    expect(text).toContain(`The money list as of ${NOW}`);
    expect(text).toContain("1. customer pos_customer:dev");
    const both = combinedContext(async () => "lead desk says hi", context, async () => null, async () => {
      throw new Error("down");
    });
    expect(await both("make money")).toBe(`lead desk says hi\n\n${text}`);
    expect(await combinedContext(async () => null)("make money")).toBeNull();
  });
});
