import { describe, expect, it } from "vitest";
import { keptFor, type Signal, type StoredEvent } from "@karatos/core";
import {
  DURABLE_FIELDS,
  DURABLE_REPORT_TYPES,
  GIFT_CARD_NUDGE_DAYS,
  GIFT_CARD_RATES,
  GIFT_CARD_UPLIFT_PLANNING,
  asksGiftCardBalance,
  asksGiftCards,
  briefGiftCards,
  buildGiftCardDesk,
  daysToFirstRedemption,
  giftCardAnswerText,
  giftCardDeskLine,
  giftCardFacts,
  giftCardHoldings,
  giftCardMedian,
  giftCardPercentile,
  giftCardSettings,
  giftCardsForMoneyList,
  giftCardsWithoutCustomers,
  holidayLine,
  inHolidayWindow,
  matchRedemptions,
  nudgeRates,
  readGiftCards,
  readRedemptions,
  type GiftCardDesk,
  type GiftCardLedger,
  type GiftCardRecord,
} from "../src/index.js";
import { CARD_A, NOW, ORG, TZ, giftCardEvents, giftCardSignals, giftSale, redeemed } from "./gift-card-fixture.js";

const DAY = 86_400_000;
const desk = (over: { events?: StoredEvent[]; signals?: Signal[]; now?: string; nudgeDays?: number; connected?: string[]; truncated?: boolean } = {}): GiftCardDesk =>
  buildGiftCardDesk({
    organizationId: ORG,
    timeZone: TZ,
    now: over.now ?? NOW,
    events: over.events ?? giftCardEvents(),
    signals: over.signals ?? giftCardSignals(),
    ...(over.connected ? { connected: over.connected } : {}),
    ...(over.truncated ? { truncated: true } : {}),
    ...(over.nudgeDays !== undefined ? { settings: { nudgeDays: over.nudgeDays } } : {}),
  });

describe("the gift card desk, worked out by hand", () => {
  const d = desk();

  it("counts the cards sold by period, month and channel, with the holiday window", () => {
    expect(d.status).toBe("ok");
    expect(d.issued.last30).toEqual({ cards: 1, valueCents: 7_500 });
    expect(d.issued.last90).toEqual({ cards: 4, valueCents: 37_500 });
    expect(d.issued.last365).toEqual({ cards: 6, valueCents: 62_500 });
    expect(d.issued.byChannel).toEqual([
      { key: "store", cards: 3, valueCents: 37_500 },
      { key: "online", cards: 3, valueCents: 25_000 },
    ]);
    expect(d.issued.byMonth).toHaveLength(13);
    expect(d.issued.byMonth[0]).toEqual({ key: "2025-12", cards: 1, valueCents: 10_000 });
    expect(d.issued.byMonth.find((m) => m.key === "2026-11")).toEqual({ key: "2026-11", cards: 3, valueCents: 30_000 });
    expect(d.issued.byMonth.at(-1)).toEqual({ key: "2026-12", cards: 1, valueCents: 7_500 });
    expect(d.issued.holidays).toEqual([
      { season: "2026", fromDay: "2026-11-15", toDay: "2026-12-31", inProgress: true, cards: 4, valueCents: 37_500, shareOfYear: 0.6667 },
      { season: "2025", fromDay: "2025-11-15", toDay: "2025-12-31", inProgress: false, cards: 1, valueCents: 10_000, shareOfYear: 1 },
      { season: "2024", fromDay: "2024-11-15", toDay: "2024-12-31", inProgress: false, cards: 0, valueCents: 0, shareOfYear: null },
    ]);
    expect(holidayLine(d)).toBe("Holiday 2026 (2026-11-15 to 2026-12-31, under way): 4 cards sold, $375.00, 66.7% of the year's cards.");
  });

  it("gives the balance outstanding by age, and the part on holiday cards", () => {
    expect(d.outstanding).toMatchObject({ cards: 5, balanceCents: 33_500, holidayBalanceCents: 17_500 });
    expect(d.outstanding.buckets.map((b) => [b.id, b.cards, b.balanceCents])).toEqual([
      ["0_30", 1, 7_500],
      ["31_90", 2, 10_000],
      ["91_180", 1, 7_000],
      ["181_365", 1, 9_000],
      ["over_365", 0, 0],
    ]);
    expect(d.outstanding.citation.systems).toEqual(["shopify", "square"]);
  });

  it("gives the redemption rate by month sold, and how each card's first redemption was matched", () => {
    expect(d.redemption.overall).toEqual({ issued: 7, redeemed: 4, rate: 0.5714, issuedCents: 72_500, redeemedCents: 39_000, valueRate: 0.5379 });
    expect(d.redemption.byMethod).toEqual({ card: 1, recipient: 1, buyer: 1, allocated: 1 });
    expect(d.redemption.unmatched).toEqual({ redemptions: 1, cents: 4_000 });
    const nov = d.redemption.byIssueMonth.find((m) => m.month === "2026-11")!;
    expect(nov).toEqual({ month: "2026-11", issued: 3, issuedCents: 30_000, redeemed: 1, redeemedCents: 20_000, rate: 0.3333, valueRate: 0.6667 });
    expect(d.redemption.byIssueMonth.find((m) => m.month === "2026-12")).toMatchObject({ issued: 1, redeemed: 0, rate: 0 });
    expect(d.redemption.byIssueMonth.find((m) => m.month === "2026-02")).toMatchObject({ issued: 0, rate: null, valueRate: null });
  });

  it("measures the spend over the card: the median and the total", () => {
    expect(d.spendOver).toMatchObject({ visits: 5, visitsOver: 3, medianCents: 2_000, totalCents: 25_000, cardCents: 43_000, ratio: 0.5814 });
    expect(d.spendOver.citation.systems).toEqual(["inventory_pos", "shopify", "square"]);
  });

  it("gives days to first redemption, and the same from the matched cards alone", () => {
    expect(d.daysToFirst).toEqual({ cards: 4, median: 15.5, p75: 16, observed: { cards: 3, median: 16 } });
  });

  it("lists the cards unredeemed past the nudge age, with their value and formula", () => {
    expect(d.unredeemed).toMatchObject({ days: 30, cards: 2, balanceCents: 10_000, holiday: { cards: 2, balanceCents: 10_000 }, holderKnown: 2 });
    expect(d.unredeemed.items.map((i) => [i.balanceCents, i.ageDays, i.holderKnown, i.holderRef, i.valueCents, i.holiday])).toEqual([
      [5_000, 31, "buyer", "shopify:customer:b3", 1_750, true],
      [5_000, 31, "buyer", "shopify:customer:b3", 1_750, true],
    ]);
    const [a, b] = d.unredeemed.items;
    expect(a!.id).toMatch(/^gc_[0-9a-f]{16}$/);
    expect(a!.id).not.toBe(b!.id);
    expect(a!.formula).toBe("$50.00 balance × (1 + 40% spend over the card) × 25% (of gift card holders reminded of a balance spend it, a planning figure) = $17.50".replace("of gift card holders reminded of a balance spend it, a planning figure", GIFT_CARD_RATES.giftCardNudge.label));
    expect(a!.why).toBe("A $100.00 gift card sold 2026-11-25 in the holidays (online), unredeemed for 31 days, past the 30-day nudge age.".replace("$100.00", "$50.00"));
    expect(a!.nextStep).toContain("Thank the buyer");
  });

  it("values nudging them: balance × rate × (1 + uplift), the planning figures with thin history", () => {
    expect(d.nudge).toMatchObject({ balanceCents: 10_000, rate: 0.25, rateFrom: "default", uplift: 0.4, upliftFrom: "default", valueCents: 3_500, newMoneyCents: 1_000 });
    expect(d.nudge.formula).toBe(`$100.00 unredeemed past 30 days × 25% (${GIFT_CARD_RATES.giftCardNudge.label}) × (1 + 40% ${GIFT_CARD_UPLIFT_PLANNING.label}) = $35.00, of which $10.00 is spend above the cards`);
    expect(d.rates.giftCardNudge).toEqual(GIFT_CARD_RATES.giftCardNudge);
  });

  it("says what is missing, and notes the liability and escheat without advice", () => {
    expect(d.missing.some((m) => m.startsWith("1 redemption ($40.00) matched no card"))).toBe(true);
    expect(d.missing.some((m) => m.startsWith("1 card was matched to its first redemption by allocation"))).toBe(true);
    expect(d.notes.join(" ")).toContain("escheat");
    expect(d.notes.join(" ")).toContain("not legal or accounting advice");
    expect(d.text.split("\n")[0]).toBe(giftCardDeskLine(d));
    expect(giftCardDeskLine(d)).toBe(
      "Gift cards: 6 cards sold in the last year ($625.00); $335.00 outstanding on 5 cards; 57.1% of cards redeemed; median spend over the card $20.00 on 5 visits ($250.00 in all); 2 cards unredeemed past 30 days ($100.00), about $35.00 to nudge.",
    );
  });

  it("is the same desk every time, and after retention clears the payloads", () => {
    expect(desk()).toEqual(d);
    for (const t of ["sale.completed", "order.updated"]) expect(DURABLE_REPORT_TYPES).toContain(t);
    const kept = giftCardEvents().map((e) => ({ ...e, payload: {}, payloadClearedAt: NOW, kept: keptFor(DURABLE_FIELDS, e.type, e.payload) ?? {} }) as StoredEvent);
    expect(desk({ events: kept })).toEqual(d);
  });

  it("names each connected system's gift card reach, and the ones that show none", () => {
    const c = desk({ connected: ["shopify", "squarespace", "woocommerce", "wix", "etsy", "shopify"] });
    expect(c.coverage.systems.map((s) => s.id)).toEqual(["shopify", "squarespace", "woocommerce"]);
    expect(c.coverage.blind).toEqual(["Etsy", "Wix"].map((n) => c.coverage.blind.find((b) => b.startsWith(n))!));
    expect(c.coverage.blind).toHaveLength(2);
    expect(c.missing.some((m) => m.includes("don't say when a gift card is sold or spent"))).toBe(true);
    expect(c.missing.some((m) => m.includes("says when a card is sold but not when one is spent"))).toBe(true);
    expect(c.missing.some((m) => m.includes("says when a card is spent but not when one is sold"))).toBe(true);
    expect(desk({ truncated: true }).missing[0]).toContain("only the first were read");
  });
});

describe("the nudge age and its edges", () => {
  it("defaults to 30 days and holds the setting to 7 to 180", () => {
    expect(giftCardSettings()).toEqual({ nudgeDays: GIFT_CARD_NUDGE_DAYS });
    expect(giftCardSettings({ nudgeDays: 45 }).nudgeDays).toBe(45);
    for (const bad of [6, 181, 1.5, Number.NaN]) expect(() => giftCardSettings({ nudgeDays: bad })).toThrow(RangeError);
  });

  it("counts a card exactly the nudge age old, not a day younger", () => {
    expect(desk({ nudgeDays: 31 }).unredeemed.cards).toBe(2);
    expect(desk({ nudgeDays: 32 }).unredeemed.cards).toBe(0);
    expect(desk({ nudgeDays: 7 }).unredeemed.cards).toBe(2);
    // G4 is 6 days old: past a 7-day age on the 27th.
    expect(desk({ nudgeDays: 7, now: "2026-12-27T15:00:00.000Z" }).unredeemed.cards).toBe(3);
  });

  it("says no_data with nothing in, never a zero desk with words", () => {
    const e = desk({ events: [], signals: [] });
    expect(e.status).toBe("no_data");
    expect(e.text).toContain("nothing to read gift cards from");
    expect(briefGiftCards(e)).toBeNull();
    expect(giftCardsForMoneyList(e)).toBeNull();
    expect(() => desk({ now: "soon" })).toThrow(RangeError);
  });

  it("knows the holiday window to the day", () => {
    expect(["2026-11-15", "2026-12-01", "2026-12-31"].map(inHolidayWindow)).toEqual([true, true, true]);
    expect(["2026-11-14", "2027-01-01", "2026-06-15"].map(inHolidayWindow)).toEqual([false, false, false]);
  });

  it("takes medians and percentiles plainly", () => {
    expect([giftCardMedian([]), giftCardMedian([3]), giftCardMedian([4, 1]), giftCardMedian([5, 1, 3])]).toEqual([null, 3, 2.5, 3]);
    expect([giftCardPercentile([], 0.75), giftCardPercentile([1, 2, 3, 4], 0.75), giftCardPercentile([9], 0), giftCardPercentile([1, 2], 1)]).toEqual([null, 3, 9, 2]);
  });
});

describe("reading cards and redemptions", () => {
  it("splits a line's cards evenly, the first taking the odd cent, and reads a sale sent again once", () => {
    const sale = giftSale("shopify", "shopify:order:x", "2026-12-01", "shopify:customer:x", "online", [{ sku: "GIFT", quantity: 3, unitPriceCents: 3_333, giftCard: true }]);
    const again = { ...sale, id: "sale_again", occurredAt: "2026-12-02T15:00:00.000Z" };
    const { cards } = readGiftCards([sale, again], TZ);
    expect(cards.map((c) => c.amountCents)).toEqual([3_333, 3_333, 3_333]);
    expect(cards.every((c) => c.issuedDay === "2026-12-01")).toBe(true);
    const odd = { ...sale, payload: { ...sale.payload, lines: [{ sku: "GIFT", quantity: 3, unitPriceCents: 3_334, discountCents: 1, giftCard: true }] } };
    expect(readGiftCards([odd], TZ).cards.map((c) => c.amountCents)).toEqual([3_334, 3_334, 3_333]);
  });

  it("skips non-card lines, unpriced lines and unparseable sales", () => {
    const sale = giftSale("shopify", "shopify:order:y", "2026-12-01", null, "online", [
      { sku: "RING", quantity: 1, unitPriceCents: 9_000 },
      { sku: "GIFT", quantity: 0, unitPriceCents: 1_000, giftCard: true },
    ]);
    const noId = { ...sale, id: "noid", payload: { ...sale.payload, saleId: "" } };
    expect(readGiftCards([sale, noId], TZ).cards).toEqual([]);
  });

  it("reads a paid Squarespace order's GIFT_CARD lines, and not a test order or an unpaid one", () => {
    const order = (id: string, payment: string, testMode = false): StoredEvent => ({
      ...giftSale("squarespace", id, "2026-12-03", null, "online", []),
      id: `o_${id}`,
      type: "order.updated",
      payload: { orderId: id, customerId: "squarespace:customer:s1", payment, testMode, createdAt: "2026-12-03T15:00:00.000Z", lines: [{ type: "GIFT_CARD", quantity: 2, unitPriceCents: 2_500 }, { type: "PHYSICAL", quantity: 1, unitPriceCents: 9_000 }] },
    });
    const { cards } = readGiftCards([order("sq1", "PAID"), order("sq2", "PENDING"), order("sq3", "PAID", true), order("sq4", "REFUNDED"), order("sq5", "NOT_CHARGED")], TZ);
    expect(cards.map((c) => [c.system, c.saleId, c.amountCents, c.channel, c.holiday])).toEqual([
      ["squarespace", "sq1", 2_500, "online", true],
      ["squarespace", "sq1", 2_500, "online", true],
    ]);
  });

  it("reads a redemption from the sale's payments when no signal says so, and dedupes signals by subject", () => {
    const events = giftCardEvents();
    const { sales } = readGiftCards(events, TZ);
    const fromPayments = readRedemptions([], sales);
    expect(fromPayments.map((r) => [r.saleId, r.amountCents, r.overCents])).toEqual([
      ["shopify:order:rd1", 10_000, 8_000],
      ["square:order:rdu", 4_000, 0],
      ["shopify:order:rd5", 6_000, 0],
      ["square:order:rd6", 3_000, 2_000],
      ["pos:sale:rd2", 20_000, 15_000],
    ]);
    expect(fromPayments.find((r) => r.saleId === "pos:sale:rd2")!.cardRef).toBe(CARD_A);
    const twice = [...giftCardSignals(), redeemed("shopify:order:rd1", "2026-01-20", "shopify:customer:b1", 10_000)];
    expect(readRedemptions(twice, sales).find((r) => r.saleId === "shopify:order:rd1")!.amountCents).toBe(10_000);
    // Two gift card payments on one sale add up.
    const split = [redeemed("shopify:order:rd1", "2026-01-20", "shopify:customer:b1", 6_000, undefined, 0), redeemed("shopify:order:rd1", "2026-01-20", "shopify:customer:b1", 4_000, undefined, 1)];
    expect(readRedemptions(split, sales)[0]).toMatchObject({ amountCents: 10_000, overCents: 8_000 });
    // A visit that buys a card while spending one doesn't count the new card as spend over.
    const both = giftSale("shopify", "shopify:order:both", "2026-12-10", "shopify:customer:b1", "online", [{ sku: "RING", quantity: 1, unitPriceCents: 10_000 }, { sku: "GIFT", quantity: 1, unitPriceCents: 5_000, giftCard: true }], [{ method: "gift_card", amountCents: 2_000 }, { method: "card", amountCents: 13_000 }]);
    expect(readRedemptions([], readGiftCards([both], TZ).sales)[0]!.overCents).toBe(8_000);
    // A signal for a sale never read has no total, so no spend over.
    expect(readRedemptions([redeemed("x:1", "2026-12-10", null, 500)], new Map())[0]).toMatchObject({ totalCents: null, overCents: null, system: "unknown" });
  });

  it("matches a card's reference only to that card, and a reference nobody sold is unmatched", () => {
    const events = giftCardEvents();
    const { cards, sales } = readGiftCards(events, TZ);
    const other = [redeemed("pos:sale:rd2", "2026-12-05", "pos:customer:p9", 20_000, "pos:generic:gift_card:ffffffffffffffff")];
    const m = matchRedemptions(cards, readRedemptions(other, sales), Date.parse(NOW));
    // The named card nobody sold, and the 2026-03-01 visit no card could take (read from its payments).
    expect(m.unmatched).toEqual({ redemptions: 2, cents: 24_000 });
    expect(m.byMethod.card).toBe(0);
    // Spent (in the same system) before it was sold: not that card.
    const early = { saleId: "pos:sale:early", system: "inventory_pos", at: Date.parse("2026-11-01T15:00:00.000Z"), customerRef: null, customer: null, cardRef: CARD_A, amountCents: 20_000, totalCents: null, overCents: null, eventIds: [] };
    const em = matchRedemptions(cards, [early], Date.parse(NOW));
    expect(em.unmatched).toEqual({ redemptions: 1, cents: 20_000 });
    expect(em.ledgers.find((l) => l.card.cardRef === CARD_A)).toMatchObject({ balanceCents: 20_000, firstRedeemedAt: null });
    // The same card spent after it was sold is that card.
    const later = matchRedemptions(cards, [{ ...early, at: Date.parse("2026-11-21T15:00:00.000Z") }], Date.parse(NOW));
    expect(later.ledgers.find((l) => l.card.cardRef === CARD_A)).toMatchObject({ balanceCents: 0, matchedBy: "card" });
  });

  it("prefers the recipient's card to the buyer's, spills a big redemption over cards, and ignores the future", () => {
    const card = (id: string, day: string, cents: number, extra: Partial<GiftCardRecord> = {}): GiftCardRecord => ({ id, system: "shopify", saleId: id, issuedAt: `${day}T15:00:00.000Z`, issuedDay: day, channel: "online", amountCents: cents, cardRef: null, buyerRef: null, buyer: null, recipientRef: null, recipient: null, holiday: false, eventIds: [id], ...extra });
    const cards = [card("a", "2026-01-01", 1_000, { buyer: "c:x", buyerRef: "c:x" }), card("b", "2026-02-01", 1_000, { recipient: "c:x", recipientRef: "c:x", buyer: "c:y", buyerRef: "c:y" }), card("c", "2026-03-01", 1_000), card("d", "2026-03-02", 1_000, { recipient: "c:z", recipientRef: "c:z" })];
    const r = (saleId: string, day: string, customer: string | null, cents: number) => ({ saleId, system: "shopify", at: Date.parse(`${day}T15:00:00.000Z`), customerRef: customer, customer, cardRef: null, amountCents: cents, totalCents: null, overCents: null, eventIds: [] });
    const m = matchRedemptions(cards, [r("s1", "2026-04-01", "c:x", 2_500), r("s2", "2027-01-01", "c:x", 500)], Date.parse(NOW));
    // b by recipient (1,000), the rest allocated oldest first: a (1,000) then c (500); never d, someone else's.
    expect(m.ledgers.map((l) => [l.card.id, l.balanceCents, l.matchedBy])).toEqual([
      ["a", 0, "allocated"],
      ["b", 0, "recipient"],
      ["c", 500, "allocated"],
      ["d", 1_000, null],
    ]);
    expect(m.byMethod).toEqual({ card: 0, recipient: 1, buyer: 0, allocated: 2 });
    expect(m.unmatched).toEqual({ redemptions: 0, cents: 0 });
    // A card bought for someone else isn't the buyer's: c:y bought b for c:x, so c:y's visit is allocated to the oldest free card.
    const buyer = matchRedemptions(cards, [r("s1", "2026-04-01", "c:y", 500)], Date.parse(NOW));
    expect(buyer.ledgers.filter((l) => l.matchedBy).map((l) => [l.card.id, l.matchedBy])).toEqual([["a", "allocated"]]);
    const own = matchRedemptions(cards, [r("s1", "2026-04-01", "c:x", 500)], Date.parse(NOW));
    expect(own.ledgers.find((l) => l.matchedBy)!.card.id).toBe("b");
    const bought = matchRedemptions(cards.slice(0, 1), [r("s1", "2026-04-01", "c:x", 500)], Date.parse(NOW));
    expect(bought.ledgers[0]).toMatchObject({ matchedBy: "buyer", balanceCents: 500 });
    // More than every card holds: the rest unmatched.
    const big = matchRedemptions(cards.slice(2, 3), [r("s1", "2026-04-01", null, 1_500)], Date.parse(NOW));
    expect(big.unmatched).toEqual({ redemptions: 1, cents: 500 });
  });
});

describe("the store's own nudge figures", () => {
  const nowMs = Date.parse(NOW);
  const ledger = (issuedDaysAgo: number, firstDaysAfter: number | null): GiftCardLedger => {
    const issued = nowMs - issuedDaysAgo * DAY;
    return { card: { issuedAt: new Date(issued).toISOString() } as GiftCardRecord, redeemedCents: 0, balanceCents: 1_000, firstRedeemedAt: firstDaysAfter === null ? null : issued + firstDaysAfter * DAY, matchedBy: null, sales: [] };
  };

  it("measures the late redemption rate from 10 cards followed 90 days past the nudge age", () => {
    // 10 reached: 3 redeemed between day 30 and day 120, 1 after 120 (not late enough to count), 6 never.
    const reached = [ledger(200, 30), ledger(200, 60), ledger(200, 120), ledger(200, 121), ...Array.from({ length: 6 }, () => ledger(200, null))];
    // Not reached: redeemed before 30 days, or too young to have been followed.
    const others = [ledger(200, 29), ledger(119, null)];
    const r = nudgeRates([...reached, ...others], { visits: 10, ratio: 0.5 }, 30, nowMs);
    expect([r.reached, r.later]).toEqual([10, 3]);
    expect(r.rate).toMatchObject({ rate: 0.3, from: "store" });
    expect(r.rate.label).toContain("(3 of 10)");
    expect(r.uplift).toMatchObject({ rate: 0.5, from: "store" });
    const thin = nudgeRates(reached.slice(1), { visits: 9, ratio: 0.5 }, 30, nowMs);
    expect(thin.rate).toEqual(GIFT_CARD_RATES.giftCardNudge);
    expect(thin.uplift).toEqual(GIFT_CARD_UPLIFT_PLANNING);
    expect(nudgeRates([], { visits: 12, ratio: null }, 30, nowMs).uplift).toEqual(GIFT_CARD_UPLIFT_PLANNING);
  });

  it("uses the store's figures in the desk once there is history", () => {
    // 12 old cards sold and never spent, and 10 visits $100 over $100 cards in the last year.
    const events: StoredEvent[] = [];
    const signals: Signal[] = [];
    for (let i = 0; i < 12; i++) events.push(giftSale("shopify", `shopify:order:old${i}`, "2026-01-05", null, "online", [{ sku: "GIFT", quantity: 1, unitPriceCents: 10_000, giftCard: true }]));
    for (let i = 0; i < 10; i++) {
      events.push(giftSale("shopify", `shopify:order:v${i}`, "2026-12-01", `shopify:customer:v${i}`, "online", [{ sku: "RING", quantity: 1, unitPriceCents: 20_000 }]));
      signals.push(redeemed(`shopify:order:v${i}`, "2026-12-01", `shopify:customer:v${i}`, 10_000));
    }
    const d = desk({ events, signals });
    // The visits are allocated to 10 of the 12 cards, at 330 days: after the 120, so not late redemptions. 0 of 12.
    expect(d.nudge).toMatchObject({ rate: 0, rateFrom: "store", uplift: 1, upliftFrom: "store", balanceCents: 20_000, valueCents: 0 });
    expect(d.spendOver).toMatchObject({ visits: 10, medianCents: 10_000, totalCents: 100_000, ratio: 1 });
  });
});

describe("the desk around the instance", () => {
  const d = desk();

  it("shows the brief only when holiday cards pass the nudge age", () => {
    const b = briefGiftCards(d)!;
    expect(b).toMatchObject({ holidayCards: 2, holidayBalanceCents: 10_000, cards: 2, balanceCents: 10_000, valueCents: 3_500 });
    expect(b.text.split("\n")[0]).toBe(`2 holiday gift cards ($100.00) are still unredeemed past 30 days; 2 cards in all ($100.00), about $35.00 to nudge (${d.nudge.formula}).`);
    expect(b.text).toContain('the "gift card holders yet to visit" audience');
    // Before G3 reached 30 days, nothing holiday is past the age: no section.
    expect(briefGiftCards(desk({ now: "2026-12-24T15:00:00.000Z" }))).toBeNull();
    // A non-holiday card past the age alone shows nothing either.
    const june = giftCardEvents().filter((e) => e.id === "sale_shopify:order:gs5");
    expect(desk({ events: june, signals: [] }).unredeemed.cards).toBe(1);
    expect(briefGiftCards(desk({ events: june, signals: [] }))).toBeNull();
  });

  it("hands the money list the biggest cards with the rate and uplift they were valued with", () => {
    const m = giftCardsForMoneyList(d)!;
    expect(m.items).toEqual(d.unredeemed.items);
    expect(m.rate).toEqual(GIFT_CARD_RATES.giftCardNudge);
    expect(m.uplift).toBe(0.4);
  });

  it("lists holdings for known recipients only, with the visit's value", () => {
    const h = giftCardHoldings({ events: giftCardEvents(), signals: giftCardSignals(), now: NOW, timeZone: TZ });
    expect(h.map((x) => [x.holderRef, x.balanceCents, x.visitCents, x.firstRedeemedAt === null])).toEqual([
      // Each at the card's value: an audience takes a holding only while it is unspent.
      ["shopify:customer:r5", 15_000, 21_000, false],
      ["pos:customer:p9", 20_000, 28_000, false],
    ]);
    expect(h[0]!.upliftLabel).toBe(`40% ${GIFT_CARD_UPLIFT_PLANNING.label}`);
    const unspent = giftCardHoldings({ events: giftCardEvents(), signals: [], now: "2026-11-21T15:00:00.000Z", timeZone: TZ });
    expect(unspent.find((x) => x.holderRef === "pos:customer:p9")).toMatchObject({ balanceCents: 20_000, firstRedeemedAt: null });
  });

  it("measures days to first redemption for calibration, from matched cards only", () => {
    expect(daysToFirstRedemption(giftCardEvents(), giftCardSignals(), "2025-01-01T00:00:00.000Z", NOW, NOW, TZ).sort((a, b) => a - b)).toEqual([15, 16, 41]);
    expect(daysToFirstRedemption(giftCardEvents(), giftCardSignals(), "2026-06-01T00:00:00.000Z", NOW, NOW, TZ).sort((a, b) => a - b)).toEqual([15, 16]);
  });

  it("asks: knows gift card questions in plain words, and the balance ones", () => {
    for (const q of ["How are gift cards doing?", "how much gift card balance is outstanding?", "Gift certificates sold this year", "egift sales?", "any giftcards?", "gift-card liability"]) expect(asksGiftCards(q)).toBe(true);
    for (const q of ["How are sales doing?", "store credit used", "what gifts sell best", "card payments today"]) expect(asksGiftCards(q)).toBe(false);
    expect(asksGiftCardBalance("how much gift card balance is outstanding?")).toBe(true);
    expect(asksGiftCardBalance("How are gift cards doing?")).toBe(false);
    expect(giftCardAnswerText(d, "how much gift card balance is outstanding?").split("\n")[0]).toContain("$335.00");
    expect(giftCardAnswerText(d, "How are gift cards doing?").split("\n")[0]).toBe(giftCardDeskLine(d));
  });

  it("gives cited facts, and shares no customer reference", () => {
    const facts = giftCardFacts(d);
    expect(facts.find((f) => f.label === "gift card balance outstanding")).toMatchObject({ value: 33_500, unit: "cents" });
    expect(facts.every((f) => f.citation.eventIds.length > 0)).toBe(true);
    const shared = giftCardsWithoutCustomers(d);
    expect(JSON.stringify(shared)).not.toContain("customer:");
    expect(shared.unredeemed.items.every((i) => i.holderRef === null)).toBe(true);
    expect(shared.outstanding).toEqual(d.outstanding);
  });
});

describe("edges the break-it check found", () => {
  it("keeps a card reference only on a line of one card: two cards can't share one", () => {
    const sale = giftSale("inventory_pos", "pos:sale:two", "2026-12-01", "pos:customer:p1", "store", [{ sku: "GIFT", quantity: 2, unitPriceCents: 5_000, giftCard: true, giftCardRef: CARD_A }]);
    expect(readGiftCards([sale], TZ).cards.map((c) => [c.amountCents, c.cardRef])).toEqual([
      [5_000, null],
      [5_000, null],
    ]);
  });

  it("never counts spend over the card below zero, when the card paid more than the sale's total", () => {
    const sale = giftSale("shopify", "shopify:order:small", "2026-12-10", "shopify:customer:b1", "online", [{ sku: "CHAIN", quantity: 1, unitPriceCents: 3_000 }], [{ method: "gift_card", amountCents: 5_000 }]);
    expect(readRedemptions([], readGiftCards([sale], TZ).sales)[0]).toMatchObject({ amountCents: 5_000, totalCents: 3_000, overCents: 0 });
  });

  it("allocates an unnamed redemption to a card from the same system before another system's older card", () => {
    const card = (id: string, system: string, day: string): GiftCardRecord => ({ id, system, saleId: id, issuedAt: `${day}T15:00:00.000Z`, issuedDay: day, channel: "store", amountCents: 1_000, cardRef: null, buyerRef: null, buyer: null, recipientRef: null, recipient: null, holiday: false, eventIds: [id] });
    const r = { saleId: "s1", system: "shopify", at: Date.parse("2026-04-01T15:00:00.000Z"), customerRef: null, customer: null, cardRef: null, amountCents: 500, totalCents: null, overCents: null, eventIds: [] };
    const m = matchRedemptions([card("sq", "square", "2026-01-01"), card("sh", "shopify", "2026-02-01")], [r], Date.parse(NOW));
    expect(m.ledgers.map((l) => [l.card.id, l.balanceCents])).toEqual([
      ["sq", 1_000],
      ["sh", 500],
    ]);
  });

  it("names the recipient, not the buyer, as the holder of an unredeemed card", () => {
    const events = [giftSale("shopify", "shopify:order:for", "2026-11-01", "shopify:customer:buyer", "online", [{ sku: "GIFT", quantity: 1, unitPriceCents: 8_000, giftCard: true, recipientId: "shopify:customer:holder" }])];
    expect(desk({ events, signals: [] }).unredeemed.items.map((i) => i.holderRef)).toEqual(["shopify:customer:holder"]);
  });

  it("names the latest holiday season as last year's until this year's starts", () => {
    const before = desk({ now: "2026-11-14T15:00:00.000Z" }).issued.holidays;
    expect(before.map((h) => [h.season, h.inProgress])).toEqual([
      ["2025", false],
      ["2024", false],
      ["2023", false],
    ]);
    expect(desk({ now: "2026-11-15T15:00:00.000Z" }).issued.holidays[0]).toMatchObject({ season: "2026", inProgress: true });
  });

  it("puts a card exactly 30 days old in the 0 to 30 bucket, and one 31 days old in the next", () => {
    const card = (id: string, day: string) => giftSale("shopify", id, day, null, "online", [{ sku: "GIFT", quantity: 1, unitPriceCents: 1_000, giftCard: true }]);
    const b = desk({ events: [card("shopify:order:d30", "2026-11-26"), card("shopify:order:d31", "2026-11-25")], signals: [] }).outstanding.buckets;
    expect(b.slice(0, 2).map((x) => [x.id, x.cards])).toEqual([
      ["0_30", 1],
      ["31_90", 1],
    ]);
  });

  it("measures spend over the card from the last year's visits only", () => {
    const old = giftSale("shopify", "shopify:order:old", "2025-06-01", "shopify:customer:old", "online", [{ sku: "RING", quantity: 1, unitPriceCents: 50_000 }], [{ method: "gift_card", amountCents: 1_000 }, { method: "card", amountCents: 49_000 }]);
    const withOld = desk({ events: [...giftCardEvents(), old], signals: [...giftCardSignals(), redeemed("shopify:order:old", "2025-06-01", "shopify:customer:old", 1_000)] });
    expect(withOld.spendOver).toEqual(desk().spendOver);
  });

  it("hears a plain balance question as one", () => {
    expect(asksGiftCardBalance("What's our total gift card balance?")).toBe(true);
    expect(asksGiftCardBalance("which gift cards sold best")).toBe(false);
  });
});
