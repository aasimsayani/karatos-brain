/**
 * npm run readiness: asks one instance whether it is ready to go live and
 * what's missing (GET /v1/readiness), and prints the verdict, the next steps
 * and every check. Read-only. The instance key comes from the environment,
 * never from a flag, so it stays out of shell history, and it is sent only to
 * that one route on the instance's own host. See
 * docs/deployment/instances.md#going-live.
 */

export class ReadinessCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadinessCliError";
  }
}

export interface ReadinessCliArgs {
  url: URL;
  json: boolean;
  timeoutMs: number;
}

export const READINESS_CLI_USAGE = `npm run readiness -- --url <https://instance-host> [--json]

The instance API key is read from INSTANCE_API_KEY. Nothing is changed, synced
or verified. Exit 0: ready, with or without warnings. 1: not ready. 2: the
report couldn't be read.`;

/** Threshold suggestions read the store's history, so the report can take longer than most requests. */
export const READINESS_CLI_TIMEOUT_MS = 2 * 60_000;

export function parseReadinessArgs(argv: readonly string[]): ReadinessCliArgs {
  const known = new Set(["--url", "--json"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!known.has(a)) throw new ReadinessCliError(`unknown option ${a.slice(0, 40)}`);
    if (a !== "--json") i++;
  }
  const at = argv.indexOf("--url");
  const rawUrl = at < 0 ? undefined : argv[at + 1];
  if (at >= 0 && (rawUrl === undefined || rawUrl.startsWith("--"))) throw new ReadinessCliError("--url needs a value");
  if (!rawUrl) throw new ReadinessCliError("give --url, the instance's https address");
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ReadinessCliError("--url isn't a URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new ReadinessCliError("--url must be https (http only for localhost)");
  if (url.username || url.password) throw new ReadinessCliError("--url can't carry a user name or password");
  return { url: new URL("/v1/readiness", url.origin), json: argv.includes("--json"), timeoutMs: READINESS_CLI_TIMEOUT_MS };
}

interface Check {
  id: string;
  status: "pass" | "warn" | "fail" | "not_applicable";
  reason: string;
  nextStep: string | null;
}

export interface ReadinessCliReport {
  generatedAt: string;
  verdict: "ready" | "ready_with_warnings" | "not_ready";
  summary: Record<Check["status"], number>;
  nextSteps: string[];
  moreSteps: number;
  checks: Check[];
  /** The sales reports: absent when the instance sets none up (or predates report readiness). */
  reports?: {
    summary: Record<Check["status"], number>;
    knownShare: number | null;
    reports: { id: string; name: string; status: Check["status"]; knownShare: number | null; valueCents: number | null; reason: string; nextStep: string | null }[];
  };
}

/** Calls the instance once. Follows no redirect, so the key never reaches another host. */
export async function requestReadiness(args: ReadinessCliArgs, key: string, fetcher: typeof fetch = fetch): Promise<ReadinessCliReport> {
  if (!key.trim()) throw new ReadinessCliError("set INSTANCE_API_KEY to the instance's API key");
  let response: Response;
  try {
    response = await fetcher(args.url, {
      method: "GET",
      headers: { authorization: `Bearer ${key.trim()}`, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(args.timeoutMs),
    });
  } catch (error) {
    throw new ReadinessCliError(`the instance didn't answer (${error instanceof Error ? error.name : "network error"})`);
  }
  const parsed = (await response.json().catch(() => null)) as { readiness?: ReadinessCliReport; error?: unknown } | null;
  if (response.status !== 200 || !parsed?.readiness) {
    const reason = typeof parsed?.error === "string" ? `: ${parsed.error.slice(0, 200)}` : "";
    throw new ReadinessCliError(`the instance answered HTTP ${response.status}${reason}`);
  }
  return parsed.readiness;
}

const VERDICT: Record<ReadinessCliReport["verdict"], string> = { ready: "ready to go live", ready_with_warnings: "ready to go live, with warnings", not_ready: "not ready to go live" };
const MARK: Record<Check["status"], string> = { pass: "ok  ", warn: "WARN", fail: "FAIL", not_applicable: "n/a " };

/** The short human-readable report: the verdict, what to do next, then every check, failures first. */
export function renderReadiness(report: ReadinessCliReport): string {
  const { pass, warn, fail, not_applicable } = report.summary;
  const lines = [`Go-live readiness, ${report.generatedAt}: ${VERDICT[report.verdict] ?? report.verdict} (${fail} failing, ${warn} warnings, ${pass} passing, ${not_applicable} not applicable)`, ""];
  if (report.nextSteps.length) {
    lines.push("Next steps:");
    report.nextSteps.forEach((step, i) => lines.push(`  ${i + 1}. ${step}`));
    if (report.moreSteps) lines.push(`  ... and ${report.moreSteps} more, on the checks below`);
    lines.push("");
  }
  const order: Check["status"][] = ["fail", "warn", "pass", "not_applicable"];
  // The reports have their own section below.
  for (const status of order) {
    for (const c of report.checks.filter((c) => c.status === status && !(report.reports && (c.id === "reports" || c.id.startsWith("report."))))) lines.push(`${MARK[c.status] ?? c.status} ${c.id}: ${c.reason}`);
  }
  if (report.reports) lines.push("", ...renderReports(report.reports));
  return `${lines.join("\n")}\n`;
}

const percent = (share: number | null) => (share === null ? "n/a" : `${Math.round(share * 100)}%`);
const usd = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The reports section: each report set up with its known share, its money value where it has one, why and what next. */
function renderReports(section: NonNullable<ReadinessCliReport["reports"]>): string[] {
  const set = section.reports.filter((r) => r.status !== "not_applicable");
  const { pass, warn, fail } = section.summary;
  const lines = [`Reports: ${pass} ready, ${warn} missing data, ${fail} with a setting to fix; ${percent(section.knownShare)} of their inputs known (GET /v1/readiness/reports for every input)`];
  for (const r of set) {
    lines.push(`${MARK[r.status] ?? r.status} ${r.name} (${percent(r.knownShare)} known${r.valueCents !== null ? `, worth ${usd(r.valueCents)}` : ""}): ${r.reason}`);
    if (r.nextStep) lines.push(`     next: ${r.nextStep}`);
  }
  const off = section.reports.length - set.length;
  if (off) lines.push(`n/a  ${off} more not set up or with nothing to count yet`);
  return lines;
}

/** 0 when the instance is ready, with or without warnings; 1 when it isn't. */
export const readinessExitCode = (report: ReadinessCliReport) => (report.verdict === "not_ready" ? 1 : 0);
