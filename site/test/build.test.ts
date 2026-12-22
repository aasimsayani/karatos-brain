import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy } from "../server.js";
import { INTEGRATIONS, selfServeIntegrations } from "../../packages/core/src/index.js";
import { RETAIL_DEPARTMENTS } from "../../packages/retail/src/index.js";
import { PAYBACK_INPUTS, PAYBACK_LINES, VALUE_LABELS, corePriceDollars, dollars, paybackDefaults, paybackLine } from "../build.js";
import { CONTACT_ANCHOR, CORE_PRICE, HERO_SYSTEMS, DOMAIN_LABELS, DOMAIN_VALUE, FONTS, MANAGED_PRICE, PLAYS, REPORT_URL, WRITE_RULES, buildingNow, domainLabel, renderValueCards, earlyAccessNote, escapeHtml, renderIntegrationsPage, renderSite, SETUP_FEE_LINE, INTEGRATIONS_PATH } from "../build.js";

const html = renderSite();
/** The connector directory, what each connection is worth and the partner section live on their own page. */
const page = renderIntegrationsPage();
const sectionOf = (id: string, from = html) => {
  const start = from.indexOf(`<section id="${id}"`);
  return start < 0 ? "" : from.slice(start, from.indexOf("</section>", start));
};

describe("KaratOS website", () => {
  it("explains the support key without promising more than it does", () => {
    const section = html.slice(html.indexOf('<section id="your-data">'), html.indexOf('<section id="departments">'));
    expect(section).toContain("support key");
    expect(section).toMatch(/never your sales, customers, amounts or recommendations/);
    expect(section).toMatch(/how many records came in each day/);
    expect(section).toMatch(/can't change anything/);
  });

  it("lists every data integration from the catalog", () => {
    const missing = INTEGRATIONS.filter((i) => i.departments.length > 0 && !page.includes(`<h3>${escapeHtml(i.name)}</h3>`)).map((i) => i.id);
    expect(missing).toEqual([]);
  });

  it("marks built connectors, and exactly the planned self-serve integrations as being built now", () => {
    const building = buildingNow();
    expect(building.length).toBe(selfServeIntegrations().filter((i) => i.status === "planned").length);
    const built = INTEGRATIONS.filter((i) => i.status === "built");
    expect(built.map((i) => i.id)).toContain("shopify");
    expect(page.match(/pill gold">Connector built/g)?.length).toBe(built.length);
    // Built connectors lead the directory.
    expect(page.indexOf(escapeHtml(built[0]!.name))).toBeLessThan(page.indexOf(escapeHtml(building[0]!.name)));
    expect(page.match(/pill gold">Building now/g)?.length).toBe(building.length);
    expect(page).toContain(`<strong>${building.length}</strong><span>building now</span>`);
  });

  it("explains what each built connector gives the business, and names the best-known ones in the hero", () => {
    const built = INTEGRATIONS.filter((i) => i.status === "built");
    for (const integration of built) {
      const list = `<ul class="caps" aria-label="What you get with ${escapeHtml(integration.name)}">`;
      expect(page).toContain(list);
      for (const capability of integration.capabilities ?? []) expect(page).toContain(`<li>${escapeHtml(capability)}</li>`);
    }
    // The hero names systems a jeweler recognises and counts the rest, so it reads in one glance.
    const featured = HERO_SYSTEMS.filter((id) => built.some((i) => i.id === id));
    for (const id of featured) expect(earlyAccessNote()).toContain(built.find((i) => i.id === id)!.name);
    expect(earlyAccessNote()).toContain(`and ${built.length - featured.length} more`);
    expect(earlyAccessNote().length).toBeLessThan(240);
    // Built is not the same as running on a live account, so the hero never says "connected" or "works today".
    expect(earlyAccessNote()).not.toMatch(/connected|works today/i);
    expect(page.match(/<ul class="caps"/g)?.length).toBe(built.length);
    expect(html).toContain(`<p class="note">${escapeHtml(earlyAccessNote())}</p>`);
  });

  it("shows every retail department and its purpose", () => {
    for (const department of RETAIL_DEPARTMENTS) expect(html).toContain(escapeHtml(department.purpose));
  });

  it("sends broken-system reports to the private form first, with the public form as the alternative", () => {
    const campaign = html.slice(html.indexOf('<section id="broken"'), html.indexOf("</section>", html.indexOf('<section id="broken"')));
    expect(campaign).toContain(`href="${CONTACT_ANCHOR}" data-interest="broken_system">Tell us privately</a>`);
    expect(campaign).toContain(`href="${REPORT_URL}"`);
    expect(campaign).not.toContain("on the way");
    expect(REPORT_URL).toContain("template=integration-request.yml");
    expect(html).toContain('name="interests" value="broken_system"');
    expect(html).toContain('<input name="system" maxlength="160"');
    expect(html).toContain("'seats','system','message'");
  });

  it("sets type in self-hosted IBM Plex, with no third-party font requests", () => {
    expect(html).not.toMatch(/fonts\.googleapis|fonts\.gstatic|rel="stylesheet"/);
    expect(html).not.toMatch(/Fraunces|Inter,/);
    for (const f of FONTS) {
      expect(html).toContain(`@font-face{font-family:'${f.family}';font-style:normal;font-weight:${f.weight};font-display:swap;src:url(/fonts/${f.file}) format('woff2')}`);
      expect(html.includes(`<link rel="preload" href="/fonts/${f.file}" as="font" type="font/woff2" crossorigin>`)).toBe(f.preload);
    }
    // The first screen's body and heading weights; preloading more would delay the first paint.
    expect([...html.matchAll(/rel="preload" href="\/fonts\/([^"]+)"/g)].map((m) => m[1])).toEqual(["plex-sans-400.woff2", "plex-sans-600.woff2"]);
    // Every weight the page asks for has a face, so no browser fakes a bold.
    const weights = new Set([...html.matchAll(/font-weight:(\d{3})/g)].map((m) => Number(m[1])));
    const sansWeights = new Set(FONTS.filter((f) => f.family === "IBM Plex Sans").map((f) => f.weight));
    expect([...weights].filter((w) => !sansWeights.has(w as 400))).toEqual([]);
    const body = html.slice(html.indexOf("body{margin:0"), html.indexOf("}", html.indexOf("body{margin:0")));
    expect(body).toContain("font:17px/1.6 var(--sans)");
    expect(html).toContain("--sans:'IBM Plex Sans',system-ui");
    expect(html).toContain("--mono:'IBM Plex Mono',ui-monospace");
  });

  it("spaces the page on one 8px scale, with every section and the hero padded the same", () => {
    const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    expect(css).toContain("--space-1:8px;--space-2:16px;--space-3:24px;--space-4:32px;--space-5:48px;--section:clamp(64px,9vw,96px);");
    expect(css).toContain(".hero{padding-top:var(--section);padding-bottom:var(--section);");
    expect(css).toContain("section{padding:var(--section) 0;");
    expect(css).toContain("footer{padding:var(--space-5) 0;");
    // Heading, intro and content keep the same rhythm in every section.
    expect(css).toContain(".section-intro{color:var(--ink-2);max-width:62ch;margin:var(--space-2) 0 var(--space-5);");
    expect(css).toContain("margin-bottom:var(--space-2);line-height:1.4}");
    // Any spacing written in pixels stays on a 4px grid, so nothing sits a few pixels off.
    const offGrid = [...css.matchAll(/(?:^|[;{])((?:padding|margin|gap)(?:-[a-z]+)?):([^;}]+)/g)]
      .flatMap((m) => [...m[2]!.matchAll(/(\d+)px/g)].map((n) => ({ rule: `${m[1]}:${m[2]}`, px: Number(n[1]) })))
      .filter((v) => v.px % 4 !== 0)
      .map((v) => v.rule);
    expect(offGrid).toEqual([]);
  });

  it("lines up the plans' fine print and buttons across cards", () => {
    expect(html).toContain(".plan .price+p{flex:1}");
    expect(html).toContain(".plan .btn{margin-top:var(--space-2);align-self:flex-start}");
  });

  it("keeps the hero inside the page gutter on phones", () => {
    // The hero shares an element with .wrap; a padding shorthand there would zero the side gutter.
    expect(html).toContain('<div class="wrap hero">');
    expect(html).not.toMatch(/\.hero\{padding:/);
  });

  it("folds the directory by category, so the growing catalog doesn't block the first paint and links land where they point", () => {
    // Skipped sections were sized by guess, which sent nav links to the wrong place on long pages.
    expect(html + page).not.toContain("content-visibility");
    // Every category starts folded so the page stays short; a #cat- link or a filter opens its group.
    expect(page.match(/<details class="group"[^>]*>/g)!.filter((t) => t.includes(" open"))).toHaveLength(0);
    expect(page).toContain("function openFromHash()");
    // The hero is not a section, so the first screen always renders straight away.
    expect(html).not.toMatch(/<section[^>]*class="[^"]*hero/);
  });

  it("only uses Mono at a weight it ships", () => {
    const monoWeights = FONTS.filter((f) => f.family === "IBM Plex Mono").map((f) => `font-weight:${f.weight}`);
    // Only the stylesheet: scanning the whole page backtracks across every card and grows with the catalog.
    const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    const rules = css.match(/[^{}]+\{[^{}]*font-family:var\(--mono\)[^{}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThan(4);
    for (const rule of rules) {
      const w = rule.match(/font-weight:\d{3}/)?.[0];
      if (w) expect(monoWeights, rule).toContain(w);
    }
  });

  it("keeps small gold and grey text at WCAG AA contrast", () => {
    expect(html).toContain("--muted:#6b665b");
    expect(html).toContain("--gold-text:#82632a");
    for (const rule of [".eyebrow{", ".example .tag{", ".pill.gold{"]) {
      const css = html.slice(html.indexOf(rule), html.indexOf("}", html.indexOf(rule)));
      expect(css).toContain("color:var(--gold-text)");
    }
  });

  it("runs under the strict content policy: one inline script and style, no inline handlers or style attributes", () => {
    // Any casing or attributes count: exactly one bare <script> and one bare <style>, nothing else.
    expect(html.match(/<script\b[^>]*>/gi)).toEqual(["<script>"]);
    expect(html.match(/<style\b[^>]*>/gi)).toEqual(["<style>"]);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/javascript:/i);
    const csp = contentSecurityPolicy(html);
    expect(csp).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/]+=*'$|script-src 'self' 'sha256-[A-Za-z0-9+/]+=*';/);
  });

  it("shows systems working together: 4 to 6 illustrative plays, each combining 3 or 4 catalog systems into one result", () => {
    const together = sectionOf("together");
    expect(together).toContain('<span class="eyebrow">What it solves</span>');
    expect(together).toContain("<h2>One system knows a little. Together they know what to do.</h2>");
    expect(PLAYS.length).toBeGreaterThanOrEqual(4);
    expect(PLAYS.length).toBeLessThanOrEqual(6);
    const cards = together.split('<li class="play">').slice(1);
    expect(cards).toHaveLength(PLAYS.length);
    const byId = new Map(INTEGRATIONS.map((i) => [i.id, i]));
    PLAYS.forEach((play, n) => {
      const card = cards[n]!;
      expect(card).toContain('<span class="tag">Illustrative</span>');
      expect(card).toContain(`<h3>${escapeHtml(play.title)}</h3>`);
      expect(play.systems.length).toBeGreaterThanOrEqual(3);
      expect(play.systems.length).toBeLessThanOrEqual(4);
      expect(new Set(play.systems).size).toBe(play.systems.length);
      const named = [...card.matchAll(/<ul class="play-systems"[^>]*>(.*?)<\/ul>/g)][0]![1]!;
      expect(named).toBe(play.systems.map((id) => `<li>${escapeHtml(byId.get(id)!.name)}</li>`).join(""));
      expect(card.match(/<p class="play-action">/g)).toHaveLength(1);
      expect(card).toContain(`<strong>Result:</strong> ${escapeHtml(play.action)}`);
      expect(card).toContain(`<p class="play-value"><strong>${VALUE_LABELS[play.value.kind]}:</strong> ${escapeHtml(play.value.how)}</p>`);
    });
    // Each kind of value appears, so the section sells both money made and money saved.
    expect(new Set(PLAYS.map((p) => p.value.kind))).toEqual(new Set(["makes", "saves", "protects"]));
    expect(together.match(/<span class="tag">Illustrative<\/span>/g)).toHaveLength(PLAYS.length);
  });

  it("shows what it puts back: an estimate from the visitor's own numbers, set against the price", () => {
    const payback = sectionOf("payback");
    expect(payback).toContain("<h2>You pay us. We show you, in dollars, what we put back.</h2>");
    expect(payback).toContain(`Core costs ${CORE_PRICE} a store a month.`);
    expect(payback).toContain("the result is an estimate, not a promise");
    expect(payback).toContain("KaratOS keeps a ledger of what it actually returned");
    expect(payback).not.toContain("being built now");
    expect(html).toContain('<a href="#payback">Payback</a>');
    // Every input is labeled, starts at its guess and can't go below zero.
    for (const i of PAYBACK_INPUTS) {
      const unit = i.unit === "%" ? " (%)" : i.unit === "$" ? " ($)" : "";
      expect(payback).toContain(`<label>${escapeHtml(i.label)}${unit}<input type="number" inputmode="decimal" min="0" max="${i.max}" step="any" name="${i.id}" value="${i.value}" data-unit="${i.unit}"></label>`);
    }
    expect(new Set(PAYBACK_INPUTS.map((i) => i.id)).size).toBe(PAYBACK_INPUTS.length);
    // Each line multiplies only real inputs, and the page prints what the code works out.
    const start = paybackDefaults();
    let total = 0;
    for (const l of PAYBACK_LINES) {
      expect(l.factors.every((f) => PAYBACK_INPUTS.some((i) => i.id === f))).toBe(true);
      const value = paybackLine(l, start);
      expect(value).toBeGreaterThan(0);
      total += value;
      expect(payback).toContain(`<li data-factors="${l.factors.join(" ")}" data-per="${l.per}"><span class="pb-kind">${VALUE_LABELS[l.kind]}</span><strong>${escapeHtml(l.title)}</strong><span class="pb-how">${escapeHtml(l.how)}</span><output>${dollars(value)}</output></li>`);
    }
    expect(new Set(PAYBACK_LINES.map((l) => l.kind))).toEqual(new Set(["makes", "saves"]));
    expect(payback).toContain(`About <output id="pb-total">${dollars(total)}</output> a month, or <output id="pb-times">${(total / corePriceDollars()).toFixed(1)}</output>× what Core costs.`);
    expect(corePriceDollars()).toBe(299);
  });

  it("works a line out the same way on the page as in the build", () => {
    const winback = PAYBACK_LINES.find((l) => l.id === "winback")!;
    // 10 clients × 10% × $1,500 × 45% = $675 a month.
    expect(paybackLine(winback, paybackDefaults())).toBeCloseTo(675);
    expect(paybackLine(PAYBACK_LINES.find((l) => l.id === "aged")!, paybackDefaults())).toBeCloseTo((50000 * 0.2 * 0.3) / 12);
    expect(paybackLine(winback, { ...paybackDefaults(), lapsed: 0 })).toBe(0);
    expect(() => paybackLine({ ...winback, factors: ["nope"] }, {})).toThrow("nope, which is not an input");
    expect(dollars(1234.5)).toBe("$1,235");

    // Run the page's own script against a small stand-in for the form, with new numbers typed in.
    const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));
    const from = script.lastIndexOf("(function(){", script.indexOf("getElementById('payback-form')"));
    const block = script.slice(from, script.indexOf("(function(){\n  var form=document.getElementById('inquiry')"));
    const typed: Record<string, number> = { ...paybackDefaults(), lapsed: 40, margin: 50, goldLag: -5, agedStock: 80000 };
    const elements = PAYBACK_INPUTS.map((i) => ({ name: i.id, value: String(typed[i.id]), dataset: { unit: i.unit } }));
    const outputs = new Map<string, { textContent: string }>();
    const lines = PAYBACK_LINES.map((l) => {
      const out = { textContent: "" };
      outputs.set(l.id, out);
      return { dataset: { factors: l.factors.join(" "), per: String(l.per) }, querySelector: () => out };
    });
    const total = { textContent: "" };
    const times = { textContent: "" };
    let onInput: (() => void) | undefined;
    const form = { elements, addEventListener: (type: string, fn: () => void) => void (type === "input" && (onInput = fn)) };
    const document = {
      getElementById: (id: string) => ({ "payback-form": form, "pb-total": total, "pb-times": times })[id],
      querySelectorAll: () => lines,
    };
    new Function("document", block)(document);
    onInput!();
    const expected = { ...typed, goldLag: 0 };
    let sum = 0;
    for (const l of PAYBACK_LINES) {
      const value = paybackLine(l, expected);
      sum += value;
      expect(outputs.get(l.id)!.textContent, l.id).toBe(dollars(value));
    }
    expect(total.textContent).toBe(dollars(sum));
    expect(times.textContent).toBe((sum / 299).toFixed(1));
  });

  it("names only systems that are in the integrations catalog", () => {
    const ids = new Set(INTEGRATIONS.map((i) => i.id));
    expect(PLAYS.flatMap((p) => p.systems).filter((id) => !ids.has(id))).toEqual([]);
    // The build stops rather than publish a play naming a system we don't have.
    expect(() => renderSite([{ title: "Made up", systems: ["shopify", "not_a_system", "stripe"], action: "Nothing.", value: { kind: "makes", how: "nothing." } }])).toThrow(/not_a_system/);
  });

  it("explains careful write-back in plain language, with every safeguard named", () => {
    const writeBack = sectionOf("write-back");
    expect(writeBack).toContain("<h2>Reads freely. Writes carefully.</h2>");
    const text = writeBack.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/\s+/g, " ");
    for (const claim of [
      "Every connection starts read-only",
      "Writing back is off until your business turns it on, per system and per action",
      "prefers a draft or a new note over changing a record",
      "it never deletes",
      "A person approves each write",
      "re-checks the record right before writing",
      "Capped per day",
      "reads the record back to confirm it landed",
      "Every write can be undone",
      "all writes to that system stop until a person checks",
      "Your systems stay the source of truth",
      "rather than becoming another database to pay for",
    ]) expect(text, claim).toContain(claim);
    expect(writeBack.match(/<li><h3>/g)).toHaveLength(WRITE_RULES.length);
    expect(text.toLowerCase()).not.toMatch(/refuse|delete records|deletes records/);
  });

  it("points the hero, steps and nav at many connected systems and careful write-back", () => {
    const hero = html.slice(html.indexOf('<div class="wrap hero">'), html.indexOf("</div>", html.indexOf('<div class="wrap hero">')));
    expect(hero).toContain("For jewelers, watch dealers, wholesalers, manufacturers and the businesses that serve them");
    expect(hero).toContain("connects the many systems");
    // Write-back is explained in the steps and its own section; the hero stays one sentence.
    expect(hero.match(/<p class="lede">[^<]*<\/p>/)![0].length).toBeLessThan(260);
    const how = sectionOf("how");
    const mapped = INTEGRATIONS.filter((i) => i.departments.length > 0).length;
    expect(how).toContain(`from ${mapped} systems on our map`);
    expect(how).toContain("<h3>Connect everything, read-only</h3>");
    expect(how).toContain("<h3>Act, and write back carefully</h3>");
    const nav = html.slice(html.indexOf("<nav>"), html.indexOf("</nav>"));
    expect(nav).toContain('<a href="#together">What it solves</a>');
    expect(nav).toContain('<a href="#services">Pricing</a>');
    // Few enough links to read at a glance.
    expect(nav.match(/<a /g)!.length).toBeLessThanOrEqual(7);
    // Every nav link lands on a section that exists.
    for (const [, id] of nav.matchAll(/href="#([^"]+)"/g)) expect(html).toContain(`id="${id}"`);
  });

  it("puts what a first-time visitor needs first, and the detail after", () => {
    // A visitor gives the page about a minute: the pilot, problems, how, payback and price come before the reference sections.
    const at = (id: string) => html.indexOf(`<section id="${id}"`);
    const path = ["pilot", "together", "how", "payback", "services"].map(at);
    const detail = ["write-back", "departments", "integrations"].map(at);
    for (const i of [...path, ...detail]) expect(i).toBeGreaterThan(0);
    expect(path).toEqual([...path].sort((a, b) => a - b));
    expect(Math.max(...path)).toBeLessThan(Math.min(...detail));
    // The pilot sign-up follows the morning list straight away.
    expect(html.indexOf("<section", html.indexOf('<div class="wrap hero">'))).toBe(html.indexOf('<section id="pilot"'));
  });

  it("keeps the home page short on a phone by giving the full connector list its own page", () => {
    // The directory, what each connection is worth and the partner section are on the integrations page only.
    for (const id of ["value", "partners"]) {
      expect(html).not.toContain(`<section id="${id}"`);
      expect(page).toContain(`<section id="${id}"`);
    }
    expect(html).not.toContain('<div id="cards">');
    expect(page).toContain('<div id="cards">');
    // The home page links to it from the nav and from a short integrations section.
    expect(INTEGRATIONS_PATH).toBe("/integrations/");
    expect(html).toContain(`<a href="${INTEGRATIONS_PATH}">Integrations</a>`);
    expect(sectionOf("integrations")).toMatch(/<a class="btn primary" href="\/integrations\/">See all \d+ systems<\/a>/);
    // The directory was most of the page's length.
    expect(html.length).toBeLessThan(page.length);
    // The integrations page links back to the home page's sections and form, never to anchors it doesn't have.
    for (const [, id] of page.matchAll(/href="#([^"]+)"/g)) expect(page, id).toContain(`id="${id}"`);
    expect(page).toContain('<a href="/#pilot">Pilot</a>');
    expect(page).toContain(`<link rel="canonical" href="https://karatos.app/integrations/">`);
    expect(page).not.toContain("karatos-connected");
  });

  it("labels every catalog domain in plain language", () => {
    for (const integration of INTEGRATIONS) expect(DOMAIN_LABELS[integration.domain], integration.domain).toBeTruthy();
    expect(domainLabel("pos")).toBe("Point of sale");
    expect(domainLabel("future")).toBe("Future");
  });

  it("serves the page under exactly the strict policy, with the inline script and style allowed only by hash", () => {
    const hash = (tag: string) => {
      const m = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))!;
      return `'sha256-${createHash("sha256").update(m[1]!, "utf8").digest("base64")}'`;
    };
    expect(contentSecurityPolicy(html)).toBe(
      [
        "default-src 'none'",
        `script-src 'self' ${hash("script")}`,
        `style-src 'self' ${hash("style")}`,
        "font-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
    );
    // No external scripts, styles, images or frames: the page loads only from itself.
    expect(html).not.toMatch(/<(script|img|iframe)\b[^>]*\ssrc=/i);
    // The canonical link names the page's own address and loads nothing.
    expect(html).not.toMatch(/<link\b(?![^>]*rel="canonical")[^>]*href="https?:/i);
  });

  it("names no client", () => {
    expect(html.toLowerCase()).not.toContain("fuse");
  });

  it("escapes text taken from the catalog", () => {
    expect(escapeHtml(`<a href="x">Tom's & co</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;Tom&#39;s &amp; co&lt;/a&gt;");
  });

  it("prices Core and Managed per store and quotes multi-store and custom work", () => {
    expect(html).toContain(`<strong>${CORE_PRICE}</strong> per store per month`);
    expect(html).toContain(`<strong>${MANAGED_PRICE}</strong> per store per month`);
    expect(html).not.toContain("per user per month");
    expect(html.match(/<strong>By quote<\/strong>/g)?.length).toBe(1);
    // Three plans, the pilot and the broken-systems campaign; the partner section links back from its own page.
    expect(html.split(`href="${CONTACT_ANCHOR}"`).length - 1).toBe(5);
    expect(page).toContain(`href="/${CONTACT_ANCHOR}">Talk to us about partnering</a>`);
    // Both plans say when the setup fee is quoted, so it never reads as an unpriced "it depends".
    expect(html).not.toContain("One-time setup fee.</");
    expect(html.split(`<p class="fine">${SETUP_FEE_LINE} Extra seats $49 a month.</p>`).length - 1).toBe(2);
    // Managed is the featured plan.
    const featured = html.slice(html.indexOf('<li class="plan featured">'));
    expect(featured.slice(0, featured.indexOf("</li>"))).toContain("<h3>Managed</h3>");
  });

  it("leads the header with Custom services instead of a GitHub button", () => {
    const header = html.slice(html.indexOf('<header class="nav">'), html.indexOf("</header>"));
    expect(header).toContain('href="#services">Custom services</a>');
    expect(header).not.toContain("GitHub");
  });

  it("sends quote requests to the private form, with each plan's interest preselected", () => {
    expect(html).toContain('<form id="inquiry"');
    for (const interest of ["pilot", "brain_console", "maintenance", "custom_services", "broken_system"]) {
      expect(html).toContain(`data-interest="${interest}"`);
      expect(html).toContain(`name="interests" value="${interest}"`);
    }
    expect(html).toContain("fetch('/api/inquiry'");
    expect(html).not.toContain("custom-services.yml");
  });

  it("says what each kind of connection is worth, connected kinds first, naming what is built", () => {
    const value = sectionOf("value", page);
    const domains = [...new Set(INTEGRATIONS.filter((i) => i.departments.length > 0).map((i) => i.domain))];
    for (const domain of domains) {
      expect(DOMAIN_VALUE[domain], domain).toBeTruthy();
      expect(value).toContain(`<h3>${escapeHtml(DOMAIN_VALUE[domain]!.question)}</h3>`);
    }
    expect(value.match(/<li class="value">/g)?.length).toBe(domains.length);
    const built = INTEGRATIONS.filter((i) => i.status === "built" && i.departments.length > 0);
    for (const i of built) expect(value).toContain(escapeHtml(i.name));
    // Every card for a kind with a built system comes before any card without one.
    const cards = value.split('<li class="value">').slice(1);
    const live = cards.map((c) => c.includes("Built:"));
    // Once every kind has a built system, no card is without one.
    const firstBare = live.indexOf(false);
    expect(firstBare === -1 ? live.length : firstBare).toBe(live.filter(Boolean).length);
    expect(live.filter(Boolean).length).toBe(new Set(built.map((i) => i.domain)).size);
    const bare = cards.find((c) => !c.includes("Built:") && !c.includes("Building now:"));
    if (bare) expect(bare).toMatch(/On the roadmap:<\/strong> \d+ system/);
  });

  it("puts value cards with a connected system first, keeps catalog order otherwise, and counts the rest", () => {
    const spec = (id: string, domain: string, status: "built" | "planned") => ({ ...INTEGRATIONS[0]!, id, name: `${id} <name>`, domain, status }) as (typeof INTEGRATIONS)[number];
    const values = DOMAIN_VALUE as Record<string, { question: string; why: string }>;
    values.test_a = { question: "Planned & only?", why: "<why a>" };
    values.test_b = { question: "Being built?", why: "why b" };
    values.test_c = { question: "Connected?", why: "why c" };
    try {
      const out = renderValueCards(
        [spec("a1", "test_a", "planned"), spec("a2", "test_a", "planned"), spec("b1", "test_b", "planned"), spec("b2", "test_b", "planned"), spec("c1", "test_c", "built")],
        new Set(["b1"]),
      );
      const cards = out.split('<li class="value">').slice(1);
      expect(cards.map((c) => c.match(/<h3>(.*)<\/h3>/)![1])).toEqual(["Connected?", "Planned &amp; only?", "Being built?"]);
      expect(cards[0]).toContain("<strong>Built:</strong> c1 &lt;name&gt;</p>");
      expect(cards[1]).toContain("<p>&lt;why a&gt;</p>");
      expect(cards[1]).toContain("<strong>On the roadmap:</strong> 2 systems</p>");
      expect(cards[2]).toContain("<strong>Building now:</strong> b1 &lt;name&gt;</p>");
      expect(cards[2]).not.toContain("b2");
      expect(renderValueCards([spec("a1", "test_a", "planned")], new Set())).toContain("<strong>On the roadmap:</strong> 1 system</p>");
    } finally {
      delete values.test_a;
      delete values.test_b;
      delete values.test_c;
    }
  });

  it("links the hero and the nav to the live demo", () => {
    const hero = html.slice(html.indexOf('<div class="wrap hero">'), html.indexOf('<ul class="proof"'));
    expect(hero).toContain('<a class="btn ghost" href="/demo/">Try the live demo</a>');
    expect(hero).toContain("made-up store running on the real connectors");
    const nav = html.slice(html.indexOf("<nav>"), html.indexOf("</nav>"));
    expect(nav).toContain('<a href="/demo/">Demo</a>');
  });

  it("hides the nav links before they would crowd the header", () => {
    expect(html).toContain(".nav nav a{text-decoration:none;white-space:nowrap}");
    expect(html).toContain("@media (max-width:1120px){.nav nav{display:none}}");
  });

  it("stops the build when a kind of connection has no value written for it", () => {
    const domain = "ecommerce";
    const saved = DOMAIN_VALUE[domain]!;
    delete (DOMAIN_VALUE as Record<string, unknown>)[domain];
    try {
      expect(() => renderSite()).toThrow("domain ecommerce has data sources but no entry in DOMAIN_VALUE");
    } finally {
      (DOMAIN_VALUE as Record<string, unknown>)[domain] = saved;
    }
  });

  it("invites jewelers to the pilot, sending sign-ups to the private form", () => {
    const pilot = sectionOf("pilot");
    // The line and the button agree: sign-ups are open, so the button works today.
    expect(pilot).toContain("<strong>Open now</strong>");
    // An offer tied to a date goes stale unless someone remembers to take it down, so the pilot names none.
    for (const text of [pilot, page]) expect(text).not.toMatch(/holiday pilot|testing weekend|Black Friday/i);
    expect(pilot).not.toMatch(/\b(January|February|March|April|May|June|July|August|September|October|November|December) \d/);
    expect(pilot).toContain(`href="${CONTACT_ANCHOR}" data-interest="pilot">Join the pilot</a>`);
    expect(pilot).toContain("Nothing in your systems is changed.");
    const hero = html.slice(html.indexOf('<div class="wrap hero">'), html.indexOf('<section id="pilot"'));
    expect(hero).toContain('<a class="btn primary" href="#pilot">Join the pilot</a>');
    expect(html).toContain('<a href="#pilot">Pilot</a>');
  });
});
