import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseReadinessArgs, READINESS_CLI_TIMEOUT_MS, ReadinessCliError, readinessExitCode, renderReadiness, requestReadiness, type ReadinessCliReport } from "./readiness.js";

const KEY = ["instance", "key", "0".repeat(40)].join("-");
const base = ["--url", "https://brain.example.test/some/path?x=1"];

const report = (over: Partial<ReadinessCliReport> = {}): ReadinessCliReport => ({
  generatedAt: "2026-12-04T15:00:00.000Z",
  verdict: "not_ready",
  summary: { pass: 1, warn: 1, fail: 1, not_applicable: 1 },
  nextSteps: ["add Square's settings to the host's secret store and restart", "run scripts/install.sh backup on a schedule"],
  moreSteps: 0,
  checks: [
    { id: "retention", status: "pass", reason: "raw vendor data is cleared after 30 days", nextStep: null },
    { id: "backups", status: "warn", reason: "the instance can't see backups taken on its host", nextStep: "run scripts/install.sh backup on a schedule" },
    { id: "connector.square.settings", status: "fail", reason: "Square isn't syncing: missing SQUARE_APPLICATION_ID", nextStep: "add Square's settings to the host's secret store and restart" },
    { id: "verify", status: "not_applicable", reason: "none of the systems turned on can be verified yet", nextStep: null },
  ],
  ...over,
});

describe("readiness arguments", () => {
  it("reads the instance, and calls only GET /v1/readiness on the instance's origin", () => {
    expect(parseReadinessArgs(base)).toEqual({ url: new URL("https://brain.example.test/v1/readiness"), json: false, timeoutMs: READINESS_CLI_TIMEOUT_MS });
    expect(parseReadinessArgs(["--json", ...base])).toEqual({ url: new URL("https://brain.example.test/v1/readiness"), json: true, timeoutMs: READINESS_CLI_TIMEOUT_MS });
    expect(parseReadinessArgs(["--url", "http://localhost:8080"]).url.toString()).toBe("http://localhost:8080/v1/readiness");
    expect(parseReadinessArgs(["--url", "http://127.0.0.1:8080/"]).url.toString()).toBe("http://127.0.0.1:8080/v1/readiness");
  });

  it("turns down what it can't use, naming the problem", () => {
    const bad = (argv: string[]) => {
      try {
        parseReadinessArgs(argv);
      } catch (error) {
        expect(error).toBeInstanceOf(ReadinessCliError);
        return (error as Error).message;
      }
      return "accepted";
    };
    expect(bad([])).toBe("give --url, the instance's https address");
    expect(bad(["--json"])).toBe("give --url, the instance's https address");
    expect(bad(["--url"])).toBe("--url needs a value");
    expect(bad(["--url", "--json"])).toBe("--url needs a value");
    expect(bad(["--url", "not a url"])).toBe("--url isn't a URL");
    expect(bad(["--url", "http://brain.example.test"])).toBe("--url must be https (http only for localhost)");
    expect(bad(["--url", "ftp://localhost"])).toBe("--url must be https (http only for localhost)");
    expect(bad(["--url", "https://user:pw@brain.example.test"])).toBe("--url can't carry a user name or password");
    expect(bad(["--url", "https://user@brain.example.test"])).toBe("--url can't carry a user name or password");
    expect(bad([...base, "--key", "x"])).toBe("unknown option --key");
    expect(bad([...base, "--json", "extra"])).toBe("unknown option extra");
  });
});

describe("readiness request", () => {
  const args = parseReadinessArgs(base);

  it("asks with the key, following no redirect", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: URL, init: RequestInit) => {
      seen.push({ url: url.toString(), init });
      return Response.json({ readiness: report() });
    }) as unknown as typeof fetch;
    expect(await requestReadiness(args, ` ${KEY} `, fetcher)).toEqual(report());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://brain.example.test/v1/readiness");
    expect(seen[0]!.init).toMatchObject({ method: "GET", redirect: "manual" });
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("says what went wrong without the key", async () => {
    const answer = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
    await expect(requestReadiness(args, " ", answer(200, {}))).rejects.toThrow("set INSTANCE_API_KEY to the instance's API key");
    await expect(requestReadiness(args, KEY, answer(503, { error: "the readiness report isn't set up on this instance" }))).rejects.toThrow("the instance answered HTTP 503: the readiness report isn't set up on this instance");
    await expect(requestReadiness(args, KEY, answer(302, ""))).rejects.toThrow(/^the instance answered HTTP 302$/);
    await expect(requestReadiness(args, KEY, answer(200, { other: true }))).rejects.toThrow(/^the instance answered HTTP 200$/);
    await expect(requestReadiness(args, KEY, answer(201, { readiness: report() }))).rejects.toThrow(/^the instance answered HTTP 201$/);
    await expect(requestReadiness(args, KEY, answer(403, { error: 7 }))).rejects.toThrow(/^the instance answered HTTP 403$/);
    const long = "x".repeat(500);
    expect(((await requestReadiness(args, KEY, answer(500, { error: long })).catch((e: unknown) => e)) as Error).message).toBe(`the instance answered HTTP 500: ${"x".repeat(200)}`);
    const down = (async () => {
      throw new TypeError(`fetch failed for ${KEY}`);
    }) as unknown as typeof fetch;
    expect(((await requestReadiness(args, KEY, down).catch((e: unknown) => e)) as Error).message).toBe("the instance didn't answer (TypeError)");
    const odd = (async () => {
      throw "nope";
    }) as unknown as typeof fetch;
    await expect(requestReadiness(args, KEY, odd)).rejects.toThrow("the instance didn't answer (network error)");
  });
});

describe("readiness report", () => {
  it("prints the verdict, the numbered next steps, then every check, failures first", () => {
    expect(renderReadiness(report())).toBe(
      [
        "Go-live readiness, 2026-12-04T15:00:00.000Z: not ready to go live (1 failing, 1 warnings, 1 passing, 1 not applicable)",
        "",
        "Next steps:",
        "  1. add Square's settings to the host's secret store and restart",
        "  2. run scripts/install.sh backup on a schedule",
        "",
        "FAIL connector.square.settings: Square isn't syncing: missing SQUARE_APPLICATION_ID",
        "WARN backups: the instance can't see backups taken on its host",
        "ok   retention: raw vendor data is cleared after 30 days",
        "n/a  verify: none of the systems turned on can be verified yet",
        "",
      ].join("\n"),
    );
  });

  it("says how many steps it left off, and prints no steps when there are none", () => {
    expect(renderReadiness(report({ moreSteps: 3 }))).toContain("  ... and 3 more, on the checks below\n");
    const ready = renderReadiness(report({ verdict: "ready", nextSteps: [], checks: [report().checks[0]!], summary: { pass: 1, warn: 0, fail: 0, not_applicable: 0 } }));
    expect(ready).toBe("Go-live readiness, 2026-12-04T15:00:00.000Z: ready to go live (0 failing, 0 warnings, 1 passing, 0 not applicable)\n\nok   retention: raw vendor data is cleared after 30 days\n");
    expect(renderReadiness(report({ verdict: "ready_with_warnings" }))).toContain(": ready to go live, with warnings (");
  });

  it("prints the reports in their own section: known share, money value, why and the next step", () => {
    const base = report();
    const out = renderReadiness({
      ...base,
      checks: [...base.checks, { id: "reports", status: "warn", reason: "1 of 2 reports have everything they need", nextStep: "see GET /v1/readiness/reports" }, { id: "report.price_check", status: "warn", reason: "Price check: short", nextStep: "record karat" }],
      reports: {
        summary: { pass: 1, warn: 1, fail: 0, not_applicable: 1 },
        knownShare: 0.817,
        reports: [
          { id: "price_check", name: "Price check", status: "warn", knownShare: 0.817, valueCents: 1_234_500, reason: "2 of 6 inputs short; karat: known for 7 of 10", nextStep: "record each gold piece's karat" },
          { id: "lead_desk", name: "Lead desk", status: "pass", knownShare: 1, valueCents: null, reason: "has what it needs: 1 of 1 inputs known", nextStep: null },
          { id: "money_list", name: "Money list", status: "not_applicable", knownShare: null, valueCents: null, reason: "Money list isn't set up on this instance", nextStep: null },
        ],
      },
    });
    expect(out).not.toContain("WARN report.price_check");
    expect(out).not.toContain("WARN reports:");
    expect(out.endsWith(
      [
        "n/a  verify: none of the systems turned on can be verified yet",
        "",
        "Reports: 1 ready, 1 missing data, 0 with a setting to fix; 82% of their inputs known (GET /v1/readiness/reports for every input)",
        "WARN Price check (82% known, worth $12,345.00): 2 of 6 inputs short; karat: known for 7 of 10",
        "     next: record each gold piece's karat",
        "ok   Lead desk (100% known): has what it needs: 1 of 1 inputs known",
        "n/a  1 more not set up or with nothing to count yet",
        "",
      ].join("\n"),
    )).toBe(true);
    const none = renderReadiness({ ...base, reports: { summary: { pass: 0, warn: 0, fail: 0, not_applicable: 0 }, knownShare: null, reports: [] } });
    expect(none).toContain("Reports: 0 ready, 0 missing data, 0 with a setting to fix; n/a of their inputs known");
    expect(none).not.toContain("more not set up");
  });

  it("exits 1 only when the instance isn't ready", () => {
    expect(readinessExitCode(report())).toBe(1);
    expect(readinessExitCode(report({ verdict: "ready_with_warnings" }))).toBe(0);
    expect(readinessExitCode(report({ verdict: "ready" }))).toBe(0);
  });
});

describe("npm run readiness", () => {
  const cli = fileURLToPath(new URL("./readiness-cli.ts", import.meta.url));
  const run = (args: string[], env: Record<string, string>) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, ["--import", "tsx", cli, ...args], { env: { PATH: process.env.PATH ?? "", ...env } }, (error, stdout, stderr) =>
        resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
    });

  it("prints the report from a running instance, keeps the key out of its output, and exits by the verdict", async () => {
    const seen: string[] = [];
    let body: unknown = { readiness: report({ nextSteps: [`echoed ${KEY}`] }) };
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization === `Bearer ${KEY}` ? "keyed" : "unkeyed"}`);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const text = await run(["--url", url], { INSTANCE_API_KEY: KEY });
      expect(text.code).toBe(1);
      expect(text.stdout).toContain("not ready to go live");
      expect(text.stdout).toContain("1. echoed [redacted]");
      expect(text.stdout).not.toContain(KEY);
      body = { readiness: report({ verdict: "ready_with_warnings" }) };
      const json = await run(["--url", url, "--json"], { INSTANCE_API_KEY: KEY });
      expect(json.code).toBe(0);
      expect(JSON.parse(json.stdout)).toMatchObject({ verdict: "ready_with_warnings" });
      expect(seen).toEqual(["GET /v1/readiness keyed", "GET /v1/readiness keyed"]);
      const keyless = await run(["--url", url], {});
      expect(keyless.code).toBe(2);
      expect(keyless.stderr).toContain("readiness: set INSTANCE_API_KEY to the instance's API key");
      expect(keyless.stderr).toContain("npm run readiness -- --url");
      const badArgs = await run(["--url", "http://brain.example.test"], { INSTANCE_API_KEY: KEY });
      expect(badArgs.code).toBe(2);
      expect(badArgs.stderr).toContain("readiness: --url must be https (http only for localhost)");
      expect(seen).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
