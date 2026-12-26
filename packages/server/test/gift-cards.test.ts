import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMoneyListStore, InMemoryStore } from "@karatos/core";
import { instanceCoverage, storeHours, type CoverageFacts, type InstanceCoverage } from "@karatos/retail";
import {
  createAudiences,
  createBrainApp,
  createGiftCardDesk,
  createInstancePipeline,
  createMoneyList,
  giftCardsContext,
  loadInstanceConfig,
  readThresholdSuggestions,
  StaticDocumentationSource,
  SUPPORT_KEY_REFUSAL,
} from "../src/index.js";

/**
 * The gift card desk on a running instance: gift card sales and the visits paid with them, posted to POST /v1/events
 * as the connectors write them, the redemptions read from the sales department's own signals. Then the route,
 * coverage, the brief, ask, the money list, audiences, Slack and the threshold suggestion, checked against figures
 * worked out by hand. Every reference is made up.
 *
 * Saturday 2026-12-26, 10:00 in New York. Every time is 15:00 UTC.
 * - G1: Shopify gs1, 2025-12-10, online, buyer b1, $100. b1 pays $100 of $180 on 2026-01-20: buyer, 41 days, $80 over.
 * - G2: point of sale gs2, 2026-11-20, buyer p1 for p9, card CARD-A, $200. Spent by card 2026-12-05: $200 of $350, 15
 *   days, $150 over.
 * - G3a, G3b: Shopify gs3, 2026-11-25, buyer b3, 2 × $50. Never spent, 31 days: past the 30-day nudge age.
 * - G4: Square gs4, 2026-12-20, no customer, $75. Never spent, 6 days.
 * - G5: Shopify gs5, 2026-06-15, b5 for r5, $150. r5 spends $60 of $60 on 2026-07-01: recipient, 16 days, $0 over.
 * - G6: Square gs6, 2026-09-01, no customer, $100. q spends $30 of $50 on 2026-09-10: allocated, 9 days, $20 over.
 * - A Square visit on 2026-03-01 by u, $40 of $40, when no card had a balance: unmatched.
 * Outstanding: 5 cards, $335 ($175 on holiday cards). Redeemed 4 of 7. Spend over: median $20, $250 in all on 5
 * visits. Days to first: median 15.5. Unredeemed past 30 days: G3a and G3b, $100: × 25% × (1 + 40%) = $35.00, of
 * which $10.00 is spend above the cards; each card $17.50.
 */

const ORG = "example-jewelers";
const TZ = "America/New_York";
const KEY = `i${randomBytes(32).toString("hex")}`;
const SUPPORT = `s${randomBytes(32).toString("hex")}`;
const NOW = "2026-12-26T15:00:00.000Z";
const CARD_A = "pos:generic:gift_card:0a1b2c3d4e5f6a7b";

const covered = (ids: string[]): (() => Promise<InstanceCoverage>) => {
  const facts: CoverageFacts = { now: NOW, enabled: ids, scheduled: ids, skipped: [], webhooks: [], runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: NOW })), imported: Object.fromEntries(ids.map((id) => [id, NOW])) };
  return async () => instanceCoverage(facts);
};

let servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  servers = [];
});

async function start(options: { giftCards?: false; nudgeDays?: number; coverage?: () => Promise<InstanceCoverage>; connected?: string[] } = {}) {
  const memory = new InMemoryStore();
  const clock = { now: new Date(NOW) };
  const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => clock.now });
  const giftCards = createGiftCardDesk({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(options.nudgeDays !== undefined ? { nudgeDays: options.nudgeDays } : {}), ...(options.connected ? { connected: options.connected } : {}) });
  const on = options.giftCards !== false;
  const audiences = createAudiences({ memory, organizationId: ORG, timeZone: TZ, now: () => clock.now, log: { recordAudienceExport: async () => {}, listAudienceExports: async () => [] }, ...(on ? { giftCards: () => giftCards.holdings() } : {}) });
  const moneyList = createMoneyList({ memory, store: new InMemoryMoneyListStore(), organizationId: ORG, timeZone: TZ, now: () => clock.now, ...(on ? { giftCards: () => giftCards.forMoneyList() } : {}) });
  const app = createBrainApp({
    pipeline,
    memory,
    organizationId: ORG,
    apiKey: KEY,
    supportApiKey: SUPPORT,
    brief: { timeZone: TZ, now: () => clock.now },
    moneyList,
    audiences,
    ...(on ? { giftCards } : {}),
    ...(options.coverage ? { coverage: options.coverage } : {}),
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, key: string | null = KEY) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (key !== null) headers.authorization = `Bearer ${key}`;
    const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const send = async (source: string, type: string, payload: Record<string, unknown>, occurredAt: string) => {
    n++;
    const res = await call("POST", "/v1/events", { id: `evt_${source}_${n}`, source, type, occurredAt, receivedAt: occurredAt, idempotencyKey: `${source}:${n}`, payload });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
  };
  return { call, send, clock, memory, giftCards };
}

type T = Awaited<ReturnType<typeof start>>;
type Line = { sku: string; quantity: number; unitPriceCents: number; giftCard?: true; giftCardRef?: string; recipientId?: string };
const at = (day: string) => `${day}T15:00:00.000Z`;

const sale = (t: T, source: string, saleId: string, day: string, customerId: string | null, channel: string, lines: Line[], payments?: { method: string; amountCents: number; giftCardRef?: string }[]) => {
  const totalCents = lines.reduce((s, l) => s + l.quantity * l.unitPriceCents, 0);
  return t.send(source, "sale.completed", { saleId, ...(customerId ? { customerId } : {}), channel, totalCents, lines: lines.map((l) => ({ ...l, discountCents: 0 })), payments: payments ?? [{ method: "card", amountCents: totalCents }] }, at(day));
};
const gc = (sku: string, cents: number, extra: Partial<Line> = {}): Line => ({ sku, quantity: 1, unitPriceCents: cents, giftCard: true, ...extra });
const ring = (cents: number): Line => ({ sku: "RING-1", quantity: 1, unitPriceCents: cents });

async function seed(t: T) {
  await sale(t, "shopify", "shopify:order:gs1", "2025-12-10", "shopify:customer:b1", "online", [gc("GIFT-100", 10_000)]);
  await sale(t, "inventory_pos", "pos:sale:gs2", "2026-11-20", "pos:customer:p1", "store", [gc("GIFT-200", 20_000, { giftCardRef: CARD_A, recipientId: "pos:customer:p9" })]);
  await sale(t, "shopify", "shopify:order:gs3", "2026-11-25", "shopify:customer:b3", "online", [{ ...gc("GIFT-50", 5_000), quantity: 2 }]);
  await sale(t, "square", "square:order:gs4", "2026-12-20", null, "store", [gc("GIFT-75", 7_500)]);
  await sale(t, "shopify", "shopify:order:gs5", "2026-06-15", "shopify:customer:b5", "online", [gc("GIFT-150", 15_000, { recipientId: "shopify:customer:r5" })]);
  await sale(t, "square", "square:order:gs6", "2026-09-01", null, "store", [gc("GIFT-100", 10_000)]);
  await sale(t, "shopify", "shopify:order:rd1", "2026-01-20", "shopify:customer:b1", "online", [ring(18_000)], [{ method: "gift_card", amountCents: 10_000 }, { method: "card", amountCents: 8_000 }]);
  await sale(t, "inventory_pos", "pos:sale:rd2", "2026-12-05", "pos:customer:p9", "store", [ring(35_000)], [{ method: "gift_card", amountCents: 20_000, giftCardRef: CARD_A }, { method: "card", amountCents: 15_000 }]);
  await sale(t, "shopify", "shopify:order:rd5", "2026-07-01", "shopify:customer:r5", "online", [ring(6_000)], [{ method: "gift_card", amountCents: 6_000 }]);
  await sale(t, "square", "square:order:rd6", "2026-09-10", "square:customer:q", "store", [ring(5_000)], [{ method: "gift_card", amountCents: 3_000 }, { method: "cash", amountCents: 2_000 }]);
  await sale(t, "square", "square:order:rdu", "2026-03-01", "square:customer:u", "store", [ring(4_000)], [{ method: "gift_card", amountCents: 4_000 }]);
}

describe("GET /v1/gift-cards", () => {
  it("gives the desk's figures, worked out by hand", async () => {
    const t = await start();
    await seed(t);
    const d = (await t.call("GET", "/v1/gift-cards")).body.giftCards;
    expect(d.status).toBe("ok");
    expect(d.issued.last365).toEqual({ cards: 6, valueCents: 62_500 });
    expect(d.issued.holidays[0]).toMatchObject({ season: "2026", cards: 4, valueCents: 37_500, inProgress: true });
    expect(d.outstanding).toMatchObject({ cards: 5, balanceCents: 33_500, holidayBalanceCents: 17_500 });
    expect(d.redemption.overall).toMatchObject({ issued: 7, redeemed: 4, rate: 0.5714 });
    expect(d.redemption.byMethod).toEqual({ card: 1, recipient: 1, buyer: 1, allocated: 1 });
    expect(d.redemption.unmatched).toEqual({ redemptions: 1, cents: 4_000 });
    expect(d.spendOver).toMatchObject({ visits: 5, medianCents: 2_000, totalCents: 25_000 });
    expect(d.daysToFirst).toMatchObject({ median: 15.5, observed: { median: 16 } });
    expect(d.unredeemed).toMatchObject({ days: 30, cards: 2, balanceCents: 10_000, holiday: { cards: 2 } });
    expect(d.nudge).toMatchObject({ valueCents: 3_500, newMoneyCents: 1_000, rateFrom: "default", upliftFrom: "default" });
    expect(d.notes.join(" ")).toContain("escheat");
    // A longer nudge age lists nothing yet.
    const later = await start({ nudgeDays: 45 });
    await seed(later);
    expect((await later.call("GET", "/v1/gift-cards")).body.giftCards.unredeemed).toMatchObject({ days: 45, cards: 0 });
  });

  it("is for the instance key only, GET only, and says when it isn't set up or nothing has come in", async () => {
    const t = await start();
    expect(await t.call("GET", "/v1/gift-cards", undefined, SUPPORT)).toEqual({ status: 403, body: { error: SUPPORT_KEY_REFUSAL } });
    expect((await t.call("GET", "/v1/gift-cards", undefined, null)).status).toBe(401);
    expect((await t.call("GET", "/v1/gift-cards", undefined, "wrong")).status).toBe(401);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await t.call(method, "/v1/gift-cards", {})).status, method).toBe(405);
    expect((await t.call("GET", "/v1/gift-cards")).body.giftCards).toMatchObject({ status: "no_data" });
    const none = await start({ giftCards: false });
    expect(await none.call("GET", "/v1/gift-cards")).toEqual({ status: 503, body: { error: "the gift card desk isn't set up on this instance" } });
  });

  it("says not connected, never 0, when nothing that reports gift cards is connected, and a real 0 when one is", async () => {
    const nothing = await start({ coverage: covered(["etsy"]) });
    const off = (await nothing.call("GET", "/v1/gift-cards")).body;
    expect(off.giftCards.status).toBe("not_connected");
    expect(off.giftCards.outstanding.balanceCents).toBeNull();
    expect(off.giftCards.unredeemed.cards).toBeNull();
    expect(off.giftCards.nudge.valueCents).toBeNull();
    // The setting stays: it is not a figure.
    expect(off.giftCards.settings).toEqual({ nudgeDays: 30 });
    expect(off.giftCards.text).toMatch(/connect/i);
    expect(off.giftCards.text).not.toMatch(/\b0 gift cards/);
    const pos = await start({ coverage: covered(["square"]) });
    expect((await pos.call("GET", "/v1/gift-cards")).body.giftCards.text).toContain("Gift card desk: 0 gift cards sold or spent in the last three years.");
  });

  it("names the connected platforms that don't show gift cards", async () => {
    const t = await start({ connected: ["shopify", "etsy", "wix"] });
    await seed(t);
    const d = (await t.call("GET", "/v1/gift-cards")).body.giftCards;
    expect(d.coverage.systems.map((s: { id: string }) => s.id)).toEqual(["shopify"]);
    expect(d.coverage.blind).toHaveLength(2);
    expect(d.missing.join(" ")).toContain("don't say when a gift card is sold or spent");
  });
});

describe("the gift card desk in the brief, ask, the money list, audiences and Slack", () => {
  it("gives the brief a Gift cards section once holiday cards pass the nudge age, and none before", async () => {
    const t = await start();
    await seed(t);
    const brief = (await t.call("GET", "/v1/brief?date=2026-12-26")).body.brief;
    expect(brief.giftCards).toMatchObject({ holidayCards: 2, holidayBalanceCents: 10_000, valueCents: 3_500 });
    expect(brief.text).toContain("\nGift cards\n2 holiday gift cards ($100.00) are still unredeemed past 30 days");
    t.clock.now = new Date("2026-12-24T15:00:00.000Z");
    const before = (await t.call("GET", "/v1/brief?date=2026-12-24")).body.brief;
    expect(before.giftCards).toBeUndefined();
    expect(before.text).not.toContain("\nGift cards\n");
  });

  it("answers how gift cards are doing and the balance outstanding in /v1/ask, with no customer or card in it", async () => {
    const t = await start();
    await seed(t);
    const how = (await t.call("POST", "/v1/ask", { question: "How are gift cards doing?" })).body.answer;
    expect(how).toMatchObject({ intent: "gift_cards", status: "answered" });
    expect(how.text.split("\n")[0]).toMatch(/^Gift cards: 6 cards sold in the last year/);
    const owed = (await t.call("POST", "/v1/ask", { question: "How much gift card balance is outstanding?" })).body.answer;
    expect(owed.intent).toBe("gift_cards");
    expect(owed.text.split("\n")[0]).toBe("$335.00 of gift card balance is outstanding on 5 cards ($175.00 of it on holiday cards).");
    expect(owed.facts).toContainEqual(expect.objectContaining({ label: "gift card balance outstanding", value: 33_500, unit: "cents" }));
    for (const a of [how, owed]) expect(JSON.stringify(a)).not.toMatch(/shopify:customer|pos:customer|square:customer|gift_card:/);
    // Sync health and sales keep their questions.
    expect((await t.call("POST", "/v1/ask", { question: "Is the gift card sync working?" })).body.answer.intent).toBe("sync_health");
  });

  it("puts each card past the nudge age on the money list, with a stable id", async () => {
    const t = await start();
    await seed(t);
    const ops = async () => (await t.call("GET", "/v1/money-list")).body.moneyList.items.flatMap((i: { opportunities: Record<string, any>[] }) => i.opportunities).filter((o: { source: string }) => o.source === "gift_card_nudge");
    const first = await ops();
    expect(first.map((o: Record<string, any>) => [o.valueCents, o.baseCents, o.rateName])).toEqual([
      [1_750, 7_000, "giftCardNudge"],
      [1_750, 7_000, "giftCardNudge"],
    ]);
    t.clock.now = new Date(Date.parse(NOW) + 3_600_000);
    expect((await ops()).map((o: { id: string }) => o.id)).toEqual(first.map((o: { id: string }) => o.id));
    const bare = (await (await start({ giftCards: false })).call("GET", "/v1/money-list")).body.moneyList;
    expect(bare.sources.find((s: { source: string }) => s.source === "gift_card_nudge")).toMatchObject({ available: false });
  });

  it("lists a consented recipient who hasn't been in as a gift card holder yet to visit, and no one else", async () => {
    const t = await start();
    await seed(t);
    // Two more holiday cards for known recipients: h1 agreed to hear from the store, h2 declined.
    await sale(t, "shopify", "shopify:order:gs7", "2026-11-28", "shopify:customer:b7", "online", [gc("GIFT-120", 12_000, { recipientId: "shopify:customer:h1" }), gc("GIFT-80", 8_000, { recipientId: "shopify:customer:h2" })]);
    await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:h1", name: "Hana Example", firstName: "Hana", email: "hana@example.test", phone: "212-555-0107", marketingConsent: true }, at("2026-11-29"));
    await t.send("shopify", "customer.profile_updated", { customerId: "shopify:customer:h2", name: "Hugo Example", firstName: "Hugo", email: "hugo@example.test", marketingConsent: false }, at("2026-11-29"));
    const a = (await t.call("GET", "/v1/audiences")).body.audiences;
    const seg = a.segments.find((s: { id: string }) => s.id === "gift_card_holders_yet_to_visit");
    expect(seg.members.map((m: { customer: string }) => m.customer)).toEqual(["shopify:customer:h1"]);
    // $120 × (1 + 40%) = $168, × 25% = $42.
    expect(seg.members[0]).toMatchObject({ baseCents: 16_800, valueCents: 4_200, reason: "gift_card_unspent" });
    // As with occasions, consent on record is part of the rule: h2 never enters, so isn't counted as left out.
    expect(seg.excluded.no_consent).toBe(0);
    expect(seg.size).toBe(1);
  });

  it("gives Slack counts and dollars only, and only for a gift card question", async () => {
    const t = await start();
    await seed(t);
    const context = giftCardsContext(() => t.giftCards.report());
    expect(await context("<@U0BOT> what sold today?")).toBeNull();
    const said = (await context("<@U0BOT> how are gift cards doing?"))!;
    expect(said.split("\n")[1]).toMatch(/^Gift cards: 6 cards sold in the last year/);
    expect(said).toContain("$35.00");
    expect(said).toContain("Unredeemed past 30 days: 2 cards, 2 of them holiday cards; 2 with a holder the store knows.");
    expect(said).not.toMatch(/shopify:customer|pos:customer|square:customer|gift_card:|gc_/);
    const empty = await start();
    expect(await giftCardsContext(() => empty.giftCards.report())("gift cards?")).toContain("nothing to read gift cards from");
  });
});

describe("GIFT_CARD_NUDGE_DAYS", () => {
  it("is bounded, 30 by default, and its manifest pattern agrees", () => {
    const base = { INSTANCE_NAME: "Example Jewelers", ORGANIZATION_ID: ORG, INSTANCE_API_KEY: "b".repeat(64), SUPABASE_DB_URL: "postgresql://user:pass@db.example.test:5432/postgres" };
    expect(loadInstanceConfig(base).GIFT_CARD_NUDGE_DAYS).toBe(30);
    expect(loadInstanceConfig({ ...base, GIFT_CARD_NUDGE_DAYS: "7" }).GIFT_CARD_NUDGE_DAYS).toBe(7);
    expect(loadInstanceConfig({ ...base, GIFT_CARD_NUDGE_DAYS: "180" }).GIFT_CARD_NUDGE_DAYS).toBe(180);
    for (const bad of ["6", "181", "2.5", "month"]) expect(() => loadInstanceConfig({ ...base, GIFT_CARD_NUDGE_DAYS: bad }), bad).toThrow(/GIFT_CARD_NUDGE_DAYS/);
    const manifest = JSON.parse(readFileSync(new URL("../../../secrets/manifest/instance.json", import.meta.url), "utf8")) as { entries: { name: string; pattern?: string }[] };
    const pattern = new RegExp(manifest.entries.find((e) => e.name === "GIFT_CARD_NUDGE_DAYS")!.pattern!);
    for (let d = 0; d <= 400; d++) expect(pattern.test(String(d)), String(d)).toBe(d >= 7 && d <= 180);
  });

  it("is suggested from days to first redemption, and never from too little", async () => {
    const t = await start();
    await seed(t);
    const report = await readThresholdSuggestions(t.memory, ORG, { storeHours: storeHours(TZ), giftCardNudgeDays: 30 }, NOW, 365);
    const s = report.suggestions.find((x) => x.setting === "GIFT_CARD_NUDGE_DAYS")!;
    // Cards sold in the last 365 days and matched by card, recipient or buyer: G2 (15) and G5 (16). G1 was sold before.
    expect(s).toMatchObject({ current: 30, suggested: null, sample: 2, unit: "days", wouldRaise: { current: 0, of: 2 } });
    expect(s.reason).toMatch(/at least 20/);
    const empty = await readThresholdSuggestions(new InMemoryStore(), ORG, { storeHours: storeHours(TZ) }, NOW, 90);
    expect(empty.suggestions.find((x) => x.setting === "GIFT_CARD_NUDGE_DAYS")).toMatchObject({ current: 30, suggested: null, sample: 0 });
  });

  it("suggests the 90th percentile once enough cards have been spent", async () => {
    const memory = new InMemoryStore();
    const pipeline = createInstancePipeline({ memory, documentation: new StaticDocumentationSource([]), departments: [], now: () => new Date(NOW) });
    let n = 0;
    const post = (type: string, payload: Record<string, unknown>, when: string) => pipeline.ingest({ id: `evt_${++n}`, organizationId: ORG, source: "shopify", type, occurredAt: when, receivedAt: when, idempotencyKey: `k${n}`, payload });
    // 20 cards sold 100 days ago, card i first spent by its buyer i * 3 days later: 3, 6, ..., 60. The 90th
    // percentile by nearest rank is the 18th: 54 days.
    const sold = Date.parse(NOW) - 100 * 86_400_000;
    for (let i = 1; i <= 20; i++) {
      const c = `shopify:customer:g${i}`;
      await post("sale.completed", { saleId: `shopify:order:g${i}`, customerId: c, channel: "online", totalCents: 5_000, lines: [{ sku: "GIFT", quantity: 1, unitPriceCents: 5_000, discountCents: 0, giftCard: true }], payments: [{ method: "card", amountCents: 5_000 }] }, new Date(sold).toISOString());
      const spent = new Date(sold + i * 3 * 86_400_000).toISOString();
      await post("sale.completed", { saleId: `shopify:order:s${i}`, customerId: c, channel: "online", totalCents: 9_000, lines: [{ sku: "RING", quantity: 1, unitPriceCents: 9_000, discountCents: 0 }], payments: [{ method: "gift_card", amountCents: 5_000 }, { method: "card", amountCents: 4_000 }] }, spent);
    }
    const report = await readThresholdSuggestions(memory, ORG, { storeHours: storeHours(TZ) }, NOW, 180);
    const s = report.suggestions.find((x) => x.setting === "GIFT_CARD_NUDGE_DAYS")!;
    expect(s).toMatchObject({ sample: 20, suggested: 54, change: "raise" });
    expect(s.wouldRaise).toMatchObject({ current: 11, suggested: 3, of: 20 });
  }, 60_000);

  it("never issues, adjusts or sends: the gift card desk code reaches no vendor", () => {
    for (const file of ["../src/gift-cards.ts", "../../retail/src/gift-cards.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const word of ["fetch(", "writeGate", "http.request", "sendMessage", "perform("]) expect(source.includes(word), `${file} ${word}`).toBe(false);
    }
  });
});
