import { describe, expect, it } from "vitest";
import {
  INTEGRATIONS,
  STACK_ALIASES,
  STACK_FINGERPRINTS,
  STACK_PLAYS,
  assessStack,
  buildSystemIndex,
  detectStack,
  instanceEnvLines,
  matchSystem,
  normalizeSystemName,
  organizationIdFor,
  pageAddresses,
  readinessTier,
  renderStackReport,
  type IntegrationSpec,
} from "../src/index.js";

const byId = new Map(INTEGRATIONS.map((i) => [i.id, i]));
const index = buildSystemIndex();

describe("matching system names", () => {
  it("normalizes case, punctuation, accents and symbols", () => {
    expect(normalizeSystemName("  Gübelin & Co.  ")).toBe("gubelin and co");
    expect(normalizeSystemName("Shopify+")).toBe("shopify plus");
  });

  it("finds every catalog system by its own name and id", () => {
    for (const spec of INTEGRATIONS) {
      expect(matchSystem(spec.name, index).id, spec.name).toBe(spec.id);
      expect(matchSystem(spec.id.replace(/_/g, " "), index).id, spec.id).toBe(spec.id);
    }
  });

  it("finds every alias, and every alias points at a catalog system", () => {
    for (const [id, names] of Object.entries(STACK_ALIASES)) {
      expect(byId.has(id), id).toBe(true);
      for (const name of names) expect(matchSystem(name, index).id, name).toBe(id);
    }
  });

  it("reads the names people actually use", () => {
    const cases: [string, string][] = [
      ["QBO", "quickbooks"],
      ["Google Drive", "google_workspace"],
      ["Quo", "openphone"],
      ["OpenPhone", "openphone"],
      ["Instagram", "meta"],
      ["TikTok LIVE", "tiktok_shop"],
      ["ChatGPT Ads", "chatgpt_ads"],
      ["Metricool", "metricool"],
      ["Square POS", "square"],
      ["Magento", "adobe_commerce"],
      ["Abbott", "the_edge"],
      ["Cardknox", "sola_payments"],
    ];
    for (const [name, id] of cases) expect(matchSystem(name, index).id, name).toBe(id);
  });

  it("drops filler words on a second try", () => {
    expect(matchSystem("Klaviyo app", index)).toMatchObject({ id: "klaviyo", how: "loose" });
  });

  it("finds a known name inside a longer phrase", () => {
    expect(matchSystem("our shopify store", index)).toMatchObject({ id: "shopify", how: "partial" });
  });

  it("names the candidates when a part fits several systems, and matches none", () => {
    const m = matchSystem("Edge", index);
    expect(m.id).toBeNull();
    expect(m.candidates).toEqual(expect.arrayContaining(["the_edge", "edge_retail_academy"]));
  });

  it("returns nothing for unknown or too-short names", () => {
    expect(matchSystem("GuruDiamonds", index)).toEqual({ input: "GuruDiamonds", id: null, how: null, candidates: [] });
    expect(matchSystem("x", index).id).toBeNull();
    expect(matchSystem("ab", index).id).toBeNull();
    expect(matchSystem("", index).id).toBeNull();
  });

  it("refuses an alias for a system that isn't in the catalog", () => {
    expect(() => buildSystemIndex(INTEGRATIONS, { not_a_system: ["nope"] })).toThrow(/not_a_system/);
  });
});

describe("readiness tiers", () => {
  const { liveCheckedOn: _ignored, ...base } = byId.get("shopify")!;
  it("follows status, live check and access", () => {
    expect(readinessTier(undefined)).toBe("unmapped");
    expect(readinessTier({ ...base, status: "built", liveCheckedOn: "2026-12-01" })).toBe("live_checked");
    expect(readinessTier({ ...base, status: "built" })).toBe("built");
    expect(readinessTier({ ...base, status: "deferred" })).toBe("deferred");
    expect(readinessTier({ ...base, status: "planned", access: "file" })).toBe("file_route");
    expect(readinessTier({ ...base, status: "planned", access: "partner" })).toBe("partner");
    expect(readinessTier({ ...base, status: "planned", access: "public_api" })).toBe("to_build");
  });
});

describe("reading a storefront", () => {
  const page = `<html><head>
    <script src="https://cdn.shopify.com/s/files/1/theme.js"></script>
    <script src="https://static.klaviyo.com/onsite/js/klaviyo.js"></script>
    <script>fbq('init', '123');</script>
    <script src="https://analytics.tiktok.com/i18n/pixel/events.js"></script>
    <script src="https://www.googletagmanager.com/gtm.js?id=GTM-1"></script>
    </head><body>
    <a href="https://www.etsy.com/shop/Example">Etsy</a>
    <a href="https://www.instagram.com/example">Instagram</a>
    <a href="https://www.instagram.com/other">Instagram again</a>
    </body></html>`;

  it("finds the tools it loads and the channels it links to, once each, with evidence", () => {
    const found = detectStack(page);
    expect(found.map((d) => d.id)).toEqual(["shopify", "klaviyo", "meta_ads", "tiktok_ads", null, "etsy", "meta"]);
    expect(found.find((d) => d.id === "shopify")).toEqual({ id: "shopify", name: "Shopify", kind: "script", evidence: "cdn.shopify.com/s/files/1/theme.js" });
    expect(found.find((d) => d.id === "meta_ads")!.evidence).toBe("fbq('init'");
    expect(found.find((d) => d.id === null)!.name).toBe("Google Tag Manager");
    for (const d of found) expect(d.evidence.length).toBeLessThanOrEqual(80);
  });

  it("compares hosts, so a name elsewhere in an address never counts", () => {
    const spoofed = `<a href="https://evil.example/cdn.shopify.com/x">x</a><img src="//cdn.shopify.com.evil.example/a.js">
      <a href="https://example.com/?next=https:static.klaviyo.com">k</a><img src="https://www.facebook.com/tr?id=1">`;
    expect(detectStack(spoofed)).toEqual([]);
    expect(detectStack('<script src="//static.klaviyo.com/onsite/js/klaviyo.js"></script>')[0]!.id).toBe("klaviyo");
    expect(detectStack('<a href="https://www.instagram.com/">IG</a>')).toEqual([]);
  });

  it("splits every address on a page into host and the rest, in one pass", () => {
    expect(pageAddresses('a href="https://Shop.Example.com:443/p?q=1#x" //cdn.x.io src=//nohost')).toEqual([
      { host: "shop.example.com", rest: "/p?q=1#x" },
      { host: "cdn.x.io", rest: "" },
    ]);
    const long = "//".repeat(50_000);
    const started = Date.now();
    expect(pageAddresses(long)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("finds nothing in a plain page", () => {
    expect(detectStack("<html><body>Rings and things</body></html>")).toEqual([]);
  });

  it("only fingerprints catalog systems or tools named as off the map", () => {
    for (const fp of STACK_FINGERPRINTS) {
      if (fp.id) expect(byId.has(fp.id), fp.id).toBe(true);
      expect(fp.hosts?.length || fp.markers?.length, fp.name).toBeTruthy();
    }
  });
});

describe("assessing a stack", () => {
  it("sorts systems by readiness, counts them and works out coverage", () => {
    const a = assessStack({ systems: ["Lovable", "TikTok Shop", "Shopify", "Stripe", "Metricool"] });
    expect(a.systems.map((s) => s.id)).toEqual(["shopify", "stripe", "tiktok_shop", "metricool", null]);
    expect(a.counts).toMatchObject({ built: 2, partner: 1, to_build: 1, unmapped: 1 });
    expect(a.dayOneCoverage).toBe(40);
    expect(a.segment).toBe("retail");
  });

  it("lists the settings each built system needs, and none for systems that aren't built", () => {
    const a = assessStack({ systems: ["Shopify", "Metricool"] });
    const shopify = a.systems.find((s) => s.id === "shopify")!;
    expect(shopify.needs).toEqual(["SHOPIFY_SHOP_DOMAIN", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"]);
    expect(a.systems.find((s) => s.id === "metricool")!.needs).toEqual([]);
  });

  it("merges a named system with the same one found on the website", () => {
    const a = assessStack({ systems: ["shopify"], detected: detectStack('<script src="https://cdn.shopify.com/x.js"></script>') });
    expect(a.systems).toHaveLength(1);
    expect(a.systems[0]).toMatchObject({ id: "shopify", source: "named", evidence: "cdn.shopify.com/x.js" });
  });

  it("keeps off-the-map tools from the website, once", () => {
    const a = assessStack({ systems: ["lovable"], detected: [{ id: null, name: "Lovable", kind: "script", evidence: "lovable.app" }] });
    expect(a.systems).toHaveLength(1);
    expect(a.systems[0]).toMatchObject({ tier: "unmapped", name: "lovable" });
    expect(a.plan.at(-1)).toMatchObject({ phase: "add_to_map", id: null });
  });

  it("ignores blank names and repeats", () => {
    const a = assessStack({ systems: ["", "  ", "Shopify", "SHOPIFY", "shopify plus"] });
    expect(a.systems.map((s) => s.id)).toEqual(["shopify"]);
  });

  it("brings a partner-gated sales channel in through exports on day one", () => {
    const a = assessStack({ systems: ["TikTok Shop"] });
    expect(a.systems[0]!.routes[0]).toBe("inventory_pos");
    expect(a.enableIntegrations).toContain("inventory_pos");
    expect(a.plan.find((s) => s.phase === "exports")).toMatchObject({ id: "inventory_pos" });
    expect(a.departmentsDayOne).toEqual(expect.arrayContaining(["sales", "inventory"]));
  });

  it("schedules an export-only system through its built file route", () => {
    const fileOnly = INTEGRATIONS.find((i) => i.status === "planned" && i.access === "file" && i.domain === "pos")!;
    const a = assessStack({ systems: [fileOnly.name] });
    expect(a.systems[0]!.tier).toBe("file_route");
    expect(a.plan[0]).toMatchObject({ phase: "exports", id: fileOnly.id });
    expect(a.enableIntegrations).toContain("inventory_pos");
  });

  it("treats an export-only system with no built route as one to build", () => {
    const fileOnly = INTEGRATIONS.find((i) => i.status === "planned" && i.access === "file" && i.domain === "documents")!;
    expect(assessStack({ systems: [fileOnly.name] }).systems[0]!.tier).toBe("to_build");
  });

  it("works out which plays a stack can run now, later or not at all, and what to add", () => {
    const a = assessStack({ systems: ["Shopify", "Etsy", "Stripe", "Chase", "TikTok Shop", "ChatGPT Ads"] });
    const status = Object.fromEntries(a.plays.map((p) => [p.id, p.status]));
    expect(status).toMatchObject({
      cash_to_bank: "ready",
      payout_matching: "ready",
      channel_pricing: "ready",
      stock_agreement: "ready",
      live_selling: "after_build",
      spot_reprice: "missing",
      missed_calls: "missing",
    });
    const reprice = a.plays.find((p) => p.id === "spot_reprice")!;
    expect(reprice.missing).toEqual([{ label: "a metal price feed", suggest: "metals_api" }]);
    expect(a.suggestions.map((s) => s.id)).toContain("metals_api");
    expect(a.suggestions.find((s) => s.id === "metals_api")!.why).toBe('unlocks "Reprice from spot"');
  });

  it("never suggests a system the stack already has", () => {
    const a = assessStack({ systems: ["Shopify", "Metals-API", "QuickBooks", "Stripe", "Slack", "Stuller", "Chase"] });
    for (const s of a.suggestions) expect(["shopify", "metals_api", "quickbooks", "stripe", "slack", "stuller", "chase"]).not.toContain(s.id);
  });

  it("orders the spin-up plan: system of record, then money, then the rest", () => {
    const a = assessStack({ systems: ["Klaviyo", "QuickBooks", "Shopify", "Square"] });
    expect(a.plan.filter((s) => s.phase === "day_one").map((s) => s.id)).toEqual(["square", "shopify", "quickbooks", "klaviyo"]);
    expect(a.enableIntegrations).toEqual(["square", "shopify", "quickbooks", "klaviyo"]);
  });

  it("reports a live-checked connector as ready, with the day it ran", () => {
    const live: IntegrationSpec[] = INTEGRATIONS.map((i) => (i.id === "shopify" ? { ...i, liveCheckedOn: "2026-12-01" } : i));
    const a = assessStack({ systems: ["Shopify"] }, live);
    expect(a.systems[0]!.tier).toBe("live_checked");
    expect(a.plan[0]!.why).toContain("2026-12-01");
  });

  it("explains deferred systems and every partner or build step", () => {
    const deferred = INTEGRATIONS.find((i) => i.status === "deferred");
    const names = ["Metricool", "ChatGPT Ads", ...(deferred ? [deferred.name] : [])];
    const a = assessStack({ systems: names });
    const later = a.plan.filter((s) => s.phase === "partner_or_build");
    expect(later.map((s) => s.id)).toEqual(expect.arrayContaining(["metricool", "chatgpt_ads"]));
    if (deferred) expect(later.find((s) => s.id === deferred.id)!.why).toMatch(/^Set aside/);
  });

  it("suggests the closest names for an ambiguous system", () => {
    const a = assessStack({ systems: ["Edge"] });
    expect(a.plan[0]!.why).toMatch(/Did they mean .*The Edge/);
  });

  it("handles an empty stack", () => {
    const a = assessStack({ systems: [] });
    expect(a).toMatchObject({ dayOneCoverage: 0, systems: [], enableIntegrations: [], departmentsDayOne: [] });
    expect(a.plays.every((p) => p.status === "missing")).toBe(true);
  });

  it("builds its own index for a different catalog", () => {
    const small = INTEGRATIONS.filter((i) => ["shopify", "stripe"].includes(i.id));
    expect(() => assessStack({ systems: ["Shopify"] }, small)).toThrow(/stack alias/);
  });

  it("names only catalog ids in its plays", () => {
    for (const play of STACK_PLAYS) for (const need of play.needs) for (const id of need.ids ?? []) expect(byId.has(id), `${play.id}: ${id}`).toBe(true);
    for (const play of STACK_PLAYS) for (const need of play.needs) if (need.suggest) expect(byId.has(need.suggest), need.suggest).toBe(true);
  });
});

describe("the report", () => {
  const a = assessStack({
    systems: ["Shopify", "Stripe", "TikTok Shop", "Lovable", "Edge"],
    detected: [{ id: "klaviyo", name: "Klaviyo", kind: "script", evidence: "static.klaviyo.com" }],
  });
  const report = renderStackReport(a, {
    business: "Example | Jewelers",
    date: "2026-12-17",
    website: "https://example.com",
    departmentNames: new Map([["sales", "Sales and POS"]]),
    settings: new Map([["STRIPE_SECRET_KEY", { name: "STRIPE_SECRET_KEY", kind: "secret", description: "Restricted | read-only key" }]]),
  });

  it("leads with the summary and covers every section", () => {
    expect(report.startsWith("# Stack assessment: Example | Jewelers\n")).toBe(true);
    for (const heading of ["## Summary", "## Systems", "## Plays", "## Spin-up plan", "## What to collect", "## Worth adding", "## Instance settings draft"]) expect(report).toContain(heading);
    expect(report).toContain("website read: https://example.com");
    expect(report).toContain("Sales and POS");
    expect(report).toContain("website (`static.klaviyo.com`)");
  });

  it("escapes table cells and says where secrets go", () => {
    expect(report).toContain("Restricted \\| read-only key");
    expect(renderStackReport(a, { business: "B", date: "2026-12-17", settings: new Map([["STRIPE_SECRET_KEY", { name: "STRIPE_SECRET_KEY", kind: "secret", description: "a\\|b" }]]) })).toContain("a\\\\\\|b");
    expect(report).toContain("Never into chat, email or a repo");
    expect(report).toMatch(/\| `SHOPIFY_SHOP_DOMAIN` \| \? \| See docs\/integrations\.md \|/);
  });

  it("drafts instance settings with no secret values", () => {
    const env = instanceEnvLines(a, "Example Jewelers");
    expect(env).toContain("ORGANIZATION_ID=example-jewelers");
    expect(env).toContain("ENABLED_INTEGRATIONS=");
    expect(env.join("\n")).not.toMatch(/SECRET|TOKEN|KEY=/);
    expect(instanceEnvLines(assessStack({ systems: [] }), "X\nY")).toContain("INSTANCE_NAME=X Y");
  });

  it("makes a valid organization id from any name", () => {
    expect(organizationIdFor("Fine & Co. Jewelers")).toBe("fine-and-co-jewelers");
    expect(organizationIdFor("!!")).toBe("new-store");
    expect(organizationIdFor("a".repeat(100))).toHaveLength(63);
  });

  it("renders a stack with nothing on day one", () => {
    const empty = renderStackReport(assessStack({ systems: ["Lovable"] }), { business: "Nobody", date: "2026-12-17" });
    expect(empty).toContain("**0 of 1** systems");
    expect(empty).toContain("none yet");
    expect(empty).toContain("1** system isn't on the map yet");
    expect(empty).not.toContain("## What to collect");
  });
});
