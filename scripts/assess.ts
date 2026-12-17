/**
 * npm run assess: evaluates a jeweler's stack before the first call and
 * writes the spin-up plan after it. Give the systems they named, their
 * storefront's address (its public home page is read once for the tools it
 * loads and the marketplaces it links to), or both. Prints a Markdown report,
 * or JSON, and with --out writes assessment.md and instance.env (no secrets)
 * into a folder, ready for the client's private instance repo.
 * See docs/stack-assessment.md.
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  assessStack,
  detectStack,
  instanceEnvLines,
  renderStackReport,
  type BusinessSegment,
  type Detection,
  type SettingInfo,
  type StackAssessment,
} from "../packages/core/src/index.js";

export class AssessCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssessCliError";
  }
}

export const ASSESS_USAGE = `npm run assess -- [--systems "Shopify, Square, QuickBooks"]... [--file systems.txt]
                  [--url https://store.example] [--html page.html] [--business "Store name"]
                  [--segment retail|wholesale|manufacturing] [--json] [--out <folder>]

Give at least one of --systems, --file, --url or --html. --file holds one system per
line (# starts a comment). --url reads the storefront's public home page once; nothing
is signed in to and nothing is sent but a GET. --out writes assessment.md and
instance.env there. Exit 0: report written. 2: bad arguments or the page couldn't be read.`;

export interface AssessArgs {
  systems: string[];
  file: string | null;
  url: URL | null;
  html: string | null;
  business: string;
  segment: BusinessSegment;
  json: boolean;
  out: string | null;
}

const SEGMENTS: readonly BusinessSegment[] = ["retail", "wholesale", "manufacturing"];
const VALUED = new Set(["--systems", "--file", "--url", "--html", "--business", "--segment", "--out"]);

export function splitSystems(text: string): string[] {
  // Comments run to the end of their line, so they go before a line is split on commas.
  return text
    .split("\n")
    .flatMap((line) => line.replace(/#.*$/, "").split(/[,;]/))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseAssessArgs(argv: readonly string[]): AssessArgs {
  const args: AssessArgs = { systems: [], file: null, url: null, html: null, business: "", segment: "retail", json: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (flag === "--json") {
      args.json = true;
      continue;
    }
    if (!VALUED.has(flag)) throw new AssessCliError(`unknown option ${flag.slice(0, 40)}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith("--")) throw new AssessCliError(`${flag} needs a value`);
    if (flag === "--systems") args.systems.push(...splitSystems(value));
    else if (flag === "--file") args.file = value;
    else if (flag === "--html") args.html = value;
    else if (flag === "--business") args.business = value.trim().slice(0, 120);
    else if (flag === "--out") args.out = value;
    else if (flag === "--segment") {
      const segment = SEGMENTS.find((s) => s === value);
      if (!segment) throw new AssessCliError(`--segment must be one of ${SEGMENTS.join(", ")}`);
      args.segment = segment;
    } else args.url = storefrontUrl(value);
  }
  if (!args.systems.length && !args.file && !args.url && !args.html) throw new AssessCliError("give --systems, --file, --url or --html");
  if (!args.business) args.business = args.url?.hostname.replace(/^www\./, "") ?? "New store";
  return args;
}

const isLocalHost = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/** A storefront address: https only (http for this machine, for tests), no credentials. A bare domain gets https://. */
export function storefrontUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new AssessCliError("--url isn't a URL");
  }
  if (url.username || url.password) throw new AssessCliError("--url can't carry a user name or password");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) throw new AssessCliError("--url must be https (http only for localhost)");
  return url;
}

/** True for addresses on a private, loopback, link-local or otherwise internal network. */
export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith("::ffff:")) return privateAddress(v6.slice(7));
  return v6 === "::" || v6 === "::1" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
}

export interface FetchPageOptions {
  fetch?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true })).map((r) => r.address);

/**
 * Reads one public page: a GET with no cookies, at most 2 MB, 15 seconds and
 * three redirects, each checked like the first. Refuses hosts that resolve to
 * an internal address, so a typed URL can't be used to reach the network the
 * tool runs on.
 */
export async function fetchStorefront(start: URL, options: FetchPageOptions = {}): Promise<{ url: URL; html: string }> {
  const doFetch = options.fetch ?? fetch;
  const resolve = options.resolve ?? defaultResolve;
  const maxBytes = options.maxBytes ?? 2_000_000;
  let url = start;
  for (let hop = 0; hop <= (options.maxRedirects ?? 3); hop++) {
    if (!isLocalHost(url.hostname)) {
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
      if (!addresses.length) throw new AssessCliError(`couldn't find ${url.hostname}`);
      if (addresses.some(privateAddress)) throw new AssessCliError(`${url.hostname} is on a private network; only public storefronts are read`);
    }
    const response = await doFetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "KaratOS-stack-check/1.0", Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    }).catch((error: unknown) => {
      throw new AssessCliError(`couldn't read ${url.origin}: ${error instanceof Error ? error.name : "network error"}`);
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new AssessCliError(`${url.origin} redirected without saying where`);
      url = storefrontUrl(new URL(location, url).href);
      continue;
    }
    if (!response.ok) throw new AssessCliError(`${url.origin} answered ${response.status}`);
    const html = await readCapped(response, maxBytes);
    return { url, html };
  }
  throw new AssessCliError("too many redirects");
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      chunks.push(value.subarray(0, value.length - (size - maxBytes)));
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface AssessResult {
  assessment: StackAssessment;
  detected: Detection[];
  website: string | null;
}

export function runAssessment(systems: readonly string[], html: string | null, website: string | null, segment: BusinessSegment): AssessResult {
  const detected = html === null ? [] : detectStack(html);
  return { assessment: assessStack({ systems, detected, segment }), detected, website };
}

export interface ManifestEntryLike {
  name: string;
  kind: string;
  description: string;
}

export function settingsMap(entries: readonly ManifestEntryLike[]): Map<string, SettingInfo> {
  return new Map(entries.map((e) => [e.name, { name: e.name, kind: e.kind, description: e.description }]));
}

export function renderInstanceEnv(assessment: StackAssessment, business: string): string {
  return `# Drafted by npm run assess. No secrets: those go in the host's secret store.\n${instanceEnvLines(assessment, business).join("\n")}\n`;
}
