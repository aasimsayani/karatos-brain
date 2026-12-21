import { describe, expect, it } from "vitest";
import {
  adChannelOf,
  analyticsChannelOf,
  answerQuestion,
  ASK_QUESTIONS,
  asksMarketingReturn,
  briefMarketingReturn,
  buildDailyBrief,
  buildMarketingReturn,
  classifyVisit,
  familyOf,
  leadSourceChannel,
  MARKETING_CHANNELS,
  MARKETING_LOOKBACK_DAYS,
  MARKETING_MIN_ORDERS,
  MARKETING_MIN_SPEND_CENTS,
  MARKETING_NO_SALES_DAYS,
  marketingAnswerText,
  marketingCallouts,
  marketingFacts,
  marketingLine,
  marketingWeekly,
  marketingWindow,
  noSalesRunLengths,
  evaluateView,
  parseViewQuestion,
  resolveViewPeriod,
  routeQuestion,
  validateViewSpec,
  viewReads,
  type AskPeriod,
  type ViewSpec,
  STORE_HOURS,
  type MarketingInput,
  type MarketingReturn,
} from "../src/index.js";
import { adDay, days, fixtureAds, fixtureAnalytics, fixtureEmail, fixtureLeads, fixtureSales, GOOGLE, leadOf, META, NOW, ORG, read, sale, stored, TZ } from "./marketing-fixture.js";

/**
 * Marketing return over the hand-built store in marketing-fixture.ts. Every figure below is worked out by hand in the
 * comments from that fixture.
 */

function input(overrides: Partial<MarketingInput> = {}): MarketingInput {
  return {
    organizationId: ORG,
    generatedAt: NOW,
    settings: { timeZone: TZ },
    ads: read(fixtureAds()),
    sales: read(fixtureSales()),
    analytics: read(fixtureAnalytics()),
    email: read(fixtureEmail()),
    leads: fixtureLeads(),
    ...overrides,
  };
}

const channel = (r: MarketingReturn, id: string, which: "last7" | "last28" = "last28", when: "current" | "previous" = "current") => r[which][when].channels.find((c) => c.channel === id);

describe("crediting a visit to one channel", () => {
  it("reads click IDs, email and text tags, paid and unpaid sources, referrers and direct visits", () => {
    const cases: [Parameters<typeof classifyVisit>[0], string][] = [
      [{ clickId: "gclid" }, "google_ads"],
      [{ clickId: "gbraid", utmSource: "newsletter" }, "google_ads"],
      [{ clickId: "wbraid" }, "google_ads"],
      [{ clickId: "ttclid" }, "tiktok_ads"],
      [{ clickId: "epik" }, "pinterest_ads"],
      [{ clickId: "EPIK", utmSource: "pinterest", utmMedium: "social" }, "pinterest_ads"],
      [{ clickId: "msclkid" }, "microsoft_ads"],
      [{ clickId: "msclkid", utmSource: "bing", utmMedium: "organic" }, "microsoft_ads"],
      [{ clickId: "twclid" }, "other_paid"],
      [{ clickId: "li_fat_id" }, "other_paid"],
      // Meta adds fbclid to every click, paid or not.
      [{ clickId: "fbclid" }, "social"],
      [{ clickId: "fbclid", utmSource: "facebook", utmMedium: "paid_social" }, "meta_ads"],
      [{ utmSource: "Google", utmMedium: "CPC" }, "google_ads"],
      [{ utmSource: "youtube", utmMedium: "cpv" }, "google_ads"],
      [{ utmSource: "adwords", utmMedium: "ppc" }, "google_ads"],
      [{ utmSource: "ig", utmMedium: "paid" }, "meta_ads"],
      [{ utmSource: "facebook_ads", utmMedium: "cpc" }, "meta_ads"],
      [{ utmSource: "tiktok", utmMedium: "paidsocial" }, "tiktok_ads"],
      [{ utmSource: "pinterest", utmMedium: "cpc" }, "pinterest_ads"],
      [{ utmSource: "pinterest_ads", utmMedium: "paid_social" }, "pinterest_ads"],
      [{ utmSource: "pin.it", utmMedium: "paid" }, "pinterest_ads"],
      [{ utmSource: "bing", utmMedium: "cpc" }, "microsoft_ads"],
      [{ utmSource: "microsoft", utmMedium: "ppc" }, "microsoft_ads"],
      [{ utmSource: "bing.com", utmMedium: "paidsearch" }, "microsoft_ads"],
      [{ utmSource: "partner", utmMedium: "display" }, "other_paid"],
      [{ utmSource: "google", utmMedium: "organic" }, "organic_search"],
      [{ utmSource: "duckduckgo" }, "organic_search"],
      [{ utmSource: "bing" }, "organic_search"],
      [{ utmSource: "pinterest" }, "pinterest"],
      [{ utmSource: "instagram", utmMedium: "social" }, "social"],
      [{ utmSource: "tiktok" }, "social"],
      [{ utmSource: "linkedin" }, "social"],
      [{ utmSource: "fbx" }, "referral"],
      [{ utmSource: "wedding-blog" }, "referral"],
      [{ utmSource: "klaviyo" }, "email"],
      [{ utmSource: "anything", utmMedium: "newsletter" }, "email"],
      [{ utmSource: "attentive" }, "sms"],
      [{ utmSource: "x", utmMedium: "sms" }, "sms"],
      [{ utmSource: "(direct)" }, "direct"],
      [{ utmSource: "mail.google.com" }, "email"],
      [{ utmSource: "checkout.shopify.com" }, "direct"],
      [{ utmMedium: "cpc" }, "other_paid"],
      [{ referrerHost: "google.co.uk" }, "organic_search"],
      [{ referrerHost: "www.bing.com" }, "organic_search"],
      [{ referrerHost: "search.yahoo.com" }, "organic_search"],
      [{ referrerHost: "l.facebook.com" }, "social"],
      [{ referrerHost: "t.co" }, "social"],
      [{ referrerHost: "pin.it" }, "pinterest"],
      [{ referrerHost: "pinterest.com" }, "pinterest"],
      [{ referrerHost: "mail.google.com" }, "email"],
      [{ referrerHost: "outlook.live.com" }, "email"],
      [{ referrerHost: "weddingblog.example.test" }, "referral"],
      [{ referrerHost: "localhost" }, "referral"],
      // Passing through a payment page says nothing about where the visit came from.
      [{ referrerHost: "www.paypal.com", landingPath: "/" }, "direct"],
      [{ referrerHost: "checkout.shopify.com" }, "unattributed"],
      [{ landingPath: "/" }, "direct"],
      [{ sourceName: "typein" }, "direct"],
      [{ sourceName: "web" }, "unattributed"],
      [{}, "unattributed"],
      [{ utmSource: "(not set)" }, "unattributed"],
    ];
    for (const [visit, want] of cases) expect(classifyVisit(visit), JSON.stringify(visit)).toBe(want);
  });

  it("names who sent a visit from a bare word or a host name", () => {
    expect(familyOf("")).toBeNull();
    expect(familyOf("  ")).toBeNull();
    expect(familyOf("facebook_feed")).toBe("meta");
    expect(familyOf("fb")).toBe("meta");
    expect(familyOf("fbx")).toBeNull();
    expect(familyOf("www.instagram.com")).toBe("meta");
    expect(familyOf("www.mail.google.com")).toBe("webmail");
    expect(familyOf("x.com")).toBe("social");
    expect(familyOf("fb.me")).toBe("meta");
    expect(familyOf("lnkd.in")).toBe("social");
    expect(familyOf("shop.app")).toBe("checkout");
    expect(familyOf("example.test")).toBeNull();
  });

  it("reads GA4's source and medium, and its channel group when they say nothing", () => {
    expect(analyticsChannelOf({ source: "(direct)", medium: "(none)", channel: "Direct" })).toBe("direct");
    expect(analyticsChannelOf({ source: "(direct)" })).toBe("direct");
    expect(analyticsChannelOf({ source: "google", medium: "cpc" })).toBe("google_ads");
    expect(analyticsChannelOf({ source: "google", medium: "organic" })).toBe("organic_search");
    expect(analyticsChannelOf({ source: "l.instagram.com", medium: "referral" })).toBe("social");
    expect(analyticsChannelOf({ source: "klaviyo", medium: "(not set)" })).toBe("email");
    expect(analyticsChannelOf({ source: "weddingblog.example.test", medium: "(none)" })).toBe("referral");
    expect(analyticsChannelOf({ source: "(not set)", medium: "(not set)", channel: "Email" })).toBe("email");
    expect(analyticsChannelOf({ channel: "Paid Social" })).toBe("other_paid");
    expect(analyticsChannelOf({ channel: "Organic Search" })).toBe("organic_search");
    expect(analyticsChannelOf({ channel: "Unassigned" })).toBe("unattributed");
    expect(analyticsChannelOf({ channel: "Paid Search", source: "bing", medium: "cpc" })).toBe("microsoft_ads");
    expect(analyticsChannelOf({ channel: "Paid Social", source: "pinterest", medium: "paid" })).toBe("pinterest_ads");
    expect(analyticsChannelOf({ channel: "Organic Social", source: "pinterest", medium: "referral" })).toBe("pinterest");
    expect(analyticsChannelOf({})).toBe("unattributed");
  });

  it("maps ad connectors and lead sources to their platform's channel", () => {
    expect(["google_ads", "meta_ads", "tiktok_ads", "pinterest_ads", "microsoft_ads", "bing_ads", "pinterest"].map(adChannelOf)).toEqual(["google_ads", "meta_ads", "tiktok_ads", "pinterest_ads", "microsoft_ads", "other_paid", "other_paid"]);
    expect(["Instagram", "messenger", " WhatsApp ", "Facebook", "TikTok", "web form", "Gmail"].map(leadSourceChannel)).toEqual(["meta_ads", "meta_ads", "meta_ads", "meta_ads", "tiktok_ads", null, null]);
    expect(MARKETING_CHANNELS.filter((c) => c.paid).map((c) => [c.id, c.label, c.adSource ?? null])).toEqual([
      ["google_ads", "Google Ads", "google_ads"],
      ["meta_ads", "Meta Ads", "meta_ads"],
      ["tiktok_ads", "TikTok Ads", "tiktok_ads"],
      ["pinterest_ads", "Pinterest Ads", "pinterest_ads"],
      ["microsoft_ads", "Microsoft Ads", "microsoft_ads"],
      ["other_paid", "Other paid ads", null],
    ]);
    expect(MARKETING_CHANNELS.find((c) => c.id === "pinterest")).toEqual({ id: "pinterest", label: "Pinterest, unpaid", paid: false });
  });
});

describe("the report over eight weeks of spend, orders, analytics, email and leads", () => {
  const r = buildMarketingReturn(input());

  it("reads the periods as whole store days ending yesterday", () => {
    expect([r.last7.current.fromDay, r.last7.current.toDay, r.last7.previous.fromDay, r.last7.previous.toDay]).toEqual(["2026-12-12", "2026-12-18", "2026-12-05", "2026-12-11"]);
    expect([r.last28.current.fromDay, r.last28.current.toDay, r.last28.previous.fromDay, r.last28.previous.toDay]).toEqual(["2026-11-21", "2026-12-18", "2026-10-24", "2026-11-20"]);
    expect(r.last28.current.days).toBe(28);
    expect(r.last7.previous.days).toBe(7);
    expect(r.last7.current.label).toBe("last 7 days (2026-12-12 to 2026-12-18)");
    expect(r.last28.previous.label).toBe("the 28 days before (2026-10-24 to 2026-11-20)");
    expect(r.status).toBe("ok");
    expect(r.sources).toEqual({ ads: ["google_ads", "meta_ads", "tiktok_ads"], storefronts: ["shopify", "woocommerce"], analytics: ["google_analytics"], email: ["klaviyo"], leads: true });
  });

  it("works out Google Ads' spend, the orders the store traced to it and Google's own claim, apart", () => {
    const g = channel(r, "google_ads")!;
    // 28 days at $50; the last day's revision to $50 replaced its first report of $40.
    expect(g.spendCents).toBe(140_000);
    expect(g.clicks).toBe(28 * 40);
    // Eight orders at $500: $4,000 over $1,400 is 2.86x, $175 an order.
    expect(g.store).toEqual({ orders: 8, revenueCents: 400_000, roas: 2.86, costPerOrderCents: 17_500, smallSample: false });
    // Google reports half a conversion worth $200 a day: 14 for $5,600, 4.0x, $100 each.
    expect(g.platforms).toEqual([{ source: "google_ads", label: "Google Ads", conversions: 14, valueCents: 560_000, roas: 4, costPerConversionCents: 10_000 }]);
    // GA4's later version of 2026-12-10: 3 purchases for $1,500, 1.07x.
    expect(g.analytics).toEqual({ sessions: 40, purchases: 3, revenueCents: 150_000, roas: 1.07 });
    expect(g.leads).toBeNull();
    // The campaign: five orders tagged with its name, $2,500, 1.79x; the three with only a click ID aren't the campaign's.
    expect(g.campaigns).toHaveLength(1);
    expect(g.campaigns[0]).toEqual({
      source: "google_ads",
      campaignId: "google_ads:campaign:111",
      name: "Bridal Search",
      spendCents: 140_000,
      clicks: 1120,
      impressions: 28_000,
      platform: { conversions: 14, valueCents: 560_000, roas: 4, costPerConversionCents: 10_000 },
      store: { orders: 5, revenueCents: 250_000, roas: 1.79, costPerOrderCents: 28_000, smallSample: false },
    });
  });

  it("works out Meta Ads with the leads that came through Meta's apps and what each cost at most", () => {
    const m = channel(r, "meta_ads")!;
    // $30 a day for 28 days; six orders at $300 is $1,800, 2.14x, $140 an order.
    expect(m.spendCents).toBe(84_000);
    expect(m.store).toEqual({ orders: 6, revenueCents: 180_000, roas: 2.14, costPerOrderCents: 14_000, smallSample: false });
    expect(m.platforms).toEqual([{ source: "meta_ads", label: "Meta Ads", conversions: 28, valueCents: 420_000, roas: 5, costPerConversionCents: 3_000 }]);
    // Six Instagram leads, two won: 33%, and $840 over six leads is $140 a lead at most.
    expect(m.leads).toEqual({ sources: ["Instagram"], leads: 6, won: 2, winRate: 0.33, spendPerLeadCents: 14_000 });
    expect(m.campaigns[0]!.store.orders).toBe(6);
  });

  it("shows TikTok Ads spending with nothing traced and nothing claimed", () => {
    const t = channel(r, "tiktok_ads")!;
    // Ten days at $20; the row that didn't read is left out.
    expect(t.spendCents).toBe(20_000);
    expect(t.store).toEqual({ orders: 0, revenueCents: 0, roas: 0, costPerOrderCents: null, smallSample: true });
    expect(t.platforms).toEqual([{ source: "tiktok_ads", label: "TikTok Ads", conversions: 0, valueCents: 0, roas: 0, costPerConversionCents: null }]);
  });

  it("credits email and text from the store's orders and from what Klaviyo credits to the campaign sent in the period", () => {
    const e = channel(r, "email")!;
    expect(e.spendCents).toBeNull();
    // Three orders at $200, without spend so no return or cost per order.
    expect(e.store).toEqual({ orders: 3, revenueCents: 60_000, roas: null, costPerOrderCents: null, smallSample: true });
    // The later report of the email message: 3 conversions, $900.
    expect(e.platforms).toEqual([{ source: "klaviyo", label: "Klaviyo", conversions: 3, valueCents: 90_000, roas: null, costPerConversionCents: null }]);
    // Two orders carry the campaign's name as december-drop.
    expect(e.campaigns).toEqual([
      { source: "klaviyo", campaignId: "klaviyo:campaign:K1", name: "December Drop", spendCents: 0, clicks: 0, impressions: 0, platform: { conversions: 3, valueCents: 90_000, roas: null, costPerConversionCents: null }, store: { orders: 2, revenueCents: 40_000, roas: null, costPerOrderCents: null, smallSample: true } },
    ]);
    const s = channel(r, "sms")!;
    expect(s.store.orders).toBe(0);
    expect(s.platforms).toEqual([{ source: "klaviyo", label: "Klaviyo", conversions: 1, valueCents: 12_000, roas: null, costPerConversionCents: null }]);
  });

  it("lists the unpaid channels, direct visits and orders with no visit recorded, each order counted once", () => {
    const p = r.last28.current;
    expect(p.channels.map((c) => [c.channel, c.store.orders, c.store.revenueCents])).toEqual([
      ["google_ads", 8, 400_000],
      ["meta_ads", 6, 180_000],
      ["tiktok_ads", 0, 0],
      ["email", 3, 60_000],
      ["sms", 0, 0],
      ["organic_search", 2, 20_000],
      ["direct", 1, 15_000],
      ["unattributed", 2, 50_000],
    ]);
    expect(channel(r, "direct")!.analytics).toEqual({ sessions: 40, purchases: 1, revenueCents: 15_000, roas: null });
    // The store's orders add up to its online total; the in-store sale is no channel's.
    const sum = p.channels.reduce((n, c) => n + c.store.revenueCents, 0);
    expect(sum).toBe(p.totals.onlineRevenueCents);
  });

  it("totals the period from the store's own orders, never from the platforms' claims", () => {
    // Spend $1,400 + $840 + $200; 14 orders traced to ads for $5,800: 2.38x, $174.29 an order.
    expect(r.last28.current.totals).toEqual({
      spendCents: 244_000,
      onlineOrders: 22,
      onlineRevenueCents: 725_000,
      recordedOrders: 20,
      paidOrders: 14,
      paidRevenueCents: 580_000,
      paidRoas: 2.38,
      costPerPaidOrderCents: 17_429,
      leads: 9,
      leadsWon: 3,
    });
    // Each platform's claim apart: together they'd be $10,820, more than the $7,250 the store took.
    expect(r.last28.current.platformClaims).toEqual([
      { source: "google_ads", label: "Google Ads", valueCents: 560_000 },
      { source: "meta_ads", label: "Meta Ads", valueCents: 420_000 },
      { source: "klaviyo", label: "Klaviyo", valueCents: 102_000 },
    ]);
    expect(r.last28.current.leadSources).toEqual([
      { source: "Instagram", channel: "meta_ads", leads: 6, won: 2, winRate: 0.33, wonCents: 100_000 },
      // Three leads: too few for a win rate.
      { source: "web form", channel: null, leads: 3, won: 1, winRate: null, wonCents: 120_000 },
    ]);
  });

  it("works the last 7 days and the 7 before the same way", () => {
    // Spend 7 × ($50 + $30 + $20); Google's two click-ID orders and Meta's one: $1,300, 1.86x.
    expect(r.last7.current.totals).toMatchObject({ spendCents: 70_000, onlineOrders: 7, onlineRevenueCents: 200_000, recordedOrders: 6, paidOrders: 3, paidRevenueCents: 130_000, paidRoas: 1.86, costPerPaidOrderCents: 23_333 });
    // The 7 before: TikTok's first three days, Google's two orders and Meta's two.
    expect(r.last7.previous.totals).toMatchObject({ spendCents: 62_000, paidOrders: 4, paidRevenueCents: 160_000, paidRoas: 2.58 });
    expect(channel(r, "google_ads", "last7")!.store).toEqual({ orders: 2, revenueCents: 100_000, roas: 2.86, costPerOrderCents: 17_500, smallSample: true });
    // The email campaign was sent before the week, so the week's email figures are the store's alone.
    expect(channel(r, "email", "last7")!.platforms).toEqual([]);
  });

  it("compares with the 28 days before: Meta's return fell by more than half", () => {
    expect(channel(r, "meta_ads", "last28", "previous")!.store).toEqual({ orders: 10, revenueCents: 400_000, roas: 4.76, costPerOrderCents: 8_400, smallSample: false });
    expect(channel(r, "tiktok_ads", "last28", "previous")).toBeUndefined();
    expect(r.last28.previous.totals.onlineOrders).toBe(18);
  });

  it("calls out the best and lowest return, spend with no sales, a sharp fall and overlapping claims", () => {
    expect(r.callouts.best).toEqual({ channel: "google_ads", label: "Google Ads", roas: 2.86, orders: 8, spendCents: 140_000 });
    expect(r.callouts.worst).toEqual({ channel: "meta_ads", label: "Meta Ads", roas: 2.14, orders: 6, spendCents: 84_000 });
    expect(r.callouts.spendWithoutSales).toEqual([{ channel: "tiktok_ads", label: "TikTok Ads", campaign: null, spendCents: 20_000, platformConversions: 0 }]);
    // (2.14 - 4.76) / 4.76 is 55% lower.
    expect(r.callouts.sharpDrops).toEqual([{ channel: "meta_ads", label: "Meta Ads", roas: 2.14, previousRoas: 4.76, change: -0.55 }]);
    expect(r.callouts.claimsOverlap).toBe(true);
    expect(r.callouts.text).toEqual([
      "Best return: Google Ads, 2.9x on $1,400.00 (8 orders the store traced to it).",
      "Lowest return: Meta Ads, 2.1x on $840.00 (6 orders).",
      "Spend with no sales: TikTok Ads spent $200.00 with no order the store can trace to it.",
      "Return fell sharply: Meta Ads, 2.1x against 4.8x in the 28 days before (55% lower).",
      "The platforms' own claims overlap: Google Ads claims $5,600.00, Meta Ads claims $4,200.00, Klaviyo claims $1,020.00, against $7,250.00 the store took online in all. Each counts sales another counts too, so they aren't added up.",
    ]);
  });

  it("finds TikTok's ten days of spend in a row with no order traced to it", () => {
    expect(r.noSales).toEqual([
      { channel: "tiktok_ads", label: "TikTok Ads", days: 10, fromDay: "2026-12-09", toDay: "2026-12-18", spendCents: 20_000, platformConversions: 0, platformValueCents: 0, eventIds: expect.any(Array) },
    ]);
    expect(r.noSales[0]!.eventIds).toHaveLength(10);
    expect(r.settings).toEqual({ noSalesDays: MARKETING_NO_SALES_DAYS, minOrders: MARKETING_MIN_ORDERS, minSpendCents: MARKETING_MIN_SPEND_CENTS, dropShare: 0.5, lookbackDays: MARKETING_LOOKBACK_DAYS });
  });

  it("says what is missing or partial, and how well orders record their visit", () => {
    // 38 of the 40 online orders in the 56 days record their visit.
    expect(r.attributionCoverage).toBe(0.95);
    expect(r.missing).toEqual([
      "Orders from woocommerce don't say where their visit came from and are listed as no visit recorded.",
      "1 record couldn't be read (raw data cleared, or not in the expected shape) and is left out.",
    ]);
    expect(Object.keys(r.basis)).toEqual(["store", "platform", "analytics", "leads"]);
    expect(r.basis.platform).toContain("never added up");
    expect(r.notes.join(" ")).toContain("never changes a campaign, a budget or a bid");
  });

  it("writes it in plain words, store-observed beside platform-reported", () => {
    const lines = r.text.split("\n");
    expect(lines[0]).toBe("Marketing return, last 28 days (2026-11-21 to 2026-12-18, whole days to yesterday):");
    expect(lines[1]).toBe(
      "Ad spend $2,440.00 (Google Ads $1,400.00, Meta Ads $840.00, TikTok Ads $200.00). Online orders the store traced to those ads: 14 orders for $5,800.00, 2.4x what was spent. Online in all: 22 orders for $7,250.00, 20 of them with the visit recorded.",
    );
    expect(lines).toContain(
      "Google Ads: $1,400.00 spent; the store traced 8 orders for $4,000.00 (2.9x, $175.00 an order); Google Ads reports 14 conversions worth $5,600.00 (4.0x); Google Analytics shows 3 purchases for $1,500.00.",
    );
    expect(lines).toContain(
      "Meta Ads: $840.00 spent; the store traced 6 orders for $1,800.00 (2.1x, $140.00 an order); Meta Ads reports 28 conversions worth $4,200.00 (5.0x); 6 leads through Instagram (2 won, $140.00 of spend a lead at most).",
    );
    expect(lines).toContain("TikTok Ads: $200.00 spent; the store traced no orders to it; TikTok Ads reports 0 conversions worth $0.00 (0.0x).");
    expect(lines).toContain("Email: the store traced 3 orders for $600.00; Klaviyo credits 3 conversions worth $900.00.");
    expect(lines).toContain("Text messages: no orders; Klaviyo credits 1 conversion worth $120.00.");
    expect(lines).toContain("Against the 28 days before, return the store traced: Google Ads 2.9x from 2.9x; Meta Ads 2.1x from 4.8x.");
    expect(lines).toContain("Leads by where they came in: Instagram 6 (2 won, 33%), web form 3 (1 won).");
    expect(lines.some((l) => l.startsWith("TikTok Ads has spent $200.00 over the last 10 days (2026-12-09 to 2026-12-18)"))).toBe(true);
    expect(lines).toContain(
      "Last 7 days: Ad spend $700.00 (Google Ads $350.00, Meta Ads $210.00, TikTok Ads $140.00). Online orders the store traced to those ads: 3 orders for $1,300.00, 1.9x what was spent. Online in all: 7 orders for $2,000.00, 6 of them with the visit recorded.",
    );
  });

  it("marks a small sample in words", () => {
    const small = buildMarketingReturn(input({ sales: read([sale("2026-12-15", 50_000, GOOGLE)]) }));
    const g = channel(small, "google_ads")!;
    expect(g.store).toEqual({ orders: 1, revenueCents: 50_000, roas: 0.36, costPerOrderCents: 140_000, smallSample: true });
    expect(small.text).toContain("the store traced 1 order for $500.00 (0.4x, $1,400.00 an order; only 1 order, too few to judge)");
    expect(small.callouts.best).toBeNull();
    expect(small.callouts.text[0]).toBe(`No paid channel has both ${"$100.00"} of spend and 5 orders traced to it in these 28 days, so none is named best or worst yet.`);
  });

  it("doesn't rank one channel against nothing", () => {
    const one = buildMarketingReturn(input({ ads: read(fixtureAds().filter((e) => e.source === "google_ads")) }));
    expect(one.callouts.best).toBeNull();
    expect(one.callouts.worst).toBeNull();
    expect(one.callouts.text[0]).toBe("Only Google Ads has enough spend and orders to judge ($100.00 and 5 orders), so there is nothing to rank it against yet.");
  });

  it("names a campaign that spent with nothing traced and nothing claimed, in a channel that otherwise sells", () => {
    const extra = days("2026-11-21", "2026-12-18").map((d) => adDay("google_ads", "444", "Brand Test", d, 1000, 0, 0));
    const r2 = buildMarketingReturn(input({ ads: read([...fixtureAds(), ...extra]) }));
    expect(r2.callouts.spendWithoutSales).toContainEqual({ channel: "google_ads", label: "Google Ads", campaign: "Brand Test", spendCents: 28_000, platformConversions: 0 });
    expect(r2.callouts.text).toContain('Spend with no sales: Google Ads campaign "Brand Test" spent $280.00 with no order traced to it and none reported by Google Ads.');
    // A campaign under the spend floor isn't named.
    const tiny = days("2026-12-01", "2026-12-02").map((d) => adDay("google_ads", "555", "Tiny", d, 1000, 0, 0));
    expect(buildMarketingReturn(input({ ads: read([...fixtureAds(), ...tiny]) })).callouts.spendWithoutSales.map((s) => s.campaign)).toEqual([null]);
  });

  it("says when a platform claims conversions the store's orders don't show", () => {
    const claimed = days("2026-11-21", "2026-12-18").map((d) => adDay("tiktok_ads", "333", "Gift Ideas", d, 1000, 1, 5000));
    const r2 = buildMarketingReturn(input({ ads: read([...fixtureAds().filter((e) => e.source !== "tiktok_ads"), ...claimed]) }));
    expect(r2.callouts.text).toContain("Spend with no sales: TikTok Ads spent $280.00 with no order the store can trace to it. TikTok Ads itself reports 28 conversions, which the store's orders don't show.");
    expect(r2.noSales[0]).toMatchObject({ channel: "tiktok_ads", days: 28, platformConversions: 28, platformValueCents: 140_000 });
    expect(r2.text).toContain("TikTok Ads itself reports 28 conversions in those days.");
  });

  it("raises a run once it is as long as MARKETING_NO_SALES_DAYS, and takes the setting", () => {
    expect(buildMarketingReturn(input({ settings: { timeZone: TZ, noSalesDays: 10 } })).noSales.map((n) => n.channel)).toEqual(["tiktok_ads"]);
    expect(buildMarketingReturn(input({ settings: { timeZone: TZ, noSalesDays: 11 } })).noSales).toEqual([]);
    // Two days: Google's last order was on 2026-12-16, so 2026-12-17 and 2026-12-18 ran dry.
    expect(buildMarketingReturn(input({ settings: { timeZone: TZ, noSalesDays: 2 } })).noSales.map((n) => [n.channel, n.days])).toEqual([
      ["google_ads", 2],
      ["tiktok_ads", 10],
    ]);
    expect(() => buildMarketingReturn(input({ settings: { timeZone: TZ, noSalesDays: 0 } }))).toThrow("noSalesDays must be a whole number from 1 to 56");
    expect(() => buildMarketingReturn(input({ settings: { timeZone: TZ, noSalesDays: 57 } }))).toThrow(RangeError);
    expect(() => buildMarketingReturn(input({ settings: { timeZone: TZ, noSalesDays: 2.5 } }))).toThrow(RangeError);
    expect(() => buildMarketingReturn(input({ generatedAt: "not a time" }))).toThrow("generatedAt must be a time");
  });

  it("raises no run when no order records its visit, since none could be traced", () => {
    const blind = buildMarketingReturn(input({ sales: read(fixtureSales().map((e) => ({ ...e, payload: { ...e.payload, attribution: undefined } }))) }));
    expect(blind.noSales).toEqual([]);
    expect(blind.attributionCoverage).toBe(0);
    expect(blind.missing[0]).toBe("None of the 40 online orders says where its visit came from, so no order can be traced to a channel: Shopify and WooCommerce record it; other storefronts don't give it.");
    expect(blind.callouts.spendWithoutSales.map((s) => s.channel)).toEqual(["google_ads", "meta_ads", "tiktok_ads"]);
  });

  it("says when fewer than half of the orders record their visit", () => {
    const some = [sale("2026-12-10", 10_000, GOOGLE), sale("2026-12-11", 10_000, null), sale("2026-12-12", 10_000, null)];
    const r2 = buildMarketingReturn(input({ sales: read(some) }));
    expect(r2.attributionCoverage).toBe(0.33);
    expect(r2.missing[0]).toBe("Only 33% of online orders say where their visit came from, so the orders traced to each channel are a floor.");
  });

  it("says when analytics or the lead desk aren't there, a read was cut off, GA4 withheld rows or currencies differ", () => {
    const withheld = stored("analytics.traffic_reported", "google_analytics", "2026-12-10T00:00:00.000Z", { propertyId: "ga4:property:1", day: "2026-12-10", channel: "Direct", source: "(direct)", medium: "(none)", sessions: 1, purchases: 0, revenueCents: 0, thresholded: true });
    const euro = { ...adDay("meta_ads", "999", "Euro", "2026-12-10", 1000, 0, 0) };
    euro.payload = { ...euro.payload, currency: "EUR" };
    const bare = { ...input(), analytics: read([withheld]), ads: { events: [...fixtureAds(), euro], truncated: true } };
    delete (bare as Partial<MarketingInput>).leads;
    const r2 = buildMarketingReturn(bare);
    expect(r2.sources.leads).toBe(false);
    expect(r2.last28.current.leadSources).toBeNull();
    expect(r2.last28.current.totals.leads).toBeNull();
    expect(channel(r2, "meta_ads")!.leads).toBeNull();
    expect(r2.missing).toEqual([
      "Orders from woocommerce don't say where their visit came from and are listed as no visit recorded.",
      "The lead desk isn't set up, so leads aren't counted by where they came in.",
      "More than 50000 records of one kind were in the period; only the first were read, so the figures are a floor.",
      "1 record couldn't be read (raw data cleared, or not in the expected shape) and is left out.",
      "Google Analytics withheld some rows to protect small groups of visitors, so its figures are a floor.",
      "Ad accounts report in more than one currency (EUR, USD); figures are added as given, without converting.",
    ]);
    const noGa = buildMarketingReturn(input({ analytics: read([]) }));
    expect(noGa.missing).toContain("Google Analytics isn't connected, so there is no analytics view beside the store's own figures.");
    expect(noGa.missing.some((x) => x.startsWith("No email tool"))).toBe(false);
    expect(channel(noGa, "google_ads")!.analytics).toBeNull();
  });

  it("counts cleared and unreadable records as left out, never guessed at", () => {
    const cleared = stored("sale.completed", "shopify", "2026-12-10T15:00:00.000Z", { saleId: "shopify:order:1", channel: "online", totalCents: 100 }, { cleared: true });
    const noTotal = stored("sale.completed", "shopify", "2026-12-10T15:00:00.000Z", { saleId: "shopify:order:2", channel: "online" });
    const twice = sale("2026-12-11", 10_000, GOOGLE);
    const again = { ...twice, id: `${twice.id}_again` };
    const r2 = buildMarketingReturn(input({ sales: read([cleared, noTotal, twice, again]), analytics: read([stored("analytics.traffic_reported", "google_analytics", "2026-12-10T00:00:00.000Z", { day: "12/10/2026" })]), email: read([stored("marketing.campaign_metrics_reported", "mailchimp", "2026-12-10T00:00:00.000Z", { channel: "email" })]) }));
    // The same order seen twice counts once.
    expect(r2.last28.current.totals.onlineOrders).toBe(1);
    // Two sales, the GA4 row, the email row and TikTok's row.
    expect(r2.missing).toContain("5 records couldn't be read (raw data cleared, or not in the expected shape) and are left out.");
  });

  it("dates Mailchimp campaigns by their report's send time when no send was recorded, and leaves an undated one out", () => {
    const mc = [
      stored("marketing.campaign_metrics_reported", "mailchimp", "2026-12-08T14:00:00.000Z", { campaignId: "mailchimp:campaign:abc", channel: "email", from: "2026-12-08T14:00:00.000Z", conversions: 2, revenueCents: 30_000 }),
      stored("marketing.campaign_metrics_reported", "mailchimp", "2026-12-08T14:00:00.000Z", { campaignId: "mailchimp:campaign:undated", channel: "email", conversions: 9, revenueCents: 99_000 }),
      stored("marketing.campaign_metrics_reported", "mailchimp", "2026-12-08T14:00:00.000Z", { campaignId: "mailchimp:campaign:push", channel: "push", from: "2026-12-08T14:00:00.000Z", conversions: 1, revenueCents: 1_000 }),
    ];
    const r2 = buildMarketingReturn(input({ email: read(mc) }));
    expect(channel(r2, "email")!.platforms).toEqual([{ source: "mailchimp", label: "Mailchimp", conversions: 2, valueCents: 30_000, roas: null, costPerConversionCents: null }]);
    expect(channel(r2, "email")!.campaigns[0]).toMatchObject({ campaignId: "mailchimp:campaign:abc", name: null });
    expect(r2.missing).toContain("2 records couldn't be read (raw data cleared, or not in the expected shape) and are left out.");
  });

  it("reads a campaign name off a later day when the first has none, and matches a tag that is the campaign's number", () => {
    const unnamed = { ...adDay("google_ads", "777", "", "2026-12-10", 20_000, 0, 0) };
    unnamed.payload = { ...unnamed.payload, campaignName: undefined };
    const named = adDay("google_ads", "777", "Rings", "2026-12-11", 20_000, 0, 0);
    const order = sale("2026-12-11", 40_000, { ...GOOGLE, utmCampaign: "777" });
    const r2 = buildMarketingReturn(input({ ads: read([unnamed, named]), sales: read([order]) }));
    expect(channel(r2, "google_ads")!.campaigns[0]).toMatchObject({ name: "Rings", spendCents: 40_000, store: { orders: 1, revenueCents: 40_000 } });
  });
});

describe("with little or nothing to go on", () => {
  it("says there is nothing yet, and the brief leaves it out", () => {
    const r = buildMarketingReturn(input({ ads: read([]), sales: read([]), analytics: read([]), email: read([]), leads: [] }));
    expect(r.status).toBe("no_data");
    expect(r.attributionCoverage).toBeNull();
    expect(r.text.split("\n")).toEqual([
      "Marketing return: nothing to go on yet.",
      "No ad platform has reported spend for the last 56 days: connect Google Ads, Meta Ads, TikTok Ads, Pinterest Ads or Microsoft Advertising to see what ads return.",
      "No online orders in the last 56 days, so the store has no sales of its own to trace to a channel.",
      "Google Analytics isn't connected, so there is no analytics view beside the store's own figures.",
      "No email tool (Klaviyo, Mailchimp) has reported campaign revenue, so email and text show only the orders the store traced to them.",
    ]);
    expect(briefMarketingReturn(r, "2026-12-21", STORE_HOURS)).toBeNull();
    expect(marketingFacts(r)).toEqual([]);
    expect(marketingAnswerText(r)).toBe(r.text);
    expect(r.callouts.text).toEqual([]);
  });

  it("reports orders by channel without ad spend", () => {
    const r = buildMarketingReturn(input({ ads: read([]), email: read([]) }));
    expect(r.status).toBe("no_spend");
    expect(r.last28.current.totals.spendCents).toBe(0);
    expect(r.last28.current.totals.paidRoas).toBeNull();
    expect(r.last28.current.totals.costPerPaidOrderCents).toBeNull();
    expect(r.text).toContain("No ad spend reported. Online in all: 22 orders for $7,250.00, 20 of them with the visit recorded.");
    expect(r.noSales).toEqual([]);
    // Orders traced to Google with no spend reported for it: counted, with no return.
    expect(channel(r, "google_ads")!.store).toMatchObject({ orders: 8, roas: null, costPerOrderCents: null });
    expect(marketingLine(r)).toBe("Marketing, last 7 days: no ad spend reported; 7 online orders, 6 with the visit recorded.");
  });

  it("reports email alone", () => {
    const r = buildMarketingReturn(input({ ads: read([]), sales: read([]), analytics: read([]) }));
    expect(r.status).toBe("no_spend");
    expect(r.last28.current.totals.onlineOrders).toBe(0);
    expect(r.text).toContain("No ad spend reported. No online orders.");
  });

  it("keeps rows from outside the 56 days out", () => {
    const old = [adDay("google_ads", "111", "Bridal Search", "2026-10-23", 99_999, 0, 0), adDay("google_ads", "111", "Bridal Search", "2026-12-19", 99_999, 0, 0), sale("2026-10-23", 99_999, GOOGLE), sale("2026-12-19", 99_999, META)];
    const r = buildMarketingReturn(input({ ads: read(old), sales: read(old.filter((e) => e.type === "sale.completed")) }));
    expect(r.sources.ads).toEqual([]);
    expect(r.last28.current.totals.onlineOrders + r.last28.previous.totals.onlineOrders).toBe(0);
  });
});

describe("the brief, ask and dashboards", () => {
  const r = buildMarketingReturn(input());

  it("is weekly on the store's first open day of the week, one line otherwise", () => {
    // Monday 2026-12-21 is the store's first open day; Tuesday isn't.
    const weekly = briefMarketingReturn(r, "2026-12-21", STORE_HOURS)!;
    expect(weekly.weekly).toBe(true);
    expect(weekly.text).toBe(marketingWeekly(r));
    expect(weekly.text.split("\n")[0]).toBe(
      "Last 7 days (2026-12-12 to 2026-12-18): Ad spend $700.00 (Google Ads $350.00, Meta Ads $210.00, TikTok Ads $140.00). Online orders the store traced to those ads: 3 orders for $1,300.00, 1.9x what was spent. Online in all: 7 orders for $2,000.00, 6 of them with the visit recorded.",
    );
    expect(weekly.text).toContain("The 7 days before: Ad spend $620.00");
    expect(weekly.text).toContain("Best return: Google Ads");
    expect(weekly.text).toContain("KaratOS changes no spend: pausing or adjusting it is done in TikTok Ads.");
    expect(weekly.last7).toEqual(r.last7.current.totals);
    expect(weekly.last28).toEqual(r.last28.current.totals);
    expect(weekly.noSales).toEqual(r.noSales);
    const daily = briefMarketingReturn(r, "2026-12-22", STORE_HOURS)!;
    expect(daily.weekly).toBe(false);
    expect(daily.text).toBe("Marketing, last 7 days: $700.00 on ads, 3 orders traced to them for $1,300.00 (1.9x). TikTok Ads has spent $200.00 over 10 days with no order traced to it.");
  });

  it("says when the week before had nothing to compare with, and when the week's ads brought no order", () => {
    const quiet = buildMarketingReturn(input({ ads: read(fixtureAds().filter((e) => (e.payload.day as string) >= "2026-12-12")), sales: read([]) }));
    expect(marketingWeekly(quiet)).toContain("The 7 days before: nothing to compare with.");
    expect(marketingLine(quiet)).toBe("Marketing, last 7 days: $700.00 on ads, no orders traced to them.");
    expect(quiet.text).toContain("Online orders the store traced to those ads: none.");
  });

  it("goes in the daily brief under its own heading", () => {
    const weekly = briefMarketingReturn(r, "2026-12-21", STORE_HOURS)!;
    const brief = buildDailyBrief({ organizationId: ORG, date: "2026-12-21", timeZone: TZ, generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], marketing: weekly });
    expect(brief.marketing).toEqual(weekly);
    expect(brief.hasData).toBe(true);
    expect(brief.text).toContain(`\nMarketing return, weekly\n${weekly.text}`);
    const daily = briefMarketingReturn(r, "2026-12-22", STORE_HOURS)!;
    expect(buildDailyBrief({ organizationId: ORG, date: "2026-12-22", timeZone: TZ, generatedAt: NOW, day: { events: [], truncated: false }, lastWeek: { events: [], truncated: false }, lastSaleBefore: null, recommendations: [], feedback: [], marketing: daily }).text).toContain(`\nMarketing return\n${daily.text}`);
  });

  it("routes questions about ads and marketing to it, but not one about an ad connector syncing", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    for (const q of ["Is our advertising working?", "Which ads bring sales?", "What's our ROAS on Meta?", "How did the holiday campaign do?", "cost per lead from Instagram ads", "Are our Google ads worth it this month?", "How is marketing doing?", "Which UTMs convert?"]) {
      expect(routeQuestion(q, clock), q).toMatchObject({ kind: "intent", intent: "marketing_return" });
    }
    expect(routeQuestion("Is Google Ads syncing?", clock)).toMatchObject({ intent: "sync_health" });
    expect(routeQuestion("How do I connect Google Ads?", clock)).toMatchObject({ intent: "docs" });
    expect(routeQuestion("What sold yesterday?", clock)).toMatchObject({ intent: "sales" });
    expect(routeQuestion("What leads are waiting?", clock)).toMatchObject({ intent: "leads" });
    expect(asksMarketingReturn("we need to add a ring")).toBe(false);
    expect(asksMarketingReturn("roas")).toBe(true);
    expect(asksMarketingReturn("Return on ad spend?")).toBe(true);
    expect(asksMarketingReturn("x".repeat(2_000) + " ads")).toBe(false);
    expect(ASK_QUESTIONS.find((q) => q.intent === "marketing_return")!.example).toBe("Is our advertising working?");
  });

  it("answers from the report with its figures cited, and says a period doesn't narrow it", () => {
    const clock = { now: new Date(NOW), timeZone: TZ };
    const route = routeQuestion("Is our advertising working?", clock);
    const answer = answerQuestion("Is our advertising working?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, marketing: r });
    expect(answer.status).toBe("answered");
    expect(answer.marketing).toBe(r);
    expect(answer.facts.map((f) => [f.label, f.value, f.unit])).toEqual([
      ["ad spend, last 28 days", 244_000, "cents"],
      ["online orders traced to ads, last 28 days", 14, "count"],
      ["revenue from orders traced to ads, last 28 days", 580_000, "cents"],
    ]);
    expect(answer.facts[0]!.citation.systems).toEqual(["google_ads", "google_analytics", "klaviyo", "meta_ads", "shopify", "tiktok_ads", "woocommerce"]);
    expect(answer.text.startsWith(r.text)).toBe(true);
    expect(answer.text).toContain("\nBased on [events ");
    const routed = routeQuestion("which ads brought sales last week", clock);
    const withPeriod = answerQuestion("which ads brought sales last week", routed, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, marketing: r });
    expect(withPeriod.notes[0]).toMatch(/^Marketing return covers the last 7 and 28 whole days against the period before each; the period asked about \(last week/);
    expect(withPeriod.text.endsWith(withPeriod.notes[0]!)).toBe(true);
    const none = answerQuestion("Is our advertising working?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW });
    expect(none.status).toBe("no_data");
    expect(none.marketing).toBeUndefined();
    expect(none.text).toContain("Nothing has synced for that yet");
    const empty = buildMarketingReturn(input({ ads: read([]), sales: read([]), analytics: read([]), email: read([]) }));
    expect(answerQuestion("Is our advertising working?", route, { organizationId: ORG, timeZone: TZ, generatedAt: NOW, marketing: empty })).toMatchObject({ status: "no_data", marketing: empty });
  });

  it("reads back far enough for the account's own calendar", () => {
    expect(marketingWindow(new Date(NOW), TZ)).toEqual({ from: "2026-10-23T04:00:00.000Z", to: "2026-12-21T05:00:00.000Z" });
  });

  it("works out the callouts alone from a comparison", () => {
    expect(marketingCallouts(r.last28)).toEqual(r.callouts);
  });
});

describe("dry spells of ad spend, for threshold calibration", () => {
  it("counts runs of spend days with no traced order, ended by an order or by a day without spend", () => {
    // Google: orders on 11-22, 11-25, 11-29, 12-02, 12-06, 12-10, 12-15, 12-16, and spend every day.
    const runs = noSalesRunLengths(fixtureAds(), fixtureSales(), TZ, "2026-11-21", "2026-12-18").filter((r) => r.channel === "google_ads");
    expect(runs).toEqual([
      { channel: "google_ads", days: 1, ended: true },
      { channel: "google_ads", days: 2, ended: true },
      { channel: "google_ads", days: 3, ended: true },
      { channel: "google_ads", days: 2, ended: true },
      { channel: "google_ads", days: 3, ended: true },
      { channel: "google_ads", days: 3, ended: true },
      { channel: "google_ads", days: 4, ended: true },
      { channel: "google_ads", days: 2, ended: false },
    ]);
    // TikTok spends from 12-09 and never sells; a day without spend ends a run too.
    const gap = [adDay("tiktok_ads", "1", "a", "2026-12-01", 100, 0, 0), adDay("tiktok_ads", "1", "a", "2026-12-02", 100, 0, 0), adDay("tiktok_ads", "1", "a", "2026-12-04", 100, 0, 0)];
    expect(noSalesRunLengths(gap, fixtureSales(), TZ, "2026-12-01", "2026-12-04")).toEqual([
      { channel: "tiktok_ads", days: 2, ended: false },
      { channel: "tiktok_ads", days: 1, ended: false },
    ]);
    expect(noSalesRunLengths(fixtureAds(), [], TZ, "2026-11-21", "2026-12-18")).toEqual([]);
    expect(noSalesRunLengths([adDay("google_ads", "1", "a", "2026-12-01", 0, 0, 0)], fixtureSales(), TZ, "2026-12-01", "2026-12-04")).toEqual([]);
  });
});

describe("dashboard measures for ad spend and what the platforms claim", () => {
  const clock = { now: new Date(NOW), timeZone: TZ };

  it("are understood from a question", () => {
    const spend = parseViewQuestion("Ad spend by system last week", clock);
    expect(spend).toMatchObject({ status: "built", spec: { measures: ["ad_spend"], dimension: "system" } });
    expect(parseViewQuestion("ad sales by day this month", clock)).toMatchObject({ status: "built", spec: { measures: ["ad_reported_sales"], grain: "day" } });
    expect(parseViewQuestion("marketing spend and conversion value last 30 days", clock)).toMatchObject({ status: "built", spec: { measures: ["ad_spend", "ad_reported_sales"] } });
  });

  it("count each campaign's day once, at its latest version, in the store day of its name", () => {
    const spec = validateViewSpec({ version: 1, title: "Ads", measures: ["ad_spend", "ad_reported_sales"], period: { kind: "relative", name: "last_week" }, grain: "day", dimension: "system", chart: "table" });
    expect(spec.ok).toBe(true);
    const view = (spec as { ok: true; spec: ViewSpec }).spec;
    const period = resolveViewPeriod(view.period, clock) as AskPeriod;
    expect([period.fromDay, period.toDay]).toEqual(["2026-12-07", "2026-12-13"]);
    // The read reaches a day either side, since the rows are dated at midnight UTC of the account's day.
    expect(viewReads(view, period)[0]).toMatchObject({ from: "2026-12-06T05:00:00.000Z", to: "2026-12-15T05:00:00.000Z" });
    const unreadable = stored("ads.campaign_reported", "tiktok_ads", "2026-12-10T00:00:00.000Z", { accountId: "tiktok_ads:account:1", problems: ["row has no day that reads"] });
    const noCost = { ...adDay("meta_ads", "9", "x", "2026-12-08", 0, 0, 0) };
    noCost.payload = { ...noCost.payload, costCents: undefined };
    const events = [...fixtureAds(), unreadable, noCost];
    const read_ = { events, truncated: false };
    const result = evaluateView(view, period, { timeZone: TZ, generatedAt: NOW, events: { ad_spend: read_, ad_reported_sales: read_ } });
    // Seven days of Google at $50 and Meta at $30; TikTok on 12-09 to 12-13 at $20.
    expect(result.totals).toEqual({ ad_spend: 7 * 5000 + 7 * 3000 + 5 * 2000, ad_reported_sales: 7 * 20000 + 7 * 15000 });
    // Monday 2026-12-07's row is dated 2026-12-07T00:00Z, which is still 2026-12-06 in New York: it counts on the 7th.
    const monday = result.rows.filter((row) => row.bucket === "2026-12-07");
    expect(monday.map((row) => [row.key, row.values.ad_spend])).toEqual([
      ["google_ads", 5000],
      ["meta_ads", 3000],
      ["tiktok_ads", 0],
    ]);
    // For each of the two measures: the two TikTok rows that didn't read and the Meta row without a cost.
    expect(result.uncounted).toBe(6);
    // The revision of 2026-12-18 is outside last week, so it doesn't change these figures; this week's view counts it once at $50.
    const thisWeek = { ...period, fromDay: "2026-12-14", toDay: "2026-12-20" };
    const now = evaluateView({ ...view, dimension: undefined as never, grain: "total" }, thisWeek, { timeZone: TZ, generatedAt: NOW, events: { ad_spend: read_, ad_reported_sales: read_ } });
    expect(now.totals.ad_spend).toBe(5 * 5000 + 5 * 3000 + 5 * 2000);
  });
});

describe("edges the hand-built store doesn't reach", () => {
  const bare = (ads: ReturnType<typeof fixtureAds>, sales: ReturnType<typeof fixtureSales>, leads: MarketingInput["leads"] = []) =>
    buildMarketingReturn(input({ ads: read(ads), sales: read(sales), analytics: read([]), email: read([]), leads }));

  it("counts an ad row whose day doesn't read as unreadable, not as spend", () => {
    const bad = adDay("google_ads", "111", "Bridal Search", "2026-12-10", 9_999, 0, 0);
    const r = bare([adDay("google_ads", "111", "Bridal Search", "2026-12-10", 5000, 0, 0), { ...bad, id: "ev_bad_day", payload: { ...bad.payload, day: "2026-12-1" } }], [sale("2026-12-10", 10_000, GOOGLE)]);
    expect(channel(r, "google_ads")!.spendCents).toBe(5000);
    expect(r.missing).toContain("1 record couldn't be read (raw data cleared, or not in the expected shape) and is left out.");
  });

  it("doesn't count an order with only the storefront's source name as one that records its visit", () => {
    const ads = days("2026-12-01", "2026-12-18").map((d) => adDay("google_ads", "111", "Bridal Search", d, 5000, 0, 0));
    const r = bare(ads, [sale("2026-12-10", 10_000, { sourceName: "web" }), sale("2026-12-11", 10_000, { sourceName: "typein" })]);
    expect(r.last28.current.totals.recordedOrders).toBe(1);
    expect(channel(r, "unattributed")!.store.orders).toBe(1);
    expect(channel(r, "direct")!.store.orders).toBe(1);
    // With no order that says where it came from, no channel can go without one traced to it.
    expect(bare(ads, [sale("2026-12-10", 10_000, { sourceName: "web" })]).noSales).toEqual([]);
  });

  it("counts orders from a paid channel without a spend connector apart from the paid totals", () => {
    const ads = days("2026-12-01", "2026-12-18").map((d) => adDay("google_ads", "111", "Bridal Search", d, 5000, 0, 0));
    const r = bare(ads, [
      sale("2026-12-10", 10_000, GOOGLE),
      sale("2026-12-11", 30_000, { clickId: "epik", landingPath: "/" }),
      sale("2026-12-12", 20_000, { clickId: "msclkid", landingPath: "/" }),
      sale("2026-12-13", 15_000, { clickId: "twclid", landingPath: "/" }),
      sale("2026-12-14", 5_000, { referrerHost: "pinterest.com", landingPath: "/" }),
    ]);
    // Pinterest Ads and Microsoft Ads are paid, but with neither connected no spend is reported, so their orders aren't in the store's return on spend.
    expect(channel(r, "pinterest_ads")!).toMatchObject({ paid: true, spendCents: null, store: { orders: 1, revenueCents: 30_000, roas: null, costPerOrderCents: null } });
    expect(channel(r, "microsoft_ads")!).toMatchObject({ paid: true, spendCents: null, store: { orders: 1, revenueCents: 20_000, roas: null } });
    expect(channel(r, "other_paid")!).toMatchObject({ paid: true, spendCents: null, store: { orders: 1, revenueCents: 15_000, roas: null } });
    expect(channel(r, "pinterest")!).toMatchObject({ paid: false, spendCents: null, store: { orders: 1, revenueCents: 5_000 } });
    expect(r.last28.current.totals).toMatchObject({ paidOrders: 1, paidRevenueCents: 10_000 });
  });

  it("sets Pinterest Ads and Microsoft Ads spend against the orders their click IDs and paid tags trace to them", () => {
    // Last 28 days, 2026-11-21 to 2026-12-18. Pinterest Ads "Bridal boards" spends $30 a day and claims half a checkout
    // worth $40 a day; Microsoft Ads "Brand terms" spends $20 a day and claims nothing.
    const period = days("2026-11-21", "2026-12-18");
    const ads = [...period.map((d) => adDay("pinterest_ads", "626736533506", "Bridal boards", d, 3000, 0.5, 4000)), ...period.map((d) => adDay("microsoft_ads", "804000001", "Brand terms", d, 2000, 0, 0))];
    const epik = (utmCampaign?: string) => ({ clickId: "epik", landingPath: "/collections/bridal", ...(utmCampaign ? { utmSource: "pinterest", utmMedium: "paid", utmCampaign } : {}) });
    const sales = [
      // Six Pinterest Ads orders of $250, three tagged with the campaign; the last on 2026-12-17.
      ...["2026-11-22", "2026-11-28", "2026-12-03"].map((d) => sale(d, 25_000, epik("bridal-boards"))),
      ...["2026-12-08", "2026-12-12", "2026-12-17"].map((d) => sale(d, 25_000, epik())),
      // Two Microsoft Ads orders of $400: one by its click ID, one by a paid Bing tag; none after 2026-12-05.
      sale("2026-12-01", 40_000, { clickId: "msclkid", landingPath: "/" }),
      sale("2026-12-05", 40_000, { utmSource: "bing", utmMedium: "cpc", landingPath: "/" }),
      // An unpaid Pinterest visit stays apart from the ads.
      sale("2026-12-06", 9_000, { referrerHost: "pinterest.com", landingPath: "/" }),
    ];
    const r = bare(ads, sales);
    const pin = channel(r, "pinterest_ads")!;
    // $30 x 28 = $840 spend; 6 x $250 = $1,500 traced: ROAS 1500/840 = 1.79, cost per order 84000/6 = 14000.
    expect([pin.label, pin.paid, pin.spendCents, pin.clicks]).toEqual(["Pinterest Ads", true, 84_000, 28 * 40]);
    expect(pin.store).toEqual({ orders: 6, revenueCents: 150_000, roas: 1.79, costPerOrderCents: 14_000, smallSample: false });
    // Pinterest's own claim: 14 checkouts worth $1,120, ROAS 1120/840 = 1.33, $60 a checkout.
    expect(pin.platforms).toEqual([{ source: "pinterest_ads", label: "Pinterest Ads", conversions: 14, valueCents: 112_000, roas: 1.33, costPerConversionCents: 6000 }]);
    expect(pin.campaigns.map((c) => [c.campaignId, c.name, c.spendCents, c.store.orders, c.store.revenueCents])).toEqual([["pinterest_ads:campaign:626736533506", "Bridal boards", 84_000, 3, 75_000]]);
    const ms = channel(r, "microsoft_ads")!;
    // $20 x 28 = $560 spend; 2 x $400 = $800 traced: ROAS 800/560 = 1.43, cost per order 28000, too few to judge.
    expect([ms.label, ms.spendCents]).toEqual(["Microsoft Ads", 56_000]);
    expect(ms.store).toEqual({ orders: 2, revenueCents: 80_000, roas: 1.43, costPerOrderCents: 28_000, smallSample: true });
    expect(ms.platforms).toEqual([{ source: "microsoft_ads", label: "Microsoft Ads", conversions: 0, valueCents: 0, roas: 0, costPerConversionCents: null }]);
    expect(channel(r, "pinterest")!).toMatchObject({ paid: false, spendCents: null, store: { orders: 1, revenueCents: 9_000 } });
    // Paid totals: $1,400 spend against 8 orders and $2,300: ROAS 1.64, $175 an order.
    expect(r.last28.current.totals).toMatchObject({ spendCents: 140_000, paidOrders: 8, paidRevenueCents: 230_000, paidRoas: 1.64, costPerPaidOrderCents: 17_500 });
    expect(r.sources.ads).toEqual(["microsoft_ads", "pinterest_ads"]);
    // Microsoft Ads has spent every day from 2026-12-06 to 2026-12-18 with no order traced to it: 13 days, $260.
    expect(r.noSales.map((n) => [n.channel, n.label, n.days, n.fromDay, n.toDay, n.spendCents, n.eventIds.length])).toEqual([["microsoft_ads", "Microsoft Ads", 13, "2026-12-06", "2026-12-18", 26_000, 13]]);
    expect(r.text).toContain("Microsoft Ads has spent $260.00 over the last 13 days (2026-12-06 to 2026-12-18) with no order the store can trace to it. KaratOS changes no spend: pausing or adjusting it is done in Microsoft Ads.");
    // Threshold calibration sees each channel's dry spells: Pinterest's end in a sale but the last, Microsoft's last runs on.
    const runs = noSalesRunLengths(ads, sales, TZ, "2026-11-21", "2026-12-18").map((x) => [x.channel, x.days, x.ended]);
    expect(runs).toEqual([
      ["pinterest_ads", 1, true],
      ["pinterest_ads", 5, true],
      ["pinterest_ads", 4, true],
      ["pinterest_ads", 4, true],
      ["pinterest_ads", 3, true],
      ["pinterest_ads", 4, true],
      ["pinterest_ads", 1, false],
      ["microsoft_ads", 10, true],
      ["microsoft_ads", 3, true],
      ["microsoft_ads", 13, false],
    ]);
  });

  it("holds a channel's win rate back under five leads", () => {
    const leads = [leadOf("a", "Instagram", "2026-12-10", 50_000), leadOf("b", "Instagram", "2026-12-11", null)];
    const r = bare(fixtureAds(), fixtureSales(), leads);
    expect(channel(r, "meta_ads")!.leads).toMatchObject({ leads: 2, won: 1, winRate: null });
    expect(r.last28.current.leadSources![0]).toMatchObject({ source: "Instagram", leads: 2, won: 1, winRate: null, wonCents: 50_000 });
  });

  it("judges only channels with $100 of spend, and lists a campaign without sales only when its platform claims none either", () => {
    const ads = [
      ...days("2026-11-21", "2026-12-18").map((d) => adDay("google_ads", "111", "Bridal Search", d, 1000, 0, 0)),
      ...days("2026-11-21", "2026-12-18").map((d) => adDay("meta_ads", "222", "Holiday Reels", d, 1000, 0, 0)),
      // TikTok: $50 in all, with five orders at $1,000: a huge return on too little spend to judge.
      ...days("2026-12-14", "2026-12-18").map((d) => adDay("tiktok_ads", "333", "Gift Ideas", d, 1000, 0, 0)),
      // Two Google campaigns with $200 each and no order: one its platform claims conversions for, one with none.
      ...days("2026-12-01", "2026-12-04").map((d) => adDay("google_ads", "444", "Claimed", d, 5000, 1, 10_000)),
      ...days("2026-12-01", "2026-12-04").map((d) => adDay("google_ads", "555", "Quiet", d, 5000, 0, 0)),
    ];
    const sales = [
      ...days("2026-12-01", "2026-12-05").map((d) => sale(d, 40_000, GOOGLE)),
      ...days("2026-12-01", "2026-12-05").map((d) => sale(d, 10_000, META)),
      ...days("2026-12-10", "2026-12-14").map((d) => sale(d, 100_000, { clickId: "ttclid", landingPath: "/" })),
    ];
    const r = bare(ads, sales);
    expect(r.callouts.best?.channel).toBe("google_ads");
    expect(r.callouts.worst?.channel).toBe("meta_ads");
    expect(r.callouts.spendWithoutSales.map((s) => s.campaign)).toEqual(["Quiet"]);
    // One platform's claim alone is never an overlap, however large.
    expect(r.callouts.claimsOverlap).toBe(false);
    const big = bare([adDay("google_ads", "111", "Bridal Search", "2026-12-10", 5000, 10, 10_000_000)], [sale("2026-12-10", 10_000, GOOGLE)]);
    expect(big.last28.current.platformClaims).toHaveLength(1);
    expect(big.callouts.claimsOverlap).toBe(false);
  });
});
