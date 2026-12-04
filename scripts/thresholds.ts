/**
 * npm run thresholds: asks one instance what its own history suggests each
 * rule's threshold setting could be (GET /v1/thresholds/suggestions) and
 * prints the suggestions with their evidence. Read-only: nothing changes a
 * setting. The instance key comes from the environment, never from a flag,
 * and is sent only to that one route on the instance's own host. See
 * docs/thresholds.md.
 */

export class ThresholdsCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThresholdsCliError";
  }
}

export interface ThresholdsCliArgs {
  url: URL;
  json: boolean;
  timeoutMs: number;
}

export const THRESHOLDS_CLI_USAGE = `npm run thresholds -- --url <https://instance-host> [--days 180] [--json]

The instance API key is read from INSTANCE_API_KEY. --days is how many store
days of history to read, 7 to 730, ending today. Nothing changes a setting.
Exit 0: the suggestions were read. 2: they couldn't be.`;

export const THRESHOLDS_CLI_TIMEOUT_MS = 2 * 60_000;

export function parseThresholdsArgs(argv: readonly string[]): ThresholdsCliArgs {
  const value = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    if (at < 0) return undefined;
    const v = argv[at + 1];
    if (v === undefined || v.startsWith("--")) throw new ThresholdsCliError(`${name} needs a value`);
    return v;
  };
  const known = new Set(["--url", "--days", "--json"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!known.has(a)) throw new ThresholdsCliError(`unknown option ${a.slice(0, 40)}`);
    if (a !== "--json") i++;
  }
  const rawUrl = value("--url");
  if (!rawUrl) throw new ThresholdsCliError("give --url, the instance's https address");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ThresholdsCliError("--url isn't a URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new ThresholdsCliError("--url must be https (http only for localhost)");
  if (url.username || url.password) throw new ThresholdsCliError("--url can't carry a user name or password");
  const days = value("--days");
  if (days !== undefined && (!/^\d{1,3}$/.test(days) || Number(days) < 7 || Number(days) > 730)) throw new ThresholdsCliError("--days must be a whole number from 7 to 730");
  const target = new URL("/v1/thresholds/suggestions", url.origin);
  if (days !== undefined) target.searchParams.set("days", String(Number(days)));
  return { url: target, json: argv.includes("--json"), timeoutMs: THRESHOLDS_CLI_TIMEOUT_MS };
}

interface Suggestion {
  setting: string;
  stage?: string;
  unit: string;
  current: number;
  suggested: number | null;
  change: string | null;
  sample: number;
  confidence: string | null;
  distribution: { median: number; p90: number; max: number; p10?: number } | null;
  wouldRaise: { current: number; suggested: number | null; of: number; what: string };
  reason?: string;
}

export interface ThresholdsCliReport {
  generatedAt: string;
  period: { startDay: string; endDay: string; timeZone: string; days: number };
  truncated: boolean;
  suggestions: Suggestion[];
  note: string;
}

/** Calls the instance once. Follows no redirect, so the key never reaches another host. */
export async function requestThresholds(args: ThresholdsCliArgs, key: string, fetcher: typeof fetch = fetch): Promise<ThresholdsCliReport> {
  if (!key.trim()) throw new ThresholdsCliError("set INSTANCE_API_KEY to the instance's API key");
  let response: Response;
  try {
    response = await fetcher(args.url, {
      method: "GET",
      headers: { authorization: `Bearer ${key.trim()}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (error) {
    throw new ThresholdsCliError(`the instance didn't answer (${error instanceof Error ? error.name : "network error"})`);
  }
  const parsed = (await response.json().catch(() => null)) as { thresholds?: ThresholdsCliReport; error?: unknown } | null;
  if (response.status !== 200 || !parsed?.thresholds) {
    const reason = typeof parsed?.error === "string" ? `: ${parsed.error.slice(0, 200)}` : "";
    throw new ThresholdsCliError(`the instance answered HTTP ${response.status}${reason}`);
  }
  return parsed.thresholds;
}

const UNIT: Record<string, string> = { "business hours": " open hours", days: " days", percent: "%" };
const name = (s: Suggestion) => (s.stage ? `${s.setting} ${s.stage}` : s.setting);

/** The short human-readable report: one block per setting, with the evidence. */
export function renderThresholds(report: ThresholdsCliReport): string {
  const { startDay, endDay, timeZone } = report.period;
  const lines = [`Threshold suggestions, ${startDay} to ${endDay} (${timeZone}). ${report.note}`, ""];
  if (report.truncated) lines.push("The history went past what one read takes, so its oldest part was left out.", "");
  for (const s of report.suggestions) {
    const unit = UNIT[s.unit] ?? ` ${s.unit}`;
    const head = s.suggested === null ? `keep ${s.current}${unit}: no suggestion` : `${s.current}${unit} -> ${s.suggested}${unit} (${s.change}, ${s.confidence} confidence)`;
    lines.push(`${name(s)}: ${head}`);
    if (s.reason) lines.push(`  ${s.reason}`);
    if (s.distribution) {
      const p10 = s.distribution.p10 === undefined ? "" : `10th percentile ${s.distribution.p10}, `;
      lines.push(`  ${s.sample} observed: median ${s.distribution.median}, ${p10}90th percentile ${s.distribution.p90}, longest ${s.distribution.max}`);
    }
    const raised = s.wouldRaise;
    lines.push(`  ${raised.what} raised: ${raised.current} of ${raised.of} now${raised.suggested === null ? "" : `, ${raised.suggested} at the suggestion`}`);
  }
  return `${lines.join("\n")}\n`;
}
