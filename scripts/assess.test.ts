import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AssessCliError, fetchStorefront, parseAssessArgs, privateAddress, renderInstanceEnv, runAssessment, settingsMap, splitSystems, storefrontUrl } from "./assess.js";

const run = promisify(execFile);
const root = new URL("..", import.meta.url);

const STOREFRONT = `<html><head>
<script src="https://cdn.shopify.com/s/files/theme.js"></script>
<script src="https://static.klaviyo.com/onsite/js/klaviyo.js"></script>
<script src="https://js.afterpay.com/afterpay-1.x.js"></script>
</head><body><a href="https://www.etsy.com/shop/Example">Etsy</a></body></html>`;

describe("arguments", () => {
  it("collects systems from repeated and comma or semicolon lists", () => {
    const args = parseAssessArgs(["--systems", "Shopify, Square", "--systems", "QuickBooks; Quo", "--business", " Gem Co ", "--segment", "wholesale", "--json", "--out", "x"]);
    expect(args).toMatchObject({ systems: ["Shopify", "Square", "QuickBooks", "Quo"], business: "Gem Co", segment: "wholesale", json: true, out: "x" });
  });

  it("names the business after the storefront when not given", () => {
    expect(parseAssessArgs(["--url", "www.example.com"]).business).toBe("example.com");
    expect(parseAssessArgs(["--systems", "Shopify"]).business).toBe("New store");
  });

  it("rejects what it can't use", () => {
    expect(() => parseAssessArgs([])).toThrow(AssessCliError);
    expect(() => parseAssessArgs(["--nope"])).toThrow(/unknown option/);
    expect(() => parseAssessArgs(["--systems"])).toThrow(/needs a value/);
    expect(() => parseAssessArgs(["--systems", "--json"])).toThrow(/needs a value/);
    expect(() => parseAssessArgs(["--systems", "x", "--segment", "pawn"])).toThrow(/segment/);
  });

  it("reads one system per line, skipping comments", () => {
    expect(splitSystems("Shopify\n# the POS\nSquare  # in store\n\n")).toEqual(["Shopify", "Square"]);
    // A comma inside a comment never makes a system of its own.
    expect(splitSystems("# as of Dec 17, 2026, from notes\nShopify # site, bullion and essentials\nEtsy, Stripe")).toEqual(["Shopify", "Etsy", "Stripe"]);
  });
});

describe("storefront addresses", () => {
  it("adds https to a bare domain and keeps https", () => {
    expect(storefrontUrl("example.com").href).toBe("https://example.com/");
    expect(storefrontUrl("https://example.com/shop").href).toBe("https://example.com/shop");
    expect(storefrontUrl("http://localhost:9/").href).toBe("http://localhost:9/");
  });

  it("refuses plain http, credentials and nonsense", () => {
    expect(() => storefrontUrl("http://example.com")).toThrow(/https/);
    expect(() => storefrontUrl("ftp://example.com")).toThrow(/https/);
    expect(() => storefrontUrl("https://me:pw@example.com")).toThrow(/password/);
    expect(() => storefrontUrl("https://")).toThrow(/isn't a URL/);
  });

  it("knows internal addresses", () => {
    for (const a of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) expect(privateAddress(a), a).toBe(true);
    for (const a of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) expect(privateAddress(a), a).toBe(false);
  });
});

describe("reading a storefront", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html" }).end(STOREFRONT);
      if (req.url === "/moved") return res.writeHead(301, { Location: "/" }).end();
      if (req.url === "/loop") return res.writeHead(302, { Location: "/loop" }).end();
      if (req.url === "/nowhere") return res.writeHead(302).end();
      if (req.url === "/away") return res.writeHead(302, { Location: "http://example.com/" }).end();
      if (req.url === "/big") return res.writeHead(200).end("x".repeat(5000));
      if (req.url === "/ua") return res.writeHead(200).end(String(req.headers["user-agent"]));
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("reads the page over a real connection and follows a redirect", async () => {
    const page = await fetchStorefront(new URL(`${base}/moved`));
    expect(page.url.pathname).toBe("/");
    expect(page.html).toContain("cdn.shopify.com");
  });

  it("names itself and nothing else", async () => {
    expect((await fetchStorefront(new URL(`${base}/ua`))).html).toBe("KaratOS-stack-check/1.0");
  });

  it("stops at the size cap", async () => {
    expect((await fetchStorefront(new URL(`${base}/big`), { maxBytes: 1000 })).html).toHaveLength(1000);
  });

  it("refuses redirect loops, empty redirects, plain-http hops and error answers", async () => {
    await expect(fetchStorefront(new URL(`${base}/loop`))).rejects.toThrow(/too many redirects/);
    await expect(fetchStorefront(new URL(`${base}/nowhere`))).rejects.toThrow(/without saying where/);
    await expect(fetchStorefront(new URL(`${base}/away`))).rejects.toThrow(/https/);
    await expect(fetchStorefront(new URL(`${base}/missing`))).rejects.toThrow(/answered 404/);
  });

  it("refuses hosts that resolve to an internal address, or don't resolve", async () => {
    const neverCalled = (() => {
      throw new Error("fetched");
    }) as unknown as typeof fetch;
    await expect(fetchStorefront(new URL("https://shop.example/"), { fetch: neverCalled, resolve: async () => ["10.0.0.5"] })).rejects.toThrow(/private network/);
    await expect(fetchStorefront(new URL("https://169.254.169.254/"), { fetch: neverCalled })).rejects.toThrow(/private network/);
    await expect(fetchStorefront(new URL("https://shop.example/"), { fetch: neverCalled, resolve: async () => [] })).rejects.toThrow(/couldn't find/);
  });

  it("reports a network failure without its details", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed: secret detail");
    }) as unknown as typeof fetch;
    await expect(fetchStorefront(new URL("https://shop.example/"), { fetch: failing, resolve: async () => ["93.184.216.34"] })).rejects.toThrow("couldn't read https://shop.example: TypeError");
  });

  it("runs end to end from the command line, writing the report and instance settings", async () => {
    const out = mkdtempSync(join(tmpdir(), "assess-"));
    const list = join(out, "systems.txt");
    writeFileSync(list, "Square\nQuickBooks # books\nLovable\n");
    const { stdout, stderr } = await run(process.execPath, ["--conditions=source", "--import", "tsx", "scripts/assess-cli.ts", "--file", list, "--url", `${base}/`, "--business", "Test Jewelers", "--out", out], { cwd: root });
    expect(stderr).toContain("wrote");
    expect(stdout).toContain("# Stack assessment: Test Jewelers");
    expect(stdout).toContain("website (`cdn.shopify.com/s/files/theme.js`)");
    expect(stdout).toContain("| Lovable | Not on the map |");
    expect(stdout).toMatch(/\| `CUSTOMER_REF_KEY` \| secret \| \S/);
    expect(readFileSync(join(out, "assessment.md"), "utf8")).toBe(stdout);
    const env = readFileSync(join(out, "instance.env"), "utf8");
    expect(env).toContain("ORGANIZATION_ID=test-jewelers");
    expect(env).toMatch(/# square,etsy,shopify,afterpay,quickbooks,klaviyo/);
  });

  it("prints JSON and exits 2 with the usage on a bad argument", async () => {
    const { stdout } = await run(process.execPath, ["--conditions=source", "--import", "tsx", "scripts/assess-cli.ts", "--systems", "Shopify", "--json"], { cwd: root });
    expect(JSON.parse(stdout)).toMatchObject({ business: "New store", website: null, enableIntegrations: ["shopify"] });
    const failed = await run(process.execPath, ["--conditions=source", "--import", "tsx", "scripts/assess-cli.ts", "--url", "https://10.0.0.1/"], { cwd: root }).catch((e: { code: number; stderr: string }) => e);
    expect(failed).toMatchObject({ code: 2 });
    expect((failed as { stderr: string }).stderr).toContain("private network");
  });
});

describe("helpers", () => {
  it("assesses names and HTML together", () => {
    const r = runAssessment(["Square"], STOREFRONT, "https://example.com", "retail");
    expect(r.detected.map((d) => d.id)).toEqual(["shopify", "afterpay", "klaviyo", "etsy"]);
    expect(r.assessment.systems.map((s) => s.id)).toContain("square");
    expect(runAssessment(["Square"], null, null, "retail").detected).toEqual([]);
  });

  it("maps manifest entries and writes the env file with a header", () => {
    expect(settingsMap([{ name: "A", kind: "secret", description: "d" }]).get("A")).toEqual({ name: "A", kind: "secret", description: "d" });
    const env = renderInstanceEnv(runAssessment(["Shopify"], null, null, "retail").assessment, "Shop");
    expect(env.startsWith("# Drafted by npm run assess.")).toBe(true);
    expect(env.endsWith("MIGRATE_ON_START=true\n")).toBe(true);
  });
});
