import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { INTEGRATIONS, STACK_ALIASES, assessStack } from "../../packages/core/src/index.js";
import { CHECK_ASSESS, CHECK_CHIPS, CHECK_PATH, checkData, checkScript } from "../check.js";
import { renderCheckPage, renderIntegrationsPage, renderSite } from "../build.js";
import { contentSecurityPolicy } from "../server.js";

const data = checkData(new Map([["sales", "Sales and POS"]]));
type BrowserResult = {
  systems: string[];
  unknown: string[];
  coverage: number;
  dayOneCount: number;
  total: number;
  departmentsDayOne: string[];
  departmentsLater: string[];
  plays: { title: string; status: string; missing: { label: string; suggest: string }[] }[];
  suggestions: string[];
};
const browserAssess = runInNewContext(`(${CHECK_ASSESS})`) as (d: unknown, names: string[]) => BrowserResult;
const inBrowser = (names: string[]) => browserAssess(JSON.parse(JSON.stringify(data)), names);

/** A repeatable pseudo-random stream, so a failing stack can be reproduced. */
function random(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    return x / 2 ** 31;
  };
}

describe("the check page's script", () => {
  const compare = (names: string[]) => {
    const core = assessStack({ systems: names });
    const page = inBrowser(names);
    const label = names.join(", ");
    expect(page.systems.sort(), label).toEqual(core.systems.filter((s) => s.id).map((s) => s.id!).sort());
    expect(page.unknown.length, label).toBe(core.counts.unmapped);
    expect(page.coverage, label).toBe(core.dayOneCoverage);
    expect(page.departmentsDayOne, label).toEqual(core.departmentsDayOne);
    expect(page.departmentsLater, label).toEqual(core.departmentsLater);
    expect(page.plays.map((p) => p.status), label).toEqual(core.plays.map((p) => p.status));
    expect(page.suggestions.sort(), label).toEqual(core.suggestions.map((s) => s.id).sort());
  };

  it("agrees with the assessment on hand-picked stacks", () => {
    compare(["Shopify", "Stripe", "Chase", "Etsy", "TikTok Shop", "ChatGPT Ads", "Metricool", "Lovable"]);
    compare(["The Edge", "QuickBooks Desktop", "Quo", "Instagram", "Klaviyo", "our shopify store", "Edge"]);
    compare(["Square POS", "Klaviyo app", "Metals-API", "Stuller", "RapNet", "Slack", "QBO", "Google Drive"]);
    compare([]);
    compare(["", "  ", "x"]);
  });

  it("agrees with the assessment on 300 random stacks of catalog names, aliases and noise", () => {
    const names = [...INTEGRATIONS.map((i) => i.name), ...Object.values(STACK_ALIASES).flat(), "Lovable", "GuruDiamonds", "our pos", "Edge", "Google"];
    const next = random(42);
    for (let n = 0; n < 300; n++) {
      const size = 1 + Math.floor(next() * 12);
      compare(Array.from({ length: size }, () => names[Math.floor(next() * names.length)]!));
    }
  });

  it("knows every catalog system, with a tier label and a built route only for systems that need one", () => {
    for (const spec of INTEGRATIONS) {
      const [name, tier, , route] = data.s[spec.id]!;
      expect(name).toBe(spec.name);
      expect(data.t[tier]).toBeTruthy();
      if (route) expect(data.s[route]![1]).toMatch(/built|live_checked/);
    }
  });

  it("offers chips only for catalog systems", () => {
    for (const [id, label] of CHECK_CHIPS) expect(inBrowser([label]).systems, label).toEqual([id]);
  });

  it("can't close its own script tag, whatever the catalog says", () => {
    const script = checkScript({ ...data, t: { ...data.t, unmapped: "</script><b>" } });
    expect(script).not.toMatch(/<\/script/i);
    expect(script).toContain("\\u003c/script>\\u003cb>");
  });
});

describe("the check page", () => {
  const page = renderCheckPage();

  it("runs under the strict content policy: one inline script and style, no inline handlers or style attributes", () => {
    expect(page.match(/<script\b[^>]*>/gi)).toEqual(["<script>"]);
    expect(page.match(/<style\b[^>]*>/gi)).toEqual(["<style>"]);
    expect(page).not.toMatch(/\son[a-z]+\s*=/i);
    expect(page).not.toMatch(/\sstyle\s*=/i);
    expect(contentSecurityPolicy(page)).toContain("script-src 'self' 'sha256-");
  });

  it("says nothing typed leaves the page and sends no request", () => {
    expect(page).toContain("Nothing you type leaves this page.");
    const script = page.slice(page.indexOf("<script>"), page.indexOf("</script>"));
    expect(script).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon/);
  });

  it("has its own address, links only to anchors that exist, and names no client", () => {
    expect(CHECK_PATH).toBe("/check/");
    expect(page).toContain('<link rel="canonical" href="https://karatos.app/check/">');
    for (const [, id] of page.matchAll(/href="#([^"]+)"/g)) expect(page, id).toContain(`id="${id}"`);
    expect(page.toLowerCase()).not.toContain("fuse");
  });

  it("is linked from the home page and the integrations page", () => {
    expect(renderSite()).toContain(`href="${CHECK_PATH}">Check your systems</a>`);
    expect(renderIntegrationsPage()).toContain(`href="${CHECK_PATH}">Check your systems</a>`);
  });
});
