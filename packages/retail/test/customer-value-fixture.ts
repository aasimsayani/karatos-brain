import type { Lead, StoredEvent } from "@karatos/core";
import type { CustomerValueInput } from "../src/index.js";
import { ORG, stored } from "./product-fixture.js";

/**
 * Customer value, worked by hand (shared by the retail and server tests). Today is Tuesday 2026-12-15 in New York;
 * CUSTOMER_VALUE_MIN_COHORT is 3 and VIP_LAPSED_DAYS 365. Every sale is at noon New York; every reference is made up.
 *
 * Customers and their orders:
 * - Google Ads (gclid): g1, g2, g3 first on 2025-01-10 at $100. g1 again on day 100 (2025-04-20, $500); g2 on day 400
 *   (2026-02-14, $1,000). g4 and g5 first on 2026-12-03 at $100.
 * - Meta Ads (utm facebook / paid): m1, m2, m3 first on 2025-01-12 at $200; m1 again on day 20 (2025-02-01, $100).
 * - In store: s1, s2, s3 first on 2025-06-05 at $300. s1 again on 2026-02-10 ($6,000): a VIP. s3 on 2026-11-20 ($50).
 * - A lead through Instagram (first seen 2025-06-01, nothing bought before): l1 buys in store on 2025-06-10 ($1,000).
 * - Email (utm medium email): e9 first on 2026-12-05 at $80.
 * - One store sale with no customer, which is in no figure.
 *
 * Ad spend: Google Ads $300 and Meta Ads $150 in 2025-01; Google Ads $2,000 on 2026-11-01 and Meta Ads $100 on
 * 2026-11-02 (the last 90 days, 2026-09-16 to 12-14).
 *
 * Cohort 2025-01 (6 customers, first orders $900, $150 average; its last day is 683 days ago): by 30 days $1,000 ÷ 6 =
 * $166.67; by 90 the same; by 180 and 365 $1,500 ÷ 6 = $250; 730 not yet. Repeat 3 of 6 (g1, g2, m1) = 50%; days to
 * the second purchase 20, 100, 400: median 100.
 * Cohort 2025-06 (4 customers, $1,900, $475 average): $475 by 30, 90 and 180 days; by 365 ($1,900 + $6,000) ÷ 4 =
 * $1,975. Repeat 2 of 4 (s1, s3); days 250 and 533: median 391.5.
 * Cohort 2026-12 (3 customers): too young for any horizon.
 *
 * Channels: Google Ads 5 customers, first order $100 on average; 3 a year old: 365-day value ($600 + $100 + $100) ÷ 3 =
 * $266.67, repeat within a year 1 of 3 (g1; g2's second is on day 400) = 33.3%. Spend $2,300 over 2025-01 and 2026-11,
 * 3 new customers in those months: $766.67 each. Months a year old: 2025-01 only, $300: 365-day $800 ÷ $300 = 2.67x, first orders $300 ÷ $300 = 1.00x.
 * Meta Ads 3 customers ($200), 365-day $700 ÷ 3 = $233.33, repeat 1 of 3. 2025-01: $700 ÷ $150 = 4.67x against $600 ÷
 * $150 = 4.00x; $250 spent, $83.33 a new customer. In store 3 customers ($300), 365-day value ($300 + $6,300 + $300) ÷ 3 = $2,300; 1 VIP of 3 (33.3%).
 * Lead via Instagram 1 customer (too few). Email 1 customer (too few).
 *
 * Shift: Meta Ads beats Google Ads by 1.75 times (more than 25%), with $100 of the $2,100 paid in the last 90 days
 * (4.8%). Moving 10% of Google Ads' $2,000 = $200 × (4.6667 − 2.6667) = $400.
 *
 * Tiers (13 customers, 18 orders, $10,730): lapsed g1, g3, m1, m2, m3, s2, l1 = 7 ($2,700, 25.16%); VIP s1 ($6,300,
 * 58.71%); repeat g2, s3 ($1,450, 13.51%); new g4, g5, e9 ($280, 2.61%). The top 10% (2 customers: s1, g2) $7,400 =
 * 68.97%.
 *
 * Projection for 2026-12: 2 (g4, g5) × $266.67 = $533.34; e9 from email isn't projected (too few a year old).
 */

export const CV_NOW = "2026-12-15T17:00:00.000Z";
export const CV_TZ = "America/New_York";

const noon = (day: string) => `${day}T17:00:00.000Z`;
let n = 0;
const google = { clickId: "gclid", landingPath: "/rings" };
const meta = { utmSource: "facebook", utmMedium: "paid" };
const email = { utmSource: "newsletter", utmMedium: "email" };

function sale(customer: string | null, day: string, cents: number, channel: "online" | "store", attribution?: Record<string, string>, source = channel === "online" ? "shopify" : "square"): StoredEvent {
  n++;
  const id = `evt_cv_${String(n).padStart(3, "0")}`;
  return stored(
    id,
    "sale.completed",
    noon(day),
    {
      saleId: `cv-${String(n).padStart(3, "0")}`,
      ...(customer ? { customerId: `pos_customer:${customer}` } : {}),
      channel,
      lines: [{ sku: "R-1", quantity: 1, unitPriceCents: cents, discountCents: 0 }],
      totalCents: cents,
      payments: [{ method: "card", amountCents: cents }],
      ...(attribution ? { attribution } : {}),
    },
    source,
  );
}

function ad(source: string, day: string, cents: number): StoredEvent {
  n++;
  return stored(`evt_cv_ad_${String(n).padStart(3, "0")}`, "ads.campaign_reported", `${day}T00:00:00.000Z`, { accountId: "acct-1", campaignId: `${source}-c1`, campaignName: "Rings", day, costCents: cents, clicks: 10, impressions: 100, conversions: 1, conversionValueCents: 0, currency: "USD" }, source);
}

export function customerValueSales(): StoredEvent[] {
  n = 0;
  return [
    sale("g1", "2025-01-10", 10_000, "online", google),
    sale("g2", "2025-01-10", 10_000, "online", google),
    sale("g3", "2025-01-10", 10_000, "online", google),
    sale("m1", "2025-01-12", 20_000, "online", meta),
    sale("m2", "2025-01-12", 20_000, "online", meta),
    sale("m3", "2025-01-12", 20_000, "online", meta),
    sale("m1", "2025-02-01", 10_000, "online", meta),
    sale("g1", "2025-04-20", 50_000, "online"),
    sale("s1", "2025-06-05", 30_000, "store"),
    sale("s2", "2025-06-05", 30_000, "store"),
    sale("s3", "2025-06-05", 30_000, "store"),
    sale("l1", "2025-06-10", 100_000, "store"),
    sale("s1", "2026-02-10", 600_000, "store"),
    sale("g2", "2026-02-14", 100_000, "online"),
    sale("s3", "2026-11-20", 5_000, "store"),
    sale("g4", "2026-12-03", 10_000, "online", google),
    sale("g5", "2026-12-03", 10_000, "online", google),
    sale("e9", "2026-12-05", 8_000, "online", email),
    sale(null, "2026-12-06", 4_000, "store"),
  ];
}

export function customerValueAds(): StoredEvent[] {
  return [ad("google_ads", "2025-01-05", 30_000), ad("meta_ads", "2025-01-06", 15_000), ad("google_ads", "2026-11-01", 200_000), ad("meta_ads", "2026-11-02", 10_000)];
}

export function customerValueLeads(): Lead[] {
  return [{ id: "lead_cv_l1", organizationId: ORG, customerRef: "pos_customer:l1", knownCustomer: true, priorSpendCents: 0, source: "Instagram", channel: "instagram", sources: ["Instagram"], kind: "purchase_question", firstSeenAt: "2025-06-01T15:00:00.000Z" } as unknown as Lead];
}

export function customerValueInput(over: Partial<CustomerValueInput> = {}): CustomerValueInput {
  return {
    organizationId: ORG,
    timeZone: CV_TZ,
    now: CV_NOW,
    sales: { events: customerValueSales(), truncated: false },
    ads: { events: customerValueAds(), truncated: false },
    leads: customerValueLeads(),
    settings: { minCohort: 3 },
    ...over,
  };
}
