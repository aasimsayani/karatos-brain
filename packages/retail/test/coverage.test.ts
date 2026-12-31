import { describe, expect, it } from "vitest";
import { INTEGRATIONS } from "@karatos/core";
import {
  ASK_EVENT_TYPES,
  BRIEF_SALE_TYPES,
  COVERAGE_KEEP_KEYS,
  COVERAGE_STALE_HOURS,
  COVERAGE_WEBHOOK_QUIET_DAYS,
  CUSTOM_FUNNEL_SIGNAL_KINDS,
  COVERAGE_LOOKBACK_DAYS,
  COVERAGE_LOOKBACK_DAYS_RANGE,
  coverageMissing,
  coverageSnapshot,
  lookbackText,
  FEED_IDS,
  FEEDS,
  feedCoverage,
  instanceCoverage,
  MARKETING_AD_TYPES,
  MARKETING_ANALYTICS_TYPES,
  MARKETING_EMAIL_TYPES,
  MARKETING_SALE_TYPES,
  MONEY_SOURCE_GROUPS,
  MONEY_SOURCE_NEEDS_EVERY,
  CATALOG_TYPES,
  CATALOG_WEBSITES,
  MONEY_SOURCES,
  REVIEW_TYPES,
  notConnectedText,
  PRODUCT_ANALYTICS_TYPES,
  PRODUCT_SALE_TYPES,
  SOURCE_GROUPS,
  sourceStatus,
  withhold,
  withheldStatus,
  type CoverageFacts,
} from "../src/index.js";

/** Coverage: not connected, connected but not synced (failed, stale), and connected and synced. Every id is made up. */

const NOW = "2026-11-18T15:00:00.000Z";
const hoursAgo = (h: number) => new Date(Date.parse(NOW) - h * 3_600_000).toISOString();
const facts = (over: Partial<CoverageFacts> = {}): CoverageFacts => ({ now: NOW, enabled: [], scheduled: [], skipped: [], webhooks: [], runs: [], imported: {}, ...over });

describe("which systems feed what", () => {
  it("names only integrations the catalog knows, each built", () => {
    for (const group of Object.values(SOURCE_GROUPS)) {
      expect(group.integrations.length).toBeGreaterThan(0);
      for (const id of group.integrations) expect(INTEGRATIONS.find((i) => i.id === id)?.status, `${group.id}: ${id}`).toBe("built");
    }
    for (const feed of Object.values(FEEDS)) for (const g of feed.groups) expect(SOURCE_GROUPS[g]).toBeDefined();
    // Only the Shopify sync reads product detail and pairing metafields.
    expect(SOURCE_GROUPS.product_details.integrations).toEqual(["shopify"]);
  });

  it("reads the event types the reports themselves read", () => {
    expect([...FEEDS.sales.eventTypes]).toEqual([...BRIEF_SALE_TYPES]);
    expect([...FEEDS.leads.eventTypes]).toEqual([...ASK_EVENT_TYPES.leads]);
    expect([...FEEDS.leads.eventTypes]).toEqual([...ASK_EVENT_TYPES.lead_scorecard]);
    expect(new Set(FEEDS.marketing.eventTypes)).toEqual(new Set([...MARKETING_AD_TYPES, ...MARKETING_SALE_TYPES, ...MARKETING_ANALYTICS_TYPES, ...MARKETING_EMAIL_TYPES]));
    expect(new Set(FEEDS.products.eventTypes)).toEqual(new Set([...PRODUCT_ANALYTICS_TYPES, ...PRODUCT_SALE_TYPES]));
    for (const t of ASK_EVENT_TYPES.custom_funnel) expect(FEEDS.custom_deals.eventTypes).toContain(t);
    expect([...FEEDS.reviews.eventTypes]).toEqual([...REVIEW_TYPES]);
    expect([...ASK_EVENT_TYPES.review_desk]).toEqual([...REVIEW_TYPES]);
    expect(CUSTOM_FUNNEL_SIGNAL_KINDS.length).toBeGreaterThan(0);
  });

  it("maps every money list source but the ones fed by records sent in", () => {
    const unmapped = MONEY_SOURCES.filter((s) => !Object.hasOwn(MONEY_SOURCE_GROUPS, s));
    expect(unmapped.sort()).toEqual(["appraisal_update", "occasion"]);
    for (const groups of Object.values(MONEY_SOURCE_GROUPS)) for (const g of groups) expect(FEEDS.money_list.groups).toContain(g);
  });
});

describe("one system's state", () => {
  it("is not connected when not turned on, or turned on but neither syncing nor taking webhooks", () => {
    expect(sourceStatus("shopify", facts())).toBeNull();
    expect(sourceStatus("shopify", facts({ enabled: ["shopify"], skipped: [{ id: "shopify", reason: "missing SHOPIFY_SHOP_DOMAIN" }] }))).toBeNull();
    // Turned off wins: a sync run or webhook left over from before it was turned off doesn't make it connected.
    expect(sourceStatus("shopify", facts({ scheduled: ["shopify"], runs: [{ id: "shopify", outcome: "succeeded", finishedAt: NOW }] }))).toBeNull();
    expect(sourceStatus("custom_forms", facts({ webhooks: ["custom_forms"] }))).toBeNull();
  });

  it("is not synced while scheduled with no finished run and no import", () => {
    expect(sourceStatus("shopify", facts({ enabled: ["shopify"], scheduled: ["shopify"] }))).toMatchObject({ state: "not_synced", via: "sync", everSynced: false, lastAt: null });
  });

  it("is synced after a restart when its import finished before it", () => {
    expect(sourceStatus("shopify", facts({ enabled: ["shopify"], scheduled: ["shopify"], imported: { shopify: hoursAgo(100) } }))).toMatchObject({ state: "synced", everSynced: true, lastAt: hoursAgo(100) });
  });

  it("is synced, stale or failed by its last run", () => {
    const base = { enabled: ["shopify"], scheduled: ["shopify"], imported: { shopify: hoursAgo(200) } };
    expect(sourceStatus("shopify", facts({ ...base, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(1) }] }))).toMatchObject({ state: "synced", lastAt: hoursAgo(1) });
    expect(sourceStatus("shopify", facts({ ...base, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(COVERAGE_STALE_HOURS) }] }))?.state).toBe("synced");
    expect(sourceStatus("shopify", facts({ ...base, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(COVERAGE_STALE_HOURS + 1) }] }))).toMatchObject({ state: "stale", everSynced: true });
    // A long interval moves the line: twice SYNC_INTERVAL_MINUTES.
    expect(sourceStatus("shopify", facts({ ...base, syncIntervalMinutes: 1800, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(50) }] }))?.state).toBe("synced");
    expect(sourceStatus("shopify", facts({ ...base, syncIntervalMinutes: 1800, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(61) }] }))?.state).toBe("stale");
    const failed = sourceStatus("shopify", facts({ ...base, runs: [{ id: "shopify", outcome: "failed", finishedAt: hoursAgo(2), error: "HttpError: 401" }] }));
    expect(failed).toMatchObject({ state: "sync_failed", everSynced: true });
    expect(failed?.detail).toBe("Shopify's last sync failed 2 hours ago: HttpError: 401, so its figures may be behind");
  });

  it("has never synced when its first sync failed", () => {
    const s = sourceStatus("shopify", facts({ enabled: ["shopify"], scheduled: ["shopify"], runs: [{ id: "shopify", outcome: "failed", finishedAt: hoursAgo(0.5) }] }));
    expect(s).toMatchObject({ state: "sync_failed", everSynced: false });
    expect(s?.detail).toBe("Shopify is connected, but its first sync failed within the hour, so there are no figures from it yet");
  });

  it("goes by accepted deliveries for a webhook-only system, the readiness report's quiet rule", () => {
    const base = { enabled: ["custom_forms"], webhooks: ["custom_forms"] };
    expect(sourceStatus("custom_forms", facts(base))).toMatchObject({ state: "synced", via: "webhooks", everSynced: true });
    expect(sourceStatus("custom_forms", facts({ ...base, webhookHealth: null }))?.state).toBe("synced");
    expect(sourceStatus("custom_forms", facts({ ...base, webhookHealth: [] }))).toMatchObject({ state: "not_synced", everSynced: false });
    expect(sourceStatus("custom_forms", facts({ ...base, webhookHealth: [{ integration: "custom_forms", lastAcceptedAt: null }] }))?.state).toBe("not_synced");
    expect(sourceStatus("custom_forms", facts({ ...base, webhookHealth: [{ integration: "custom_forms", lastAcceptedAt: hoursAgo(3) }] }))).toMatchObject({ state: "synced", lastAt: hoursAgo(3) });
    const quiet = sourceStatus("custom_forms", facts({ ...base, webhookHealth: [{ integration: "custom_forms", lastAcceptedAt: hoursAgo(COVERAGE_WEBHOOK_QUIET_DAYS * 24 + 1) }] }));
    expect(quiet).toMatchObject({ state: "stale", everSynced: true });
    expect(quiet?.detail).toContain("may not be registered");
    expect(sourceStatus("custom_forms", facts({ ...base, webhookHealth: [{ integration: "custom_forms", lastAcceptedAt: hoursAgo(COVERAGE_WEBHOOK_QUIET_DAYS * 24 - 1) }] }))?.state).toBe("synced");
  });
});

describe("a set of figures", () => {
  it("is not connected, with every kind of system that would feed it named", () => {
    const c = feedCoverage("leads", facts());
    expect(c).toMatchObject({ feed: "leads", state: "not_connected", shown: false, connected: [] });
    expect(c.notConnected.map((n) => n.label)).toEqual(["lead forms", "Quo", "booking", "messages"]);
    expect(c.notConnected[1]).toEqual({ group: "phone", label: "Quo", integrations: ["openphone", "ringcentral", "twilio"] });
    expect(c.text).toBe("Leads: not connected: lead forms, Quo, booking, messages. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(notConnectedText(c.notConnected)).toBe("not connected: lead forms, Quo, booking, messages");
    expect(c.missing).toEqual(["Not connected: lead forms, Quo, booking, messages: connect one to see its figures here; until then they are unknown, not 0."]);
    expect(withheldStatus(c)).toBe("not_connected");
  });

  it("is connected but not synced: no figure yet", () => {
    const c = feedCoverage("sales", facts({ enabled: ["shopify"], scheduled: ["shopify"] }));
    expect(c).toMatchObject({ state: "not_synced", shown: false });
    expect(c.notConnected.map((n) => n.group)).toEqual(["pos"]);
    expect(c.text).toBe("Orders and sales: connected, not synced yet: Shopify is connected, but hasn't finished a sync yet, so there are no figures from it yet. No figure is shown, not 0. Also not connected: point of sale.");
    expect(withheldStatus(c)).toBe("not_synced");
  });

  it("is connected and synced: a 0 is a real 0", () => {
    const c = feedCoverage("sales", facts({ enabled: ["shopify", "square"], scheduled: ["shopify", "square"], imported: { shopify: hoursAgo(5), square: hoursAgo(5) }, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(1) }, { id: "square", outcome: "succeeded", finishedAt: hoursAgo(2) }] }));
    expect(c).toMatchObject({ state: "synced", shown: true, notConnected: [], missing: [] });
    expect(c.text).toBe("Orders and sales: connected and synced (Shopify, Square), so a 0 is a real 0.");
  });

  it("takes the best of what feeds it, and names the rest", () => {
    const c = feedCoverage("sales", facts({ enabled: ["shopify", "square"], scheduled: ["shopify", "square"], imported: { shopify: hoursAgo(5) }, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(1) }, { id: "square", outcome: "failed", finishedAt: hoursAgo(1), error: "timeout" }] }));
    expect(c).toMatchObject({ state: "synced", shown: true });
    expect(c.connected.map((s) => [s.id, s.state])).toEqual([["shopify", "synced"], ["square", "sync_failed"]]);
    expect(c.text).toBe("Orders and sales: connected and synced (Shopify), so a 0 is a real 0. Square is connected, but its first sync failed 1 hour ago: timeout, so there are no figures from it yet.");
    expect(c.missing).toEqual(["Square is connected, but its first sync failed 1 hour ago: timeout, so there are no figures from it yet."]);
  });

  it("is stale, or failed after it synced, with the figures shown and said to be behind", () => {
    const stale = feedCoverage("sales", facts({ enabled: ["shopify"], scheduled: ["shopify"], imported: { shopify: hoursAgo(80) }, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(30) }] }));
    expect(stale).toMatchObject({ state: "stale", shown: true });
    expect(stale.text).toBe("Orders and sales: connected, sync stale: Shopify last synced 30 hours ago, more than 24 hours ago, so its figures may be behind. Also not connected: point of sale.");
    const failed = feedCoverage("sales", facts({ enabled: ["shopify"], scheduled: ["shopify"], imported: { shopify: hoursAgo(80) }, runs: [{ id: "shopify", outcome: "failed", finishedAt: hoursAgo(3) }] }));
    expect(failed).toMatchObject({ state: "sync_failed", shown: true });
    expect(failed.text).toBe("Orders and sales: connected, last sync failed: Shopify's last sync failed 3 hours ago, so its figures may be behind. Also not connected: point of sale.");
    const never = feedCoverage("sales", facts({ enabled: ["shopify"], scheduled: ["shopify"], runs: [{ id: "shopify", outcome: "failed", finishedAt: hoursAgo(3) }] }));
    expect(never).toMatchObject({ state: "sync_failed", shown: false });
    expect(never.text).toContain("No figure is shown, not 0.");
  });

  it("counts records sent another way as connected", () => {
    const c = feedCoverage("sales", facts({ latest: { sales: { source: "manual", occurredAt: hoursAgo(4) } } }));
    expect(c).toMatchObject({ state: "synced", shown: true });
    expect(c.connected).toEqual([{ id: "manual", name: "manual", state: "synced", via: "events", everSynced: true, lastAt: hoursAgo(4), detail: "records from manual have come into the instance" }]);
    // From a connector already listed, it adds nothing.
    const listed = feedCoverage("sales", facts({ enabled: ["shopify"], scheduled: ["shopify"], latest: { sales: { source: "shopify", occurredAt: hoursAgo(4) } } }));
    expect(listed.connected.map((s) => [s.id, s.state])).toEqual([["shopify", "not_synced"]]);
    expect(listed.shown).toBe(false);
  });

  it("counts every system that sent a feed's records within the lookback, not only the latest", () => {
    const daysAgo = (d: number) => hoursAgo(d * 24);
    // Shopify's website sales and Square's store sales, Square's newest last: both count.
    const both = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: hoursAgo(1) }, { source: "shopify", lastAt: hoursAgo(3) }] } }));
    expect(both.connected.map((s) => [s.id, s.via, s.lastAt])).toEqual([["shopify", "events", hoursAgo(3)], ["square", "events", hoursAgo(1)]]);
    expect(both).toMatchObject({ state: "synced", shown: true, notConnected: [], missing: [], silent: [], lookbackDays: COVERAGE_LOOKBACK_DAYS });
    expect(both.text).toBe("Orders and sales: connected and synced (Shopify, Square), so a 0 is a real 0.");
    // The lookback is the default 90 days; on its edge a system still counts, a moment past it it doesn't.
    expect(COVERAGE_LOOKBACK_DAYS).toBe(90);
    expect(COVERAGE_LOOKBACK_DAYS_RANGE).toEqual({ min: 7, max: 730 });
    const edge = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: daysAgo(90) }] } }));
    expect(edge.connected.map((s) => s.id)).toEqual(["square"]);
    const past = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: new Date(Date.parse(daysAgo(90)) - 1).toISOString() }] } }));
    expect(past).toMatchObject({ state: "not_connected", shown: false, connected: [] });
    expect(past.silent!.map((s) => s.id)).toEqual(["square"]);
    expect(past.text).toBe(
      "Orders and sales: not connected: Shopify, point of sale. No figure is shown, not 0: nothing that would count it is connected. Square's newest records are from 2026-08-20, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.",
    );
    // A lookback of its own.
    const longer = feedCoverage("sales", facts({ lookbackDays: 120, seen: { sales: [{ source: "square", lastAt: daysAgo(100) }] } }));
    expect(longer.connected.map((s) => s.id)).toEqual(["square"]);
    expect(longer.lookbackDays).toBe(120);
    const shorter = feedCoverage("leads", facts({ lookbackDays: 7, seen: { leads: [{ source: "custom_forms", lastAt: daysAgo(8) }] } }));
    expect(shorter.text).toContain("Custom forms' newest records are from 2026-11-10, more than 7 days back");
    expect(feedCoverage("reviews", facts({ lookbackDays: 30 })).text).toContain("A system that has sent nothing for it in the last 30 days counts as not connected.");
    // The newest of a system's records counts, whatever order they are given in, from `seen` and an earlier `latest`.
    const merged = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: daysAgo(200) }] }, latest: { sales: { source: "square", occurredAt: hoursAgo(2) } } }));
    expect(merged.connected.map((s) => [s.id, s.lastAt])).toEqual([["square", hoursAgo(2)]]);
    const newestFirst = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: hoursAgo(2) }, { source: "square", lastAt: daysAgo(200) }] } }));
    expect(newestFirst.connected.map((s) => [s.id, s.lastAt])).toEqual([["square", hoursAgo(2)]]);
    // An earlier reader's latest, past the lookback, is silent too.
    expect(feedCoverage("sales", facts({ latest: { sales: { source: "square", occurredAt: daysAgo(91) } } })).state).toBe("not_connected");
    // A feed's records count only for that feed.
    expect(feedCoverage("leads", facts({ seen: { sales: [{ source: "square", lastAt: hoursAgo(1) }] } })).state).toBe("not_connected");
  });

  it("names a silent system only where its kind isn't connected, and leaves a syncing connector to its syncs", () => {
    const old = hoursAgo(24 * 120);
    // Square silent, Clover sending: the point of sale is connected, so Square's silence isn't news.
    const covered = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: old }, { source: "clover", lastAt: hoursAgo(1) }, { source: "shopify", lastAt: hoursAgo(1) }] } }));
    expect(covered.silent).toEqual([]);
    expect(covered.text).toBe("Orders and sales: connected and synced (Clover, Shopify), so a 0 is a real 0.");
    // Square silent, Shopify sending: the point of sale isn't connected, and Square is named, in the text and `missing`.
    const named = feedCoverage("sales", facts({ seen: { sales: [{ source: "square", lastAt: old }, { source: "shopify", lastAt: hoursAgo(1) }] } }));
    const words = "Square's newest records are from 2026-07-21, more than 90 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.";
    expect(named.silent).toEqual([{ id: "square", name: "Square", lastAt: old }]);
    expect(named.text).toBe(`Orders and sales: connected and synced (Shopify), so a 0 is a real 0. Also not connected: point of sale. ${words}`);
    expect(named.missing).toEqual([`Not connected: point of sale: connect one to see its figures here; until then they are unknown, not 0. ${words}`]);
    // A system no kind names (records sent by hand) is named only when nothing feeds the figures.
    const manual = feedCoverage("sales", facts({ seen: { sales: [{ source: "manual", lastAt: old }, { source: "shopify", lastAt: hoursAgo(1) }] } }));
    expect(manual.silent).toEqual([]);
    const alone = feedCoverage("sales", facts({ seen: { sales: [{ source: "manual", lastAt: old }] } }));
    expect(alone.silent!.map((s) => s.id)).toEqual(["manual"]);
    expect(alone.text).toContain("manual's newest records are from 2026-07-21");
    // Catalog gaps with a side silent: named after the side-missing words.
    const gaps = feedCoverage("catalog", facts({ seen: { catalog: [{ source: "shopify", lastAt: hoursAgo(1) }, { source: "square", lastAt: old }] } }));
    expect(gaps.text).toBe(`Catalog gaps: not connected: point of sale or inventory. No figure is shown, not 0: it compares one kind of system with another, and Shopify alone can't say. ${words}`);
    // A connector syncing here is judged by its syncs, however old its records: ENABLED_INTEGRATIONS decides.
    const synced = feedCoverage("sales", facts({ enabled: ["square"], scheduled: ["square"], imported: { square: hoursAgo(5) }, runs: [{ id: "square", outcome: "succeeded", finishedAt: hoursAgo(1) }], seen: { sales: [{ source: "square", lastAt: old }] } }));
    expect(synced.connected.map((s) => [s.id, s.via, s.state])).toEqual([["square", "sync", "synced"]]);
    expect(synced.silent).toEqual([]);
  });

  it("says the lookback in words", () => {
    expect(lookbackText({})).toBe("A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(lookbackText({}, false)).toBe("");
    expect(lookbackText({ lookbackDays: 30, silent: [{ id: "square", name: "Square", lastAt: "2026-07-01T10:00:00.000Z" }, { id: "clover", name: "Clover", lastAt: "2026-06-02T10:00:00.000Z" }] }, false)).toBe(
      "Square's newest records are from 2026-07-01, more than 30 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected. Clover's newest records are from 2026-06-02, more than 30 days back (COVERAGE_LOOKBACK_DAYS), so it counts as not connected.",
    );
    // coverageMissing with nothing silent says only what isn't connected.
    expect(coverageMissing({ connected: [], notConnected: [{ group: "forms", label: "lead forms", integrations: ["custom_forms"] }] })).toEqual(["Not connected: lead forms: connect one to see its figures here; until then they are unknown, not 0."]);
  });

  it("works every feed out, and gives the agents a snapshot", () => {
    const all = instanceCoverage(facts({ enabled: ["shopify"], scheduled: ["shopify"], imported: { shopify: hoursAgo(5) } }));
    expect(Object.keys(all.feeds)).toEqual(FEED_IDS);
    expect(all.feeds.sales.state).toBe("synced");
    expect(all.feeds.leads.state).toBe("not_connected");
    expect(all.text.split("\n")[0]).toContain("a figure that is not connected is unknown, never 0");
    expect(all.text).toContain("- Leads: not connected: lead forms, Quo, booking, messages.");
    expect(coverageSnapshot(all.feeds)).toBe(all.text);
  });

  it("needs both the website and the store's stock for catalog gaps, and says which isn't connected", () => {
    const synced = (ids: string[]) => facts({ enabled: ids, scheduled: ids, imported: Object.fromEntries(ids.map((id) => [id, hoursAgo(5)])), runs: ids.map((id) => ({ id, outcome: "succeeded" as const, finishedAt: hoursAgo(1) })) });
    const none = feedCoverage("catalog", facts());
    expect(none).toMatchObject({ state: "not_connected", shown: false });
    expect(none.text).toBe("Catalog gaps: not connected: a website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace), point of sale or inventory. No figure is shown, not 0: nothing that would count it is connected. A system that has sent nothing for it in the last 90 days counts as not connected.");
    const site = feedCoverage("catalog", synced(["shopify"]));
    expect(site).toMatchObject({ state: "not_connected", shown: false });
    expect(site.connected.map((s) => s.id)).toEqual(["shopify"]);
    expect(site.notConnected.map((n) => n.group)).toEqual(["stock"]);
    expect(site.text).toBe("Catalog gaps: not connected: point of sale or inventory. No figure is shown, not 0: it compares one kind of system with another, and Shopify alone can't say. A system that has sent nothing for it in the last 90 days counts as not connected.");
    expect(withheldStatus(site)).toBe("not_connected");
    const pos = feedCoverage("catalog", synced(["square", "netsuite"]));
    expect(pos.notConnected.map((n) => n.group)).toEqual(["website"]);
    expect(pos.text).toBe("Catalog gaps: not connected: a website store (Shopify, WooCommerce, BigCommerce, Wix or Squarespace). No figure is shown, not 0: it compares one kind of system with another, and NetSuite and Square alone can't say. A system that has sent nothing for it in the last 90 days counts as not connected.");
    // A marketplace is not the website.
    expect(feedCoverage("catalog", synced(["etsy", "square"])).notConnected.map((n) => n.group)).toEqual(["website"]);
    const both = feedCoverage("catalog", synced(["woocommerce", "inventory_pos"]));
    expect(both).toMatchObject({ state: "synced", shown: true, notConnected: [] });
    expect(both.text).toContain("so a 0 is a real 0");
    // Both connected, one not synced yet: connected, with no figure yet.
    const waiting = feedCoverage("catalog", facts({ enabled: ["shopify", "square"], scheduled: ["shopify", "square"], imported: { shopify: hoursAgo(5) }, runs: [{ id: "shopify", outcome: "succeeded", finishedAt: hoursAgo(1) }] }));
    expect(waiting).toMatchObject({ state: "synced", shown: true, notConnected: [] });
    // Feeds that don't compare two systems keep taking the best of what feeds them.
    expect(feedCoverage("products", synced(["shopify"]))).toMatchObject({ state: "synced", shown: true });
    expect(FEEDS.catalog.needsEvery).toBe(true);
    expect(Object.values(FEEDS).filter((f) => f.needsEvery).map((f) => f.id)).toEqual(["catalog"]);
    expect([...SOURCE_GROUPS.website.integrations]).toEqual([...CATALOG_WEBSITES]);
    for (const t of FEEDS.catalog.eventTypes) expect(CATALOG_TYPES).toContain(t);
    // Every point of sale is a stock source.
    for (const id of SOURCE_GROUPS.pos.integrations) expect(SOURCE_GROUPS.stock.integrations).toContain(id);
  });

  it("marks the catalog money list sources as needing both sides", () => {
    expect([...MONEY_SOURCE_NEEDS_EVERY].sort()).toEqual(["catalog_sold_out_online", "catalog_unlisted", "channel_value"]);
    for (const s of MONEY_SOURCE_NEEDS_EVERY) expect(MONEY_SOURCE_GROUPS[s]!.length).toBeGreaterThan(1);
  });

  it("missing names only what isn't connected or synced", () => {
    expect(coverageMissing({ connected: [], notConnected: [] })).toEqual([]);
  });
});

describe("withholding figures", () => {
  it("makes every number null but settings, and keeps words and lists", () => {
    const report = { status: "ok", count: 0, total: 5, settings: { alertShare: 0.5 }, rates: { a: { rate: 0.2 } }, replyTargetHours: 2, days: 7, nested: { leads: 0, share: null, label: "x", list: [{ n: 1, id: "a" }] }, text: "t" };
    expect(withhold(report)).toEqual({ status: "ok", count: null, total: null, settings: { alertShare: 0.5 }, rates: { a: { rate: 0.2 } }, replyTargetHours: 2, days: 7, nested: { leads: null, share: null, label: "x", list: [{ n: null, id: "a" }] }, text: "t" });
    expect(withhold({ a: 1 }, new Set(["a"]))).toEqual({ a: 1 });
    expect(COVERAGE_KEEP_KEYS.has("settings")).toBe(true);
  });
});
