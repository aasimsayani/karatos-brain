import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryAudienceExportLog, InMemoryMoneyListStore, InMemoryStore } from "@karatos/core";
import { AUDIENCE_EXPORT_COLUMNS, instanceCoverage, storeHours, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  audiencesContext,
  createAudiences,
  createBrainApp,
  createInstancePipeline,
  createMoneyList,
  exportActor,
  loadInstanceConfig,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";

/**
 * Audiences on a running instance: the store's own profiles, sales, bridal pieces, an occasion, a wish list, a left
 * checkout, a repair, consent changes from Klaviyo and Attentive, a refund, an open ticket, a Mailchimp campaign with
 * its audience and an Attentive one-time send, all posted as the connectors and POST /v1/events write them. Then the
 * route, the export and its audit record, the brief, ask, the money list, Slack and the threshold suggestion, checked
 * against figures worked out by hand. Every name, address and reference is made up.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
/** Friday 2026-12-18, 10:00 in New York. */
const NOW = "2026-12-18T15:00:00.000Z";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.parse(NOW) - days * DAY).toISOString();

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => {
  const facts: CoverageFacts = { now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) };
  return async () => instanceCoverage(facts);
};

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
  vi.restoreAllMocks();
});

async function start(options: { audiences?: false; cooldownDays?: number; exportsPerHour?: number; coverage?: () => Promise<InstanceCoverage> } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const log = new InMemoryAudienceExportLog();
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => clock.now });
  const audiences = createAudiences({
    memory,
    organizationId: ORG,
    timeZone: TZ,
    now: () => clock.now,
    log,
    ...(options.cooldownDays ? { settings: { cooldownDays: options.cooldownDays } } : {}),
    ...(options.exportsPerHour ? { exportsPerHour: options.exportsPerHour } : {}),
  });
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.audiences === false ? {} : { audiences: () => audiences.forMoneyList() }) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    moneyList,
    ...(options.audiences === false ? {} : { audiences }),
    ...(options.coverage ? { coverage: options.coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const raw = async (method: string, path: string, key: string | null = KEY, body?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    return fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  };
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const res = await raw(method, path, key, body);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, raw, send, clock, memory, audiences, log };
}

type T = Awaited<ReturnType<typeof start>>;

const C = (id: string) => `shopify:customer:${id}`;
const sale = (t: T, id: string, customer: string, sku: string, cents: number, at: string) =>
  t.send("shopify", "sale.completed", { saleId: `shopify:order:${id}`, customerId: customer, channel: "store", totalCents: cents, lines: [{ sku, quantity: 1, unitPriceCents: cents, discountCents: 0 }], payments: [{ method: "card", amountCents: cents }] }, at);
/** A profile as the store's own system posts it, contact details and all. The connectors never send these fields. */
const profile = (t: T, id: string, first: string, consent: boolean, fields: Record<string, unknown> = {}, at = ago(400)) =>
  t.send("pos", "customer.profile_updated", { customerId: C(id), name: `${first} Example`, firstName: first, email: `${first.toLowerCase()}@example.test`, marketingConsent: consent, ...fields }, at);

/**
 * A lapsed ($8,000 over two orders, the last 400 days ago). B engagement ring 120 days ago, no band; opted out at the
 * till, then subscribed in Klaviyo. C wedding band 355 days ago (anniversary 12-28). D birthday 12-30, consent. E wish
 * list pendant back in stock 5 days ago. F left a $2,500 checkout. G repair, never bought, no profile. H and N first
 * purchases 60 and 55 days ago (N opted out of email, subscribed to texts). I, J, K, L first purchases too, each kept
 * out: no consent, an open ticket, a refund, a Mailchimp campaign 5 days ago. M got an Attentive one-time send 20 days
 * ago and bought 5 days later.
 */
async function seed(t: T) {
  // The catalog.
  await t.send("shopify", "product.updated", { productId: "shopify:product:er", title: "Solitaire Engagement Ring", tags: ["bridal"], variants: [{ sku: "ER-1", priceCents: 400_000, inventoryQuantity: 2 }] }, ago(500));
  await t.send("shopify", "product.updated", { productId: "shopify:product:wb1", title: "Wedding Band", variants: [{ sku: "WB-1", priceCents: 120_000, inventoryQuantity: 4 }] }, ago(500));
  await t.send("shopify", "product.updated", { productId: "shopify:product:wb2", title: "Classic Band", variants: [{ sku: "WB-2", priceCents: 200_000, inventoryQuantity: 1 }] }, ago(500));
  await t.send("shopify", "product.updated", { productId: "shopify:product:ch", title: "Gold Chain", variants: [{ sku: "CHAIN-1", priceCents: 50_000, inventoryQuantity: 9 }] }, ago(500));
  await t.send("shopify", "product.updated", { productId: "shopify:product:pd", title: "Pearl Pendant", variants: [{ sku: "PEND-1", priceCents: 90_000, inventoryQuantity: 0 }] }, ago(30));
  await t.send("inventory_pos", "inventory.counted", { sku: "PEND-1", onHand: 3 }, ago(5));

  await profile(t, "a", "Ana", true, {}, ago(600));
  await sale(t, "a1", C("a"), "CHAIN-1", 600_000, ago(500));
  await sale(t, "a2", C("a"), "CHAIN-1", 200_000, ago(400));

  await profile(t, "b", "Bea", false, { customerRefs: ["klaviyo_profile:b1"] }, ago(200));
  await t.send("klaviyo", "marketing.consent_changed", { profileRef: "klaviyo_profile:b1", channel: "email", consent: "subscribed", changedAt: ago(30) }, ago(30));
  // A transactional subscription is no consent to marketing, and changes nothing.
  await t.send("klaviyo", "marketing.consent_changed", { profileRef: "klaviyo_profile:b1", channel: "email", consent: "unsubscribed", subscriptionType: "TRANSACTIONAL", changedAt: ago(2) }, ago(2));
  await sale(t, "b1", C("b"), "ER-1", 400_000, ago(120));

  await profile(t, "c", "Cal", true);
  await sale(t, "c1", C("c"), "WB-1", 120_000, ago(355));

  await profile(t, "d", "Dee", true);
  await sale(t, "d1", C("d"), "CHAIN-1", 70_000, ago(300));
  await sale(t, "d2", C("d"), "CHAIN-1", 50_000, ago(200));
  await t.send("pos", "customer.occasion_recorded", { customerId: C("d"), occasion: "birthday", month: 12, day: 30 }, ago(100));

  await profile(t, "e", "Eve", true);
  await t.send("pos", "wishlist.item_added", { customerId: C("e"), sku: "PEND-1" }, ago(40));

  await profile(t, "f", "Fay", true);
  await t.send("shopify", "checkout.abandoned", { checkoutId: "shopify:checkout:f1", createdAt: ago(5), completedAt: null, customerId: C("f"), totalCents: 250_000, lines: [{ sku: "ER-1", quantity: 1 }] }, ago(5));

  await t.send("inventory_pos", "repair.received", { ticketId: "R-1", customerId: C("g"), itemDescription: "Gold chain", work: "Solder clasp", promisedBy: "2026-12-20", estimateCents: 8_000 }, ago(20));

  await profile(t, "h", "Hal", true, { phone: "212-555-0101", customerRefs: ["attentive_subscriber:h1"] });
  await t.send("attentive", "marketing.consent_changed", { contactRefs: ["attentive_subscriber:h1"], channel: "sms", consent: "subscribed", changedAt: ago(90) }, ago(90));
  await sale(t, "h1", C("h"), "CHAIN-1", 80_000, ago(60));

  await profile(t, "n", "Nan", false, { phone: "212-555-0102", customerRefs: ["attentive_subscriber:n1"] });
  await t.send("attentive", "marketing.consent_changed", { profileRef: "attentive_subscriber:n1", channel: "sms", consent: "subscribed", changedAt: ago(50) }, ago(50));
  await sale(t, "n1", C("n"), "CHAIN-1", 45_000, ago(55));

  await profile(t, "i", "Ivy", false);
  await sale(t, "i1", C("i"), "CHAIN-1", 100_000, ago(45));

  await profile(t, "j", "Jo", true);
  await sale(t, "j1", C("j"), "CHAIN-1", 70_000, ago(50));
  await t.send("zendesk", "communication.ticket_updated", { ticketId: "zendesk:ticket:1", status: "open", customerRefs: [C("j")] }, ago(3));

  await profile(t, "k", "Kit", true);
  await sale(t, "k1", C("k"), "CHAIN-1", 60_000, ago(40));
  await t.send("stripe", "payment.refund_updated", { refundId: "stripe:refund:k1", saleId: "shopify:order:k1", status: "succeeded", amountCents: 60_000 }, ago(10));

  await profile(t, "l", "Lou", true, { customerRefs: ["form_customer:l1"] });
  await sale(t, "l1", C("l"), "CHAIN-1", 90_000, ago(35));
  await t.send("mailchimp", "marketing.group_membership_seen", { groupId: "mailchimp:list:L1", groupKind: "list", profileRef: "form_customer:l1" }, ago(60));
  await t.send("mailchimp", "marketing.campaign_updated", { campaignId: "mailchimp:campaign:c1", name: "December", kind: "regular", status: "sent", listId: "mailchimp:list:L1", sentAt: ago(5) }, ago(5));

  await profile(t, "m", "Max", true, { customerRefs: ["attentive_subscriber:m1"] });
  await sale(t, "m1", C("m"), "CHAIN-1", 50_000, ago(70));
  await t.send(
    "attentive",
    "communication.message_logged",
    { messageId: "attentive:message:m1", system: "Attentive", direction: "outbound", status: "sent", messageType: "ONE_TIME", campaignMessageId: "attentive:campaign:w1", contactRef: "attentive_subscriber:m1" },
    ago(20),
  );
  await sale(t, "m2", C("m"), "CHAIN-1", 30_000, ago(15));

  // Klaviyo's campaigns don't say who they reached: counted, never a cooldown.
  await t.send("klaviyo", "campaign.sent", { campaignId: "klaviyo:campaign:k9", name: "Holiday", channel: "email", costCents: 0 }, ago(3));
}

/** The store's average order over the last year: the twelve sales from 355 days ago to 15 days ago. */
const STORE_AVERAGE = Math.round((400_000 + 120_000 + 70_000 + 50_000 + 80_000 + 45_000 + 100_000 + 70_000 + 60_000 + 90_000 + 50_000 + 30_000) / 12);

describe("GET /v1/audiences", () => {
  it("gives every segment's members and value, by hand", async () => {
    const t = await start();
    await seed(t);
    const res = await t.call("GET", "/v1/audiences");
    expect(res.status).toBe(200);
    const r = res.body.audiences;
    expect(r).toMatchObject({ organizationId: ORG, status: "ok", settings: { cooldownDays: 14, resultDays: 14 } });
    const seg = (id: string) => r.segments.find((s: { id: string }) => s.id === id);
    const members = (id: string) => seg(id).members.map((m: { customer: string; reason: string; baseCents: number; valueCents: number }) => [m.customer, m.reason, m.baseCents, m.valueCents]);
    expect(STORE_AVERAGE).toBe(97_083);
    // Each base × its rate.
    expect(members("back_in_stock_wish_lists")).toEqual([[C("e"), "wish_list_back_in_stock", 90_000, 13_500]]);
    expect(members("bridal_follow_on")).toEqual([["klaviyo_profile:b1", "engagement_ring_no_band", 160_000, 12_800]]);
    expect(members("viewed_not_bought")).toEqual([[C("f"), "checkout_left", 250_000, 12_500]]);
    expect(members("lapsed_best_customers")).toEqual([[C("a"), "lapsed_12_months", 400_000, 12_000]]);
    expect(members("anniversaries_next_30_days")).toEqual([[C("c"), "bridal_anniversary", 120_000, 7_200]]);
    expect(members("second_purchase")).toEqual([
      ["attentive_subscriber:h1", "first_purchase", 80_000, 3_200],
      ["attentive_subscriber:n1", "first_purchase", 45_000, 1_800],
    ]);
    expect(members("occasions_next_30_days")).toEqual([[C("d"), "occasion_birthday", 60_000, 4_800]]);
    expect(members("repair_never_bought")).toEqual([[C("g"), "repair_only", 97_083, 1_942]]);
    // Biggest value first.
    expect(r.segments.map((s: { id: string; size: number; valueCents: number }) => [s.id, s.size, s.valueCents])).toEqual([
      ["back_in_stock_wish_lists", 1, 13_500],
      ["bridal_follow_on", 1, 12_800],
      ["viewed_not_bought", 1, 12_500],
      ["lapsed_best_customers", 1, 12_000],
      ["anniversaries_next_30_days", 1, 7_200],
      ["second_purchase", 2, 5_000],
      ["occasions_next_30_days", 1, 4_800],
      ["repair_never_bought", 1, 1_942],
      // No category is followed by another by 5 or more customers in this store: nobody is due a next piece.
      ["ready_for_next_piece", 0, 0],
      // No gift card desk on this instance: the segment is there, empty.
      ["gift_card_holders_yet_to_visit", 0, 0],
    ]);
    expect(r).toMatchObject({ customers: 9, totalValueCents: 69_742 });
    // Who was kept out of the second-purchase push, and why.
    expect(seg("second_purchase").excluded).toEqual({ no_consent: 1, complaint: 1, refund: 1, recently_sent: 1 });
    expect(seg("bridal_follow_on")).toMatchObject({ rate: 0.08, rateFrom: "default", campaign: { theme: expect.any(String) }, sendWindow: { from: "default" } });
    expect(seg("bridal_follow_on").formula).toBe(`$1,600.00 (the members' bases: the average price of the store's wedding bands ($1,600.00 over 2 pieces)) × 8% (${seg("bridal_follow_on").rateLabel}) = $128.00`);
    expect(r.notes).toContain("1 campaign from Klaviyo or another tool was read without who it reached (Klaviyo's figures are per message, not per person), so it keeps nobody out and counts in no segment's results.");
    expect(seg("second_purchase").members[1].consent).toEqual({ email: false, sms: true });
    expect(seg("bridal_follow_on").members[0].consent).toEqual({ email: true, sms: null });
    // The sends: Mailchimp's campaign and Attentive's one-time message say who they reached; Klaviyo's doesn't.
    expect(r.sends).toEqual({ campaigns: 2, recentlyReached: 1, systems: ["attentive", "mailchimp"], withoutRecipients: 1 });
    // M was a first-time buyer when Attentive's campaign went out and bought $300 five days later; L's is still open.
    expect(seg("second_purchase").results).toMatchObject({ campaigns: 2, reached: 2, converted: 1, revenueCents: 30_000, stillOpen: 1, windowDays: 14, systems: ["attentive", "mailchimp"] });
    expect(seg("lapsed_best_customers").results).toMatchObject({ campaigns: 0, reached: 0, converted: 0, revenueCents: 0 });
    expect(seg("second_purchase").text).toContain("After later campaigns: 1 of 2 reached bought within 14 days, $300.00.");
    expect(r.text.split("\n")[0]).toBe("Audiences as of 2026-12-18: 9 customers in 8 segments, about $697.42 across them. KaratOS sends nothing; export a segment and send it from the store's own email or text tool.");
    // The report names customers by reference only: no address, number or name.
    expect(JSON.stringify(r)).not.toMatch(/example\.test|555-01|Hal|Nan/);
    expect(res.body.exports).toEqual([]);
  });

  it("takes AUDIENCE_COOLDOWN_DAYS: a 3-day cooldown lets L back in", async () => {
    const t = await start({ cooldownDays: 3 });
    await seed(t);
    const r = (await t.call("GET", "/v1/audiences")).body.audiences;
    expect(r.settings.cooldownDays).toBe(3);
    const second = r.segments.find((s: { id: string }) => s.id === "second_purchase");
    expect(second.members.map((m: { customer: string }) => m.customer)).toContain("form_customer:l1");
    expect(second.excluded.recently_sent).toBe(0);
    expect(r.sends.recentlyReached).toBe(0);
  });

  it("is for the instance key only, GET only, and says when it isn't set up or nothing has come in", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/audiences", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/audiences", undefined, null)).status).toBe(401);
    expect((await t.call("POST", "/v1/audiences", {})).status).toBe(405);
    const empty = (await t.call("GET", "/v1/audiences")).body.audiences;
    expect(empty).toMatchObject({ status: "no_data", customers: 0 });
    expect(empty.text).toContain("nothing has synced yet");
    const none = await start({ audiences: false });
    expect(await none.call("GET", "/v1/audiences")).toEqual({ status: 503, body: { error: "audiences aren't set up on this instance" } });
    expect((await none.raw("GET", "/v1/audiences/second_purchase/export.csv")).status).toBe(503);
  });

  it("says not connected, never 0, for a segment nothing feeds, and for results when no tool says who a campaign reached", async () => {
    const nothing = await start({ coverage: covered([]) });
    const off = (await nothing.call("GET", "/v1/audiences")).body;
    expect(off.audiences.status).toBe("not_connected");
    expect(off.audiences.totalValueCents).toBeNull();
    // A store with only its till connected: the website and repair segments are not connected, not 0.
    const pos = await start({ coverage: covered(["square"]) });
    const r = (await pos.call("GET", "/v1/audiences")).body.audiences;
    const seg = (id: string) => r.segments.find((s: { id: string }) => s.id === id);
    expect(seg("viewed_not_bought")).toMatchObject({ size: null, valueCents: null, baseCents: null });
    expect(seg("viewed_not_bought").notConnected.join(" ")).toMatch(/website|storefront|Shopify/i);
    expect(seg("lapsed_best_customers")).toMatchObject({ size: 0, valueCents: 0 });
    expect(seg("lapsed_best_customers").results).toBeNull();
    expect(seg("lapsed_best_customers").resultsCoverage).toMatch(/connect/i);
    expect(r.notes.join(" ")).toMatch(/Mailchimp or Attentive/);
    // Something did come in for a segment no connected tool feeds (a checkout posted by hand): its figures stand.
    const posted = await start({ coverage: covered(["square"]) });
    await seed(posted);
    const shown = (await posted.call("GET", "/v1/audiences")).body.audiences.segments.find((s: { id: string }) => s.id === "viewed_not_bought");
    expect(shown).toMatchObject({ size: 1, valueCents: 12_500 });
    // With Mailchimp connected, results stand.
    const mc = await start({ coverage: covered(["square", "mailchimp"]) });
    await seed(mc);
    const withSends = (await mc.call("GET", "/v1/audiences")).body.audiences;
    expect(withSends.segments.find((s: { id: string }) => s.id === "second_purchase").results).toMatchObject({ converted: 1 });
  });
});

describe("GET /v1/audiences/:id/export.csv", () => {
  it("gives only the allowed columns and only customers who agreed, and audits every export", async () => {
    const t = await start();
    await seed(t);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const res = await t.raw("GET", "/v1/audiences/second_purchase/export.csv?by=Alex%20M.");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="second_purchase.csv"');
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-audience-rows")).toBe("2");
    expect(res.headers.get("x-audience-without-contact")).toBe("0");
    const csv = await res.text();
    // H agreed to email and texts; N opted out of email but agreed to texts, so only her number goes in.
    expect(csv).toBe("email,phone,first_name,segment_id,reason_code\r\nhal@example.test,212-555-0101,Hal,second_purchase,first_purchase\r\n,212-555-0102,Nan,second_purchase,first_purchase\r\n");
    expect(csv.split("\r\n")[0]!.split(",")).toEqual([...AUDIENCE_EXPORT_COLUMNS]);
    // Never someone kept out: I (no consent), J (ticket), K (refund), L (sent to 5 days ago).
    expect(csv).not.toMatch(/ivy|jo@|kit|lou|nan@/);
    // B agreed in Klaviyo after opting out at the till; no number is stored for her.
    t.clock.now = new Date(Date.parse(NOW) + 60_000);
    expect(await (await t.raw("GET", "/v1/audiences/bridal_follow_on/export.csv")).text()).toBe("email,phone,first_name,segment_id,reason_code\r\nbea@example.test,,Bea,bridal_follow_on,engagement_ring_no_band\r\n");
    // G has no contact details on file: no row, counted.
    t.clock.now = new Date(Date.parse(NOW) + 120_000);
    const repair = await t.raw("GET", "/v1/audiences/repair_never_bought/export.csv");
    expect([repair.headers.get("x-audience-rows"), repair.headers.get("x-audience-without-contact")]).toEqual(["0", "1"]);
    expect(await repair.text()).toBe("email,phone,first_name,segment_id,reason_code\r\n");
    // Every export has an audit record: who, when, which segment and how many rows.
    expect((await t.log.listAudienceExports(ORG, 100)).reverse().map((x) => [x.segmentId, x.rows, x.withoutContact, x.actor, x.at])).toEqual([
      ["second_purchase", 2, 0, "instance key (Alex M.)", NOW],
      ["bridal_follow_on", 1, 0, "instance key", "2026-12-18T15:01:00.000Z"],
      ["repair_never_bought", 0, 1, "instance key", "2026-12-18T15:02:00.000Z"],
    ]);
    const listed = (await t.call("GET", "/v1/audiences")).body.exports;
    expect(listed.map((x: { segmentId: string }) => x.segmentId)).toEqual(["repair_never_bought", "bridal_follow_on", "second_purchase"]);
    // The log line has no contact details.
    const lines = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes("audience export"))).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(/example\.test|555-01/);
  });

  it("never exports with the support key, without a key or by POST, and answers 404 for no such segment", async () => {
    const t = await start();
    await seed(t);
    const support = await t.raw("GET", "/v1/audiences/second_purchase/export.csv", SUPPORT);
    expect(support.status).toBe(403);
    expect(await support.json()).toEqual({ error: SUPPORT_KEY_REFUSAL });
    expect((await t.raw("GET", "/v1/audiences/second_purchase/export.csv", null)).status).toBe(401);
    expect((await t.raw("GET", "/v1/audiences/second_purchase/export.csv", "wrong")).status).toBe(401);
    expect((await t.raw("POST", "/v1/audiences/second_purchase/export.csv", KEY, {})).status).toBe(405);
    const unknown = await t.raw("GET", "/v1/audiences/everyone/export.csv");
    expect(unknown.status).toBe(404);
    expect((await t.log.listAudienceExports(ORG, 100)).reverse()).toEqual([]);
  });

  it("rate-limits exports to the hourly limit, with retry-after", async () => {
    const t = await start({ exportsPerHour: 2 });
    await seed(t);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect((await t.raw("GET", "/v1/audiences/second_purchase/export.csv")).status).toBe(200);
    t.clock.now = new Date(Date.parse(NOW) + 10 * 60_000);
    expect((await t.raw("GET", "/v1/audiences/lapsed_best_customers/export.csv")).status).toBe(200);
    const limited = await t.raw("GET", "/v1/audiences/second_purchase/export.csv");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3000");
    expect((await limited.json()).error).toContain("at most 2 audience exports an hour");
    expect((await t.log.listAudienceExports(ORG, 100)).reverse()).toHaveLength(2);
    // An hour after the first, one more is allowed.
    t.clock.now = new Date(Date.parse(NOW) + 60 * 60_000 + 1);
    expect((await t.raw("GET", "/v1/audiences/second_purchase/export.csv")).status).toBe(200);
    expect((await t.raw("GET", "/v1/audiences/second_purchase/export.csv")).status).toBe(429);
  });

  it("records who exported as the instance key, with only a plain name the person gave", () => {
    expect(exportActor("")).toBe("instance key");
    expect(exportActor(null)).toBe("instance key");
    expect(exportActor("Alex M.")).toBe("instance key (Alex M.)");
    expect(exportActor("=cmd|' /C calc'!A0")).toBe("instance key (cmd' C calc'A0)");
    expect(exportActor("x".repeat(100))).toBe(`instance key (${"x".repeat(60)})`);
    expect(exportActor("<>;")).toBe("instance key");
  });
});

describe("audiences across the instance", () => {
  it("puts the biggest segment on the money list once, with a stable id", async () => {
    const t = await start();
    await seed(t);
    const list = (await t.call("GET", "/v1/money-list")).body.moneyList;
    const all = list.items.flatMap((i: { opportunities: unknown[] }) => i.opportunities) as { id: string; source: string; valueCents: number; record: { kind: string; id: string }; nextStep: string }[];
    const ours = all.filter((o) => o.source === "audience_campaign");
    expect(ours.map((o) => [o.record, o.valueCents])).toEqual([[{ kind: "audience", id: "back_in_stock_wish_lists", system: null }, 13_500]]);
    expect(ours[0]!.id).toMatch(/^mop_/);
    expect(ours[0]!.nextStep).toContain("Send the Back-in-stock wish lists campaign");
    expect(ours[0]!.nextStep).toContain("GET /v1/audiences/back_in_stock_wish_lists/export.csv");
    expect(ours[0]!.nextStep).toContain("KaratOS sends nothing.");
    const again = (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: { id: string; source: string }[] }) => i.opportunities).filter((o: { source: string }) => o.source === "audience_campaign");
    expect(again[0].id).toBe(ours[0]!.id);
    // The next day, the same week: the same entry. The next Monday: a new one.
    const entry = async () => (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: { id: string; source: string; record: { id: string } }[] }) => i.opportunities).find((o: { source: string }) => o.source === "audience_campaign");
    t.clock.now = new Date(Date.parse(NOW) + DAY);
    expect((await entry()).id).toBe(ours[0]!.id);
    t.clock.now = new Date(Date.parse(NOW) + 3 * DAY);
    expect((await entry()).id).not.toBe(ours[0]!.id);
    expect(list.sources.find((s: { source: string }) => s.source === "audience_campaign")).toMatchObject({ available: true });
    // Wired but with nobody in any segment: read, and nothing to do.
    const empty = (await (await start()).call("GET", "/v1/money-list")).body.moneyList;
    expect(empty.sources.find((s: { source: string }) => s.source === "audience_campaign")).toMatchObject({ available: true, opportunities: 0 });
    const bare = (await (await start({ audiences: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "audience_campaign")).toMatchObject({ available: false });
  });

  it("names the two biggest segments in Monday's brief only", async () => {
    const t = await start();
    await seed(t);
    // The brief for Sunday 12-20 is read on Monday morning.
    t.clock.now = new Date("2026-12-21T12:00:00.000Z");
    const monday = (await t.call("GET", "/v1/brief?date=2026-12-20")).body.brief;
    expect(monday.audiences).toMatchObject({ date: "2026-12-21", top: [{ id: "back_in_stock_wish_lists", size: 1, valueCents: 13_500 }, { id: "bridal_follow_on", size: 1, valueCents: 12_800 }] });
    expect(monday.text).toContain(
      "\nAudiences this week\nThe two biggest audiences by value this week: Back-in-stock wish lists (1 customer, about $135.00) and Bridal follow-on (1 customer, about $128.00). Export one at GET /v1/audiences/<id>/export.csv and send it from your own email or text tool; KaratOS sends nothing.",
    );
    t.clock.now = new Date(NOW);
    const friday = (await t.call("GET", "/v1/brief?date=2026-12-18")).body.brief;
    expect(friday.audiences).toBeUndefined();
    expect(friday.text).not.toContain("Audiences this week");
  });

  it("answers who to email and who to win back in /v1/ask, and gives Slack sizes and values only", async () => {
    const t = await start();
    await seed(t);
    for (const question of ["Who should we email?", "Which customers should we win back?", "Who should we text this week?"]) {
      const a = (await t.call("POST", "/v1/ask", { question })).body.answer;
      expect(a, question).toMatchObject({ intent: "audiences", status: "answered" });
      expect(a.text.startsWith((await t.call("GET", "/v1/audiences")).body.audiences.text)).toBe(true);
      expect(a.facts).toContainEqual(expect.objectContaining({ label: "Back-in-stock wish lists: estimated value", value: 13_500, unit: "cents" }));
      expect(a.audiences.segments.every((s: { members: unknown[] }) => s.members.length === 0)).toBe(true);
      expect(JSON.stringify(a)).not.toMatch(/example\.test|555-01|shopify:customer/);
    }
    const context = audiencesContext(t.audiences);
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    const said = (await context("<@U0BOT> who should we email this week?"))!;
    expect(said).toContain("- Back-in-stock wish lists (back_in_stock_wish_lists): 1 customer, about $135.00; campaign:");
    expect(said).not.toMatch(/example\.test|555-01|shopify:customer|klaviyo_profile|attentive_subscriber|form_customer|Hal|Nan/);
  });

  it("suggests AUDIENCE_COOLDOWN_DAYS from how far apart campaigns reached the same customer", async () => {
    const t = await start();
    // Twenty Attentive subscribers, each sent two one-time messages 3 to 12 days apart.
    for (let i = 0; i < 20; i++) {
      const ref = `attentive_subscriber:t${i}`;
      const gap = (i % 10) + 3;
      for (const [k, at] of [ago(60), ago(60 - gap)].entries()) {
        await t.send("attentive", "communication.message_logged", { messageId: `attentive:message:t${i}-${k}`, system: "attentive", direction: "outbound", status: "sent", messageType: "one_time", campaignMessageId: `attentive:campaign:t${i}-${k}`, contactRef: ref }, at);
      }
    }
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), audienceCooldownDays: 14 }, NOW, 90);
    const s = report.suggestions.find((x) => x.setting === "AUDIENCE_COOLDOWN_DAYS")!;
    // Gaps 3..12, twice each: the 10th percentile is the 2nd of 20, 3 days.
    expect(s).toMatchObject({ current: 14, sample: 20, suggested: 3, change: "lower", distribution: { median: 7, p90: 11, max: 12, p10: 3 } });
    expect(s.wouldRaise).toMatchObject({ current: 20, suggested: 0, of: 20 });
    const few = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 90);
    expect(few.suggestions.find((x) => x.setting === "AUDIENCE_COOLDOWN_DAYS")).toMatchObject({ current: 14, suggested: null, sample: 0 });
  });

  it("bounds AUDIENCE_COOLDOWN_DAYS, 14 by default", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).AUDIENCE_COOLDOWN_DAYS).toBe(14);
    expect(loadInstanceConfig({ ...base, AUDIENCE_COOLDOWN_DAYS: "1" }).AUDIENCE_COOLDOWN_DAYS).toBe(1);
    expect(loadInstanceConfig({ ...base, AUDIENCE_COOLDOWN_DAYS: "90" }).AUDIENCE_COOLDOWN_DAYS).toBe(90);
    for (const bad of ["0", "91", "2.5", "two"]) expect(() => loadInstanceConfig({ ...base, AUDIENCE_COOLDOWN_DAYS: bad }), bad).toThrow(/AUDIENCE_COOLDOWN_DAYS/);
  });

  it("never sends anything, and the audiences code reaches no vendor", () => {
    for (const file of ["../src/audiences.ts", "../../retail/src/audiences.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "writeGate", "http.request", "sendMessage", "perform("]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
